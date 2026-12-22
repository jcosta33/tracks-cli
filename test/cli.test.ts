import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";
const cli = resolve(import.meta.dir, "../src/cli.ts");
function cmd(cwd: string, bin: string, args: string[]) {
  return spawnSync(bin, args, { cwd, encoding: "utf8" });
}
function git(cwd: string, ...args: string[]) {
  const r = cmd(cwd, "git", args);
  if (r.status) throw new Error(r.stderr);
  return r.stdout.trim();
}
function tracks(cwd: string, ...args: string[]) {
  const r = cmd(cwd, process.execPath, [cli, "--json", ...args]);
  if (r.error || r.signal || r.status === null || !r.stdout.trim()) {
    throw new Error(
      `tracks subprocess failed: status=${r.status}, signal=${r.signal}, error=${r.error?.message}, stderr=${r.stderr}`,
    );
  }
  return { status: r.status, body: JSON.parse(r.stdout) };
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "lanes-test-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Tester");
  git(dir, "config", "user.email", "tester@example.com");
  writeFileSync(join(dir, "file"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  expect(tracks(dir, "init", "--skip-skill").status).toBe(0);
  git(dir, "add", "lanes.toml");
  git(dir, "commit", "-m", "policy");
  return dir;
}
test("human output uses track while JSON keeps its existing status field", () => {
  const d = setup();
  try {
    const status = cmd(d, process.execPath, [cli, "status"]);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("tracks: []");
    expect(tracks(d, "status").body.result.lanes).toEqual([]);
    expect(tracks(d, "open").body.error.message).toContain("track ID");
    expect(tracks(d, "claim", "INVALID").body.error.message).toContain("Track ID");
    expect(tracks(d, "readiness", "missing").body.error.message).toContain("Unknown track");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
test("strict parsing returns structured errors", () => {
  const d = setup();
  try {
    for (const a of [
      ["open"],
      ["status", "extra"],
      ["status", "--bogus"],
      ["status", "--json"],
      ["open", "a", "--parent"],
    ]) {
      const r = tracks(d, ...a);
      expect(r.status).not.toBe(0);
      expect(r.body.ok).toBe(false);
      expect(r.body.error.code).toBe("USAGE");
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
test("dry run, concurrent reservation, stacking and conflict recovery", async () => {
  const d = setup();
  try {
    const before = git(d, "status", "--porcelain");
    expect(tracks(d, "open", "dry", "--dry-run").body.result.dryRun).toBe(true);
    expect(git(d, "status", "--porcelain")).toBe(before);
    expect(git(d, "branch", "--list", "lanes/dry")).toBe("");
    const run = (actor: string) =>
      new Promise<number | null>((resolve) => {
        const p = spawn(
          process.execPath,
          [cli, "--json", "--actor", actor, "open", "race"],
          { cwd: d, stdio: "ignore" },
        );
        p.on("close", resolve);
      });
    const outcomes = await Promise.all([run("one"), run("two")]);
    expect(outcomes.filter((x) => x === 0)).toHaveLength(1);
    expect(tracks(d, "open", "parent").status).toBe(0);
    const parent = join(d + "-lanes", "parent");
    expect(tracks(d, "open", "child", "--parent", "parent").status).toBe(0);
    writeFileSync(join(parent, "parent-file"), "new");
    git(parent, "add", ".");
    git(parent, "commit", "-m", "parent change");
    expect(tracks(d, "checks", "child").body.result.passed).toBe(false);
    expect(tracks(d, "sync", "child").status).toBe(0);
    expect(tracks(d, "open", "conflict").status).toBe(0);
    const lane = join(d + "-lanes", "conflict");
    writeFileSync(join(lane, "file"), "lane\n");
    git(lane, "add", ".");
    git(lane, "commit", "-m", "lane change");
    writeFileSync(join(d, "file"), "base change\n");
    git(d, "add", ".");
    git(d, "commit", "-m", "base change");
    expect(tracks(d, "sync", "conflict").status).not.toBe(0);
    // The interrupted track waits for recovery. Other tracks carry on.
    expect(tracks(d, "sync", "conflict").body.error.code).toBe("PENDING_OPERATION");
    expect(tracks(d, "open", "unaffected").status).toBe(0);
    expect(tracks(d, "status").body.result.pending).toMatchObject([
      { kind: "sync", laneId: "conflict" },
    ]);
    git(lane, "merge", "--abort");
    const recovered = tracks(d, "recover", "conflict");
    expect(recovered.status).toBe(0);
    expect(recovered.body.result.disposition).toBe("aborted");
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(d + "-lanes", { recursive: true, force: true });
  }
}, 30000);

test("core reports progress and pre-aborted cancellation", async () => {
  const { run } = await import("../src/core");
  const d = setup();
  try {
    const events: Array<{ step: string; laneId?: string }> = [];
    await run(
      { kind: "status" },
      { cwd: d, onProgress: (e) => events.push(e) },
    );
    expect(events.map((e) => e.step)).toEqual([
      "status:start",
      "status:complete",
    ]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      run(
        { kind: "open", id: "cancelled" },
        {
          cwd: d,
          signal: controller.signal,
          onProgress: (e) => events.push(e),
        },
      ),
    ).rejects.toMatchObject({ code: "CANCELLED" });
    expect(events.slice(-2)).toEqual([
      { step: "open:start", laneId: "cancelled" },
      { step: "open:failure", laneId: "cancelled" },
    ]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("local readiness separates review evidence from approval", () => {
  const d = setup();
  try {
    expect(tracks(d, "open", "example").status).toBe(0);
    const ready = () => tracks(d, "readiness", "example").body.result;
    expect(ready()).toMatchObject({
      ready: false,
      identity: "local-label",
      requiredApprovals: 1,
      reviews: { approvals: 0, blocked: false },
    });
    const signature = tracks(d, "review", "example").body.result.evidence
      .signature;
    const args = [
      "review",
      "example",
      "--verdict",
      "approve",
      "--signature",
      signature,
    ];
    const summary = {
      scope: "Diff",
      checks: "Suite",
      limitations: "No live host",
    };
    expect(tracks(d, ...args).status).not.toBe(0);
    expect(
      tracks(d, ...args, "--actor", "peer", "--summary", "{}").status,
    ).not.toBe(0);
    expect(
      tracks(
        d,
        ...args,
        "--actor",
        "peer",
        "--summary",
        JSON.stringify(summary),
      ).status,
    ).toBe(0);
    expect(tracks(d, "status").body.result.lanes[0].reviews[0].summary).toEqual(
      summary,
    );
    expect(ready().ready).toBe(true);
    expect(tracks(d, "merge", "example", "--dry-run").status).toBe(0);
    const work = join(d + "-lanes", "example");
    writeFileSync(join(work, "file"), "changed");
    expect(ready().ready).toBe(false);
    git(work, "commit", "-am", "changed");
    expect(ready().reviews.approvals).toBe(0);
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(d + "-lanes", { recursive: true, force: true });
  }
}, 30000);

test("ready is a registered command with strict parsing and a provider guard", () => {
  const d = setup();
  try {
    const missing = tracks(d, "ready");
    expect(missing.status).not.toBe(0);
    expect(missing.body.error.code).toBe("USAGE");
    expect(missing.body.error.message).toBe("Exactly one track ID is required");
    const bogus = tracks(d, "ready", "x", "--bogus");
    expect(bogus.status).not.toBe(0);
    expect(bogus.body.error.code).toBe("USAGE");
    expect(bogus.body.error.message).toContain("Unknown option");
    for (const option of [["--title", "t"], ["--body", "b"]]) {
      const extra = tracks(d, "ready", "x", ...option);
      expect(extra.status).not.toBe(0);
      expect(extra.body.error.code).toBe("USAGE");
      expect(extra.body.error.message).toContain("not valid for ready");
    }
    expect(tracks(d, "open", "x").status).toBe(0);
    const local = tracks(d, "ready", "x", "--non-interactive");
    expect(local.status).not.toBe(0);
    expect(local.body.ok).toBe(false);
    expect(local.body.error.code).toBe("DELIVERY_BLOCKED");
    expect(local.body.error.message).toBe("Only GitHub tracks have draft pull requests");
    const help = cmd(d, process.execPath, [cli, "--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("publish, ready, review");
    expect(help.stdout).toContain("  sync|ready|findings|resume|checks");
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(d + "-lanes", { recursive: true, force: true });
  }
});
