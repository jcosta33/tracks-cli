import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Check } from "../platform/config";
import { execute } from "../platform/process";
import type { Lane, Verification } from "../platform/state";
import { LanesError } from "../runtime";
import {
  assertCheckout,
  assertCurrent,
  assertOwner,
  laneFor,
  type Context,
} from "./context";

const definition = (check: Check) =>
  createHash("sha256")
    .update(JSON.stringify([check.command, check.paths, check.timeoutSeconds]))
    .digest("hex");

async function changedFiles(ctx: Context, base: string, head: string): Promise<string[]> {
  const mergeBase = await ctx.git.exec(["merge-base", base, head]);
  const raw = await ctx.git.exec([
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    mergeBase,
    head,
    "--",
  ]);
  return raw.split("\0").filter(Boolean);
}
const covers = (check: Check, files: string[]) =>
  !check.paths.length ||
  files.some((file) => check.paths.some((path) => file.startsWith(path)));

// Runs checks on the committed revision and records each result, passed or not.
export async function runChecks(
  ctx: Context,
  lane: Lane,
  checks: Check[],
  revision: { base: string; head: string },
  text: { title?: string; body?: string } = {},
): Promise<Verification[]> {
  if (!checks.length) return [];
  const { base, head } = revision;
  const files = await changedFiles(ctx, base, head);
  const logs = join(ctx.git.commonDir, "lanes", "checks");
  mkdirSync(logs, { recursive: true });
  const results: Verification[] = [];
  for (const check of checks.filter((c) => covers(c, files))) {
    const log = join(logs, `${lane.id}-${check.name}.log`);
    const { tail, ...result } = await execute(check.command, {
      cwd: lane.path,
      env: { TRACKS_ID: lane.id, TRACKS_BASE: base, TRACKS_HEAD: head },
      input: JSON.stringify({
        id: lane.id,
        type: lane.type,
        issue: lane.issue,
        base,
        head,
        files,
        ...text,
      }),
      timeoutMs: check.timeoutSeconds * 1000,
      log,
      signal: ctx.options.signal,
    });
    // What passed must be the committed revision, not something the check left in its place.
    let moved: unknown;
    try {
      if ((await assertCheckout(ctx, lane, true)) !== head)
        throw new LanesError("lane_state", "The track has another commit now");
    } catch (error) {
      moved = error;
    }
    const record: Verification = {
      check: check.name,
      definition: definition(check),
      head,
      ...result,
      ...(moved ? { code: null } : {}),
      at: new Date().toISOString(),
    };
    lane.verified = [
      ...(lane.verified ?? []).filter((v) => v.check !== check.name),
      record,
    ];
    ctx.save(lane.id);
    results.push(record);
    if (moved)
      throw new LanesError(
        "CHECK_FAILED",
        `Check ${check.name} changed the track: ${(moved as Error).message}`,
        { ...record, log, output: tail },
      );
    if (record.code !== 0)
      throw new LanesError(
        "CHECK_FAILED",
        `Check ${check.name} ${
          record.timedOut
            ? `took longer than ${check.timeoutSeconds} seconds`
            : record.code === null
              ? "could not run"
              : `failed with exit code ${record.code}`
        }`,
        { ...record, log, output: tail },
      );
  }
  return results;
}
// Every check the revision needs, with its result if Tracks has one for exactly this revision.
export async function verification(
  ctx: Context,
  lane: Lane,
  revision: { base: string; head: string },
) {
  if (!ctx.config.checks.length) return [];
  const files = await changedFiles(ctx, revision.base, revision.head);
  return ctx.config.checks
    .filter((check) => covers(check, files))
    .map((check) => {
      const run = lane.verified?.find(
        (v) =>
          v.check === check.name &&
          v.head === revision.head &&
          v.definition === definition(check),
      );
      return {
        check: check.name,
        required: check.required,
        state: !run ? "missing" : run.code === 0 ? "pass" : "fail",
        ...(run ? { run } : {}),
      };
    });
}
export async function verify(ctx: Context, id: string, name?: string) {
  const lane = laneFor(ctx, id);
  await assertOwner(ctx, lane);
  const checks = ctx.config.checks.filter((c) => !name || c.name === name);
  if (!checks.length)
    throw new LanesError(
      "USAGE",
      name ? `Policy has no check named ${name}` : "Policy names no checks",
    );
  const { head, target } = await assertCurrent(ctx, lane);
  const revision = { base: target.sha, head };
  if (ctx.options.dryRun)
    return { dryRun: true, head, checks: await verification(ctx, lane, revision) };
  return { head, results: await runChecks(ctx, lane, checks, revision) };
}
