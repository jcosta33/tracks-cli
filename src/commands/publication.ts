import type { Project } from "../ports/board";
import type { PullRequestRules } from "../platform/config";
import type { Lane } from "../platform/state";
import type { Label, PullText } from "../ports/host";
import { LanesError } from "../runtime";
import type { Context } from "./context";

export type PublishOptions = {
  title?: string;
  body?: string;
  summary?: string;
  test?: string;
  link?: "closes" | "relates";
  model?: string;
  labels?: string[];
  milestone?: string;
  projects?: string[];
};
export type PublishPlan = {
  // Undefined leaves what is there.
  title?: string;
  body?: string;
  create?: { name: string; description: string };
  add: string[];
  remove: string[];
  milestone?: string;
  projects: Project[];
  notes: string[];
};
const refuse = (message: string): never => {
  throw new LanesError("PUBLICATION_RULES", message);
};
const usage = (message: string): never => {
  throw new LanesError("USAGE", message);
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
// The description marks a label as naming the author model, so a label that only happens to
// share a model's name is never touched.
const authored = "Authored by ";
const isAuthored = (label: Label) => !!label.description?.startsWith(authored);

const rulesOf = (ctx: Context): PullRequestRules =>
  ctx.config.pullRequest ?? {
    sections: [],
    labels: { fromIssue: false, exclude: [], types: {}, model: false },
    milestoneFromIssue: false,
  };
export function linkLine(ctx: Context, lane: Lane, closes: boolean): string {
  const { tracker, repository } = ctx.config;
  const elsewhere =
    tracker && repository && !same(tracker.repository, repository)
      ? tracker.repository
      : undefined;
  return ctx.host!.issueLine(lane.issue!, closes, elsewhere);
}
function assertTitle(ctx: Context, title: string): void {
  const rules = rulesOf(ctx);
  if (rules.title && !new RegExp(rules.title, "u").test(title))
    refuse(`The title ${JSON.stringify(title)} does not match ${rules.title}`);
  // The title can become the commit message on the base, where the phrase would act again.
  if (
    rules.sections.some((s) => s.from === "issue") &&
    ctx.host!.closingPhrases(title).length
  )
    refuse("The title closes an issue; only the issue section may do that");
}
const blank = (text: string) => text.replace(/[^\n]/g, "");
const withoutComments = (body: string) =>
  body.replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
// What readers see as text: no comments and no code blocks, with every line still in its place.
export const visible = (body: string) =>
  withoutComments(body.replace(/\r\n/g, "\n")).replace(
    /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))|$)/gm,
    blank,
  );
// Splits a body into the parts policy names, and what comes before them. Every heading must be
// there once and in order.
function readSections(rules: PullRequestRules, raw: string): Map<string, string> {
  const body = raw.replace(/\r\n/g, "\n");
  const lines = body.split("\n");
  const seen = visible(body).split("\n");
  const starts = rules.sections.map(({ heading }) => {
    const found = seen.flatMap((line, i) => (line.trim() === heading ? [i] : []));
    if (!found.length) refuse(`The body lacks the section ${heading}`);
    if (found.length > 1) refuse(`The body repeats the section ${heading}`);
    return found[0]!;
  });
  return new Map([
    ["before", lines.slice(0, starts[0]).join("\n").trim()],
    ...rules.sections.map(({ heading, from }, i): [string, string] => {
      const end = starts[i + 1] ?? lines.length;
      if (end < starts[i]!) refuse("The sections of the body are out of order");
      const content = lines.slice(starts[i]! + 1, end).join("\n").trim();
      if (!withoutComments(content).trim()) refuse(`The section ${heading} is empty`);
      return [from, content];
    }),
  ]);
}
function assertBody(ctx: Context, lane: Lane, title: string, body: string): void {
  const rules = rulesOf(ctx);
  if (rules.maxBodyBytes && Buffer.byteLength(body) > rules.maxBodyBytes)
    refuse(`The body is longer than ${rules.maxBodyBytes} bytes`);
  const parts = readSections(rules, body);
  const fold = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  const summary = parts.get("summary");
  if (
    summary &&
    [title, title.replace(/^[^:]*: /, "")].some((t) => fold(t) === fold(summary))
  )
    refuse("The summary only repeats the title");
  const issue = parts.get("issue");
  if (!issue) return;
  const { empty } = rules.sections.find((s) => s.from === "issue")!;
  const lines = visible(issue).split("\n").map((line) => line.trim());
  const allowed = lane.issue
    ? [linkLine(ctx, lane, true), linkLine(ctx, lane, false)]
    : [empty];
  const [line, ...others] = lines.filter((l) => allowed.includes(l));
  if (!line || others.length)
    return refuse(`The issue section needs exactly one line: ${allowed.join(" or ")}`);
  if (
    ctx.host!.closingPhrases(body).length !== ctx.host!.closingPhrases(line).length
  )
    refuse("The body closes an issue outside its issue line; rephrase it");
}
// The rules a pull request must still meet when it lands.
export function assertPullText(ctx: Context, lane: Lane, text: PullText): void {
  assertTitle(ctx, text.title);
  assertBody(ctx, lane, text.title, text.body);
}
async function planText(
  ctx: Context,
  lane: Lane,
  revision: { base: string; head: string },
  given: PublishOptions,
  current?: PullText,
): Promise<{ title?: string; body?: string }> {
  const rules = rulesOf(ctx);
  let title = given.title ?? current?.title;
  if (title === undefined && rules.title) {
    // The track's own newest commit. Merges only bring in other work.
    title = await ctx.git.exec([
      "log",
      "-1",
      "--first-parent",
      "--no-merges",
      "--format=%s",
      `${revision.base}..${revision.head}`,
    ]);
    if (!title) refuse("The track has no commit to take a title from; pass --title");
  }
  title ??= lane.branch;
  assertTitle(ctx, title);
  const wrote = [given.summary, given.test, given.link].some((x) => x !== undefined);
  let body = given.body;
  if (body === undefined && (wrote || (!current && rules.sections.length))) {
    const parts: Record<string, string | undefined> = {
      summary: given.summary,
      test: given.test,
    };
    const link = rules.sections.find((s) => s.from === "issue");
    let previous: Map<string, string> | undefined;
    // Only a part that was not given is taken from the existing body.
    const kept = (from: string) => {
      if (!current) return undefined;
      try {
        previous ??= readSections(rules, current.body);
      } catch (error) {
        return refuse(`${(error as Error).message}; give every section to replace it`);
      }
      return previous.get(from);
    };
    if (link && lane.issue) {
      if (given.link === undefined) parts.issue = kept("issue");
      parts.issue ??= linkLine(ctx, lane, given.link !== "relates");
    } else if (given.link) usage("--link needs an issue section and a track with an issue");
    else if (link) parts.issue = kept("issue") ?? link.empty;
    const texts = rules.sections
      .map(({ heading, from }) => {
        const content = (parts[from] ?? kept(from))?.trim();
        if (!content) return usage(`Policy requires --${from}`);
        return `${heading}\n${content}\n`;
      });
    if (previous?.get("before")) texts.unshift(`${previous.get("before")}\n`);
    body = texts.join("\n");
  }
  if (ctx.config.pullRequest) assertBody(ctx, lane, title, body ?? current?.body ?? "");
  return {
    ...(current && title === current.title ? {} : { title }),
    ...(body === undefined || body === current?.body ? {} : { body }),
  };
}
async function planLabels(
  ctx: Context,
  lane: Lane,
  given: PublishOptions,
  current: PullText | undefined,
  plan: PublishPlan,
): Promise<void> {
  const { labels: rules, milestoneFromIssue } = rulesOf(ctx);
  const host = ctx.host!;
  const issue =
    lane.issue && (rules.fromIssue || milestoneFromIssue)
      ? await ctx.tracker().classification(lane.issue)
      : undefined;
  const wanted = new Map<string, "issue" | "type" | "flag">();
  if (issue && rules.fromIssue)
    for (const name of issue.labels)
      if (!rules.exclude.some((start) => name.toLowerCase().startsWith(start.toLowerCase()))) wanted.set(name, "issue");
  const byType =
    lane.type && Object.hasOwn(rules.types, lane.type) && rules.types[lane.type];
  if (byType && !(issue && rules.fromIssue)) wanted.set(byType, "type");
  for (const name of given.labels ?? []) wanted.set(name, "flag");
  const known = wanted.size || rules.model ? await host.labels() : [];
  const has = (name: string) => !!current?.labels.some((l) => same(l.name, name));
  for (const [name, source] of wanted) {
    const label = known.find((l) => same(l.name, name));
    if (label && isAuthored(label)) {
      if (source === "flag") usage(`${name} names an author model; use --model`);
      continue;
    }
    if (!label) {
      if (source !== "issue") refuse(`The repository has no label ${name}`);
      plan.notes.push(`Label ${name} of the issue does not exist here`);
    } else if (!has(label.name) && !plan.add.includes(label.name)) plan.add.push(label.name);
  }
  if (rules.model) {
    const model = lane.model;
    if (!model) return usage("Policy requires --model");
    const label = known.find((l) => same(l.name, model));
    if (label && !isAuthored(label))
      refuse(`The model ${model} shares its name with another label`);
    if (!label) plan.create = { name: model, description: `${authored}${model}` };
    if (!has(model)) plan.add.push(model);
    plan.remove = (current?.labels ?? [])
      .filter((l) => isAuthored(l) && !same(l.name, model))
      .map((l) => l.name);
  }
  const milestone = given.milestone ?? (milestoneFromIssue ? issue?.milestone : undefined);
  if (milestone === undefined) return;
  const open = (await host.openMilestones()).find((title) => same(title, milestone));
  if (open === undefined) {
    if (given.milestone !== undefined) refuse(`No open milestone is named ${milestone}`);
    plan.notes.push(`Milestone ${milestone} of the issue is no longer open`);
  } else if (open !== current?.milestone) plan.milestone = open;
}
// Everything a publication will write, decided and checked before anything is written.
export async function planPublication(
  ctx: Context,
  lane: Lane,
  revision: { base: string; head: string },
  given: PublishOptions,
): Promise<PublishPlan> {
  const plan: PublishPlan = { add: [], remove: [], projects: [], notes: [] };
  const rules = ctx.config.pullRequest;
  const sectioned = [given.summary, given.test, given.link].some((x) => x !== undefined);
  if (sectioned && !rules?.sections.length)
    usage("--summary, --test and --link need [[pullRequest.sections]] in policy");
  if (sectioned && given.body !== undefined)
    usage("Give either --body or its sections");
  for (const from of ["summary", "test"] as const)
    if (given[from] !== undefined && !rules!.sections.some((s) => s.from === from))
      usage(`Policy has no section for --${from}`);
  const filed =
    !!given.labels?.length ||
    !!given.projects?.length ||
    given.milestone !== undefined;
  if (!ctx.host) {
    if (filed) usage("Labels, milestones and projects need a hosted provider");
    return plan;
  }
  if (!rules && !filed)
    return { ...plan, title: given.title, body: given.body };
  const number =
    lane.publication?.number ?? (await ctx.host.findPull(lane.branch))?.number;
  const current = number === undefined ? undefined : await ctx.host.pullText(number);
  if (rules) Object.assign(plan, await planText(ctx, lane, revision, given, current));
  else Object.assign(plan, { title: given.title, body: given.body });
  await planLabels(ctx, lane, given, current, plan);
  plan.projects = await planProjects(ctx, given.projects ?? [], number);
  return plan;
}
// Finds each named project before anything is written, and leaves out those it is on already.
async function planProjects(
  ctx: Context,
  names: readonly string[],
  number?: number,
): Promise<Project[]> {
  if (!names.length) return [];
  const board = ctx.board();
  const available = await board.projects();
  const chosen = names.map((name) => {
    const found = available.filter((p) => same(p.title, name));
    if (found.length === 1) return found[0]!;
    throw new LanesError(
      "USAGE",
      found.length
        ? `Several projects are named ${name}`
        : `The operator's account sees no open project ${name}`,
    );
  });
  const on = new Set(
    number === undefined ? [] : (await board.projectsOf(number)).map((p) => p.id),
  );
  return [...new Map(chosen.map((p) => [p.id, p])).values()].filter((p) => !on.has(p.id));
}
export async function applyProjects(ctx: Context, n: number, plan: PublishPlan) {
  for (const project of plan.projects)
    try {
      await ctx.board().add(n, project);
    } catch (error) {
      if (!(error instanceof LanesError) || error.code === "CANCELLED") throw error;
      throw new LanesError(
        "PROJECTS_INCOMPLETE",
        `Published, but not on the project ${project.title}: ${error.message}. Publish again with the same --project options to finish`,
        { cause: error.code },
      );
    }
}
export async function applyLabels(ctx: Context, n: number, plan: PublishPlan) {
  if (!plan.add.length && !plan.remove.length && plan.milestone === undefined) return;
  try {
    if (plan.create) await ctx.host!.createLabel(plan.create);
    await ctx.host!.classify(n, plan);
  } catch (error) {
    if (!(error instanceof LanesError) || error.code === "CANCELLED") throw error;
    throw new LanesError(
      "LABELS_INCOMPLETE",
      `Published, but its labels or milestone are not complete: ${error.message}. Publish again to finish them`,
      { cause: error.code },
    );
  }
}
