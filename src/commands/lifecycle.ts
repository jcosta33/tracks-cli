import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { actorFor } from "../platform/config";
import {
  Context,
  activeDescendants,
  assertCheckout,
  assertOwner,
  assertRemote,
  begin,
  complete,
  currentTarget,
  laneFor,
} from "./context";
import { LanesError } from "../runtime";
import { Lane, Pending } from "../platform/state";
const fail = (s: string): never => {
  throw new LanesError("lane_state", s);
};
const active = (l: Lane): void => {
  if (l.phase !== "active") fail("Track is not active");
};
function destination(path: string): string {
  const absolute = resolve(path);
  let p = absolute;
  while (!existsSync(p)) {
    const next = dirname(p);
    if (next === p) fail("Cannot resolve worktree destination");
    p = next;
  }
  if (realpathSync(p) !== p)
    fail("Worktree destination has a symlink ancestor");
  return absolute;
}
async function fetchBase(ctx: Context, lane: Lane): Promise<void> {
  if (
    ctx.config.provider !== "github" ||
    (lane.parent && laneFor(ctx, lane.parent).phase === "active")
  )
    return;
  const remote = await assertRemote(ctx, false);
  if (ctx.options.dryRun) return;
  await ctx.git.exec([
    "fetch",
    "--no-tags",
    remote,
    `+refs/heads/${ctx.config.base}:refs/remotes/${remote}/${ctx.config.base}`,
  ]);
}
export async function status(ctx: Context) {
  const lanes = [];
  for (const lane of Object.values(ctx.state.lanes)) {
    let head: string | undefined,
      clean: boolean | undefined,
      target: unknown,
      error: string | undefined;
    try {
      if (lane.phase !== "cleaned") {
        head = await assertCheckout(ctx, lane);
        clean = await ctx.git.clean(lane.path);
      }
      target = await currentTarget(ctx, lane);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    lanes.push({
      ...lane,
      head,
      clean,
      currentTarget: target,
      drift:
        !!target &&
        ((
          target as {
            ref: string;
            sha: string;
          }
        ).ref !== lane.target.ref ||
          (
            target as {
              ref: string;
              sha: string;
            }
          ).sha !== lane.target.sha),
      activeDescendants: activeDescendants(ctx, lane.id).map((x) => x.id),
      error,
    });
  }
  return { lanes, pending: ctx.state.pending };
}
export async function open(ctx: Context, id: string, parent?: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))
    fail("Track ID must be a lowercase slug");
  if (Object.hasOwn(ctx.state.lanes, id)) fail("Track ID is already reserved");
  if (ctx.state.pending) fail("An operation requires recovery");
  const owner = await actorFor(ctx.git, ctx.options.actor);
  if (ctx.config.owners.length && !ctx.config.owners.includes(owner))
    fail("Actor is not an authorized owner");
  if (
    Object.values(ctx.state.lanes).filter((x) => x.phase === "active").length >=
    ctx.config.maxActive
  )
    fail("Active track limit reached");
  if (parent) {
    if (!ctx.config.allowStacking) fail("Stacking is disabled");
    const p = laneFor(ctx, parent);
    active(p);
    await assertCheckout(ctx, p, true);
  }
  const branch = ctx.config.branchPrefix + id;
  if ((await ctx.git.run(["check-ref-format", "--branch", branch])).code !== 0)
    fail("Invalid branch name");
  const path = destination(resolve(ctx.git.root, ctx.config.worktreeRoot, id));
  const branchCheck = await ctx.git.run([
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (branchCheck.code !== 0 && branchCheck.code !== 1)
    fail("Cannot inspect branch");
  if (
    existsSync(path) ||
    branchCheck.code === 0 ||
    (await ctx.git.worktrees()).some(
      (w) => resolve(w.path) === path || w.branch === `refs/heads/${branch}`,
    )
  )
    fail("Branch or worktree destination already exists");
  const lane: Lane = {
    id,
    branch,
    path,
    owner,
    ...(parent ? { parent } : {}),
    target: { ref: "", sha: "" },
    phase: "active",
    reviews: [],
  };
  lane.target = await currentTarget(ctx, lane);
  const plan = { action: "open", id, branch, path, owner, target: lane.target };
  if (ctx.options.dryRun) return { ...plan, dryRun: true };
  ctx.state.lanes[id] = lane;
  begin(ctx, { kind: "open", laneId: id, target: lane.target });
  await ctx.git.exec(["worktree", "add", "-b", branch, path, lane.target.sha]);
  if ((await assertCheckout(ctx, lane, true)) !== lane.target.sha)
    fail("Created checkout has unexpected head");
  complete(ctx);
  return plan;
}
export async function claim(ctx: Context, id: string) {
  if (Object.hasOwn(ctx.state.lanes, id)) {
    const lane = laneFor(ctx, id);
    active(lane);
    await assertOwner(ctx, lane);
    await assertCheckout(ctx, lane);
    return {
      action: "claim",
      id,
      owner: lane.owner,
      ...(ctx.options.dryRun ? { dryRun: true } : {}),
    };
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))
    fail("Track ID must be a lowercase slug");
  if (ctx.state.pending) fail("An operation requires recovery");
  const owner = await actorFor(ctx.git, ctx.options.actor);
  if (ctx.config.owners.length && !ctx.config.owners.includes(owner))
    fail("Actor is not an authorized owner");
  if (
    Object.values(ctx.state.lanes).filter((l) => l.phase === "active").length >=
    ctx.config.maxActive
  )
    fail("Active track limit reached");
  const branch = ctx.config.branchPrefix + id;
  if ((await ctx.git.run(["check-ref-format", "--branch", branch])).code !== 0)
    fail("Invalid branch name");
  const path = destination(resolve(ctx.config.worktreeRoot, id));
  if (path === resolve(ctx.git.root)) fail("Cannot claim primary checkout");
  if (
    Object.values(ctx.state.lanes).some(
      (l) => l.branch === branch || resolve(l.path) === path,
    )
  )
    fail("Branch or path belongs to another track");
  const trees = await ctx.git.worktrees();
  const matching = trees.filter(
    (w) => resolve(w.path) === path || w.branch === `refs/heads/${branch}`,
  );
  if (
    matching.length !== 1 ||
    resolve(matching[0]!.path) !== path ||
    matching[0]!.branch !== `refs/heads/${branch}` ||
    matching[0]!.prunable
  )
    fail("No eligible isolated worktree at the configured path");
  const lane: Lane = {
    id,
    branch,
    path,
    owner,
    target: { ref: "", sha: "" },
    phase: "active",
    reviews: [],
  };
  const head = await assertCheckout(ctx, lane, true);
  lane.target = await currentTarget(ctx, lane);
  if (!(await ctx.git.isAncestor(lane.target.sha, head)))
    fail("Worktree does not contain the current base");
  const result = {
    action: "claim",
    id,
    owner,
    path,
    branch,
    target: lane.target,
    head,
  };
  if (ctx.options.dryRun) return { ...result, dryRun: true };
  ctx.state.lanes[id] = lane;
  ctx.save();
  return result;
}
export async function sync(ctx: Context, id: string) {
  const lane = laneFor(ctx, id);
  active(lane);
  await assertOwner(ctx, lane);
  if (ctx.state.pending) fail("An operation requires recovery");
  const before = await assertCheckout(ctx, lane, true);
  await fetchBase(ctx, lane);
  const target = await currentTarget(ctx, lane);
  const result = { action: "sync", id, before, target };
  if (ctx.options.dryRun)
    return {
      ...result,
      dryRun: true,
      fetchPlanned:
        ctx.config.provider === "github" &&
        (!lane.parent || laneFor(ctx, lane.parent).phase !== "active"),
      targetSource: "cached",
    };
  begin(ctx, { kind: "sync", laneId: id, before, target });
  if (!(await ctx.git.isAncestor(target.sha, before))) {
    const merge = await ctx.git.run(
      ["merge", "--no-edit", target.sha],
      lane.path,
    );
    if (merge.code !== 0)
      fail(
        "Merge interrupted or conflicted; resolve or abort, then run recover",
      );
  }
  const head = await assertCheckout(ctx, lane, true);
  if (!(await ctx.git.isAncestor(target.sha, head)))
    fail("Merge did not integrate target");
  if (
    head !== before ||
    lane.target.ref !== target.ref ||
    lane.target.sha !== target.sha
  )
    lane.reviews = [];
  lane.target = target;
  complete(ctx);
  return { ...result, head };
}
export async function cleanup(ctx: Context, id: string) {
  const lane = laneFor(ctx, id);
  if (!ctx.config.cleanup) fail("Cleanup is disabled");
  if (lane.phase !== "merged" || !lane.merged)
    fail("Track has no recorded merge");
  await assertOwner(ctx, lane);
  if (ctx.state.pending) fail("An operation requires recovery");
  if (activeDescendants(ctx, id).length)
    fail("Active dependent tracks prevent cleanup");
  const head = await assertCheckout(ctx, lane, true);
  if (head !== lane.merged!.head) fail("Checkout differs from merged source");
  const result = { action: "cleanup", id, path: lane.path, head };
  if (ctx.options.dryRun) return { ...result, dryRun: true };
  begin(ctx, { kind: "cleanup", laneId: id, before: head });
  await ctx.git.exec(["worktree", "remove", lane.path]);
  if (
    (await ctx.git.worktrees()).some(
      (w) => resolve(w.path) === resolve(lane.path),
    ) ||
    existsSync(lane.path)
  )
    fail("Worktree removal incomplete");
  lane.phase = "cleaned";
  complete(ctx);
  return result;
}
export async function recoverLocal(ctx: Context, pending: Pending) {
  const lane = laneFor(ctx, pending.laneId);
  await assertOwner(ctx, lane);
  if (
    !ctx.state.pending ||
    ctx.state.pending.kind !== pending.kind ||
    ctx.state.pending.laneId !== pending.laneId
  )
    fail("Pending operation changed");
  const result = { action: "recover", kind: pending.kind, id: lane.id };
  if (pending.kind === "open") {
    const wt = (await ctx.git.worktrees()).find(
      (w) => resolve(w.path) === resolve(lane.path),
    );
    const ref = await ctx.git.run([
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${lane.branch}`,
    ]);
    if (wt) {
      const head = await assertCheckout(ctx, lane, true);
      if (
        head !== pending.target?.sha ||
        (await ctx.git.resolve(`refs/heads/${lane.branch}`)) !== head
      )
        fail("Open result differs from reservation");
    } else {
      if (ref.code !== 0 && ref.code !== 1)
        fail("Cannot inspect reserved branch");
      if (existsSync(lane.path)) fail("Partial open path exists");
      if (ref.code === 0) {
        if (
          (await ctx.git.resolve(`refs/heads/${lane.branch}`)) !==
            pending.target?.sha ||
          (await ctx.git.worktrees()).some(
            (w) => w.branch === `refs/heads/${lane.branch}`,
          )
        )
          fail("Reserved branch differs or is checked out");
        if (ctx.options.dryRun)
          return { ...result, dryRun: true, disposition: "attach" };
        await ctx.git.exec(["worktree", "add", lane.path, lane.branch]);
        if ((await assertCheckout(ctx, lane, true)) !== pending.target?.sha)
          fail("Attached checkout differs from reservation");
        complete(ctx);
        return { ...result, disposition: "completed" };
      }
      if (ctx.options.dryRun)
        return { ...result, dryRun: true, disposition: "abandoned" };
      lane.phase = "cleaned";
    }
    if (!ctx.options.dryRun) complete(ctx);
    return { ...result, disposition: wt ? "completed" : "abandoned" };
  }
  if (pending.kind === "sync") {
    if (!pending.before || !pending.target)
      return fail("Incomplete sync journal");
    const head = await assertCheckout(ctx, lane, true);
    if (
      head === pending.before &&
      !(await ctx.git.isAncestor(pending.target.sha, head))
    ) {
      if (!ctx.options.dryRun) complete(ctx);
      return { ...result, disposition: "aborted" };
    }
    if (
      !(await ctx.git.isAncestor(pending.before, head)) ||
      !(await ctx.git.isAncestor(pending.target.sha, head))
    )
      fail("Sync result differs from journal");
    if (!ctx.options.dryRun) {
      lane.target = pending.target;
      lane.reviews = [];
      complete(ctx);
    }
    return { ...result, disposition: "completed" };
  }
  if (pending.kind === "cleanup") {
    if (!pending.before || !lane.merged || pending.before !== lane.merged.head)
      fail("Incomplete cleanup journal");
    const wt = (await ctx.git.worktrees()).find(
      (w) => resolve(w.path) === resolve(lane.path),
    );
    if (wt) {
      if ((await assertCheckout(ctx, lane, true)) !== pending.before)
        fail("Cleanup checkout changed");
      if (!ctx.options.dryRun) complete(ctx);
      return { ...result, disposition: "untouched" };
    }
    if (existsSync(lane.path)) fail("Cleanup path still exists");
    const branch = await ctx.git.resolve(`refs/heads/${lane.branch}`);
    if (branch !== pending.before) fail("Cleanup branch changed");
    if (!ctx.options.dryRun) {
      lane.phase = "cleaned";
      complete(ctx);
    }
    return { ...result, disposition: "completed" };
  }
  return fail("Not a local lifecycle operation");
}
