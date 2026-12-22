import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/core";
import { approve, scenario } from "./hosting";

const id = "feature";
const base = "requireCurrentBase=false\n";
const has = (git: (cwd: string, ...args: string[]) => string, cwd: string) =>
  git(cwd, "for-each-ref", "--format=%(refname)", "refs/heads/lanes/feature") !== "";

test("a retired track answers its findings and keeps its work", () =>
  scenario("squash", base, async ({ host, as, git, path, repo, bare, commit }) => {
    const head = git(path, "rev-parse", "HEAD");
    const retire = (extra: object = {}, actor = "owner", dryRun = false) =>
      as({ kind: "retire", id, reason: "Done <!-- better\nelsewhere", ...extra }, actor, dryRun);
    await expect(retire({ reason: " " })).rejects.toThrow("--reason");
    await expect(retire({}, "stranger")).rejects.toThrow();
    host.findings = [{ id: "T1", path: "feature.txt", line: 1, text: "Too loud" }];
    await expect(retire()).rejects.toThrow("1 review threads are open");
    for (const bad of [
      "[]",
      "nonsense",
      '[{"thread":"T2","outcome":"x"}]',
      '[{"thread":"T1","outcome":" "}]',
      '[{"thread":"T1","outcome":"x"},{"thread":"T1","outcome":"y"}]',
    ])
      await expect(retire({ findings: bad })).rejects.toThrow("--findings");
    const findings = '[{"thread":"T1","outcome":"Fixed in #7"}]';
    host.others[7] = { state: "open", merged: false };
    await expect(retire({ findings, by: 7 })).rejects.toThrow("has not been merged");
    await expect(retire({ findings, by: 1 })).rejects.toThrow("has not been merged");
    host.others[7] = { state: "closed", merged: true, merge_commit_sha: "c".repeat(40) };
    await writeFile(join(path, "left.txt"), "x");
    await expect(retire({ findings, by: 7 })).rejects.toThrow("dirty");
    await rm(join(path, "left.txt"));
    expect(await retire({ findings, by: 7 }, "owner", true)).toMatchObject({ dryRun: true });
    expect(host.comments).toEqual([]);

    // The answer to the last write is lost, so the outcome has to be looked up.
    host.loseClose = true;
    await expect(retire({ findings, by: 7 })).rejects.toThrow("502");
    expect(await as({ kind: "recover", id })).toMatchObject({ disposition: "completed" });
    expect(host.comments.map((c) => c.body)).toEqual([
      `Closed without merging at ${head}: Done &lt;!-- better elsewhere\n\nReplaced by #7, which merged as ${"c".repeat(40)}.\n\n**Open findings**\n\n- feature.txt:1: Fixed in #7\n\nlanes-retired/v1 {"head":"${head}","by":7}`,
    ]);
    const [lane] = (await as({ kind: "status" })).lanes;
    expect(lane).toMatchObject({ phase: "retired", retired: { head, by: 7 } });
    await expect(as({ kind: "publish", id })).rejects.toThrow("not active");

    // Later commits are on the branch, which stays.
    const later = await commit(path, "afterthought.txt");
    git(repo, "worktree", "lock", path);
    expect((await as({ kind: "cleanup" })).skipped).toEqual([
      { id, reason: expect.stringContaining("locked") },
    ]);
    git(repo, "worktree", "unlock", path);
    expect(await as({ kind: "cleanup" })).toMatchObject({ cleaned: [id], skipped: [] });
    expect(existsSync(path)).toBe(false);
    expect(git(repo, "rev-parse", "lanes/feature")).toBe(later);
    // What never merged is not pruned.
    expect((await as({ kind: "prune" })).branches).toEqual([]);
    await expect(as({ kind: "prune", id })).rejects.toThrow("Only a merged track");
    expect([has(git, repo), has(git, bare)]).toEqual([true, true]);
  }), 120000);

test("an interrupted retirement that changed nothing can be repeated", () =>
  scenario("squash", base, async ({ host, as }) => {
    const stop = new AbortController();
    host.onComment = () => stop.abort();
    const retire = { kind: "retire", id, reason: "Not needed" } as const;
    await expect(as(retire, "owner", false, stop.signal)).rejects.toThrow();
    host.onComment = undefined;
    expect(await as({ kind: "recover", id })).toMatchObject({ disposition: "untouched" });
    await as(retire);
    // The comment that did arrive is not posted twice.
    expect(host.comments).toHaveLength(1);
  }), 120000);

test("a retirement is not finished without its comment", () =>
  scenario("squash", base, async ({ host, as }) => {
    host.findings = [{ id: "T1", path: "feature.txt", line: 1, text: "Too loud" }];
    const retire = {
      kind: "retire",
      id,
      reason: "Not needed",
      findings: '[{"thread":"T1","outcome":"Gone with it"}]',
    } as const;
    host.close();
    host.loseComment = true;
    await expect(as(retire)).rejects.toThrow("502");
    host.loseComment = false;
    expect(await as({ kind: "recover", id })).toMatchObject({
      disposition: "untouched",
      note: expect.stringContaining("comment is missing"),
    });
    await as(retire);
    expect(host.comments[0]!.body).toContain("Gone with it");
  }), 120000);

test("commits that only the pull request has stop a retirement", () =>
  scenario("squash", base, async ({ as, git, path, bare }) => {
    const extra = git(path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "theirs");
    git(path, "push", "-q", bare, `${extra}:refs/heads/lanes/feature`);
    await expect(as({ kind: "retire", id, reason: "x" })).rejects.toThrow("this track lacks");
  }), 120000);

test("a merge made on the host is recorded, cleaned up and pruned", () =>
  scenario("squash", base, async ({ host, as, git, path, repo, bare, commit, moveBase, rewindBase, landByHand }) => {
    const later = await commit(path, "later.txt");
    await moveBase();
    landByHand();
    const landed = git(bare, "rev-parse", "main");
    const all = (dryRun = false) => as({ kind: "cleanup" }, "owner", dryRun);
    // Work that did not land is never thrown away.
    expect((await all()).skipped).toEqual([
      { id, reason: expect.stringContaining(`this track is at ${later}`) },
    ]);
    git(path, "reset", "-q", "--hard", "HEAD^");
    expect(await all(true)).toMatchObject({ dryRun: true, recorded: [id], cleaned: [] });

    git(repo, "config", "core.excludesFile", join(repo, "ignored"));
    await writeFile(join(repo, "ignored"), "prod.env\nscratch/\nnode_modules/\n");
    await writeFile(join(path, "prod.env"), "KEY=1");
    await mkdir(join(path, "node_modules"));
    await writeFile(join(path, "node_modules", "x"), "");
    git(path, "init", "-q", "scratch/nested");
    expect(await all()).toMatchObject({
      recorded: [id],
      cleaned: [],
      skipped: [{ id, reason: expect.stringMatching(/ignored files: prod.env, scratch\/nested\/$/) }],
    });
    expect(existsSync(path)).toBe(true);
    expect(await as({ kind: "cleanup", id }, "owner", true)).toMatchObject({
      ignoredSecrets: ["prod.env"],
    });
    // A commit that only the folder knew about.
    git(path, "checkout", "-q", "--detach");
    const loose = await commit(path, "loose.txt");
    await rm(path, { recursive: true });
    expect((await all()).skipped[0].reason).toContain(loose);
    git(repo, "worktree", "prune");
    expect(await all()).toMatchObject({ cleaned: [id], recorded: [], skipped: [] });
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);

    const prune = async (dryRun = false) => (await as({ kind: "prune" }, "owner", dryRun)).branches;
    host.using = [5];
    expect(await prune(true)).toMatchObject([{ local: "would be deleted", remote: "kept: used by pull request #5" }]);
    expect([has(git, repo), has(git, bare)]).toEqual([true, true]);
    host.using = [];
    rewindBase();
    expect(await prune()).toMatchObject([{ local: "kept: the base no longer has the merge" }]);
    git(bare, "update-ref", "refs/heads/main", landed);
    const head = git(repo, "rev-parse", "lanes/feature");
    git(repo, "push", "-qf", bare, `${later}:refs/heads/lanes/feature`);
    expect(await prune()).toEqual([
      { id, branch: "lanes/feature", local: "deleted", remote: "kept: has other commits" },
    ]);
    git(bare, "update-ref", "refs/heads/lanes/feature", head);
    expect(await prune()).toMatchObject([{ local: "absent", remote: "deleted" }]);
    expect([has(git, repo), has(git, bare)]).toEqual([false, false]);
    expect(await prune()).toEqual([]);
  }), 120000);

test("merge says when somebody else already merged", () =>
  scenario("merge", base, async ({ as, landByHand, git, bare }) => {
    await approve(as);
    landByHand();
    await expect(as({ kind: "merge", id }, "stranger")).rejects.toThrow();
    await expect(as({ kind: "retire", id, reason: "x" })).rejects.toThrow("was merged");
    expect(await as({ kind: "merge", id })).toMatchObject({
      result: git(bare, "rev-parse", "main"),
      note: expect.stringContaining("already merged"),
    });
    expect((await as({ kind: "status" })).lanes[0]).toMatchObject({ phase: "merged" });
  }), 120000);

test("a track that is only behind the merged pull request is recorded", () =>
  scenario("rebase", "", async ({ as, git, path, bare, commit, landByHand }) => {
    const before = git(path, "rev-parse", "HEAD");
    await commit(path, "second.txt");
    git(path, "push", "-q", bare, "HEAD:refs/heads/lanes/feature");
    git(path, "reset", "-q", "--hard", before);
    const onto = git(bare, "rev-parse", "main");
    landByHand();
    expect(await as({ kind: "cleanup" })).toMatchObject({ recorded: [id], cleaned: [id] });
    const [lane] = (await as({ kind: "status" })).lanes;
    expect(lane.merged).toEqual({ head: before, result: git(bare, "rev-parse", "main"), onto });
  }), 120000);

test("a local track retires without a host, but not under its children", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tracks-closing-")));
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
    await writeFile(join(cwd, "lanes.toml"), 'version=1\nbase="main"\n');
    git("add", ".");
    git("commit", "-qm", "policy");
    git("config", "lanes.policyRef", "refs/heads/main");
    const as = (command: Parameters<typeof run>[0]) => run(command, { cwd, actor: "owner" });
    await as({ kind: "open", id: "one" });
    await as({ kind: "open", id: "two", parent: "one" });
    await expect(as({ kind: "retire", id: "one", reason: "x" })).rejects.toThrow("two");
    await expect(as({ kind: "retire", id: "two", reason: "x", by: 3 })).rejects.toThrow("no pull request");
    await as({ kind: "retire", id: "two", reason: "x" });
    expect(await as({ kind: "cleanup", id: "two" })).toMatchObject({ action: "cleanup" });
    await as({ kind: "retire", id: "one", reason: "x" });
    expect(git("branch", "--list", "lanes/*").split("\n")).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
