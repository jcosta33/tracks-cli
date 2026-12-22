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
  // Which protection of the base counts. Reading classic protection needs administration access.
  protectedBy: "any" | "rulesets";
  // Who the commits of every track are made as.
  commit?: { name: string; email: string };
  tracker?: TrackerConfig;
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
  "protectedBy",
  "commit",
  "tracker",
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
  return {
    base,
    provider,
    repository,
    remote,
    naming: parseNaming(data.naming ?? {}, prefix),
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
    protectedBy,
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
