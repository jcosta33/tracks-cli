import { expect, test } from "bun:test";
import { join } from "node:path";
import { run } from "../src/core";
import { parseConfig } from "../src/platform/config";
import { approve, scenario, signature } from "./hosting";

for (const strategy of ["merge", "squash"] as const)
  test(`an approval survives a moving base and the ${strategy} result is verified`, () =>
    scenario(strategy, "requireCurrentBase=false\n", async ({ as, moveBase, show, host }) => {
      await approve(as);
      const before = await signature(as);
      await moveBase();
      expect(await signature(as)).toBe(before);
      expect((await as({ kind: "readiness", id: "feature" })).ready).toBe(true);
      // The base can also move without this repository knowing.
      host.interrupt = true;
      await expect(as({ kind: "merge", id: "feature" })).rejects.toThrow("HTTP 502");
      await moveBase("later.txt");
      expect(await as({ kind: "recover", id: "feature" })).toMatchObject({
        recovered: "merged",
      });
      expect([show("feature.txt"), show("elsewhere.txt")]).toEqual([
        "feature.txt",
        "elsewhere.txt",
      ]);
    }), 120000);

test("a new track starts from the newest base, or says why not", () =>
  scenario("squash", "", async ({ as, git, repo, bare, moveBase }) => {
    // Somebody else moves the base, and this repository has not heard of it.
    const old = git(repo, "rev-parse", "origin/main");
    const tip = await moveBase();
    git(repo, "update-ref", "refs/remotes/origin/main", old);
    const second = await as({ kind: "open", id: "second" });
    expect(second.target.sha).toBe(tip);
    expect(second.note).toBeUndefined();
    git(repo, "init", "-q", "--bare", `${bare}-empty`);
    git(repo, "remote", "set-url", "origin", `${bare}-empty`);
    const third = await as({ kind: "open", id: "third" });
    expect(third.target.sha).toBe(tip);
    expect(third.note).toContain("last known one");
    git(repo, "remote", "set-url", "origin", bare);
    git(repo, "config", "remote.origin.uploadpack", "sleep 15;");
    const started = Date.now();
    try {
      const fourth: any = await run(
        { kind: "open", id: "fourth" },
        { cwd: repo, actor: "owner", fetchLimitMs: 1500 },
      );
      expect(fourth.note).toContain("did not answer in time");
      expect(Date.now() - started).toBeLessThan(14000);
    } finally {
      // Windows cannot remove the folder while the silent remote still runs in it.
      if (process.platform === "win32") await Bun.sleep(started + 17000 - Date.now());
    }
  }), 120000);

test("a landed result that is not the reviewed change is refused", () =>
  scenario("squash", "requireCurrentBase=false\n", async ({ as, moveBase, host }) => {
    await approve(as);
    await moveBase();
    host.extra = true;
    await expect(as({ kind: "merge", id: "feature" })).rejects.toMatchObject({
      code: "MERGE_RESULT_MISMATCH",
    });
    expect((await as({ kind: "status" })).pending).toHaveLength(1);
  }), 120000);

for (const [strategy, policy] of [
  ["squash", "requireCurrentBase=false\n"],
  ["squash", ""],
  ["merge", "requireCurrentBase=false\n"],
] as const)
  test(`a child continues after its parent lands (${strategy}, ${policy || "current base"})`, () =>
    scenario(strategy, policy, async (h) => {
      const { as, git, commit, moveBase, path } = h;
      const child = (await as({ kind: "open", id: "child", parent: "feature" })).path;
      // Both tracks edit the same line, which a plain merge of the squash would report as a conflict.
      await commit(child, "feature.txt", "child version");
      // The parent gets one more commit that the child has not seen.
      await commit(path, "late.txt");
      if (!policy) await as({ kind: "sync", id: "feature" });
      await as({ kind: "publish", id: "feature" });
      await approve(as);
      if (policy) await moveBase("before.txt");
      await as({ kind: "merge", id: "feature" });
      await moveBase("after.txt");
      await expect(as({ kind: "review", id: "child" })).rejects.toThrow();
      const synced = await as({ kind: "sync", id: "child" });
      expect(synced.target.ref).toBe("main");
      const { patch } = await as({ kind: "review", id: "child" });
      expect(patch.match(/^diff .*$/gm)).toEqual([
        "diff --git a/feature.txt b/feature.txt",
      ]);
      expect(patch).toContain("+child version");
      expect(git(child, "ls-files").split("\n")).toContain("after.txt");
    }), 120000);

test("a sync finished by hand partway is resumed", () =>
  scenario("squash", "requireCurrentBase=false\n", async (h) => {
    const { as, git, commit, moveBase, path } = h;
    const child = (await as({ kind: "open", id: "child", parent: "feature" })).path;
    await commit(child, "shared.txt", "child");
    await approve(as);
    // This conflicts with the child, and the parent then lands on top of it.
    await moveBase("shared.txt", "base");
    await as({ kind: "merge", id: "feature" });
    await expect(as({ kind: "sync", id: "child" })).rejects.toThrow("conflicted");
    await expect(as({ kind: "recover", id: "child" })).rejects.toThrow();
    await commit(child, "shared.txt", "both");
    expect(await as({ kind: "recover", id: "child" })).toMatchObject({
      disposition: "partial",
    });
    await as({ kind: "sync", id: "child" });
    expect((await as({ kind: "review", id: "child" })).patch.match(/^diff/gm)).toHaveLength(1);
  }), 120000);

test("a base that was rewritten or conflicts is refused before merging", () =>
  scenario("squash", "requireCurrentBase=false\n", async ({ as, moveBase, rewindBase }) => {
    await moveBase("dropped.txt");
    await as({ kind: "sync", id: "feature" });
    await as({ kind: "publish", id: "feature" });
    await approve(as);
    rewindBase();
    await expect(as({ kind: "merge", id: "feature" })).rejects.toThrow(
      "no longer matches the reviewed change",
    );
    expect((await as({ kind: "status" })).pending).toEqual([]);
  }).then(() =>
    scenario("squash", "requireCurrentBase=false\n", async ({ as, moveBase }) => {
      await approve(as);
      await moveBase("feature.txt", "conflict");
      await expect(as({ kind: "merge", id: "feature" })).rejects.toThrow("conflicts");
      expect((await as({ kind: "status" })).pending).toEqual([]);
    }),
  ), 120000);

test("a refused merge is settled even after the base moved", () =>
  scenario("squash", "", async ({ as, moveBase, host }) => {
    await approve(as);
    host.refuse = true;
    await expect(as({ kind: "merge", id: "feature" })).rejects.toThrow("HTTP 405");
    await moveBase();
    expect(await as({ kind: "recover", id: "feature" })).toEqual({
      recovered: "no-effect",
    });
  }), 120000);

test("a new commit still needs a new approval when the base may move", () =>
  scenario("squash", "requireCurrentBase=false\n", async ({ as, path, commit }) => {
    await approve(as);
    await commit(path, "more.txt");
    await as({ kind: "publish", id: "feature" });
    await expect(as({ kind: "merge", id: "feature" })).rejects.toThrow("approvals");
  }), 120000);

test("by default a moved base voids the approval", () =>
  scenario("squash", "", async ({ as, moveBase }) => {
    await approve(as);
    await moveBase();
    await expect(as({ kind: "merge", id: "feature" })).rejects.toThrow("sync first");
  }), 120000);

test("a moving base is refused where the result could not be verified", () => {
  const policy = (provider: string, strategy: string) => () =>
    parseConfig(
      `version=1\nbase="main"\nprovider="${provider}"\nrepository="acme/repo"\nstrategy="${strategy}"\nrequireCurrentBase=false\n`,
      "/repo",
    );
  expect(policy("github", "squash")().requireCurrentBase).toBe(false);
  expect(policy("github", "rebase")).toThrow("requireCurrentBase");
  expect(policy("local", "ff-only")).toThrow("requireCurrentBase");
});
