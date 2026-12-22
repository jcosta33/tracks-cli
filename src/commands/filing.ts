import { readFileSync } from "node:fs";
import type { Options } from "../runtime";
import { LanesError } from "../runtime";
import type { Issue, Tracker } from "../ports/tracker";

const usage = (message: string): never => {
  throw new LanesError("USAGE", message);
};
const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
function content(value: string | undefined, option: string): string {
  if (!value?.trim()) return usage(`${option} is required`);
  if (!value.startsWith("@")) return value;
  try {
    return readFileSync(value.slice(1), "utf8");
  } catch {
    return usage(`Cannot read the file ${option} names`);
  }
}
const same = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();
// The names as the service spells them, or a refusal. Some services make up a missing one.
export function known(wanted: readonly string[], existing: string[], what: string): string[] {
  return [
    ...new Set(
      wanted.map(
        (name) =>
          existing.find((e) => same(e, name)) ??
          usage(`There is no ${what} ${name}`),
      ),
    ),
  ];
}

export type FileOptions = {
  title?: string;
  body?: string;
  labels?: readonly string[];
  milestone?: string;
  to?: string;
};
export async function fileIssue(tracker: Tracker, input: FileOptions, options: Options) {
  const title = input.title?.trim() || usage("--title is required");
  if (/[\r\n]/.test(title)) usage("--title takes one line");
  const body = content(input.body, "--body");
  if (!body.trim()) usage("The body is empty");
  const { to } = input;
  if (to !== undefined && to !== "ready" && to !== "backlog")
    return usage("--to must be ready or backlog");
  const labels = input.labels?.length
    ? known(input.labels, await tracker.labels(), "label")
    : [];
  const milestone =
    input.milestone === undefined
      ? undefined
      : known([input.milestone], await tracker.openMilestones(), "open milestone")[0];
  const twin = (await tracker.openIssues()).find((i) => same(i.title, title));
  if (twin)
    throw new LanesError(
      "ALREADY_FILED",
      `Issue ${twin.id} is open and has this title: ${twin.url}`,
      twin,
    );
  const draft = { title, body, labels, ...(milestone ? { milestone } : {}) };
  if (options.dryRun) return { dryRun: true, action: "file", ...draft, to };
  let id: string;
  try {
    id = await tracker.create(draft);
  } catch (e) {
    throw new LanesError(
      "FILING_UNKNOWN",
      `The issue may or may not have been filed (${reasonOf(e)}). Run the same command again: it refuses when the issue is there`,
    );
  }
  try {
    let found = await tracker.read(id);
    if (to !== undefined && found.state !== to) {
      await tracker.setState(id, to, found.state);
      found = await tracker.read(id);
    }
    return { action: "file", issue: found };
  } catch (e) {
    throw new LanesError(
      "FILING_INCOMPLETE",
      `Issue ${id} is filed, but its status was not confirmed (${reasonOf(e)}); set it by hand`,
      { issue: id },
    );
  }
}

// Each edit names text that is there exactly once, so an issue that changed is not overwritten.
export async function editIssue(
  tracker: Tracker,
  id: string,
  edits: string | undefined,
  options: Options,
) {
  let list: unknown;
  try {
    list = JSON.parse(content(edits, "--edits"));
  } catch (e) {
    if (e instanceof LanesError) throw e;
  }
  if (
    !Array.isArray(list) ||
    !list.length ||
    !list.every(
      (x) =>
        x &&
        Object.keys(x).sort().join() === "from,to" &&
        typeof x.from === "string" &&
        x.from &&
        typeof x.to === "string",
    )
  )
    return usage('--edits must be a JSON list of {"from","to"}, or @FILE with one in it');
  const lines = (text: string) => text.replace(/\r\n/g, "\n");
  const before = await tracker.body(id);
  let body = lines(before);
  for (const [i, edit] of (list as { from: string; to: string }[]).entries()) {
    const [head, tail, ...more] = body.split(lines(edit.from));
    if (tail === undefined || more.length)
      throw new LanesError(
        "EDIT_BLOCKED",
        `The text of edit ${i + 1} is ${more.length ? "more than once" : "not"} in issue ${id}; nothing was changed`,
      );
    body = head + lines(edit.to) + tail;
  }
  if (!body.trim()) usage("The edits leave an empty body");
  if (options.dryRun) return { dryRun: true, action: "edit", id, body };
  await tracker.setBody(id, body, before);
  return { action: "edit", id, body };
}

// Ends an issue that nobody will finish. Finished work closes its issue when it lands.
export async function closeIssue(
  tracker: Tracker,
  id: string,
  input: { by?: string; reason?: string },
  claims: string,
  options: Options,
) {
  const reason = input.reason?.trim().replace(/\s*\n\s*/g, " ");
  if (!reason && input.by === undefined) usage("Say why with --reason, or name the issue that replaces it with --by");
  if (input.by === id) usage("An issue cannot replace itself");
  const found = await tracker.read(id);
  if (!found.open) return { action: "close", issue: found, changed: false };
  if (claims)
    throw new LanesError("CLAIM_BLOCKED", `Somebody works on issue ${id}: ${claims}`);
  let other: Issue | undefined;
  if (input.by !== undefined) other = await tracker.read(input.by);
  const comment = [other ? `Replaced by ${tracker.mention(other.id)}.` : "", reason ?? ""]
    .filter(Boolean)
    .join(" ");
  if (options.dryRun) return { dryRun: true, action: "close", issue: found, comment };
  // A repeat after an interruption finds the comment it left.
  const said = (await tracker.events(id)).some(
    (e) => e.kind === "comment" && e.eligible && e.body.trimEnd() === comment,
  );
  if (!said) await tracker.comment(id, comment);
  await tracker.close(id, "dropped");
  return { action: "close", issue: await tracker.read(id), changed: true };
}
