import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/core";
import { Store } from "../src/platform/state";

async function scenario(
  policy: string,
  body: (h: {
    repo: string;
    owner: { cwd: string; actor: string };
    git: (cwd: string, ...args: string[]) => string;
    store: Store;
    track: (id: string) => Promise<string>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "tracks-parallel-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (cwd: string, ...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    if (p.status !== 0) throw new Error(p.stderr);
    return p.stdout.trim();
  };
  const owner = { cwd: repo, actor: "owner" };
  try {
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "owner@example.test");
    await writeFile(
      join(repo, "lanes.toml"),
      `version=1\nbase="main"\nprovider="local"\n${policy}\n`,
    );
    git(repo, "add", "lanes.toml");
    git(repo, "commit", "-m", "policy");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    await body({
      repo,
      owner,
      git,
      store: new Store(join(repo, ".git")),
      // A track with one commit, approved by somebody else.
      async track(id) {
        const { path } = await run({ kind: "open", id }, owner);
        await writeFile(join(path, `${id}.txt`), id);
        git(path, "add", ".");
        git(path, "commit", "-m", id);
        const prepared = await run({ kind: "review", id }, owner);
        if (!("evidence" in prepared)) throw new Error("Expected evidence");
        await run(
          {
            kind: "review",
            id,
            verdict: "approve",
            signature: prepared.evidence.signature,
          },
          { ...owner, actor: "reviewer" },
        );
        return git(path, "rev-parse", "HEAD");
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const outcomes = async (work: Promise<unknown>[]) => {
  const settled = await Promise.allSettled(work);
  return {
    won: settled.filter((s) => s.status === "fulfilled").length,
    errors: settled.flatMap((s) =>
      s.status === "rejected" ? [String(s.reason.message)] : [],
    ),
  };
};

test("the active limit holds when tracks open at the same time", () =>
  scenario("maxActive=2", async ({ owner, store }) => {
    const { won, errors } = await outcomes(
      ["a", "b", "c", "d"].map((id) => run({ kind: "open", id }, owner)),
    );
    expect(won).toBe(2);
    expect(errors).toEqual([
      "Active track limit reached",
      "Active track limit reached",
    ]);
    expect(Object.values(store.read().lanes)).toHaveLength(2);
    expect((await run({ kind: "status" }, owner)).pending).toEqual([]);
  }), 60000);

test("reads and writes at the same time wait instead of failing", () =>
  scenario("maxActive=20", async ({ repo }) => {
    // Separate processes, because one process would take turns.
    const worker = `
      import { Store } from ${JSON.stringify(join(import.meta.dir, "../src/platform/state"))};
      const store = new Store(${JSON.stringify(join(repo, ".git"))});
      const id = process.argv[1];
      for (let i = 0; i < 40; i++) {
        store.update((s) => {
          s.lanes[id] = { id, branch: id, path: id, owner: String(i), target: { ref: "", sha: "" }, phase: "active", reviews: [] };
        });
        for (let j = 0; j < 10; j++) store.read();
      }`;
    const done = await Promise.all(
      ["a", "b", "c", "d"].map(async (id) => {
        const p = Bun.spawn([process.execPath, "-e", worker, id], { stderr: "pipe" });
        const error = await new Response(p.stderr).text();
        return [await p.exited, error];
      }),
    );
    expect(done).toEqual(done.map(() => [0, ""]));
    expect(
      Object.values(new Store(join(repo, ".git")).read().lanes).map((l) => l.owner),
    ).toEqual(["39", "39", "39", "39"]);
  }), 60000);

test("two merges into one local base never lose work or strand a journal", () =>
  scenario("approvals=1", async ({ owner, repo, git, store, track }) => {
    const heads = { a: await track("a"), b: await track("b") };
    const { won, errors } = await outcomes([
      run({ kind: "merge", id: "a" }, owner),
      run({ kind: "merge", id: "b" }, owner),
    ]);
    expect(won).toBe(1);
    expect(errors).toHaveLength(1);
    const { a, b } = store.read().lanes;
    const winner = a!.phase === "merged" ? "a" : "b";
    expect(git(repo, "rev-parse", "main")).toBe(heads[winner]);
    expect([a!.pending, b!.pending]).toEqual([undefined, undefined]);
    const loser = winner === "a" ? "b" : "a";
    expect((await run({ kind: "sync", id: loser }, owner)).target.sha).toBe(
      heads[winner],
    );
  }), 60000);

test("an interrupted merge is recovered after the base moves on", () =>
  scenario("approvals=1", async ({ owner, repo, git, store, track }) => {
    const base = git(repo, "rev-parse", "main");
    const heads = { a: await track("a"), b: await track("b") };
    const scope = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(["lanes-scope/v1", "local", null, null]))
      .digest("hex");
    for (const id of ["a", "b"] as const)
      store.update((s) => {
        s.lanes[id]!.pending = {
          kind: "merge",
          laneId: id,
          before: heads[id],
          target: { ref: "main", sha: base },
          scopeDigest: scope,
        };
      });
    // Track a was merged and another commit followed. Track b never got there.
    git(repo, "merge", "--ff-only", heads.a);
    await writeFile(join(repo, "later.txt"), "later");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "later");
    expect(await run({ kind: "recover", id: "a" }, owner)).toEqual({
      recovered: "merged",
      result: heads.a,
    });
    expect(await run({ kind: "recover" }, owner)).toEqual({
      recovered: "no-effect",
    });
    expect(store.read().lanes.b!.phase).toBe("active");
  }), 60000);

test("a parent cannot be merged while a child is being opened on it", () =>
  scenario("approvals=1", async ({ owner, store, track }) => {
    await track("a");
    let finished = false;
    let merging: Promise<unknown> | undefined;
    await store.holding(["a", "child"], async () => {
      merging = run({ kind: "merge", id: "a" }, owner).finally(
        () => (finished = true),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(finished).toBe(false);
    });
    await merging;
    await expect(
      run({ kind: "open", id: "child", parent: "a" }, owner),
    ).rejects.toThrow("not active");
  }), 60000);
