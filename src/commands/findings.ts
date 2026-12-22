import { createHash } from "node:crypto";
import type { Lane } from "../platform/state";
import type { Host, Pull, ReviewThread } from "../ports/host";
import { LanesError } from "../runtime";
import { assertCurrent, assertOwner, ensureCommit, laneFor, type Context } from "./context";

const fail = (message: string): never => {
  throw new LanesError("DELIVERY_BLOCKED", message);
};
const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
const short = (sha: string) => sha.slice(0, 12);
const repairMark = "lanes-repair/v1 ";
const confirmMark = "lanes-confirm/v1 ";
const lastLine = (body: string) => body.trimEnd().split(/\r?\n/).at(-1)!;

// The author's word that a commit answers a finding. It lives on the thread, where the reviewer
// and later readers see it.
type Repair = { commit: string; head: string; body: string };
function repairOf(thread: ReviewThread, author: string): Repair | undefined {
  const reply = thread.comments
    .slice(1)
    .findLast((c) => same(c.author, author) && lastLine(c.body).startsWith(repairMark));
  if (!reply) return undefined;
  try {
    const data = JSON.parse(lastLine(reply.body).slice(repairMark.length));
    const sha = /^[a-f0-9]{40}([a-f0-9]{24})?$/;
    if (data.thread !== thread.id || !sha.test(data.commit) || !sha.test(data.head)) throw 0;
    return { commit: data.commit, head: data.head, body: reply.body };
  } catch {
    return undefined;
  }
}
const receiptOf = (repair: Repair) =>
  `${confirmMark}${createHash("sha256").update(repair.body.trimEnd()).digest("hex")}`;

function hosted(ctx: Context, lane: Lane): { host: Host; number: number } {
  if (!ctx.host) return fail("Findings on lines need a hosted provider");
  if (!lane.publication?.number) return fail("The track has no pull request");
  return { host: ctx.host, number: lane.publication.number };
}
export async function listFindings(ctx: Context, lane: Lane) {
  const { host, number } = hosted(ctx, lane);
  const pull = await host.pull(number);
  return (await host.threads(number)).map((thread) => {
    const repair = repairOf(thread, pull.author);
    return {
      thread: thread.id,
      resolved: thread.resolved,
      path: thread.path,
      line: thread.line,
      author: thread.comments[0]!.author,
      head: thread.head,
      text: thread.comments[0]!.body,
      replies: thread.comments.slice(1),
      ...(repair ? { repairedIn: repair.commit } : {}),
    };
  });
}
export async function findings(ctx: Context, id: string) {
  return { findings: await listFindings(ctx, laneFor(ctx, id)) };
}
// The pull request, when it shows exactly what the track holds.
async function published(ctx: Context, lane: Lane): Promise<{ pull: Pull; head: string }> {
  const { host, number } = hosted(ctx, lane);
  const { head } = await assertCurrent(ctx, lane);
  const pull = await host.pull(number);
  if (pull.state !== "open" || pull.head !== head)
    fail("The pull request does not show the track's current commit; publish first");
  return { pull, head };
}
// Why a commit cannot answer a finding, or undefined when it can.
async function unfit(
  ctx: Context,
  lane: Lane,
  thread: ReviewThread,
  commit: string,
  head: string,
): Promise<string | undefined> {
  const { git } = ctx;
  if ((await git.run(["cat-file", "-e", `${commit}^{commit}`])).code)
    return `Commit ${short(commit)} does not exist here`;
  if (!(await git.isAncestor(commit, head)))
    return `Commit ${short(commit)} is not part of the published change`;
  if (await git.isAncestor(commit, lane.target.sha))
    return `Commit ${short(commit)} is part of the base, not of the change`;
  await ensureCommit(
    ctx,
    await git.exec(["remote", "get-url", ctx.config.remote!]),
    thread.head,
  );
  if (await git.isAncestor(commit, thread.head))
    return `Commit ${short(commit)} is older than the finding`;
  return undefined;
}
export async function repair(
  ctx: Context,
  id: string,
  input: { thread?: string; commit?: string; summary?: string },
) {
  const lane = laneFor(ctx, id);
  await assertOwner(ctx, lane);
  const summary = input.summary?.trim();
  if (!input.thread || !summary || /[\r\n]/.test(summary))
    throw new LanesError("USAGE", "Expected --thread ID and a one-line --summary TEXT");
  const { pull, head } = await published(ctx, lane);
  const thread = (await ctx.host!.threads(pull.number)).find((t) => t.id === input.thread);
  if (!thread) return fail("The pull request has no such thread");
  if (thread.resolved) fail("The thread is already resolved");
  const commit = await ctx.git.resolve(input.commit ?? "HEAD", lane.path);
  const reason = await unfit(ctx, lane, thread, commit, head);
  if (reason) fail(reason);
  const result = { thread: thread.id, commit, head };
  const before = repairOf(thread, pull.author);
  if (before?.commit === commit && before.body.startsWith(`${summaryLine(commit, summary)}\n`))
    return { ...result, changed: false };
  if (ctx.options.dryRun) return { dryRun: true, ...result, changed: true };
  await ctx.host!.reply(
    thread.id,
    `${summaryLine(commit, summary)}\n\n${repairMark}${JSON.stringify({ thread: thread.id, commit, head })}`,
  );
  return { ...result, changed: true };
}
const summaryLine = (commit: string, summary: string) =>
  `Repaired in ${short(commit)}: ${summary}`;

// The reviewer accepts recorded repairs and closes their threads. Running it again finishes an
// interrupted run.
export async function confirm(ctx: Context, id: string, only?: string) {
  const lane = laneFor(ctx, id);
  const { pull, head } = await published(ctx, lane);
  const host = ctx.host!;
  const actor = await host.authenticatedActor();
  if (same(actor, pull.author)) fail("The author cannot confirm their own repairs");
  const { reviewers } = ctx.config;
  if (reviewers.length && !reviewers.some((r) => same(r, actor)))
    fail("Reviewer is not authorized");
  const threads = (await host.threads(pull.number)).filter((t) => !only || t.id === only);
  if (only && !threads.length) fail("The pull request has no such thread");
  const resolved: string[] = [];
  const open: { thread: string; reason: string }[] = [];
  for (const thread of threads.filter((t) => !t.resolved)) {
    const record = repairOf(thread, pull.author);
    const reason = !record
      ? "No repair is recorded"
      : !only && !same(thread.comments[0]!.author, actor)
        ? `Started by ${thread.comments[0]!.author ?? "a deleted account"}; name it with --thread to confirm it`
        : await unfit(ctx, lane, thread, record.commit, head);
    if (reason) {
      open.push({ thread: thread.id, reason });
      continue;
    }
    if (!ctx.options.dryRun) {
      const receipt = receiptOf(record!);
      if (!thread.comments.some((c) => same(c.author, actor) && lastLine(c.body) === receipt))
        await host.reply(
          thread.id,
          `Confirmed on ${short(head)}: the repair in ${short(record!.commit)} answers this finding.\n\n${receipt}`,
        );
      await host.resolveThread(thread.id);
    }
    resolved.push(thread.id);
  }
  return { ...(ctx.options.dryRun ? { dryRun: true } : {}), head, resolved, open };
}
