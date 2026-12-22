import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { trackNames } from "../src/commands/naming";
import { parseConfig } from "../src/platform/config";
import { Store } from "../src/platform/state";
import { run } from "../src/core";

const typed = `[naming]
branch = "{type}/{issue}/{id}"
directory = "{type}-{issue}-{id}"
types = ["feat", "fix"]
required = ["model"]
`;
const config = (extra: string) =>
  parseConfig(`version=1\nbase="main"\n${extra}`, "/repo");

test("names follow the templates and leave out what a track lacks", () => {
  expect(trackNames(config(""), "beat", {})).toEqual({
    branch: "lanes/beat",
    directory: "beat",
  });
  expect(trackNames(config('branchPrefix="work/"'), "beat", {}).branch).toBe("work/beat");
  const names = (issue?: string) =>
    trackNames(config(typed), "beat", { type: "fix", issue });
  expect(names("12")).toEqual({ branch: "fix/12/beat", directory: "fix-12-beat" });
  expect(names()).toEqual({ branch: "fix/beat", directory: "fix--beat" });
  expect(config(typed).naming.required.sort()).toEqual(["model", "type"]);
});

test("naming policy is strict", () => {
  for (const extra of [
    'branchPrefix="{id}/"',
    'branchPrefix="work/"\n[naming]\nbranch="x/{id}"',
    '[naming]\nbranch="fixed"',
    '[naming]\nbranch="{id}/{id}"',
    '[naming]\nbranch="{name}/{id}"',
    '[naming]\nbranch="a b/{id}"',
    '[naming]\ndirectory="a/{id}"',
    '[naming]\ndirectory="../{id}"',
    '[naming]\ntypes=["Fix"]',
    '[naming]\nrequired=["owner"]',
    '[naming]\nother="x"',
  ])
    expect(() => config(extra)).toThrow();
});

async function scenario(
  policy: string,
  body: (h: {
    root: string;
    repo: string;
    git: (cwd: string, ...args: string[]) => string;
    as: (command: Parameters<typeof run>[0], actor?: string) => Promise<any>;
    commit: (cwd: string, file: string, text?: string) => Promise<string>;
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tracks-naming-")));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (cwd: string, ...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (p.status !== 0) throw new Error(p.stderr);
    return p.stdout.trim();
  };
  const commit = async (cwd: string, file: string, text = file) => {
    await writeFile(join(cwd, file), `${text}\n`);
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", file);
    return git(cwd, "rev-parse", "HEAD");
  };
  try {
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.test");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    await commit(repo, "lanes.toml", `version=1\nbase="main"\napprovals=0\n${policy}`);
    await body({
      root,
      repo,
      git,
      commit,
      as: (command, actor = "owner") => run(command, { cwd: repo, actor }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a track opens under its names and records what it is for", () =>
  scenario(typed, async ({ repo, as }) => {
    const id = "beat";
    await expect(as({ kind: "open", id })).rejects.toThrow("requires --type");
    await expect(as({ kind: "open", id, type: "fix" })).rejects.toThrow("requires --model");
    await expect(
      as({ kind: "open", id, type: "docs", model: "m1" }),
    ).rejects.toThrow("one of feat, fix");
    await expect(
      as({ kind: "open", id, type: "fix", model: "m1", issue: "../x" }),
    ).rejects.toThrow("--issue must be");
    const opened = await as({ kind: "open", id, type: "fix", issue: "12", model: "glm-5.3" });
    expect(opened.branch).toBe("fix/12/beat");
    expect(basename(opened.path)).toBe("fix-12-beat");
    expect(new Store(join(repo, ".git")).read().lanes.beat).toMatchObject({
      type: "fix",
      issue: "12",
      model: "glm-5.3",
    });
    expect((await as({ kind: "merge", id })).head).toBeTruthy();
    await as({ kind: "cleanup", id });
    expect(existsSync(opened.path)).toBe(false);
  }), 60000);

test("a checkout somebody else made is adopted where it is", () =>
  scenario("", async ({ root, repo, git, as, commit }) => {
    const path = join(root, "elsewhere");
    git(repo, "worktree", "add", "-q", "-b", "agent/old/thing", path);
    const head = await commit(path, "work.txt");
    git(repo, "worktree", "add", "-q", "-b", "policy", join(root, "rules"));
    git(repo, "config", "lanes.policyRef", "refs/heads/policy");
    await expect(
      as({ kind: "claim", id: "rules", path: join(root, "rules") }),
    ).rejects.toThrow("policy branch");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    await expect(as({ kind: "claim", id: "thing" })).rejects.toThrow("No eligible");
    await expect(as({ kind: "claim", id: "thing", path: repo })).rejects.toThrow("primary");
    await expect(
      as({ kind: "claim", id: "thing", path: join(root, "nowhere") }),
    ).rejects.toThrow("No eligible");
    const claimed = await as({ kind: "claim", id: "thing", path, issue: "7" });
    expect(claimed).toMatchObject({ branch: "agent/old/thing", head });
    await expect(as({ kind: "claim", id: "again", path })).rejects.toThrow("another track");
    await expect(
      as({ kind: "claim", id: "thing", issue: "8" }),
    ).rejects.toThrow("details are fixed");
    expect((await as({ kind: "merge", id: "thing" })).result).toBe(head);
    // A base that moved past the checkout is refused, because approvals here need a current base.
    git(repo, "worktree", "add", "-q", "-b", "late", join(root, "late"), "main~1");
    await expect(
      as({ kind: "claim", id: "late", path: join(root, "late") }),
    ).rejects.toThrow("current base");
  }), 60000);
