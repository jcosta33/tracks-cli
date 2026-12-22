import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { discoverGit } from "../src/platform/git";
import { initialize, doctor } from "../src/commands/bootstrap";
import { loadConfig } from "../src/platform/config";
import { hostFor, trackerAuthenticated } from "../src/adapters";
import { skill } from "../src/skill";
import { Store } from "../src/platform/state";
async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "lanes-test-"));
  const git = (...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8",
    });
    if (p.status !== 0) throw Error(p.stderr);
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.test");
  git("config", "user.name", "Test");
  return { dir, git };
}
test("init dry run, repeat, and committed trusted policy", async () => {
  const { dir, git } = await repo();
  try {
    const g = await discoverGit(dir);
    await initialize(g, { dryRun: true });
    expect(await Bun.file(join(dir, "lanes.toml")).exists()).toBe(false);
    expect(
      await Bun.file(join(g.commonDir, "lanes", "state.sqlite")).exists(),
    ).toBe(false);
    await initialize(g, {});
    await initialize(g, {});
    git("add", "lanes.toml");
    git("commit", "-m", "policy");
    await writeFile(join(dir, "lanes.toml"), "version = 99\n");
    expect((await loadConfig(g)).config.base).toBe("main");
    await expect(initialize(g, {})).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("init refuses symlink ancestors", async () => {
  const { dir } = await repo();
  const other = await mkdtemp(join(tmpdir(), "lanes-out-"));
  try {
    await symlink(
      other,
      join(dir, ".agents"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const g = await discoverGit(dir);
    await expect(initialize(g, {})).rejects.toThrow("Symlink");
    expect(
      await Bun.file(join(other, "skills", "tracks", "SKILL.md")).exists(),
    ).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});
const track = (id: string) => ({
  id,
  branch: id,
  path: `/tmp/${id}`,
  owner: "a",
  target: { ref: "main", sha: "abc" },
  phase: "active" as const,
  reviews: [],
});
test("one track's lock serializes, other tracks run and both writes survive", async () => {
  const { dir } = await repo();
  try {
    const g = await discoverGit(dir);
    const a = new Store(g.commonDir);
    const b = new Store(g.commonDir);
    const sequence: string[] = [];
    let other = () => {};
    const ran = new Promise<void>((r) => (other = r));
    await Promise.all([
      a.holding(["one"], async () => {
        sequence.push("a");
        // Ends only if the other track is not held up by this one.
        await ran;
        a.update((s) => void (s.lanes.one = track("one")));
        sequence.push("a done");
      }),
      b.holding(["one"], async () => {
        sequence.push("b");
      }),
      b.holding(["two"], async () => {
        b.update((s) => void (s.lanes.two = track("two")));
        other();
      }),
    ]);
    expect(sequence).toEqual(["a", "a done", "b"]);
    expect(Object.keys(a.read().lanes).sort()).toEqual(["one", "two"]);
    // Opposite orders of the same pair do not deadlock.
    await Promise.all([
      a.holding(["one", "two"], () => new Promise((r) => setTimeout(r, 50))),
      b.holding(["two", "one"], async () => {}),
    ]);
    await expect(
      a.holding(["one"], () => b.holding(["one"], async () => {}, 50)),
    ).rejects.toThrow("Timed out");
    expect(() =>
      a.update((s) => {
        s.lanes.three = track("three");
        throw new Error("refused");
      }),
    ).toThrow("refused");
    expect(a.read().lanes.three).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("a version 1 journal moves to its track", async () => {
  const { dir } = await repo();
  try {
    const g = await discoverGit(dir);
    const store = new Store(g.commonDir);
    store.update(() => {});
    const put = (state: unknown) => {
      const db = new Database(join(g.commonDir, "lanes", "state.sqlite"));
      db.query("UPDATE state SET value=?").run(JSON.stringify(state));
      db.close();
    };
    const lanes = { one: track("one"), two: track("two") };
    const pending = { kind: "sync", laneId: "one", before: "abc" };
    put({ version: 1, lanes, pending });
    expect(store.read()).toMatchObject({
      version: 2,
      lanes: { one: { pending }, two: {} },
    });
    expect(store.read().lanes.two!.pending).toBeUndefined();
    for (const bad of [
      { version: 1, lanes, pending: { ...pending, laneId: "gone" } },
      { version: 1, lanes, pending: { ...pending, kind: "other" } },
      { version: 2, lanes, pending },
      { version: 2, lanes: { one: { ...track("one"), pending: { ...pending, laneId: "two" } } } },
      { version: 3, lanes },
    ]) {
      put(bad);
      expect(() => store.read()).toThrow("State is corrupt");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("config accepts check names with spaces and rejects invalid strategy", async () => {
  const { parseConfig } = await import("../src/platform/config");
  expect(
    parseConfig(
      'version=1\nbase="main"\nrequiredChecks=["Build and test"]\nreviewers=["reviewer@example.test"]',
      "/tmp/project",
    ).requiredChecks,
  ).toEqual(["Build and test"]);
  expect(() =>
    parseConfig('version=1\nbase="main"\nstrategy="rebase"', "/tmp/project"),
  ).toThrow();
});
test("clean fails closed when Git cannot inspect a worktree", async () => {
  const { dir } = await repo();
  try {
    const g = await discoverGit(dir);
    await expect(g.clean(join(dir, "missing"))).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("installed skill is exact, compatible customizations survive, and incompatible markers refuse", async () => {
  const { dir } = await repo();
  try {
    const g = await discoverGit(dir);
    await initialize(g, { base: "trunk" });
    const path = join(dir, ".agents", "skills", "tracks", "SKILL.md");
    expect(skill).toContain("name: tracks\n");
    expect(skill).toContain("`tracks --help`");
    expect(await readFile(path, "utf8")).toBe(skill);
    await initialize(g, {});
    expect(await readFile(path, "utf8")).toBe(skill);
    const custom =
      "---\nname: tracks\n---\n<!-- tracks-skill-version: 1 -->\nCustomized\n";
    await writeFile(path, custom);
    await initialize(g, {});
    expect(await readFile(path, "utf8")).toBe(custom);
    await writeFile(path, custom.replace("version: 1", "version: 2"));
    await expect(initialize(g, {})).rejects.toThrow("Incompatible skill");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("doctor reports local GitHub prerequisites and propagates cancellation", async () => {
  const { dir, git } = await repo();
  const oldGH = process.env.GH_TOKEN,
    oldGitHub = process.env.GITHUB_TOKEN,
    oldTest = process.env.LANES_GITHUB_TEST_TOKEN;
  try {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.LANES_GITHUB_TEST_TOKEN;
    const g = await discoverGit(dir);
    await initialize(g, { skipSkill: true });
    await writeFile(
      join(dir, "lanes.toml"),
      'version=1\nbase="main"\nprovider="github"\nrepository="owner/repo"\n',
    );
    git("add", "lanes.toml");
    git("commit", "-m", "policy");
    const adapters = (git: typeof g) => ({
      host: (config: Parameters<typeof hostFor>[0]) =>
        hostFor(config, { cwd: dir }),
      trackerAuthenticated,
      policy: () => loadConfig(git),
    });
    const result = await doctor(g, adapters(g));
    expect(result.issues).toContain("Configured GitHub remote is missing");
    expect(result.issues).toContain(
      "GitHub token environment variable is missing",
    );
    const controller = new AbortController();
    controller.abort();
    const cancelled = await discoverGit(dir);
    Object.defineProperty(cancelled, "signal", { value: controller.signal });
    await expect(doctor(cancelled, adapters(cancelled))).rejects.toMatchObject({
      code: "CANCELLED",
    });
  } finally {
    if (oldGH !== undefined) process.env.GH_TOKEN = oldGH;
    else delete process.env.GH_TOKEN;
    if (oldGitHub !== undefined) process.env.GITHUB_TOKEN = oldGitHub;
    else delete process.env.GITHUB_TOKEN;
    if (oldTest !== undefined) process.env.LANES_GITHUB_TEST_TOKEN = oldTest;
    else delete process.env.LANES_GITHUB_TEST_TOKEN;
    await rm(dir, { recursive: true, force: true });
  }
});
