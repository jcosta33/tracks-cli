import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { Git } from "./git";
import { LanesError } from "../runtime";
import { workStates, type TrackerConfig, type WorkState } from "../ports/tracker";
export type Config = {
  base: string;
  provider: "local" | "github";
  repository?: string;
  remote?: string;
  naming: Naming;
  worktreeRoot: string;
  owners: string[];
  maxActive: number;
  allowStacking: boolean;
  requiredChecks: string[];
  reviewers: string[];
  approvals: number;
  allowGitHubApprovals: boolean;
  requireResolvedThreads: boolean;
  requirePublication: boolean;
  // Whether a reviewed change stops being mergeable when its base moves.
  requireCurrentBase: boolean;
  strategy: "ff-only" | "merge" | "squash" | "rebase";
  cleanup: boolean;
  // Names of ignored files and folders that an unattended cleanup may delete.
  disposable: string[];
  // Which protection of the base counts. Reading classic protection needs administration access.
  protectedBy: "any" | "rulesets";
  // Who the commits of every track are made as.
  commit?: { name: string; email: string };
  tracker?: TrackerConfig;
  pullRequest?: PullRequestRules;
  checks: Check[];
  review: ReviewRules;
  delivery: DeliveryRules;
};
export type DeliveryRules = {
  // A merge needs a report of what was tried by hand on the revision that lands.
  requireReport: boolean;
  // Leave a comment on the pull request that says what was checked before it landed.
  receipt: boolean;
  // Use the pull request's title and body as the commit message.
  pullRequestMessage: boolean;
  // The only program whose required checks count.
  checksFrom?: string;
  // Refuse a push while checks of the previous commit still run, instead of only saying so.
  keepRunningChecks: boolean;
  // Close the issue that the pull request closes, whether or not the service does.
  closeIssue: boolean;
};
export type ReviewRules = {
  // Files at the merge base that a reviewer gets beside the patch.
  include: string[];
  // Beginnings of paths whose changes are pointed out, such as tests and CI.
  sensitive: string[];
  // After this many requests for changes, Tracks advises asking a person. It blocks nothing.
  roundLimit?: number;
  // An approval must say what was looked at.
  requireSummary: boolean;
  // A request for changes must point at changed lines.
  requireFindings: boolean;
  // An approval must wait for the required checks and resolved threads.
  approveAfterChecks: boolean;
};
export const sources = ["summary", "test", "issue"] as const;
export type PullRequestRules = {
  // A pattern every title must match.
  title?: string;
  maxBodyBytes?: number;
  // The body, top to bottom, and where each part comes from.
  sections: { heading: string; from: (typeof sources)[number]; empty: string }[];
  labels: {
    fromIssue: boolean;
    // Beginnings of issue labels that are not carried over.
    exclude: string[];
    // The label for each type of track that has no issue to take labels from.
    types: Record<string, string>;
    model: boolean;
  };
  milestoneFromIssue: boolean;
};
export type Check = {
  name: string;
  command: string[];
  // Runs before each publish and stops it on failure.
  publish: boolean;
  // Must have passed on the merged revision.
  required: boolean;
  // Beginnings of the paths it covers; empty covers everything.
  paths: string[];
  timeoutSeconds: number;
};
const keys = new Set([
  "version",
  "base",
  "provider",
  "repository",
  "remote",
  "branchPrefix",
  "naming",
  "worktreeRoot",
  "owners",
  "maxActive",
  "allowStacking",
  "requiredChecks",
  "reviewers",
  "approvals",
  "allowGitHubApprovals",
  "requireResolvedThreads",
  "requirePublication",
  "requireCurrentBase",
  "strategy",
  "cleanup",
  "disposable",
  "protectedBy",
  "commit",
  "tracker",
  "pullRequest",
  "checks",
  "review",
  "delivery",
]);
export const repositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const githubLogin = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
function bad(message: string): never {
  throw new LanesError("INVALID_CONFIG", message);
}
function branch(s: string): boolean {
  return (
    !!s &&
    !s.startsWith("-") &&
    !s.startsWith("/") &&
    !s.endsWith("/") &&
    !s.endsWith(".") &&
    !s.includes("..") &&
    !s.includes("@{") &&
    !/[\x00-\x20\x7f~^:?*\\\[]/.test(s) &&
    !s.split("/").some((p) => !p || p.startsWith(".") || p.endsWith(".lock"))
  );
}
export function table(
  value: unknown,
  name: string,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return bad(`Invalid ${name}`);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) bad(`Unknown configuration key: ${name}.${key}`);
  return value as Record<string, unknown>;
}
function parseCommit(raw: unknown): { name: string; email: string } {
  const data = table(raw, "commit", ["name", "email"]);
  for (const key of ["name", "email"] as const)
    if (
      typeof data[key] !== "string" ||
      !/^[^\s<>\x00-\x1f\x7f][^<>\x00-\x1f\x7f]*$/.test(data[key])
    )
      bad(`Invalid commit ${key}`);
  return data as { name: string; email: string };
}
export type Naming = {
  // Templates over {id}, {type} and {issue}.
  branch: string;
  directory: string;
  // Allowed types; empty allows any.
  types: string[];
  required: ("type" | "issue" | "model")[];
};
function parseNaming(raw: unknown, prefix?: string): Naming {
  const data = table(raw, "naming", ["branch", "directory", "types", "required"]);
  const template = (key: "branch" | "directory", def: string) => {
    const v = data[key] ?? def;
    if (
      typeof v !== "string" ||
      v.split("{id}").length !== 2 ||
      // A brace that is left over is a misspelled placeholder.
      /[{}]/.test(v.replace(/\{(id|type|issue)\}/g, "")) ||
      !branch(v.replace(/\{(id|type|issue)\}/g, "x")) ||
      (key === "directory" && v.includes("/"))
    )
      return bad(`Invalid naming ${key}`);
    return v;
  };
  if (prefix !== undefined && data.branch !== undefined)
    bad("Use either branchPrefix or naming branch");
  const words = (key: "types" | "required") => {
    const v = data[key] ?? [];
    if (
      !Array.isArray(v) ||
      v.some((x) => typeof x !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(x)) ||
      new Set(v).size !== v.length
    )
      return bad(`Invalid naming ${key}`);
    return v as string[];
  };
  const names = {
    branch: template("branch", `${prefix ?? "lanes/"}{id}`),
    directory: template("directory", "{id}"),
  };
  const required = new Set(words("required"));
  if ([...required].some((key) => !["type", "issue", "model"].includes(key)))
    bad("Invalid naming required");
  if (Object.values(names).some((name) => name.includes("{type}")))
    required.add("type");
  return { ...names, types: words("types"), required: [...required] as Naming["required"] };
}
function parseTracker(raw: unknown, repository?: string): TrackerConfig {
  const data = table(raw, "tracker", [
    "provider",
    "repository",
    "claimants",
    "claimText",
    "releaseText",
    "statuses",
  ]);
  const line = (source: Record<string, unknown>, key: string, def?: string) => {
    const v = source[key] ?? def;
    if (typeof v !== "string" || !v || v !== v.trim() || /[\x00-\x1f\x7f]/.test(v))
      return bad(`Invalid tracker ${key}`);
    return v;
  };
  if (data.provider !== "github") bad("Invalid tracker provider");
  const name = line(data, "repository", repository);
  if (
    !repositoryName.test(name) ||
    name.split("/").some((part) => part === "." || part === "..")
  )
    bad("Invalid tracker repository");
  const claimants = data.claimants ?? [];
  // App accounts end in [bot].
  if (
    !Array.isArray(claimants) ||
    claimants.some(
      (c) => typeof c !== "string" || !githubLogin.test(c.replace(/\[bot\]$/, "")),
    )
  )
    return bad("Invalid tracker claimants");
  const template = (key: string, def: string) => {
    const v = line(data, key, def);
    if (v.split("{token}").length !== 2) bad(`Tracker ${key} needs one {token}`);
    return v;
  };
  const claimText = template("claimText", "Claimed with Tracks ({token}).");
  const releaseText = template("releaseText", "Released with Tracks ({token}).");
  const names = table(data.statuses ?? {}, "tracker.statuses", workStates);
  const statuses: Record<WorkState, string> = {
    backlog: line(names, "backlog", "Backlog"),
    ready: line(names, "ready", "Todo"),
    active: line(names, "active", "In progress"),
    review: line(names, "review", "In review"),
  };
  if (new Set(Object.values(statuses)).size !== workStates.length)
    bad("Tracker statuses must differ");
  return {
    provider: "github",
    repository: name,
    claimants: claimants as string[],
    claimText,
    releaseText,
    statuses,
  };
}
const oneLine = (v: unknown): v is string =>
  typeof v === "string" && !!v && v === v.trim() && !/[\x00-\x1f\x7f]/.test(v);
const flag = (v: unknown, name: string): boolean =>
  v === undefined ? false : typeof v === "boolean" ? v : bad(`Invalid ${name}`);
const lines = (v: unknown, name: string): string[] =>
  v === undefined
    ? []
    : Array.isArray(v) && v.every(oneLine) && new Set(v).size === v.length
      ? v
      : bad(`Invalid ${name}`);
const positive = (v: unknown, name: string): number =>
  Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : bad(`Invalid ${name}`);
function parsePullRequest(raw: unknown): PullRequestRules {
  const data = table(raw, "pullRequest", [
    "title",
    "maxBodyBytes",
    "sections",
    "labels",
    "milestoneFromIssue",
  ]);
  if (data.title !== undefined)
    try {
      if (!oneLine(data.title)) throw 0;
      new RegExp(data.title, "u");
    } catch {
      bad("Invalid pullRequest title");
    }
  if (data.sections !== undefined && !Array.isArray(data.sections))
    bad("Invalid pullRequest sections");
  const sections = ((data.sections ?? []) as unknown[]).map((entry) => {
    const section = table(entry, "pullRequest.sections", ["heading", "from", "empty"]);
    const { heading, empty = "None." } = section;
    const from = sources.find((source) => source === section.from);
    if (!oneLine(heading) || !oneLine(empty) || !from)
      return bad("Invalid pullRequest section");
    if (section.empty !== undefined && from !== "issue")
      bad("Only the issue section can be empty");
    return { heading, from, empty };
  });
  for (const key of ["heading", "from"] as const)
    if (new Set(sections.map((s) => s[key])).size !== sections.length)
      bad(`A pullRequest section repeats its ${key}`);
  const labels = table(data.labels ?? {}, "pullRequest.labels", [
    "fromIssue",
    "exclude",
    "types",
    "model",
  ]);
  const types = labels.types ?? {};
  if (
    typeof types !== "object" ||
    !types ||
    Array.isArray(types) ||
    !Object.values(types).every(oneLine)
  )
    return bad("Invalid pullRequest.labels types");
  return {
    ...(data.title === undefined ? {} : { title: data.title as string }),
    ...(data.maxBodyBytes === undefined
      ? {}
      : { maxBodyBytes: positive(data.maxBodyBytes, "pullRequest maxBodyBytes") }),
    sections,
    labels: {
      fromIssue: flag(labels.fromIssue, "pullRequest.labels fromIssue"),
      exclude: lines(labels.exclude, "pullRequest.labels exclude"),
      types: types as Record<string, string>,
      model: flag(labels.model, "pullRequest.labels model"),
    },
    milestoneFromIssue: flag(data.milestoneFromIssue, "pullRequest milestoneFromIssue"),
  };
}
function parseReview(raw: unknown): ReviewRules {
  const data = table(raw, "review", [
    "include",
    "sensitive",
    "roundLimit",
    "requireSummary",
    "requireFindings",
    "approveAfterChecks",
  ]);
  const include = lines(data.include, "review include");
  if (include.some((path) => /^\/|\\|:|(^|\/)\.{0,2}(\/|$)/.test(path)))
    bad("Invalid review include");
  return {
    include,
    sensitive: lines(data.sensitive, "review sensitive"),
    ...(data.roundLimit === undefined
      ? {}
      : { roundLimit: positive(data.roundLimit, "review roundLimit") }),
    requireSummary: flag(data.requireSummary, "review requireSummary"),
    requireFindings: flag(data.requireFindings, "review requireFindings"),
    approveAfterChecks: flag(data.approveAfterChecks, "review approveAfterChecks"),
  };
}
function parseDelivery(raw: unknown): DeliveryRules {
  const data = table(raw, "delivery", [
    "requireReport",
    "receipt",
    "pullRequestMessage",
    "checksFrom",
    "keepRunningChecks",
    "closeIssue",
  ]);
  if (data.checksFrom !== undefined && !oneLine(data.checksFrom))
    bad("Invalid delivery checksFrom");
  return {
    requireReport: flag(data.requireReport, "delivery requireReport"),
    receipt: flag(data.receipt, "delivery receipt"),
    pullRequestMessage: flag(data.pullRequestMessage, "delivery pullRequestMessage"),
    ...(data.checksFrom === undefined ? {} : { checksFrom: data.checksFrom as string }),
    keepRunningChecks: flag(data.keepRunningChecks, "delivery keepRunningChecks"),
    closeIssue: flag(data.closeIssue, "delivery closeIssue"),
  };
}
function parseChecks(raw: unknown): Check[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return bad("Invalid checks");
  const checks = raw.map((entry): Check => {
    const data = table(entry, "checks", [
      "name",
      "command",
      "publish",
      "required",
      "paths",
      "timeoutSeconds",
    ]);
    // The name is also a file name.
    if (typeof data.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(data.name))
      return bad("Invalid check name");
    if (
      !Array.isArray(data.command) ||
      !data.command.length ||
      !data.command.every((part) => typeof part === "string" && !part.includes("\0")) ||
      !data.command[0]
    )
      return bad(`Invalid command of check ${data.name}`);
    return {
      name: data.name,
      command: data.command as string[],
      publish: flag(data.publish, "checks publish"),
      required: flag(data.required, "checks required"),
      paths: lines(data.paths, "checks paths"),
      timeoutSeconds: positive(data.timeoutSeconds ?? 600, "checks timeoutSeconds"),
    };
  });
  if (new Set(checks.map((c) => c.name)).size !== checks.length)
    bad("Two checks have the same name");
  return checks;
}
export function parseConfig(text: string, root: string): Config {
  let data: Record<string, unknown>;
  try {
    data = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch {
    return bad("Invalid TOML");
  }
  if (Object.keys(data).some((k) => !keys.has(k)))
    bad("Unknown configuration key");
  if (data.version !== 1) bad("Unsupported configuration version");
  const string = (k: string, def?: string): string => {
    const v = data[k] ?? def;
    if (
      typeof v !== "string" ||
      !v.trim() ||
      v !== v.trim() ||
      /[\x00-\x1f\x7f]/.test(v)
    )
      return bad(`Invalid ${k}`);
    return v;
  };
  const bool = (k: string, def: boolean): boolean => {
    const v = data[k] ?? def;
    if (typeof v !== "boolean") return bad(`Invalid ${k}`);
    return v;
  };
  const num = (k: string, def: number, min: number): number => {
    const v = data[k] ?? def;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min)
      return bad(`Invalid ${k}`);
    return v;
  };
  const list = (k: string, spaces = false): string[] => {
    const v = data[k] ?? [];
    if (
      !Array.isArray(v) ||
      v.some(
        (x) =>
          typeof x !== "string" ||
          !x ||
          x !== x.trim() ||
          /[\x00-\x1f\x7f]/.test(x) ||
          (!spaces && /\s/.test(x)),
      ) ||
      new Set(v).size !== v.length
    )
      return bad(`Invalid ${k}`);
    return v as string[];
  };
  const base = string("base");
  if (!branch(base)) bad("Invalid base branch");
  const provider = string("provider", "local");
  if (provider !== "local" && provider !== "github")
    return bad("Invalid provider");
  const prefix =
    data.branchPrefix === undefined ? undefined : string("branchPrefix");
  if (
    prefix !== undefined &&
    (!prefix.endsWith("/") || /[{}]/.test(prefix) || !branch(prefix + "test"))
  )
    bad("Invalid branchPrefix");
  const repository =
    data.repository === undefined ? undefined : string("repository");
  if (
    provider === "github" &&
    (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
  )
    bad("Invalid GitHub repository");
  if (repository && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    bad("Invalid repository");
  const remote =
    data.remote === undefined
      ? provider === "github"
        ? "origin"
        : undefined
      : string("remote");
  if (remote && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote))
    bad("Invalid remote");
  const strategy = string(
    "strategy",
    provider === "local" ? "ff-only" : "merge",
  );
  if (
    !["ff-only", "merge", "squash", "rebase"].includes(strategy) ||
    (provider === "local" && strategy !== "ff-only")
  )
    return bad("Invalid strategy for provider");
  const allowGitHubApprovals = bool("allowGitHubApprovals", false);
  const requireResolvedThreads = bool("requireResolvedThreads", false);
  if (provider !== "github" && (allowGitHubApprovals || requireResolvedThreads))
    bad("GitHub review options require the github provider");
  const requireCurrentBase = bool("requireCurrentBase", true);
  // Without a fixed base, a rebased result cannot be matched to the reviewed commits.
  if (!requireCurrentBase && !["merge", "squash"].includes(strategy))
    bad("requireCurrentBase can be off only with the merge or squash strategy");
  const protectedBy = string("protectedBy", "any");
  if (protectedBy !== "any" && protectedBy !== "rulesets")
    return bad("Invalid protectedBy");
  const reviewers = list("reviewers");
  if (
    reviewers.some((x) =>
      provider === "github"
        ? !githubLogin.test(x.replace(/\[bot\]$/, ""))
        : x !== x.toLowerCase(),
    )
  )
    bad("Invalid reviewers");
  const naming = parseNaming(data.naming ?? {}, prefix);
  const pullRequest =
    data.pullRequest === undefined ? undefined : parsePullRequest(data.pullRequest);
  if (pullRequest && provider === "local")
    bad("pullRequest needs a provider that has pull requests");
  if (
    (pullRequest?.labels.fromIssue || pullRequest?.milestoneFromIssue) &&
    data.tracker === undefined
  )
    bad("Taking labels or a milestone from the issue needs a [tracker]");
  const disposable = list("disposable");
  if (!disposable.every((name) => /^[\w.@-]+$/.test(name) && !/^\.+$/.test(name)))
    bad("disposable takes names of files or folders, without paths or patterns");
  const delivery = parseDelivery(data.delivery ?? {});
  if (provider === "local" && Object.values(delivery).some(Boolean))
    bad("delivery needs a provider that has pull requests");
  if (delivery.closeIssue && data.tracker === undefined)
    bad("closeIssue needs a [tracker]");
  if (delivery.requireReport && !delivery.receipt)
    bad("requireReport needs receipt, which is where the report goes");
  if (delivery.checksFrom && !(Array.isArray(data.requiredChecks) && data.requiredChecks.length))
    bad("checksFrom applies to requiredChecks, which is empty");
  if (delivery.pullRequestMessage && strategy === "rebase")
    bad("A rebase keeps the commit messages, so pullRequestMessage does not apply");
  const review = parseReview(data.review ?? {});
  if (provider === "local" && review.requireFindings)
    bad("requireFindings needs a provider with review threads");
  if (pullRequest?.labels.model && !naming.required.includes("model"))
    naming.required.push("model");
  return {
    base,
    provider,
    repository,
    remote,
    naming,
    worktreeRoot: resolve(
      root,
      string("worktreeRoot", `../${basename(root)}-lanes`),
    ),
    owners: list("owners"),
    maxActive: num("maxActive", 20, 1),
    allowStacking: bool("allowStacking", true),
    requiredChecks: list("requiredChecks", true),
    reviewers,
    allowGitHubApprovals,
    requireResolvedThreads,
    approvals: num("approvals", 1, 0),
    requirePublication: bool("requirePublication", provider === "github"),
    requireCurrentBase,
    strategy: strategy as Config["strategy"],
    cleanup: bool("cleanup", true),
    disposable,
    protectedBy,
    checks: parseChecks(data.checks),
    review,
    delivery,
    ...(pullRequest ? { pullRequest } : {}),
    ...(data.commit === undefined ? {} : { commit: parseCommit(data.commit) }),
    ...(data.tracker === undefined
      ? {}
      : { tracker: parseTracker(data.tracker, repository) }),
  };
}
export function configTemplate(base: string): string {
  return `version = 1\nbase = ${JSON.stringify(base)}\nprovider = "local"\n`;
}
type PolicyText = { content: Buffer; ref: string; branch: string };
export type Policy = { config: Config; policyDigest: string; policyRef: string; policyBranch: string };
// Reads lanes.toml from the given source, or else from the local branch lanes.policyRef names.
export async function loadConfig(
  git: Git,
  source?: () => Promise<PolicyText>,
): Promise<Policy> {
  const { content, ref, branch } = source ? await source() : await localPolicy(git);
  return {
    config: parseConfig(content.toString("utf8"), git.root),
    policyDigest: createHash("sha256").update(content).digest("hex"),
    policyRef: ref,
    policyBranch: branch,
  };
}
async function localPolicy(git: Git): Promise<PolicyText> {
  const result = await git.run([
    "config",
    "--local",
    "--get",
    "lanes.policyRef",
  ]);
  if (result.code === 1)
    throw new LanesError("NO_POLICY", "Set lanes.policyRef with tracks init");
  if (result.code !== 0)
    throw new LanesError("GIT_FAILED", "Cannot read policy ref");
  const ref = result.out.toString("utf8").trim();
  if (!ref.startsWith("refs/heads/") || !branch(ref.slice(11)))
    throw new LanesError("INVALID_POLICY", "Policy ref must be a branch");
  const sha = await git.resolve(ref);
  const tree = await git.exec(["ls-tree", sha, "--", "lanes.toml"]);
  if (!/^100644 blob [0-9a-f]+\tlanes\.toml$/.test(tree))
    throw new LanesError(
      "INVALID_POLICY",
      "Committed lanes.toml must be a regular file",
    );
  const r = await git.run(["show", `${sha}:lanes.toml`]);
  if (r.code)
    throw new LanesError("INVALID_POLICY", "Cannot read committed lanes.toml");
  return { content: r.out, ref, branch: ref.slice("refs/heads/".length) };
}
export async function actorFor(git: Git, override?: string): Promise<string> {
  const result =
    override === undefined && process.env.LANES_ACTOR === undefined
      ? await git.run(["config", "--get", "user.email"])
      : undefined;
  if (result && result.code !== 0 && result.code !== 1)
    throw new LanesError("GIT_FAILED", "Cannot read actor");
  const actor = (
    override ??
    process.env.LANES_ACTOR ??
    result?.out.toString("utf8") ??
    ""
  )
    .trim()
    .toLowerCase();
  if (!actor || /[\s\x00-\x1f\x7f]/.test(actor))
    throw new LanesError("NO_ACTOR", "Configure a valid actor");
  return actor;
}
