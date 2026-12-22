import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { Git } from "../platform/git";
import { Config, actorFor, type Policy } from "../platform/config";
import { Lane, Pending, State, Target } from "../platform/state";
import { LanesError, Options } from "../runtime";
import type { Board } from "../ports/board";
import type { Host } from "../ports/host";
import type { Tracker } from "../ports/tracker";
export type Context = {
  git: Git;
  config: Config;
  host?: Host;
  // The issue tracker, which refuses when policy has none.
  tracker: () => Tracker;
  board: () => Board;
  policyDigest: string;
  // The branch the policy comes from. No track may be on it.
  policyBranch: string;
  // Reads the trusted policy again.
  policy: () => Promise<Policy>;
  options: Options;
  state: State;
  // Writes the named track over the newest state. The check sees that state first, for rules
  // that depend on other tracks.
  save: (id: string, check?: (newest: State) => void) => void;
  // Runs alone among commands using the same shared resource.
  exclusive: <T>(
    resource: "base" | "fetch" | "config" | "worktrees",
    fn: () => Promise<T>,
  ) => Promise<T>;
};
const fail = (message: string): never => {
  throw new LanesError("lane_state", message);
};
export function laneFor(ctx: Context, id: string): Lane {
  if (!Object.hasOwn(ctx.state.lanes, id)) return fail(`Unknown track: ${id}`);
  return ctx.state.lanes[id]!;
}
export async function assertOwner(ctx: Context, lane: Lane): Promise<void> {
  const actor = await actorFor(ctx.git, ctx.options.actor);
  if (lane.owner !== actor) fail(`Track ${lane.id} belongs to ${lane.owner}`);
}
export async function assertCheckout(
  ctx: Context,
  lane: Lane,
  requireClean = false,
): Promise<string> {
  if (resolve(lane.path) === resolve(ctx.git.root))
    fail("The primary checkout cannot be a track");
  if (!existsSync(lane.path) || realpathSync(lane.path) !== resolve(lane.path))
    fail("Managed checkout path is missing or not canonical");
  const entries = await ctx.git.worktrees();
  const entry = entries.find((x) => resolve(x.path) === resolve(lane.path));
  if (!entry || entry.prunable || entry.branch !== `refs/heads/${lane.branch}`)
    fail("Managed checkout does not match registered branch");
  const head = await ctx.git.resolve("HEAD", lane.path);
  if (requireClean) {
    for (const marker of [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "REBASE_HEAD",
      "rebase-merge",
      "rebase-apply",
      "BISECT_LOG",
      "sequencer",
    ]) {
      const location = await ctx.git.exec(
        ["rev-parse", "--git-path", marker],
        lane.path,
      );
      if (existsSync(resolve(lane.path, location)))
        fail("Managed checkout has an operation in progress");
    }
    if (!(await ctx.git.clean(lane.path))) fail("Managed checkout is dirty");
  }
  return head;
}
export async function currentTarget(ctx: Context, lane: Lane): Promise<Target> {
  if (lane.parent) {
    const p = laneFor(ctx, lane.parent);
    if (p.phase === "active")
      return { ref: p.branch, sha: await assertCheckout(ctx, p) };
    if (p.phase !== "merged" && p.phase !== "cleaned")
      fail("Parent is not available");
  }
  const ref = ctx.config.base;
  let revision = `refs/heads/${ref}`;
  if (ctx.host && ctx.config.remote) {
    const remoteRef = `refs/remotes/${ctx.config.remote}/${ref}`;
    const remoteCheck = await ctx.git.run([
      "show-ref",
      "--verify",
      "--quiet",
      remoteRef,
    ]);
    if (remoteCheck.code !== 0 && remoteCheck.code !== 1)
      fail("Cannot inspect remote tracking ref");
    if (remoteCheck.code === 0) revision = remoteRef;
  }
  const sha = await ctx.git.resolve(revision);
  if (lane.parent) {
    const p = laneFor(ctx, lane.parent);
    if (!p.merged || !(await ctx.git.isAncestor(p.merged.result, sha)))
      fail("Completed parent is not integrated into base");
  }
  return { ref, sha };
}
export async function assertCurrent(
  ctx: Context,
  lane: Lane,
): Promise<{
  head: string;
  target: Target;
  // The newest known tip of the target, which differs only when the base may move.
  tip: string;
}> {
  const head = await assertCheckout(ctx, lane, true);
  const target = await currentTarget(ctx, lane);
  if (
    target.ref !== lane.target.ref ||
    (ctx.config.requireCurrentBase
      ? target.sha !== lane.target.sha
      : !(await ctx.git.isAncestor(lane.target.sha, target.sha))) ||
    !(await ctx.git.isAncestor(lane.target.sha, head))
  )
    fail("Track target is stale or not integrated; sync first");
  return { head, target: lane.target, tip: target.sha };
}
// Runs Git against the host's repository as the account this command acts as.
export async function remoteGit(
  ctx: Context,
  url: string,
  args: (url: string) => string[],
  cwd?: string,
): Promise<string> {
  const access = await ctx.host?.gitAccess();
  return access
    ? ctx.git.isolated(args(access.url), access.env)
    : ctx.git.exec(args(url), cwd);
}
export async function remoteTip(
  ctx: Context,
  url: string,
  branch: string,
  cwd: string,
): Promise<string | null> {
  const ref = `refs/heads/${branch.replace(/^refs\/heads\//, "")}`;
  const observed = await remoteGit(
    ctx,
    url,
    (from) => ["ls-remote", "--heads", "--", from, ref],
    cwd,
  );
  if (!observed) return null;
  const match = /^([a-f0-9]{40}(?:[a-f0-9]{24})?)\t(.+)$/.exec(observed);
  if (!match || match[2] !== ref)
    return fail("Remote branch result is ambiguous");
  return match[1]!;
}
export async function ensureCommit(ctx: Context, url: string, sha: string) {
  if ((await ctx.git.run(["cat-file", "-e", `${sha}^{commit}`])).code !== 0)
    await remoteGit(ctx, url, (from) => [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--",
      from,
      sha,
    ]);
}
// Whether a commit is here or could still be had from the host. A rewritten branch loses some.
export async function obtain(ctx: Context, sha: string): Promise<boolean> {
  const url = await ctx.git.exec(["remote", "get-url", ctx.config.remote!]);
  try {
    await ensureCommit(ctx, url, sha);
    return true;
  } catch (error) {
    if (error instanceof LanesError && error.code === "GIT_FAILED") return false;
    throw error;
  }
}
export function assertSettled(lane: Lane): void {
  if (lane.pending)
    throw new LanesError(
      "PENDING_OPERATION",
      `Recover the pending operation on ${lane.id} before making changes`,
      lane.pending,
    );
}
export function begin(
  ctx: Context,
  pending: Pending,
  check?: (newest: State) => void,
): void {
  const lane = laneFor(ctx, pending.laneId);
  assertSettled(lane);
  lane.pending = pending;
  ctx.save(lane.id, check);
}
export function complete(ctx: Context, lane: Lane): void {
  delete lane.pending;
  ctx.save(lane.id);
}
export function activeDescendants(ctx: Context, id: string): Lane[] {
  return Object.values(ctx.state.lanes).filter((l) => {
    if (l.phase !== "active") return false;
    const seen = new Set<string>();
    let parent = l.parent;
    while (parent) {
      if (parent === id) return true;
      if (seen.has(parent)) fail("Cyclic track dependency");
      seen.add(parent);
      parent = ctx.state.lanes[parent]?.parent;
    }
    return false;
  });
}
export async function assertRemote(
  ctx: Context,
  forPush: boolean,
): Promise<string> {
  const remote = ctx.config.remote;
  if (!remote || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote))
    return fail("Invalid remote");
  const fetchResult = await ctx.git.run(["remote", "get-url", "--all", remote]);
  const pushResult = await ctx.git.run([
    "remote",
    "get-url",
    "--push",
    "--all",
    remote,
  ]);
  const fetchUrls = fetchResult.out
      .toString()
      .trim()
      .split("\n")
      .filter(Boolean),
    pushUrls = pushResult.out.toString().trim().split("\n").filter(Boolean);
  if (
    fetchResult.code ||
    pushResult.code ||
    fetchUrls.length !== 1 ||
    pushUrls.length !== 1
  )
    return fail("Remote must have exactly one effective fetch and push URL");
  if (ctx.host)
    await ctx.host.assertRemote(ctx.git, fetchUrls[0]!, pushUrls[0]!);
  void forPush;
  return remote;
}
