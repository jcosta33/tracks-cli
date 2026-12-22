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
test("store serializes and persists across instances", async () => {
  const { dir } = await repo();
  try {
    const g = await discoverGit(dir);
    const a = new Store(g.commonDir);
    const b = new Store(g.commonDir);
    const sequence: string[] = [];
    await Promise.all([
      a.locked(async (s, save) => {
        sequence.push("a");
        await new Promise((r) => setTimeout(r, 75));
        s.lanes.one = {
          id: "one",
          branch: "one",
          path: "/tmp/one",
          owner: "a",
          target: { ref: "main", sha: "abc" },
          phase: "active",
          reviews: [],
        };
        save();
        sequence.push("a done");
      }),
      b.locked(async (s) => {
        sequence.push("b");
        expect(s.lanes.one?.id).toBe("one");
      }),
    ]);
    expect(sequence).toEqual(["a", "a done", "b"]);
    expect(a.read().lanes.one?.owner).toBe("a");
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
    const adapters = {
      host: (config: Parameters<typeof hostFor>[0]) =>
        hostFor(config, { cwd: dir }),
      trackerAuthenticated,
    };
    const result = await doctor(g, adapters);
    expect(result.issues).toContain("Configured GitHub remote is missing");
    expect(result.issues).toContain(
      "GitHub token environment variable is missing",
    );
    const controller = new AbortController();
    controller.abort();
    const cancelled = await discoverGit(dir);
    Object.defineProperty(cancelled, "signal", { value: controller.signal });
    await expect(doctor(cancelled, adapters)).rejects.toMatchObject({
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
