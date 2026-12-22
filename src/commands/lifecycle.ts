import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { actorFor } from "../platform/config";
import {
  Context,
  activeDescendants,
  assertCheckout,
  assertOwner,
  assertRemote,
  assertSettled,
  begin,
  complete,
  currentTarget,
  ensureCommit,
  laneFor,
} from "./context";
import { Git } from "../platform/git";
import { LanesError } from "../runtime";
import { trackDetails, trackNames } from "./naming";
import {
  Lane,
  Pending,
  State,
  type TrackDetails,
} from "../platform/state";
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
// Checked early for a clear refusal, and again on the newest state while reserving.
function assertReservable(
  ctx: Context,
  state: State,
  wanted: Pick<Lane, "id" | "branch" | "path">,
): void {
  if ([ctx.config.base, ctx.policyBranch].includes(wanted.branch))
    fail("A track cannot use the base or the policy branch");
  if (Object.hasOwn(state.lanes, wanted.id))
    fail("Track ID is already reserved");
  const lanes = Object.values(state.lanes);
  if (lanes.filter((l) => l.phase === "active").length >= ctx.config.maxActive)
    fail("Active track limit reached");
  if (
    lanes.some(
      (l) =>
        l.branch === wanted.branch || resolve(l.path) === resolve(wanted.path),
    )
  )
    fail("Branch or path belongs to another track");
}
async function fetchBase(ctx: Context, lane: Lane): Promise<void> {
  if (
    !ctx.host ||
    (lane.parent && laneFor(ctx, lane.parent).phase === "active")
  )
    return;
  const remote = await assertRemote(ctx, false);
  if (ctx.options.dryRun) return;
  // Git refuses two fetches that update the same ref at once.
  const tracking = `refs/remotes/${remote}/${ctx.config.base}`;
  await ctx.exclusive("fetch", async () => {
    if (await ctx.host!.gitAccess()) {
      const tip = await ctx.host!.branchHead(ctx.config.base);
      await ensureCommit(ctx, remote, tip);
      await ctx.git.exec(["update-ref", tracking, tip]);
    } else
      await ctx.git.exec([
        "fetch",
        "--no-tags",
        remote,
        `+refs/heads/${ctx.config.base}:${tracking}`,
      ]);
  });
}
// A new track starts from the newest base. Without the network it still opens, and says so.
async function refreshBase(ctx: Context, lane: Lane): Promise<string | undefined> {
  const { root, commonDir, signal, withoutTokens } = ctx.git;
  const silent = AbortSignal.timeout(ctx.options.fetchLimitMs ?? 30000);
  const git = new Git(root, commonDir, signal ? AbortSignal.any([signal, silent]) : silent);
  git.withoutTokens = withoutTokens;
  try {
    await fetchBase({ ...ctx, git }, lane);
  } catch (error) {
    if (silent.aborted && !signal?.aborted)
      error = new LanesError("FETCH_TIMEOUT", "the remote did not answer in time");
    if (!(error instanceof LanesError) || error.code === "CANCELLED") throw error;
    return `The base could not be fetched, so this track starts from the last known one: ${error.message}`;
  }
}
export async function status(ctx: Context, options: { skipCleaned?: boolean } = {}) {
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
      if (lane.phase !== "cleaned" || !options.skipCleaned)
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
  return {
    lanes,
    pending: lanes.flatMap((lane) => (lane.pending ? [lane.pending] : [])),
  };
}
// Makes commits in this checkout, and only there, use the identity policy names. A person's
// signing key does not belong on them.
async function stampCommits(ctx: Context, lane: Lane): Promise<void> {
  const { commit } = ctx.config;
  if (!commit) return;
  // Git refuses two writes to the shared configuration at once.
  await ctx.exclusive("config", () =>
    ctx.git.exec(["config", "--local", "extensions.worktreeConfig", "true"]),
  );
  for (const [key, value] of [
    ["user.name", commit.name],
    ["user.email", commit.email],
    ["commit.gpgSign", "false"],
  ])
    await ctx.git.exec(["config", "--worktree", key!, value!], lane.path);
}
export type TrackOptions = TrackDetails & { parent?: string };
async function newTrack(
  ctx: Context,
  id: string,
  options: TrackOptions,
): Promise<Lane> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))
    fail("Track ID must be a lowercase slug");
  const owner = await actorFor(ctx.git, ctx.options.actor);
  if (ctx.config.owners.length && !ctx.config.owners.includes(owner))
    fail("Actor is not an authorized owner");
  const details = trackDetails(ctx.config, options);
  const { parent } = options;
  if (parent) {
    if (!ctx.config.allowStacking) fail("Stacking is disabled");
    const p = laneFor(ctx, parent);
    active(p);
    assertSettled(p);
    await assertCheckout(ctx, p, true);
  }
  const { branch, directory } = trackNames(ctx.config, id, details);
  return {
    id,
    branch,
    path: resolve(ctx.config.worktreeRoot, directory),
    owner,
    ...details,
    ...(parent ? { parent } : {}),
    target: { ref: "", sha: "" },
    phase: "active",
    reviews: [],
  };
}
// Git reads every worktree before it adds one, and stops at one that is still being made.
const changeWorktrees = (ctx: Context, args: string[]) =>
  ctx.exclusive("worktrees", () => ctx.git.exec(["worktree", ...args]));
export async function open(ctx: Context, id: string, options: TrackOptions = {}) {
  const lane = await newTrack(ctx, id, options);
  const { branch, owner } = lane;
  if ((await ctx.git.run(["check-ref-format", "--branch", branch])).code !== 0)
    fail("Invalid branch name");
  const path = (lane.path = destination(lane.path));
  assertReservable(ctx, ctx.state, lane);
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
  const note = await refreshBase(ctx, lane);
  lane.target = await currentTarget(ctx, lane);
  const plan = {
    action: "open",
    id,
    branch,
    path,
    owner,
    target: lane.target,
    ...(note ? { note } : {}),
  };
  if (ctx.options.dryRun) return { ...plan, dryRun: true };
  ctx.state.lanes[id] = lane;
  begin(ctx, { kind: "open", laneId: id, target: lane.target }, (newest) =>
    assertReservable(ctx, newest, lane),
  );
  await changeWorktrees(ctx, ["add", "-b", branch, path, lane.target.sha]);
  if ((await assertCheckout(ctx, lane, true)) !== lane.target.sha)
    fail("Created checkout has unexpected head");
  await stampCommits(ctx, lane);
  complete(ctx, lane);
  return plan;
}
// Takes over a checkout that already exists: the one policy would name, or the one at a path.
export async function claim(
  ctx: Context,
  id: string,
  options: TrackOptions & { path?: string } = {},
) {
  const given = options.path;
  if (Object.hasOwn(ctx.state.lanes, id)) {
    const lane = laneFor(ctx, id);
    active(lane);
    await assertOwner(ctx, lane);
    await assertCheckout(ctx, lane);
    if (
      [given, options.parent, options.type, options.issue, options.model].some(
        (x) => x !== undefined,
      )
    )
      fail("Track is already claimed; its details are fixed");
    return {
      action: "claim",
      id,
      owner: lane.owner,
      ...(ctx.options.dryRun ? { dryRun: true } : {}),
    };
  }
  const lane = await newTrack(ctx, id, options);
  const { owner } = lane;
  const path = destination(
    given === undefined ? lane.path : resolve(ctx.options.cwd, given),
  );
  if (path === resolve(ctx.git.root)) fail("Cannot claim primary checkout");
  const matching = (await ctx.git.worktrees()).filter(
    (w) =>
      resolve(w.path) === path ||
      (given === undefined && w.branch === `refs/heads/${lane.branch}`),
  );
  const found = matching[0];
  if (
    matching.length !== 1 ||
    resolve(found!.path) !== path ||
    !found!.branch?.startsWith("refs/heads/") ||
    (given === undefined && found!.branch !== `refs/heads/${lane.branch}`) ||
    found!.prunable
  )
    return fail("No eligible isolated worktree at the configured path");
  const branch = found!.branch.slice("refs/heads/".length);
  Object.assign(lane, { branch, path });
  assertReservable(ctx, ctx.state, lane);
  const head = await assertCheckout(ctx, lane, true);
  lane.target = await currentTarget(ctx, lane);
  if (!(await ctx.git.isAncestor(lane.target.sha, head))) {
    const shared = await ctx.git.run(["merge-base", lane.target.sha, head]);
    if (ctx.config.requireCurrentBase || shared.code !== 0)
      fail("Worktree does not contain the current base");
    // The base moved on after this checkout left it, which this policy allows.
    lane.target.sha = shared.out.toString("utf8").trim();
  }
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
  await stampCommits(ctx, lane);
  ctx.save(id, (newest) => assertReservable(ctx, newest, lane));
  return result;
}
export async function sync(ctx: Context, id: string) {
  const lane = laneFor(ctx, id);
  active(lane);
  await assertOwner(ctx, lane);
  const before = await assertCheckout(ctx, lane, true);
  await fetchBase(ctx, lane);
  const target = await currentTarget(ctx, lane);
  const result = { action: "sync", id, before, target };
  if (ctx.options.dryRun)
    return {
      ...result,
      dryRun: true,
      fetchPlanned:
        !!ctx.host &&
        (!lane.parent || laneFor(ctx, lane.parent).phase !== "active"),
      targetSource: "cached",
    };
  begin(ctx, { kind: "sync", laneId: id, before, target });
  const integrate = async (sha: string, ...strategy: string[]) => {
    if (await ctx.git.isAncestor(sha, await ctx.git.resolve("HEAD", lane.path)))
      return;
    const merge = await ctx.git.run(
      ["merge", "--no-edit", ...strategy, sha],
      lane.path,
    );
    if (merge.code !== 0)
      fail(
        "Merge interrupted or conflicted; resolve or abort, then run recover",
      );
  };
  const landed = lane.parent && laneFor(ctx, lane.parent).merged;
  if (
    landed &&
    !(await ctx.git.isAncestor(landed.result, before)) &&
    !(await ctx.git.isAncestor(landed.head, target.sha))
  ) {
    // The parent landed as new commits, for example squashed. Once this track holds the parent's
    // commits and the base they landed on, the new commits add nothing. Record them as merged
    // without applying the same change twice.
    await integrate(landed.head);
    await integrate(
      landed.onto ?? (await ctx.git.resolve(`${landed.result}^`)),
    );
    await integrate(landed.result, "--strategy=ours");
  }
  await integrate(target.sha);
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
  complete(ctx, lane);
  return { ...result, head };
}
const secret =
  /(^|\/)([^/]*\.env(\.[^/]*)?|\.dev\.vars|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets\.[^/]+|[^/]+\.(pem|key|p12|pfx|tfvars))$/i;
// Folders that tools fill and can fill again.
const generated = [
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  "__pycache__",
  ".cache",
  ".turbo",
  ".next",
  ".vite",
];
// Ignored files that go with the folder, apart from generated ones. Git says nothing about them.
async function ignoredFiles(ctx: Context, lane: Lane): Promise<string[]> {
  const ignored = await ctx.git.exec(
    [
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--",
      ".",
      ...[...generated, ...ctx.config.disposable].map(
        (name) => `:(exclude,glob)**/${name}/**`,
      ),
    ],
    lane.path,
  );
  const names = new Set([...ctx.config.disposable, ".DS_Store"]);
  return ignored
    .split("\0")
    .filter((file) => file && !names.has(file.split("/").at(-1)!));
}
export async function cleanup(
  ctx: Context,
  id: string,
  options: { unattended?: boolean } = {},
) {
  const lane = laneFor(ctx, id);
  if (!ctx.config.cleanup) fail("Cleanup is disabled");
  const ended = lane.phase === "merged" ? lane.merged : lane.phase === "retired" ? lane.retired : undefined;
  if (!ended) return fail("Track has no recorded merge");
  await assertOwner(ctx, lane);
  if (activeDescendants(ctx, id).length)
    fail("Active dependent tracks prevent cleanup");
  // Somebody may have removed the folder by hand. Git can still list it then.
  const present = existsSync(lane.path);
  const head = present
    ? await assertCheckout(ctx, lane, true)
    : await ctx.git.resolve(`refs/heads/${lane.branch}`);
  // The branch stays, so later commits on a retired track are as safe as the earlier ones.
  const grown =
    lane.phase === "retired" && (await ctx.git.isAncestor(ended.head, head));
  if (head !== ended.head && !grown)
    fail("Checkout differs from merged source");
  const listed = (await ctx.git.worktrees()).find(
    (w) => resolve(w.path) === resolve(lane.path),
  );
  if (listed?.locked) fail("The checkout is locked with git worktree lock");
  if (
    !present &&
    listed &&
    (listed.branch !== `refs/heads/${lane.branch}` || listed.head !== head)
  )
    fail(
      `The folder is gone, but Git still lists it at ${listed.head}, which is not the end of ${lane.branch}; save that commit, then run git worktree prune`,
    );
  const ignored = present ? await ignoredFiles(ctx, lane) : [];
  if (ignored.length && options.unattended)
    fail(
      `Left for a person, because it holds ignored files: ${ignored.slice(0, 5).join(", ")}${ignored.length > 5 ? ` and ${ignored.length - 5} more` : ""}`,
    );
  const secrets = ignored.filter((file) => secret.test(file));
  const result = {
    action: "cleanup",
    id,
    path: lane.path,
    head,
    ...(secrets.length ? { ignoredSecrets: secrets } : {}),
  };
  if (ctx.options.dryRun) return { ...result, dryRun: true };
  if (grown) lane.retired = { ...lane.retired!, head };
  begin(ctx, { kind: "cleanup", laneId: id, before: head });
  if (listed)
    await changeWorktrees(ctx, ["remove", lane.path]);
  if (
    (await ctx.git.worktrees()).some(
      (w) => resolve(w.path) === resolve(lane.path),
    ) ||
    existsSync(lane.path)
  )
    fail("Worktree removal incomplete");
  lane.phase = "cleaned";
  complete(ctx, lane);
  return result;
}
export async function recoverLocal(ctx: Context, pending: Pending) {
  const lane = laneFor(ctx, pending.laneId);
  await assertOwner(ctx, lane);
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
        await changeWorktrees(ctx, ["add", lane.path, lane.branch]);
        if ((await assertCheckout(ctx, lane, true)) !== pending.target?.sha)
          fail("Attached checkout differs from reservation");
        await stampCommits(ctx, lane);
        complete(ctx, lane);
        return { ...result, disposition: "completed" };
      }
      if (ctx.options.dryRun)
        return { ...result, dryRun: true, disposition: "abandoned" };
      lane.phase = "cleaned";
    }
    if (!ctx.options.dryRun) {
      if (wt) await stampCommits(ctx, lane);
      complete(ctx, lane);
    }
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
      if (!ctx.options.dryRun) complete(ctx, lane);
      return { ...result, disposition: "aborted" };
    }
    if (!(await ctx.git.isAncestor(pending.before, head)))
      fail("Sync result differs from journal");
    if (!(await ctx.git.isAncestor(pending.target.sha, head))) {
      // One of several merges was finished by hand. Another sync does the rest.
      if (!ctx.options.dryRun) {
        lane.reviews = [];
        complete(ctx, lane);
      }
      return { ...result, disposition: "partial" };
    }
    if (!ctx.options.dryRun) {
      lane.target = pending.target;
      lane.reviews = [];
      complete(ctx, lane);
    }
    return { ...result, disposition: "completed" };
  }
  if (pending.kind === "cleanup") {
    if (!pending.before || pending.before !== (lane.merged ?? lane.retired)?.head)
      fail("Incomplete cleanup journal");
    const wt = (await ctx.git.worktrees()).find(
      (w) => resolve(w.path) === resolve(lane.path),
    );
    if (wt) {
      if ((await assertCheckout(ctx, lane, true)) !== pending.before)
        fail("Cleanup checkout changed");
      if (!ctx.options.dryRun) complete(ctx, lane);
      return { ...result, disposition: "untouched" };
    }
    if (existsSync(lane.path)) fail("Cleanup path still exists");
    const branch = await ctx.git.resolve(`refs/heads/${lane.branch}`);
    if (branch !== pending.before) fail("Cleanup branch changed");
    if (!ctx.options.dryRun) {
      lane.phase = "cleaned";
      complete(ctx, lane);
    }
    return { ...result, disposition: "completed" };
  }
  return fail("Not a local lifecycle operation");
}

export async function hold(ctx: Context, id: string, reason?: string) {
  const lane = laneFor(ctx, id);
  active(lane);
  await assertOwner(ctx, lane);
  if (!reason?.trim())
    throw new LanesError("USAGE", "Say with --reason what a person must decide");
  const held = { reason: reason.trim(), at: new Date().toISOString() };
  if (ctx.options.dryRun) return { dryRun: true, id, hold: held };
  lane.hold = held;
  ctx.save(id);
  return { id, hold: held };
}
export async function resume(ctx: Context, id: string) {
  const lane = laneFor(ctx, id);
  await assertOwner(ctx, lane);
  const held = lane.hold;
  if (ctx.options.dryRun) return { dryRun: true, id, resumed: !!held };
  delete lane.hold;
  if (held) ctx.save(id);
  return { id, resumed: !!held };
}
