import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { actorFor } from "../platform/config";
import type { Finding, HostedReview, MergeStrategy, Pull, PullText } from "../ports/host";
import { LanesError } from "../runtime";
import {
  validSummary,
  type ReviewSummary,
  type Evidence,
  type Lane,
  type Pending,
} from "../platform/state";
import {
  type Context,
  laneFor,
  obtain,
  assertOwner,
  assertCheckout,
  assertCurrent,
  begin,
  complete,
  assertRemote,
  ensureCommit,
  remoteGit,
  remoteTip,
} from "./context";
import { runChecks, verification } from "./checks";
import { trackDetails } from "./naming";
import { commitMessage, finishIssue, leaveReceipt, parseReport } from "./receipt";
import {
  eligible,
  parseFindings,
  publicReviews,
  roundsOf,
  sensitiveChanges,
  writeBundle,
} from "./rounds";
import {
  applyLabels,
  applyProjects,
  assertPullText,
  planPublication,
  type PublishOptions,
} from "./publication";

const fail = (message: string): never => {
  throw new LanesError("DELIVERY_BLOCKED", message);
};
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const scopeDigest = (ctx: Context) =>
  hash(
    JSON.stringify([
      "lanes-scope/v1",
      ctx.host?.name ?? "local",
      ...(ctx.host?.scope ?? [
        ctx.config.repository?.toLowerCase() ?? null,
        null,
      ]),
    ]),
  );
const pushDigest = (ctx: Context, remote: string, url: string) =>
  hash(JSON.stringify(["lanes-push/v1", scopeDigest(ctx), remote, url]));
// The tree of head merged into base, or undefined when they conflict.
async function mergedTree(
  ctx: Context,
  base: string,
  head: string,
): Promise<string | undefined> {
  const merged = await ctx.git.run(["merge-tree", "--write-tree", base, head]);
  if (merged.code === 0) return merged.out.toString("utf8").trim();
  if (merged.code !== 1)
    fail("Cannot compute the merge; a moving base needs Git 2.38 or newer");
  return undefined;
}
async function sourceTrees(
  ctx: Context,
  base: string,
  head: string,
): Promise<{ commits: string[]; trees: string[] }> {
  const raw = await ctx.git.exec(["rev-list", "--reverse", `${base}..${head}`]);
  const commits = raw ? raw.split("\n") : [];
  if (!commits.length)
    return fail("Rebase requires nonempty linear commits; use merge strategy");
  let previous = base;
  const trees: string[] = [];
  for (const commit of commits) {
    const parents = (
      await ctx.git.exec(["rev-list", "--parents", "-n", "1", commit])
    )
      .split(" ")
      .slice(1);
    const tree = await ctx.git.exec(["rev-parse", `${commit}^{tree}`]);
    const priorTree = await ctx.git.exec(["rev-parse", `${previous}^{tree}`]);
    if (parents.length !== 1 || parents[0] !== previous || tree === priorTree)
      return fail(
        "Rebase requires nonempty linear commits; use merge strategy",
      );
    previous = commit;
    trees.push(tree);
  }
  return { commits, trees };
}
// Returns the base commit the result landed on.
export async function verifyHostedResult(
  ctx: Context,
  lane: Lane,
  base: string,
  head: string,
  result: string,
  strategy: MergeStrategy,
  expectedPushDigest: string,
): Promise<string> {
  const remote = await assertRemote(ctx, true);
  const url = await ctx.git.exec(["remote", "get-url", "--push", remote]);
  if (pushDigest(ctx, remote, url) !== expectedPushDigest)
    return fail("Merge destination changed");
  await ensureCommit(ctx, url, result);
  const reject = (): never => {
    throw new LanesError(
      "MERGE_RESULT_MISMATCH",
      "Hosted merge result does not match reviewed base and head",
    );
  };
  const tip = await remoteTip(ctx, url, lane.target.ref, lane.path);
  if (!tip) return reject();
  await ensureCommit(ctx, url, tip);
  if (!(await ctx.git.isAncestor(result, tip))) return reject();
  const resultTree = await ctx.git.exec(["rev-parse", `${result}^{tree}`]);
  const parents = (
    await ctx.git.exec(["rev-list", "--parents", "-n", "1", result])
  )
    .split(" ")
    .slice(1);
  if (!ctx.config.requireCurrentBase) {
    // The base may have moved, so the result must be exactly the reviewed head merged into the
    // commit it landed on, and nothing else.
    const [landedOn, ...others] = parents;
    if (
      !landedOn ||
      strategy === "rebase" ||
      others.join() !== (strategy === "merge" ? head : "") ||
      !(await ctx.git.isAncestor(base, landedOn)) ||
      (await mergedTree(ctx, landedOn, head)) !== resultTree
    )
      return reject();
    return landedOn;
  }
  const headTree = await ctx.git.exec(["rev-parse", `${head}^{tree}`]);
  if (resultTree !== headTree) return reject();
  if (strategy === "merge") {
    if (parents.length !== 2 || parents[0] !== base || parents[1] !== head)
      return reject();
    return base;
  }
  if (strategy === "squash") {
    if (parents.length !== 1 || parents[0] !== base) return reject();
    return base;
  }
  const source = await sourceTrees(ctx, base, head);
  const raw = await ctx.git.exec([
    "rev-list",
    "--reverse",
    `${base}..${result}`,
  ]);
  const commits = raw ? raw.split("\n") : [];
  if (commits.length !== source.commits.length) return reject();
  let previous = base;
  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i]!;
    const ancestry = (
      await ctx.git.exec(["rev-list", "--parents", "-n", "1", commit])
    )
      .split(" ")
      .slice(1);
    const tree = await ctx.git.exec(["rev-parse", `${commit}^{tree}`]);
    if (
      source.commits.includes(commit) ||
      ancestry.length !== 1 ||
      ancestry[0] !== previous ||
      tree !== source.trees[i]
    )
      return reject();
    previous = commit;
  }
  if (previous !== result) return reject();
  return base;
}
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const marker = (signature: string) => `lanes-evidence/v1 ${signature}`;
const trailer = (body: string, signature: string) =>
  body.split(/\r?\n/).at(-1) === marker(signature);
async function evidence(
  ctx: Context,
  lane: Lane,
): Promise<{
  evidence: Evidence;
  patch: string;
  patchEncoding?: "base64";
  raw: Buffer;
}> {
  const { head, target, tip } = await assertCurrent(ctx, lane);
  const mergeBase = await ctx.git.exec(["merge-base", tip, head]);
  const diff = await ctx.git.run([
    "-c",
    "diff.algorithm=myers",
    "diff",
    "--binary",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    mergeBase,
    head,
    "--",
  ]);
  if (diff.code) fail("Cannot produce review patch");
  const patchDigest = hash(diff.out);
  const signature = hash(
    JSON.stringify([
      "lanes-evidence/v1",
      lane.id,
      target.ref,
      ctx.config.requireCurrentBase ? target.sha : null,
      mergeBase,
      head,
      patchDigest,
      ctx.policyDigest,
    ]),
  );
  const utf8 = diff.out.toString("utf8");
  const encoded = !Buffer.from(utf8, "utf8").equals(diff.out);
  return {
    evidence: { head, base: target.sha, mergeBase, patchDigest, signature },
    patch: encoded ? diff.out.toString("base64") : utf8,
    ...(encoded ? { patchEncoding: "base64" as const } : {}),
    raw: diff.out,
  };
}
function checkPull(
  ctx: Context,
  lane: Lane,
  p: Pull,
  head: string,
  // Undefined when only the identity of the pull request matters.
  base: string | undefined,
  ready = false,
): void {
  if (
    p.state !== "open" ||
    p.merged ||
    p.branch !== lane.branch ||
    p.base !== lane.target.ref.replace(/^refs\/heads\//, "") ||
    p.head !== head ||
    (base !== undefined &&
      ctx.config.requireCurrentBase &&
      p.baseHead !== base) ||
    !eq(p.headRepository, ctx.config.repository!) ||
    !eq(p.baseRepository, ctx.config.repository!) ||
    (ready && p.draft)
  )
    fail("Pull request identity, revision, base or readiness does not match");
  if (
    lane.publication?.number !== undefined &&
    lane.publication.number !== p.number
  )
    fail("Pull request number changed");
}
async function currentPull(
  ctx: Context,
  lane: Lane,
  head: string,
  base: string,
  ready = false,
): Promise<Pull> {
  if (!lane.publication?.number) return fail("Publication is missing");
  const p = await ctx.host!.pull(lane.publication.number);
  checkPull(ctx, lane, p, head, base, ready);
  return p;
}
type CheckResult = { name: string; state: string; reason?: string };
async function checkResults(
  ctx: Context,
  lane: Lane,
): Promise<{ head: string; results: CheckResult[] }> {
  const head = await assertCheckout(ctx, lane);
  let current = true;
  try {
    await assertCurrent(ctx, lane);
  } catch {
    current = false;
  }
  const results: CheckResult[] = [];
  if (!ctx.host) {
    const names = new Set([
      "clean-worktree",
      "target-current",
      ...ctx.config.requiredChecks,
    ]);
    for (const name of names)
      results.push({
        name,
        state:
          name === "clean-worktree"
            ? (await ctx.git.clean(lane.path))
              ? "pass"
              : "fail"
            : name === "target-current"
              ? current
                ? "pass"
                : "fail"
              : "missing",
      });
  } else {
    const all = await ctx.host.checks(head);
    const names = new Set([
      ...all.map((c) => c.name),
      ...ctx.config.requiredChecks,
    ]);
    for (const name of names) {
      const matches = all.filter((c) => c.name === name);
      const source = ctx.config.delivery.checksFrom;
      // Anyone who can write a commit status can use any name.
      const foreign =
        source !== undefined &&
        ctx.config.requiredChecks.includes(name) &&
        matches.some((c) => c.app !== source);
      const reason = foreign
        ? `reported by ${matches.map((c) => c.app ?? "a commit status").join(", ")}, not only by ${source}`
        : matches.length === 1
          ? matches[0]!.reason
          : undefined;
      results.push({
        name,
        state:
          matches.length === 0
            ? "missing"
            : matches.length !== 1
              ? "ambiguous"
              : foreign
                ? "untrusted"
                : matches[0]!.state,
        ...(reason ? { reason } : {}),
      });
    }
  }
  return { head, results };
}
async function reviewResults(
  ctx: Context,
  lane: Lane,
  ev: Evidence,
  p?: Pull,
): Promise<{ approvals: number; blocked: boolean }> {
  if (!ctx.host) {
    const eligible = lane.reviews.filter(
      (r) =>
        r.signature === ev.signature &&
        !eq(r.reviewer, lane.owner) &&
        (!ctx.config.reviewers.length ||
          ctx.config.reviewers.some((x) => eq(x, r.reviewer))),
    );
    return {
      approvals: eligible.filter((r) => r.verdict === "approve").length,
      blocked: eligible.some((r) => r.verdict === "request-changes"),
    };
  }
  if (!p) return fail("Publication is missing");
  const latest = new Map<string, HostedReview>();
  for (const r of await ctx.host.reviews(p.number))
    if (
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(
        r.state.toUpperCase(),
      )
    )
      latest.set(r.reviewer.toLowerCase(), r);
  let approvals = 0,
    blocked = false;
  for (const r of latest.values()) {
    if (!eligible(ctx, r, p.author)) continue;
    if (r.head !== ev.head) continue;
    if (r.state.toUpperCase() === "CHANGES_REQUESTED") blocked = true;
    else if (
      r.state.toUpperCase() === "APPROVED" &&
      (trailer(r.body, ev.signature) ||
        (ctx.config.allowGitHubApprovals &&
          !/lanes-(evidence|operation)\//i.test(r.body)))
    )
      approvals++;
  }
  return { approvals, blocked };
}
async function assertCommitIdentity(ctx: Context, base: string, head: string) {
  const { commit } = ctx.config;
  if (!commit) return;
  const emails = await ctx.git.exec([
    "log",
    "--no-mailmap",
    "--format=%ae%n%ce",
    `${base}..${head}`,
  ]);
  const other = emails.split("\n").find((x) => x && !eq(x, commit.email));
  if (other)
    fail(`Every commit must be made as ${commit.email}, but one is by ${other}`);
}
// Many services stop the checks of a commit when the next one arrives, and what they did is lost.
async function runningChecks(ctx: Context, head: string) {
  if (!ctx.host) return undefined;
  const { keepRunningChecks } = ctx.config.delivery;
  let running;
  try {
    running = (await ctx.host.checks(head)).filter((c) => c.state === "pending");
  } catch (error) {
    if (keepRunningChecks || (error instanceof LanesError && error.code === "CANCELLED"))
      throw error;
    // Only advice is lost.
    return undefined;
  }
  if (!running.length) return undefined;
  const found = {
    head,
    checks: running.map(({ name, since }) => ({ name, ...(since ? { since } : {}) })),
    note: "Checks were still running on the previous commit. This push may cancel them",
  };
  if (keepRunningChecks)
    throw new LanesError(
      "CHECKS_RUNNING",
      `Checks still run on ${head}: ${running.map((c) => c.name).join(", ")}. Publish when they are done`,
      found.checks,
    );
  return found;
}
export async function publish(
  ctx: Context,
  id: string,
  given: PublishOptions = {},
) {
  const lane = laneFor(ctx, id);
  if (lane.phase !== "active") fail("Track is not active");
  await assertOwner(ctx, lane);
  await assertCheckout(ctx, lane, true);
  const { head, target } = await assertCurrent(ctx, lane);
  await assertCommitIdentity(ctx, target.sha, head);
  const remote = await assertRemote(ctx, true);
  if (ctx.host && ctx.config.requireCurrentBase) {
    if (
      (await ctx.host.branchHead(target.ref.replace(/^refs\/heads\//, ""))) !==
      target.sha
    )
      fail(
        lane.parent && target.ref !== ctx.config.base
          ? `The parent's branch on the host is not its checkout here; publish ${lane.parent} first`
          : `Remote base has advanced; run tracks sync ${lane.id}`,
      );
  }
  const pushUrl = await ctx.git.exec(["remote", "get-url", "--push", remote]);
  const priorTip = await remoteTip(ctx, pushUrl, lane.branch, lane.path);
  const revision = { base: target.sha, head };
  if (given.model !== undefined) {
    const { model } = trackDetails(ctx.config, { ...lane, model: given.model });
    if (lane.model && lane.model !== model)
      fail(`Track is already recorded as written by ${lane.model}`);
    lane.model = model;
  }
  const replaced =
    priorTip && priorTip !== head ? await runningChecks(ctx, priorTip) : undefined;
  const plan = await planPublication(ctx, lane, revision, given);
  const beforePush = ctx.config.checks.filter((check) => check.publish);
  if (ctx.options.dryRun)
    return {
      dryRun: true,
      ...revision,
      remote,
      ...(ctx.config.pullRequest ? { plan } : {}),
      ...(plan.projects ? { projects: plan.projects.map((p) => p.title) } : {}),
      ...(beforePush.length ? { checks: beforePush.map((c) => c.name) } : {}),
      ...(replaced ? { replaced } : {}),
    };
  await runChecks(ctx, lane, beforePush, revision, plan);
  begin(ctx, {
    kind: "publish",
    laneId: id,
    before: head,
    target,
    operationId: randomUUID(),
    scopeDigest: scopeDigest(ctx),
    pushDigest: pushDigest(ctx, remote, pushUrl),
    priorTip,
  });
  await remoteGit(
    ctx,
    pushUrl,
    (to) => ["push", "--", to, `${head}:refs/heads/${lane.branch}`],
    lane.path,
  );
  if ((await remoteTip(ctx, pushUrl, lane.branch, lane.path)) !== head)
    fail("Published branch could not be verified");
  let publication: Lane["publication"] = { head, base: target.sha };
  if (ctx.host) {
    const p = await ctx.host.publish({
      branch: lane.branch,
      base: target.ref.replace(/^refs\/heads\//, ""),
      head,
      title: plan.title,
      body: plan.body,
      number: lane.publication?.number,
    });
    checkPull(ctx, lane, p, head, target.sha);
    publication = { ...publication, number: p.number, url: p.url };
  }
  lane.publication = publication;
  complete(ctx, lane);
  if (publication.number) {
    await applyLabels(ctx, publication.number, plan);
    await applyProjects(ctx, publication.number, plan);
  }
  return {
    publication,
    ...(plan.projects ? { projects: plan.projects.map((p) => p.title) } : {}),
    ...(plan.notes.length ? { notes: plan.notes } : {}),
    ...(replaced ? { replaced } : {}),
  };
}
export async function ready(ctx: Context, id: string) {
  const lane = laneFor(ctx, id);
  if (lane.phase !== "active") fail("Track is not active");
  await assertOwner(ctx, lane);
  const gh = ctx.host;
  if (!gh) return fail("Only GitHub tracks have draft pull requests");
  if (lane.hold) fail(`Waiting for a person: ${lane.hold.reason}`);
  const { head, target } = await assertCurrent(ctx, lane);
  const publication = lane.publication;
  if (
    !publication?.number ||
    publication.head !== head ||
    publication.base !== target.sha
  )
    return fail("Current publication required; publish first");
  const p = await gh.pull(publication.number);
  checkPull(ctx, lane, p, head, target.sha);
  if (!p.draft) return { publication, draft: false, changed: false };
  if (ctx.options.dryRun)
    return {
      dryRun: true,
      head,
      base: target.sha,
      number: p.number,
      draft: true,
      changed: true,
    };
  begin(ctx, {
    kind: "ready",
    laneId: id,
    before: head,
    target,
    publication,
    operationId: randomUUID(),
    scopeDigest: scopeDigest(ctx),
  });
  const result = await gh.markReady(publication.number, head);
  checkPull(ctx, lane, result.pull, head, target.sha, true);
  complete(ctx, lane);
  return { publication, draft: false, changed: result.changed };
}
function parseSummary(raw: string): ReviewSummary {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new LanesError("USAGE", "Review summary must be JSON");
  }
  if (!validSummary(value))
    throw new LanesError(
      "USAGE",
      "Expected scope, checks and optional limitations (1–2000 characters each)",
    );
  return value;
}
export async function review(
  ctx: Context,
  id: string,
  input: {
    verdict?: "approve" | "request-changes";
    signature?: string;
    summary?: string;
    body?: string;
    findings?: string;
    bundle?: boolean;
  } = {},
) {
  const lane = laneFor(ctx, id);
  if (lane.phase !== "active") fail("Track is not active");
  await assertCheckout(ctx, lane, true);
  const { raw, ...prepared } = await evidence(ctx, lane);
  if (input.findings !== undefined && input.verdict !== "request-changes")
    throw new LanesError("USAGE", "Findings belong to a request for changes");
  if (input.bundle && input.verdict)
    throw new LanesError("USAGE", "A bundle is for preparing a review, without a verdict");
  if (input.summary !== undefined && !input.verdict)
    throw new LanesError("USAGE", "Review summary requires a verdict");
  const summary =
    input.summary === undefined ? undefined : parseSummary(input.summary);
  if (!input.verdict) {
    const verified = await verification(ctx, lane, prepared.evidence);
    const sensitive = await sensitiveChanges(ctx, prepared.evidence);
    const extra = {
      ...(verified.length ? { verified } : {}),
      ...(sensitive.length ? { sensitiveChanges: sensitive } : {}),
      ...(input.bundle || ctx.config.review.roundLimit
        ? { rounds: roundsOf(ctx, lane, await publicReviews(ctx, lane)) }
        : {}),
    };
    if (!input.bundle) return { ...prepared, ...extra };
    if (ctx.options.dryRun) return { dryRun: true, evidence: prepared.evidence, ...extra };
    const bundle = await writeBundle(ctx, lane, prepared.evidence, raw, extra);
    return { evidence: prepared.evidence, ...extra, bundle };
  }
  if (input.signature !== prepared.evidence.signature)
    fail("Review signature is missing or stale");
  const actor = await actorFor(ctx.git, ctx.options.actor);
  if (eq(actor, lane.owner)) fail("Owner cannot review own track");
  const rules = ctx.config.review;
  let findings: Finding[] = [];
  if (input.verdict === "approve") {
    if (rules.requireSummary && !summary)
      fail("Policy requires --summary with an approval");
    if (rules.approveAfterChecks) await assertChecked(ctx, lane, prepared.evidence);
  } else if (input.findings !== undefined) {
    if (!ctx.host) fail("Findings on lines need a hosted provider");
    findings = await parseFindings(ctx, prepared.evidence, input.findings);
  } else if (rules.requireFindings)
    fail("Policy requires --findings with a request for changes");
  const gh = ctx.host;
  if (!gh) {
    if (
      ctx.config.reviewers.length &&
      !ctx.config.reviewers.some((x) => eq(x, actor))
    )
      fail("Reviewer is not authorized");
    if (ctx.options.dryRun)
      return { dryRun: true, reviewer: actor, ...prepared.evidence };
    lane.reviews = lane.reviews.filter((r) => !eq(r.reviewer, actor));
    lane.reviews.push({
      reviewer: actor,
      verdict: input.verdict,
      signature: prepared.evidence.signature,
      summary,
    });
    if (input.verdict === "request-changes") lane.rounds = (lane.rounds ?? 0) + 1;
    ctx.save(lane.id);
    return { reviewer: actor, verdict: input.verdict, ...prepared.evidence };
  }
  const p = await currentPull(
      ctx,
      lane,
      prepared.evidence.head,
      prepared.evidence.base,
    ),
    remoteActor = await gh.authenticatedActor();
  if (eq(remoteActor, p.author))
    fail("Pull request author cannot review own change");
  if (
    ctx.config.reviewers.length &&
    !ctx.config.reviewers.some((x) => eq(x, remoteActor))
  )
    fail("Reviewer is not authorized");
  if (ctx.options.dryRun)
    return { dryRun: true, reviewer: remoteActor, ...prepared.evidence };
  const operationId = randomUUID(),
    content = [
      input.body,
      summary && "Review summary\n" + JSON.stringify(summary),
    ]
      .filter(Boolean)
      .join("\n\n"),
    reviewBody = `${content}\n\nlanes-operation/v1 ${operationId}\n${marker(prepared.evidence.signature)}`;
  begin(ctx, {
    kind: "review",
    laneId: id,
    before: prepared.evidence.head,
    target: lane.target,
    publication: lane.publication,
    receipt: {
      reviewer: remoteActor,
      verdict: input.verdict,
      signature: prepared.evidence.signature,
      summary,
    },
    operationId,
    scopeDigest: scopeDigest(ctx),
  });
  let result: HostedReview;
  try {
    result = await gh.submitReview(p.number, {
      head: prepared.evidence.head,
      verdict: input.verdict,
      body: reviewBody,
      findings,
    });
  } catch (error) {
    if (
      error instanceof LanesError &&
      (error.code === "github_http" || error.code === "github_auth") &&
      typeof error.details === "object" &&
      error.details !== null &&
      "status" in error.details &&
      (error.details.status === 401 ||
        error.details.status === 403 ||
        error.details.status === 404 ||
        error.details.status === 422)
    ) {
      lane.pending!.rejectionStatus = error.details.status;
      ctx.save(lane.id);
    }
    throw error;
  }
  if (
    !eq(result.reviewer, remoteActor) ||
    result.state.toUpperCase() !==
      (input.verdict === "approve" ? "APPROVED" : "CHANGES_REQUESTED") ||
    (!ctx.config.reviewers.some((x) => eq(x, remoteActor)) &&
      !["OWNER", "MEMBER", "COLLABORATOR"].includes(
        result.association.toUpperCase(),
      )) ||
    !trailer(result.body, prepared.evidence.signature) ||
    !result.body.includes(`lanes-operation/v1 ${operationId}`)
  )
    fail("Submitted review could not be verified");
  complete(ctx, lane);
  return {
    reviewer: remoteActor,
    verdict: input.verdict,
    ...prepared.evidence,
  };
}
async function assertChecked(ctx: Context, lane: Lane, ev: Evidence) {
  const { results } = await checkResults(ctx, lane);
  const waiting = ctx.config.requiredChecks.filter(
    (name) => results.find((r) => r.name === name)?.state !== "pass",
  );
  for (const { check, required, state } of await verification(ctx, lane, ev))
    if (required && state !== "pass") waiting.push(check);
  if (waiting.length)
    throw new LanesError(
      "CHECKS_BLOCKED",
      `Approve after the required checks pass: ${waiting.join(", ")}`,
      results,
    );
  if (ctx.config.requireResolvedThreads && lane.publication?.number) {
    const count = await ctx.host!.unresolvedThreads(lane.publication.number);
    if (count) fail(`Approve after the review threads are resolved: ${count}`);
  }
}
export async function checks(ctx: Context, id: string) {
  const lane = laneFor(ctx, id);
  const result = await checkResults(ctx, lane);
  return { ...result, passed: result.results.every((r) => r.state === "pass") };
}
type Assessment = {
  blockers: string[];
  draft?: true;
  evidence?: Evidence;
  reviews?: Awaited<ReturnType<typeof reviewResults>>;
  unresolvedThreads?: number;
  checks?: Awaited<ReturnType<typeof checkResults>>["results"];
  verified?: Awaited<ReturnType<typeof verification>>;
  sensitiveChanges?: string[];
  rounds?: ReturnType<typeof roundsOf>;
};

export async function readiness(ctx: Context, id: string) {
  const lane = laneFor(ctx, id);
  const report: Assessment = { blockers: [] };
  try {
    await prepareMerge(ctx, lane, report);
  } catch (e) {
    if (!(e instanceof LanesError) || e.code === "CANCELLED") throw e;
    report.blockers.push(e.message);
  }
  return {
    ready: report.blockers.length === 0,
    identity: ctx.host ? `${ctx.host.name}-account` : "local-label",
    approvalBinding: ctx.config.allowGitHubApprovals
      ? "signature-or-head"
      : "signature",
    requiredApprovals: ctx.config.approvals,
    requiredChecks: ctx.config.requiredChecks,
    requireResolvedThreads: ctx.config.requireResolvedThreads,
    ...(ctx.config.delivery.requireReport ? { requireReport: true } : {}),
    ...report,
  };
}

// Readiness accumulates independent blockers. Merge stops at the first failure.
async function prepareMerge(ctx: Context, lane: Lane, report?: Assessment) {
  const block = (message: string) => {
    if (!report) return fail(message);
    report.blockers.push(message);
  };
  const inspect = async <T>(read: () => Promise<T>) => {
    try {
      return await read();
    } catch (e) {
      if (!report || !(e instanceof LanesError) || e.code === "CANCELLED")
        throw e;
      block(e.message);
      return undefined;
    }
  };
  if (lane.pending) block("Recover the pending operation before merge");
  if (lane.hold) block(`Waiting for a person: ${lane.hold.reason}`);
  if (lane.phase !== "active") fail("Track is not active");
  await inspect(() => assertOwner(ctx, lane));
  if (lane.parent && ctx.state.lanes[lane.parent]?.phase === "active")
    block("Parent must be merged first");
  const { evidence: ev } = await evidence(ctx, lane);
  if (report) report.evidence = ev;
  let p: Pull | undefined;
  let text: PullText | undefined;
  let message: PullText | undefined;
  if (ctx.host) {
    p = await inspect(() => currentPull(ctx, lane, ev.head, ev.base));
    if (p?.draft) {
      block("Pull request is still a draft");
      if (report) report.draft = true;
    }
    const { pullRequestMessage, closeIssue } = ctx.config.delivery;
    if (p && (ctx.config.pullRequest || pullRequestMessage || closeIssue)) {
      const { number } = p;
      text = await inspect(() => ctx.host!.pullText(number));
      const found = text;
      if (found && ctx.config.pullRequest)
        await inspect(async () => assertPullText(ctx, lane, found));
      if (found && pullRequestMessage)
        message = await inspect(async () => commitMessage(ctx, number, found));
    }
  } else if (
    ctx.config.requirePublication &&
    (!lane.publication ||
      lane.publication.head !== ev.head ||
      lane.publication.base !== ev.base)
  )
    block("Current publication required");

  const verifyReviews = async (pull?: Pull) => {
    const reviews = await inspect(() => reviewResults(ctx, lane, ev, pull));
    if (report) report.reviews = reviews;
    if (reviews?.blocked) block("Reviewer requested changes");
    if (reviews && reviews.approvals < ctx.config.approvals)
      block("Required current approvals are missing");
    if (pull && ctx.config.requireResolvedThreads) {
      const count = await inspect(() =>
        ctx.host!.unresolvedThreads(pull.number),
      );
      if (report) report.unresolvedThreads = count;
      if (count) block(`Unresolved review threads: ${count}`);
    }
    return reviews;
  };
  const reviews = p || !ctx.host ? await verifyReviews(p) : undefined;
  const checked = await inspect(() => checkResults(ctx, lane));
  if (report) report.checks = checked?.results;
  if (
    checked &&
    (checked.head !== ev.head ||
      checked.results.some(
        (x) => ctx.config.requiredChecks.includes(x.name) && x.state !== "pass",
      ))
  ) {
    if (!report)
      throw new LanesError(
        "CHECKS_BLOCKED",
        "Required checks are not passing",
        checked.results,
      );
    block("Required checks are not passing");
  }
  const verified = await verification(ctx, lane, ev);
  if (report && verified.length) report.verified = verified;
  if (report) {
    const sensitive = await sensitiveChanges(ctx, ev);
    if (sensitive.length) report.sensitiveChanges = sensitive;
    if (ctx.config.review.roundLimit)
      report.rounds = await inspect(async () =>
        roundsOf(ctx, lane, await publicReviews(ctx, lane)),
      );
  }
  for (const { check, required, state } of verified)
    if (required && state !== "pass")
      block(
        state === "fail"
          ? `Check ${check} failed on this revision`
          : `Check ${check} has not run on this revision; run tracks verify ${lane.id}`,
      );
  if (!ctx.host && ctx.config.strategy !== "ff-only")
    block("Local merge supports ff-only");
  if (ctx.host && ctx.config.strategy === "ff-only")
    block("Hosted merge needs the merge, squash or rebase strategy");
  let hostedPushDigest: string | undefined;
  if (ctx.host) {
    if (ctx.config.strategy === "rebase")
      await sourceTrees(ctx, ev.base, ev.head);
    const remote = await assertRemote(ctx, true);
    const url = await ctx.git.exec(["remote", "get-url", "--push", remote]);
    hostedPushDigest = pushDigest(ctx, remote, url);
  }
  const localRef = lane.target.ref.startsWith("refs/heads/")
    ? lane.target.ref
    : `refs/heads/${lane.target.ref}`;
  const preflight = async (): Promise<void> => {
    const fresh = await evidence(ctx, lane);
    const policy = await ctx.policy();
    if (
      fresh.evidence.signature !== ev.signature ||
      policy.policyDigest !== ctx.policyDigest
    )
      fail("Revision or trusted policy changed during merge checks");
    const gh = ctx.host;
    if (gh) {
      if (!p) return;
      await gh.requireProtectedBase(
        p.base,
        ctx.config.strategy as MergeStrategy,
        ctx.config.requireCurrentBase,
      );
      const tip = await gh.branchHead(p.base);
      if (ctx.config.requireCurrentBase) {
        if (tip !== ev.base) fail(`Remote base has advanced; run tracks sync ${lane.id}`);
      } else {
        // The host's base may have moved, but only forward, and only so that the same patch lands.
        const remote = await assertRemote(ctx, false);
        const url = await ctx.git.exec(["remote", "get-url", "--push", remote]);
        await ensureCommit(ctx, url, tip);
        if (
          !(await ctx.git.isAncestor(ev.base, tip)) ||
          (await ctx.git.exec(["merge-base", tip, ev.head])) !== ev.mergeBase
        )
          fail("Remote base no longer matches the reviewed change; sync first");
        if (!(await mergedTree(ctx, tip, ev.head)))
          fail("Track conflicts with the remote base; sync first");
      }
      if (report && p.draft) return;
      const current = await currentPull(ctx, lane, ev.head, ev.base, true);
      if (lane.pending?.kind === "merge" && !report)
        await verifyReviews(current);
    } else {
      if (ctx.config.requirePublication) {
        const remote = await assertRemote(ctx, true);
        const pushUrl = await ctx.git.exec([
          "remote",
          "get-url",
          "--push",
          remote,
        ]);
        const observed = await ctx.git.exec(
          ["ls-remote", "--heads", "--", pushUrl, `refs/heads/${lane.branch}`],
          lane.path,
        );
        if (observed !== `${ev.head}\trefs/heads/${lane.branch}`)
          fail("Published branch has changed");
      }
      if ((await ctx.git.resolve(localRef)) !== ev.base)
        fail("Local base has advanced");
      const tree = (await ctx.git.worktrees()).find(
        (t) => t.branch === localRef || t.branch === lane.target.ref,
      );
      if (
        tree &&
        (!(await ctx.git.clean(tree.path)) ||
          (await ctx.git.resolve("HEAD", tree.path)) !== ev.base)
      )
        fail("Base worktree is dirty or advanced");
    }
  };
  await preflight();
  return { ev, reviews, checked, p, text, message, localRef, hostedPushDigest, preflight };
}

// Somebody merged the pull request on the host itself. That is a fact to record, not a merge to
// judge, so this checks only that exactly this track landed.
export async function recordMerged(ctx: Context, id: string, asked = true) {
  const lane = laneFor(ctx, id);
  if (!ctx.host || lane.phase !== "active" || !lane.publication?.number)
    return undefined;
  let p: Pull;
  try {
    p = await ctx.host.pull(lane.publication.number);
  } catch (error) {
    if (asked) throw error;
    // The caller has a better error than this one.
    return undefined;
  }
  if (!p.merged || !p.mergeSha) return undefined;
  await assertOwner(ctx, lane);
  if (p.branch !== lane.branch || !eq(p.headRepository, ctx.config.repository!))
    fail("Pull request identity does not match");
  if (activeTarget(ctx, lane) !== p.base)
    fail(`Pull request ${p.number} was merged into ${p.base}, not into the base of this track`);
  const head = existsSync(lane.path)
    ? await assertCheckout(ctx, lane, true)
    : await ctx.git.resolve(`refs/heads/${lane.branch}`);
  if (
    head !== p.head &&
    !((await obtain(ctx, p.head)) && (await ctx.git.isAncestor(head, p.head)))
  )
    fail(
      `Pull request ${p.number} was merged at ${p.head}, but this track is at ${head}; move the other commits to a new track`,
    );
  const remote = await assertRemote(ctx, true);
  const url = await ctx.git.exec(["remote", "get-url", "--push", remote]);
  const tip = await remoteTip(ctx, url, p.base, ctx.git.root);
  if (!tip) return fail("The base is gone from the remote");
  await ensureCommit(ctx, url, tip);
  await ensureCommit(ctx, url, p.mergeSha);
  if (!(await ctx.git.isAncestor(p.mergeSha, tip)))
    fail("The base does not contain the merge that the host reports");
  const result = {
    head,
    result: p.mergeSha,
    note: `Pull request ${p.number} was already merged on the host. Tracks did not check its reviews or checks`,
  };
  if (ctx.options.dryRun) return { dryRun: true, ...result };
  const finished = await finishIssue(ctx, lane);
  lane.phase = "merged";
  const onto = await landedOnto(ctx, p.mergeSha, p.head);
  lane.merged = { head, result: p.mergeSha, ...(onto ? { onto } : {}) };
  delete lane.hold;
  ctx.save(id);
  return { ...result, ...finished };
}
// The base commit under the result: as many commits back as a rebase made, or the one before.
async function landedOnto(ctx: Context, result: string, head: string) {
  const tree = await ctx.git.exec(["rev-parse", `${result}^{tree}`]);
  const count = await ctx.git.exec(["rev-list", "--count", "--no-merges", `${result}^..${head}`]);
  for (const back of new Set([Number(count), 1])) {
    const found = await ctx.git.run(["rev-parse", "--verify", "--quiet", `${result}~${back}`]);
    const onto = found.out.toString("utf8").trim();
    if (found.code === 0 && back && (await mergedTree(ctx, onto, head)) === tree)
      return onto;
  }
  return undefined;
}
const activeTarget = (ctx: Context, lane: Lane) =>
  lane.parent && ctx.state.lanes[lane.parent]?.phase === "active"
    ? undefined
    : ctx.config.base;

export async function merge(
  ctx: Context,
  id: string,
  input: { report?: string } = {},
) {
  const lane = laneFor(ctx, id);
  let prepared: Awaited<ReturnType<typeof prepareMerge>>;
  try {
    prepared = await prepareMerge(ctx, lane);
  } catch (error) {
    const recorded = await recordMerged(ctx, id, false);
    if (recorded) return recorded;
    throw error;
  }
  const { ev, reviews, checked, p, text, message, localRef, hostedPushDigest, preflight } =
    prepared;
  if (!reviews || !checked) return fail("Merge assessment incomplete");
  const { delivery } = ctx.config;
  if (input.report !== undefined && !delivery.receipt)
    throw new LanesError("USAGE", "--report needs receipt in the policy's [delivery]");
  const report =
    input.report === undefined ? undefined : parseReport(input.report, ev.head);
  if (p) await leaveReceipt(ctx, lane, ev, p, reviews.approvals, report);
  if (ctx.options.dryRun)
    return {
      dryRun: true,
      head: ev.head,
      base: ev.base,
      reviews,
      checks: checked.results,
    };
  begin(ctx, {
    kind: "merge",
    laneId: id,
    before: ev.head,
    target: lane.target,
    publication: lane.publication,
    operationId: randomUUID(),
    scopeDigest: scopeDigest(ctx),
    pushDigest: hostedPushDigest,
    mergeStrategy: ctx.host
      ? (ctx.config.strategy as MergeStrategy)
      : undefined,
  });
  let result: string;
  let onto = ev.base;
  const gh = ctx.host;
  // Nothing has been changed until this passes, so a refusal needs no recovery.
  const recheck = async () => {
    try {
      await preflight();
    } catch (e) {
      complete(ctx, lane);
      throw e;
    }
  };
  if (gh) await recheck();
  if (gh) {
    result = (
      await gh.merge(
        p!.number,
        ev.head,
        ctx.config.strategy as MergeStrategy,
        {
          base: p!.base,
          ...(ctx.config.requireCurrentBase ? { baseHead: ev.base } : {}),
        },
        message,
      )
    ).sha;
    const merged = await gh.pull(p!.number);
    if (
      !merged.merged ||
      merged.state !== "closed" ||
      merged.head !== ev.head ||
      merged.mergeSha !== result ||
      merged.branch !== lane.branch ||
      merged.base !== p!.base ||
      !eq(merged.headRepository, ctx.config.repository!) ||
      !eq(merged.baseRepository, ctx.config.repository!)
    )
      fail("Merge result could not be verified");
    onto = await verifyHostedResult(
      ctx,
      lane,
      ev.base,
      ev.head,
      result,
      ctx.config.strategy as MergeStrategy,
      hostedPushDigest!,
    );
  } else {
    // Local merges of different tracks move the same branch.
    result = await ctx.exclusive("base", async () => {
      await recheck();
      const tree = (await ctx.git.worktrees()).find(
        (t) => t.branch === localRef || t.branch === lane.target.ref,
      );
      if (tree) await ctx.git.exec(["merge", "--ff-only", ev.head], tree.path);
      else await ctx.git.exec(["update-ref", localRef, ev.head, ev.base]);
      return ctx.git.resolve(localRef);
    });
    if (result !== ev.head) fail("Local merge result could not be verified");
  }
  const finished = await finishIssue(ctx, lane, text);
  lane.phase = "merged";
  lane.merged = { head: ev.head, result, onto };
  complete(ctx, lane);
  return { head: ev.head, result, ...finished };
}
export async function recoverDelivery(ctx: Context, pending: Pending) {
  const lane = laneFor(ctx, pending.laneId);
  if (!pending.scopeDigest || pending.scopeDigest !== scopeDigest(ctx))
    return fail("Delivery scope changed or journal lacks scope identity");
  if (
    pending.target &&
    (lane.target.ref !== pending.target.ref ||
      lane.target.sha !== pending.target.sha)
  )
    return fail("Track target differs from pending operation");
  if (pending.kind === "review" && pending.receipt) {
    const actor = await actorFor(ctx.git, ctx.options.actor);
    if (
      !eq(actor, lane.owner) &&
      (!ctx.host ||
        !eq(await ctx.host.authenticatedActor(), pending.receipt.reviewer))
    )
      fail("Only owner or authenticated reviewer may recover review");
  } else await assertOwner(ctx, lane);
  if (ctx.options.dryRun)
    return { dryRun: true, kind: pending.kind, id: lane.id };
  const gh = ctx.host;
  if (pending.kind === "publish" && pending.before && pending.target) {
    const remote = await assertRemote(ctx, true);
    const pushUrl = await ctx.git.exec(["remote", "get-url", "--push", remote]);
    if (
      !pending.pushDigest ||
      pending.priorTip === undefined ||
      pending.pushDigest !== pushDigest(ctx, remote, pushUrl)
    )
      return fail(
        "Publication destination changed or journal lacks destination identity",
      );
    const observed = await remoteTip(ctx, pushUrl, lane.branch, lane.path);
    if (observed !== pending.before) {
      if (observed === pending.priorTip) {
        complete(ctx, lane);
        return { recovered: "no-effect" };
      }
      return fail(
        "Remote branch differs from pending publication and prior tip",
      );
    }
    let publication: Lane["publication"] = {
      head: pending.before,
      base: pending.target.sha,
    };
    if (gh) {
      const p = await gh.findPull(lane.branch);
      if (!p) {
        complete(ctx, lane);
        return { recovered: "branch-pushed" };
      }
      // The base may have moved since. Later commands compare it again.
      checkPull(ctx, lane, p, pending.before, undefined);
      publication = { ...publication, number: p.number, url: p.url };
    }
    lane.publication = publication;
    complete(ctx, lane);
    return { recovered: "published", publication };
  }
  if (
    pending.kind === "review" &&
    gh &&
    pending.publication?.number &&
    pending.receipt &&
    pending.before &&
    pending.operationId &&
    pending.target
  ) {
    const p = await gh.pull(pending.publication.number);
    if (
      !eq(p.headRepository, ctx.config.repository!) ||
      !eq(p.baseRepository, ctx.config.repository!)
    )
      fail("Pull request identity does not match pending review");
    const reviews = await gh.reviews(p.number);
    const operationMarker = `lanes-operation/v1 ${pending.operationId}`;
    const marked = reviews.filter((r) =>
      r.body.split(/\r?\n/).includes(operationMarker),
    );
    const matches = marked.filter(
      (r) =>
        eq(r.reviewer, pending.receipt!.reviewer) &&
        r.head === pending.before &&
        trailer(r.body, pending.receipt!.signature) &&
        r.state.toUpperCase() ===
          (pending.receipt!.verdict === "approve"
            ? "APPROVED"
            : "CHANGES_REQUESTED"),
    );
    if (marked.length === 0 && pending.rejectionStatus !== undefined) {
      complete(ctx, lane);
      return { recovered: "no-effect" };
    }
    if (marked.length !== 1 || matches.length !== 1)
      fail("Review outcome is unknown");
    complete(ctx, lane);
    return { recovered: "reviewed", verdict: pending.receipt.verdict };
  }
  if (
    pending.kind === "ready" &&
    gh &&
    pending.publication?.number &&
    pending.before &&
    pending.target
  ) {
    const p = await gh.pull(pending.publication.number);
    // The outcome of ready (draft to ready) does not depend on the pull
    // request staying open or on base and head staying put, so recovery
    // verifies identity only.
    if (
      p.number !== pending.publication.number ||
      p.branch !== lane.branch ||
      !eq(p.headRepository, ctx.config.repository!) ||
      !eq(p.baseRepository, ctx.config.repository!)
    )
      fail("Pull request identity does not match pending ready");
    complete(ctx, lane);
    return {
      recovered: p.draft ? "no-effect" : "ready",
      state: p.merged ? "merged" : p.state,
    };
  }
  if (pending.kind === "merge" && pending.before && pending.target) {
    let result: string;
    let onto = pending.target.sha;
    if (gh && pending.publication?.number) {
      const p = await gh.pull(pending.publication.number);
      if (
        p.number !== pending.publication.number ||
        p.branch !== lane.branch ||
        !eq(p.baseRepository, ctx.config.repository!) ||
        !eq(p.headRepository, ctx.config.repository!)
      )
        fail("Pull request identity does not match pending merge");
      // Whatever happened to it since, an unmerged pull request was not merged.
      if (!p.merged) {
        complete(ctx, lane);
        return { recovered: "no-effect" };
      }
      if (
        p.state !== "closed" ||
        p.head !== pending.before ||
        !p.mergeSha ||
        p.base !== pending.target.ref.replace(/^refs\/heads\//, "")
      )
        fail("Merge outcome is unknown");
      if (!pending.mergeStrategy || !pending.pushDigest)
        return fail("Merge journal lacks immutable result identity");
      result = p.mergeSha!;
      onto = await verifyHostedResult(
        ctx,
        lane,
        pending.target.sha,
        pending.before,
        result,
        pending.mergeStrategy,
        pending.pushDigest,
      );
    } else if (!gh) {
      result = await ctx.git.resolve(
        pending.target.ref.startsWith("refs/heads/")
          ? pending.target.ref
          : `refs/heads/${pending.target.ref}`,
      );
      if (result === pending.target.sha) {
        complete(ctx, lane);
        return { recovered: "no-effect" };
      }
      // Later merges can move the base on. This one happened if the base contains it.
      if (!(await ctx.git.isAncestor(pending.before, result))) {
        complete(ctx, lane);
        return { recovered: "no-effect" };
      }
      result = pending.before;
    } else return fail("Merge outcome is unknown");
    const finished = await finishIssue(ctx, lane);
    lane.phase = "merged";
    lane.merged = { head: pending.before, result, onto };
    complete(ctx, lane);
    return { recovered: "merged", result, ...finished };
  }
  return fail("Pending delivery operation cannot be safely reconciled");
}
