import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stats } from "../src/commands/stats";
import { run } from "../src/core";
import { heldElsewhere } from "../src/platform/git";
import type { Step } from "../src/platform/history";

async function repository(
  body: (h: {
    cwd: string;
    common: string;
    git: (...args: string[]) => string;
    as: (command: Parameters<typeof run>[0], actor?: string) => Promise<any>;
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tracks-history-")));
  const cwd = join(root, "repo");
  const git = (...args: string[]) => {
    const p = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (p.status) throw new Error(p.stderr);
    return p.stdout.trim();
  };
  try {
    spawnSync("git", ["init", "-q", "-b", "main", cwd]);
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.test");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(cwd, "lanes.toml"), 'version=1\nbase="main"\n');
    git("add", ".");
    git("commit", "-qm", "policy");
    git("config", "lanes.policyRef", "refs/heads/main");
    const as = (command: Parameters<typeof run>[0], actor = "owner") => run(command, { cwd, actor });
    await body({ cwd, common: join(cwd, ".git"), git, as });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const hour = 3_600_000;
const start = Date.parse("2026-12-01T00:00:00Z");
const at = (hours: number, id: string, step: string, extra: Partial<Step> = {}): Step => ({
  at: new Date(start + hours * hour).toISOString(),
  id,
  step,
  ms: 5,
  ...extra,
});

test("stats measure how tracks move", () => {
  const steps = [
    at(0, "a", "open"),
    at(1, "a", "publish"),
    at(2, "a", "review", { verdict: "request-changes" }),
    at(3, "a", "publish", { replaced: true }),
    at(4, "a", "hold"),
    at(6, "a", "resume"),
    at(7, "a", "review", { verdict: "approve" }),
    at(7, "a", "merge", { code: "CHECKS_BLOCKED" }),
    at(8, "a", "merge"),
    at(300, "b", "open"),
    at(302, "b", "publish"),
    at(303, "b", "hold"),
    at(304, "c", "open"),
    at(305, "c", "retire"),
  ];
  const now = start + 306 * hour;
  expect(stats({ steps, unreadable: 1 }, undefined, now)).toEqual({
    recordedSince: "2026-12-01T00:00:00.000Z",
    tracks: { seen: 3, merged: 1, retired: 1 },
    hours: {
      openToPublish: { tracks: 2, median: 1, slowest: 2 },
      publishToFirstVerdict: { tracks: 1, median: 1, slowest: 1 },
      approvalToMerge: { tracks: 1, median: 1, slowest: 1 },
      openToMerge: { tracks: 1, median: 8, slowest: 8 },
      onHold: { tracks: 2, median: 2, slowest: 3 },
    },
    changesRequested: { total: 1, tracksByRounds: { 1: 1 } },
    pushesOverRunningChecks: 1,
    refusals: { "merge: CHECKS_BLOCKED": 1 },
    unreadableLines: 1,
  });
  expect(stats({ steps, unreadable: 0 }, 2, now).tracks).toEqual({ seen: 2, merged: 0, retired: 1 });
  // A late cleanup or refusal does not bring old results back.
  const late = [...steps, at(305, "a", "cleanup"), at(305, "a", "merge", { code: "X" })];
  const recent = stats({ steps: late, unreadable: 0 }, 2, now);
  expect(recent.tracks).toEqual({ seen: 2, merged: 0, retired: 1 });
  expect(recent.changesRequested.total).toBe(0);
  expect(recent.hours.onHold).toEqual({ tracks: 1, median: 3, slowest: 3 });
  expect(stats({ steps: [], unreadable: 0 }, undefined).tracks.seen).toBe(0);
});

test("steps are recorded, and a history that cannot be written stops nothing", () =>
  repository(async ({ common, as }) => {
    const file = join(common, "lanes", "history.jsonl");
    expect((await as({ kind: "stats" })).tracks.seen).toBe(0);
    await as({ kind: "open", id: "one" });
    await expect(as({ kind: "sync", id: "one" }, "stranger")).rejects.toThrow();
    await as({ kind: "hold", id: "one", reason: "A secret plan" });
    await as({ kind: "status" });
    await expect(as({ kind: "sync", id: "not a slug, secret" })).rejects.toThrow();
    await expect(as({ kind: "sync", id: "unknown" })).rejects.toThrow();
    // Checking the ownership opens nothing.
    await as({ kind: "claim", id: "one" });
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.id, l.step, !!l.code])).toEqual([
      ["one", "open", false],
      ["one", "sync", true],
      ["one", "hold", false],
    ]);
    expect(readFileSync(file, "utf8")).not.toContain("secret");
    appendFileSync(file, '{"half": \n');
    expect(await as({ kind: "stats", days: 1 })).toMatchObject({
      tracks: { seen: 1 },
      unreadableLines: 1,
    });
    rmSync(file);
    mkdirSync(file);
    expect(await as({ kind: "resume", id: "one" })).toMatchObject({ resumed: true });
    await expect(as({ kind: "stats" })).rejects.toMatchObject({ code: "HISTORY_UNREADABLE" });
  }), 60000);

test("doctor reports what slows down or blocks Git", () =>
  repository(async ({ common, git, as }) => {
    const { path } = await as({ kind: "open", id: "one" });
    const before = await as({ kind: "doctor" });
    expect(before.health).toEqual([]);
    const lock = join(common, "packed-refs.lock");
    writeFileSync(lock, "");
    expect((await as({ kind: "doctor" })).health).toEqual([]);
    utimesSync(lock, new Date(), new Date(Date.now() - hour));
    writeFileSync(join(common, "gc.log"), "failed");
    chmodSync(path, 0o755);
    rmSync(path, { recursive: true });
    const after = await as({ kind: "doctor" });
    expect(after.ok).toBe(before.ok);
    expect(after.health).toEqual([
      expect.stringContaining("packed-refs.lock is 60 minutes old"),
      expect.stringContaining("gc.log"),
      expect.stringContaining("1 worktrees"),
    ]);
    rmSync(lock);
    git("worktree", "prune");
  }), 60000);

test("only a command that never started is repeated", () => {
  const denied = "warning: unable to access '.git/config': Permission denied\r\n";
  const fatal = "fatal: unknown error occurred while reading the configuration files\r\n";
  expect(heldElsewhere(["ls-tree"], denied + denied + fatal)).toBe(true);
  expect(heldElsewhere(["worktree", "add"], `Preparing worktree\n${denied}${fatal}`)).toBe(false);
  expect(heldElsewhere(["ls-tree"], denied)).toBe(false);
  expect(heldElsewhere(["worktree", "list", "--porcelain"], "fatal: other")).toBe(true);
  expect(heldElsewhere(["fetch"], "error: could not lock config file .git/config")).toBe(true);
  expect(heldElsewhere(["merge"], "fatal: Unable to create 'x/index.lock': File exists.")).toBe(false);
});

test("many tracks open at once while something else holds Git's configuration", () =>
  repository(async ({ common, as }) => {
    const lock = join(common, "config.lock");
    writeFileSync(lock, "");
    const release = setTimeout(() => rmSync(lock), 400);
    const ids = Array.from({ length: 8 }, (_, i) => `track-${i}`);
    try {
      const { discoverGit } = await import("../src/platform/git");
      const git = await discoverGit(join(common, ".."));
      // All of them end before the folder is removed, so a failure shows its own cause.
      const ended = await Promise.allSettled([
        git.exec(["config", "--local", "test.key", "value"]),
        ...ids.map((id) => as({ kind: "open", id })),
      ]);
      expect(ended.flatMap((x) => (x.status === "rejected" ? [x.reason] : []))).toEqual([]);
      expect(await git.exec(["config", "test.key"])).toBe("value");
    } finally {
      clearTimeout(release);
    }
    const { lanes, pending } = await as({ kind: "status" });
    expect(lanes.map((l: any) => l.error)).toEqual(ids.map(() => undefined));
    expect(pending).toEqual([]);
    expect((await as({ kind: "stats" })).tracks.seen).toBe(8);
  }), 120000);
