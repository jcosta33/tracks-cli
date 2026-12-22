import { realpathSync, existsSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";
import { Git } from "../platform/git";
import { Config, actorFor } from "../platform/config";
import { Lane, Pending, State, Target } from "../platform/state";
import { LanesError, Options } from "../runtime";
export type Context = {
  git: Git;
  config: Config;
  policyDigest: string;
  options: Options;
  state: State;
  save: () => void;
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
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(lane.id) ||
    lane.branch !== ctx.config.branchPrefix + lane.id ||
    resolve(lane.path) !== resolve(ctx.config.worktreeRoot, lane.id)
  )
    fail("Managed checkout identity does not match configuration");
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
  if (ctx.config.provider === "github" && ctx.config.remote) {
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
    if (!p.merged || !(await ctx.git.isAncestor(p.merged.head, sha)))
      fail("Completed parent head is not integrated into base");
  }
  return { ref, sha };
}
export async function assertCurrent(
  ctx: Context,
  lane: Lane,
): Promise<{
  head: string;
  target: Target;
}> {
  const head = await assertCheckout(ctx, lane, true);
  const target = await currentTarget(ctx, lane);
  if (
    target.ref !== lane.target.ref ||
    target.sha !== lane.target.sha ||
    !(await ctx.git.isAncestor(target.sha, head))
  )
    fail("Track target is stale or not integrated; sync first");
  return { head, target };
}
export function begin(ctx: Context, pending: Pending): void {
  if (ctx.state.pending) fail("An operation requires recovery");
  ctx.state.pending = pending;
  ctx.save();
}
export function complete(ctx: Context): void {
  delete ctx.state.pending;
  ctx.save();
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
  if (ctx.config.provider === "github") {
    if (
      isAbsolute(fetchUrls[0]!) &&
      isAbsolute(pushUrls[0]!) &&
      realpathSync(fetchUrls[0]!) !== realpathSync(pushUrls[0]!)
    )
      return fail("Fetch and push remotes differ");
    for (const value of [fetchUrls[0]!, pushUrls[0]!]) {
      let identity: string | undefined;
      const scp = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/.exec(value);
      if (scp) identity = scp[1];
      else {
        try {
          const u = new URL(value);
          if (
            ((u.protocol === "https:" && !u.username && !u.password) ||
              (u.protocol === "ssh:" && u.username === "git" && !u.password)) &&
            u.hostname === "github.com" &&
            !u.port &&
            !u.search &&
            !u.hash
          )
            identity = u.pathname.replace(/^\//, "").replace(/\.git$/, "");
        } catch {}
      }
      let simulated = false;
      try {
        const u = new URL(process.env.LANES_GITHUB_API_URL ?? "");
        simulated =
          u.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) &&
          !u.username &&
          !u.password &&
          u.pathname === "/" &&
          !u.search &&
          !u.hash;
      } catch {}
      if (simulated) {
        if (!isAbsolute(value))
          return fail("Simulation requires an absolute local bare remote");
        const bare = await ctx.git.run([
          "--git-dir",
          value,
          "rev-parse",
          "--is-bare-repository",
        ]);
        if (bare.code !== 0 || bare.out.toString().trim() !== "true")
          return fail("Simulation requires a local bare remote");
      } else if (
        !(
          identity &&
          identity.toLowerCase() === ctx.config.repository?.toLowerCase()
        )
      )
        return fail("Remote does not match configured GitHub repository");
    }
  }
  void forPush;
  return remote;
}
