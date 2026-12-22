import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Lane, Pending } from "../platform/state";
import type { ReviewThread } from "../ports/host";
import { LanesError } from "../runtime";
import {
  activeDescendants,
  assertCheckout,
  assertOwner,
  assertRemote,
  begin,
  complete,
  ensureCommit,
  laneFor,
  obtain,
  remoteGit,
  remoteTip,
  type Context,
} from "./context";

const fail = (message: string): never => {
  throw new LanesError("lane_state", message);
};
const mark = "lanes-retired/v1 ";
// One line, without HTML that could hide what follows.
const line = (text: string) =>
  text.trim().replace(/\s*\n\s*/g, " ").replaceAll("<", "&lt;");

export type RetireOptions = { reason?: string; by?: number; findings?: string };

// Every open finding needs an answer, so that closing a pull request never loses one silently.
function outcomes(open: ReviewThread[], raw?: string): Map<string, string> {
  const wanted = () =>
    open.map((t) => ({ thread: t.id, path: t.path, line: t.line, text: t.comments[0]?.body }));
  if (raw === undefined) {
    if (open.length)
      throw new LanesError(
        "FINDINGS_OPEN",
        `${open.length} review threads are open; say with --findings what happens to each`,
        wanted(),
      );
    return new Map();
  }
  let list: unknown;
  try {
    list = JSON.parse(raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw);
  } catch {
    list = undefined;
  }
  if (
    !Array.isArray(list) ||
    !list.every(
      (x) =>
        x &&
        Object.keys(x).sort().join() === "outcome,thread" &&
        typeof x.thread === "string" &&
        typeof x.outcome === "string" &&
        x.outcome.trim(),
    )
  )
    throw new LanesError(
      "USAGE",
      '--findings must be a JSON list of {"thread","outcome"}, or @FILE with one in it',
    );
  const given = new Map<string, string>(list.map((x) => [x.thread, x.outcome]));
  if (
    given.size !== list.length ||
    given.size !== open.length ||
    !open.every((t) => given.has(t.id))
  )
    throw new LanesError(
      "USAGE",
      "--findings must name every open review thread once, and nothing else",
      wanted(),
    );
  return given;
}
// The work a track holds, also when somebody already removed its folder.
async function tipOf(ctx: Context, lane: Lane): Promise<string> {
  return existsSync(lane.path)
    ? assertCheckout(ctx, lane, true)
    : ctx.git.resolve(`refs/heads/${lane.branch}`);
}

// Ends a track that will not merge. Its branch, and so its work, stays.
export async function retire(ctx: Context, id: string, options: RetireOptions) {
  const lane = laneFor(ctx, id);
  if (lane.phase !== "active") fail("Track is not active");
  await assertOwner(ctx, lane);
  if (!options.reason?.trim())
    throw new LanesError("USAGE", "Say with --reason why this track ends");
  const children = activeDescendants(ctx, id);
  if (children.length)
    fail(`Tracks build on this one: ${children.map((l) => l.id).join(", ")}`);
  const head = await tipOf(ctx, lane);
  const reason = line(options.reason);
  const { by } = options;
  const n = ctx.host ? lane.publication?.number : undefined;
  if (n === undefined && (by !== undefined || options.findings !== undefined))
    throw new LanesError("USAGE", "This track has no pull request to replace or answer");
  let body: string | undefined;
  let open = false;
  if (n !== undefined) {
    const pull = await ctx.host!.pull(n);
    if (pull.branch !== lane.branch) fail("Pull request identity does not match");
    if (pull.merged)
      fail(`Pull request ${n} was merged; record that with tracks merge ${id}`);
    open = pull.state === "open";
    if (
      !(await obtain(ctx, pull.head)) ||
      !(await ctx.git.isAncestor(pull.head, head))
    )
      fail("The pull request has commits that this track lacks; get them first");
    let replaced: string[] = [];
    if (by !== undefined) {
      const other = await ctx.host!.pull(by);
      if (by === n || !other.merged || !other.mergeSha)
        fail(`Pull request ${by} has not been merged, so it replaces nothing yet`);
      replaced = [`Replaced by #${by}, which merged as ${other.mergeSha}.`, ""];
    }
    const threads = (await ctx.host!.threads(n)).filter((t) => !t.resolved);
    const answers = outcomes(threads, options.findings);
    body = [
      `Closed without merging at ${pull.head}: ${reason}`,
      "",
      ...replaced,
      ...(threads.length
        ? [
            "**Open findings**",
            "",
            ...threads.map(
              (t) =>
                `- ${line(`${t.path}${t.line === undefined ? "" : `:${t.line}`}`)}: ${line(answers.get(t.id)!)}`,
            ),
            "",
          ]
        : []),
      `${mark}${JSON.stringify({ head: pull.head, ...(by === undefined ? {} : { by }) })}`,
    ].join("\n");
  }
  const result = {
    action: "retire",
    id,
    head,
    branch: lane.branch,
    ...(n === undefined ? {} : { pull: n }),
    ...(lane.issue
      ? { note: `Issue ${lane.issue} stays as it is; release its claim if you hold one` }
      : {}),
  };
  if (ctx.options.dryRun) return { ...result, comment: body, dryRun: true };
  begin(ctx, {
    kind: "retire",
    laneId: id,
    before: head,
    operationId: randomUUID(),
    ...(n === undefined ? {} : { publication: lane.publication }),
    retired: { head, reason, ...(by === undefined ? {} : { by }) },
  });
  if (n !== undefined) {
    const host = ctx.host!;
    const actor = (await host.authenticatedActor()).toLowerCase();
    const said = (await host.comments(n)).some(
      (c) => c.author?.toLowerCase() === actor && c.body.trimEnd() === body,
    );
    if (!said) await host.comment(n, body!);
    if (open) await host.close(n);
  }
  finishRetirement(ctx, lane);
  return result;
}
function finishRetirement(ctx: Context, lane: Lane): void {
  lane.phase = "retired";
  lane.retired = lane.pending!.retired;
  delete lane.hold;
  complete(ctx, lane);
}
export async function recoverRetirement(ctx: Context, pending: Pending) {
  const lane = laneFor(ctx, pending.laneId);
  await assertOwner(ctx, lane);
  if (!pending.retired) return fail("Incomplete retirement journal");
  const n = pending.publication?.number;
  if (n !== undefined) {
    if (!ctx.host) return fail("Policy no longer has a host");
    const pull = await ctx.host.pull(n);
    if (pull.state === "open" || pull.merged) {
      if (!ctx.options.dryRun) complete(ctx, lane);
      return {
        action: "recover",
        kind: pending.kind,
        id: lane.id,
        disposition: "untouched",
        note: pull.merged
          ? `It was merged; record that with tracks merge ${lane.id}`
          : "The pull request is still open; run tracks retire again",
      };
    }
  }
  if (n !== undefined) {
    // The comment holds what happens to the findings, so it has to be there.
    const actor = (await ctx.host!.authenticatedActor()).toLowerCase();
    const said = (await ctx.host!.comments(n)).some(
      (c) =>
        c.author?.toLowerCase() === actor &&
        c.body.trimEnd().split(/\r?\n/).at(-1)!.startsWith(mark),
    );
    if (!said) {
      if (!ctx.options.dryRun) complete(ctx, lane);
      return {
        action: "recover",
        kind: pending.kind,
        id: lane.id,
        disposition: "untouched",
        note: "The pull request is closed, but its comment is missing; run tracks retire again",
      };
    }
  }
  if (!ctx.options.dryRun) finishRetirement(ctx, lane);
  return { action: "recover", kind: pending.kind, id: lane.id, disposition: "completed" };
}

type Outcome = { id: string; branch: string; local: string; remote?: string };
// The end of the base as the remote has it, or as it is here without one.
async function baseTip(ctx: Context): Promise<string> {
  if (!ctx.host) return ctx.git.resolve(`refs/heads/${ctx.config.base}`);
  const remote = await assertRemote(ctx, true);
  const url = await ctx.git.exec(["remote", "get-url", "--push", remote]);
  const tip = await remoteTip(ctx, url, ctx.config.base, ctx.git.root);
  if (!tip) return fail("The base is gone from the remote");
  await ensureCommit(ctx, url, tip);
  return tip;
}
// Deletes the branches of merged tracks whose folder is gone, here and on the remote. Each
// deletion names the commit it expects, so a branch that moved is left alone.
export async function prune(ctx: Context, id?: string) {
  const lanes = id === undefined ? Object.values(ctx.state.lanes) : [laneFor(ctx, id)];
  const outcomes: Outcome[] = [];
  const { dryRun } = ctx.options;
  const used = new Set((await ctx.git.worktrees()).map((w) => w.branch));
  let tip: string | undefined;
  for (const lane of lanes) {
    const { merged, branch } = lane;
    try {
      if (lane.phase !== "cleaned" || !merged)
        fail("Only a merged track that was cleaned up is pruned");
      await assertOwner(ctx, lane);
      if (activeDescendants(ctx, lane.id).length) fail("Tracks still build on it");
    } catch (error) {
      if (id !== undefined || !(error instanceof LanesError)) throw error;
      continue;
    }
    const expected = merged!.head;
    const ref = `refs/heads/${branch}`;
    const outcome: Outcome = { id: lane.id, branch, local: "absent" };
    tip ??= await baseTip(ctx);
    if (!(await ctx.git.isAncestor(merged!.result, tip))) {
      outcomes.push({ ...outcome, local: "kept: the base no longer has the merge" });
      continue;
    }
    const local = await ctx.git.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (local.code === 0) {
      if (used.has(ref)) outcome.local = "kept: checked out";
      else if (local.out.toString("utf8").trim() !== expected)
        outcome.local = "kept: has other commits";
      else {
        if (!dryRun) await ctx.git.exec(["update-ref", "-d", ref, expected]);
        outcome.local = dryRun ? "would be deleted" : "deleted";
      }
    }
    if (lane.publication)
      try {
        outcome.remote = await pruneRemote(ctx, lane, expected);
      } catch (error) {
        if (!(error instanceof LanesError) || error.code === "CANCELLED") throw error;
        outcome.remote = `kept: ${error.message}`;
      }
    if (id !== undefined || outcome.local !== "absent" || (outcome.remote ?? "absent") !== "absent")
      outcomes.push(outcome);
  }
  return { action: "prune", branches: outcomes, ...(dryRun ? { dryRun: true } : {}) };
}
async function pruneRemote(ctx: Context, lane: Lane, expected: string): Promise<string> {
  const remote = await assertRemote(ctx, true);
  const url = await ctx.git.exec(["remote", "get-url", "--push", remote]);
  const cwd = ctx.git.root;
  const tip = await remoteTip(ctx, url, lane.branch, cwd);
  if (!tip) return "absent";
  if (tip !== expected) return "kept: has other commits";
  // Deleting a branch closes what is open on it.
  const open = ctx.host ? await ctx.host.openPullsOn(lane.branch) : [];
  if (open.length)
    return `kept: used by pull request ${open.map((n) => `#${n}`).join(", ")}`;
  if (ctx.options.dryRun) return "would be deleted";
  const ref = `refs/heads/${lane.branch}`;
  await remoteGit(
    ctx,
    url,
    (to) => ["push", `--force-with-lease=${ref}:${expected}`, "--", to, `:${ref}`],
    cwd,
  );
  if (await remoteTip(ctx, url, lane.branch, cwd))
    fail(`Remote branch ${lane.branch} is still there after its deletion`);
  return "deleted";
}
