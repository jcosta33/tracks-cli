import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/platform/config";
import { run } from "../src/core";

type Method = "merge" | "squash";
// A loopback GitHub that merges for real in a local bare repository, like the hosted service.
async function scenario(
  strategy: Method,
  policy: string,
  body: (h: {
    host: { extra: boolean; interrupt: boolean; refuse: boolean };
    repo: string;
    git: (cwd: string, ...args: string[]) => string;
    path: string;
    commit: (cwd: string, file: string, text?: string) => Promise<string>;
    // Another change lands on the base, and the local tracking ref learns of it.
    moveBase: (file?: string, text?: string) => Promise<string>;
    show: (file: string) => string;
    // Drops the newest base commit on the host only.
    rewindBase: () => void;
    as: (command: Parameters<typeof run>[0], actor?: string) => Promise<any>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "tracks-base-"));
  const repo = join(root, "repo"),
    other = join(root, "other"),
    bare = join(root, "origin.git");
  const git = (cwd: string, ...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.test",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.test",
      },
    });
    if (p.status !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
    return p.stdout.trim();
  };
  const commit = async (cwd: string, file: string, text = file) => {
    await writeFile(join(cwd, file), `${text}\n`);
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", file);
    return git(cwd, "rev-parse", "HEAD");
  };
  const host = { extra: false, interrupt: false, refuse: false };
  const state = { opened: false, draft: true, merged: "" };
  const reviews: unknown[] = [];
  const tip = (branch: string) => git(bare, "rev-parse", `refs/heads/${branch}`);
  let head = "";
  const pull = () => ({
    number: 1,
    node_id: "PR_1",
    html_url: "https://github.com/acme/repo/pull/1",
    state: state.merged ? "closed" : "open",
    merged: !!state.merged,
    merge_commit_sha: state.merged || null,
    draft: state.draft,
    user: { login: "owner" },
    title: "Feature",
    body: "",
    head: { ref: "lanes/feature", sha: (head = tip("lanes/feature")), repo: { full_name: "acme/repo" } },
    base: { ref: "main", sha: tip("main"), repo: { full_name: "acme/repo" } },
  });
  const land = () => {
    let tree = git(bare, "merge-tree", "--write-tree", "main", head);
    if (host.extra) tree = git(bare, "rev-parse", "main^{tree}");
    const parents = strategy === "merge" ? ["-p", "main", "-p", head] : ["-p", "main"];
    state.merged = git(bare, "commit-tree", tree, ...parents, "-m", "landed");
    git(bare, "update-ref", "refs/heads/main", state.merged);
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname.replace("/repos/acme/repo", "");
      const call = `${req.method} ${path}`;
      const input: any = req.method === "GET" ? undefined : await req.json();
      if (call === "POST /graphql") {
        state.draft = false;
        return Response.json({
          data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
        });
      }
      if (call === "GET /user") return Response.json({ login: "reviewer" });
      if (call === "GET /branches/main")
        return Response.json({ commit: { sha: tip("main") } });
      if (call === "GET /branches/main/protection")
        return Response.json({ message: "none" }, { status: 404 });
      if (call === "GET /rules/branches/main")
        return Response.json([
          {
            type: "required_status_checks",
            ruleset_id: 7,
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [{ context: "Gate" }],
            },
          },
        ]);
      if (call === "GET /rulesets/7")
        return Response.json({ enforcement: "active", current_user_can_bypass: "never" });
      if (call === "GET /pulls") return Response.json(state.opened ? [pull()] : []);
      if (call === "POST /pulls") {
        state.opened = true;
        return Response.json(pull(), { status: 201 });
      }
      if (call === "GET /pulls/1") return Response.json(pull());
      if (call === "GET /pulls/1/reviews") return Response.json(reviews);
      if (call === "POST /pulls/1/reviews") {
        const review = {
          user: { login: "reviewer" },
          author_association: "MEMBER",
          commit_id: input.commit_id,
          state: "APPROVED",
          body: input.body,
        };
        reviews.push(review);
        return Response.json(review);
      }
      if (path.endsWith("/check-runs")) return Response.json({ check_runs: [] });
      if (path.endsWith("/status"))
        return Response.json({ sha: head, statuses: [] });
      if (call === "PUT /pulls/1/merge") {
        expect(input).toEqual({ sha: head, merge_method: strategy });
        if (host.refuse) return Response.json({}, { status: 405 });
        land();
        return host.interrupt
          ? Response.json({}, { status: 502 })
          : Response.json({ merged: true, sha: state.merged });
      }
      return Response.json({ unexpected: call }, { status: 404 });
    },
  });
  const old = [process.env.LANES_GITHUB_API_URL, process.env.LANES_GITHUB_TEST_TOKEN];
  try {
    process.env.LANES_GITHUB_API_URL = `http://127.0.0.1:${server.port}/`;
    process.env.LANES_GITHUB_TEST_TOKEN = "dummy";
    await mkdir(repo);
    git(root, "init", "--bare", "-b", "main", bare);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.test");
    // Tracks reads the machine's settings and this helper does not, so fix the one that rewrites files.
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    git(repo, "remote", "add", "origin", bare);
    await commit(
      repo,
      "lanes.toml",
      `version=1\nbase="main"\nprovider="github"\nrepository="acme/repo"\nstrategy="${strategy}"\n${policy}`,
    );
    git(repo, "push", "-u", "origin", "main");
    git(root, "clone", "-q", bare, other);
    const as = (command: Parameters<typeof run>[0], actor = "owner") =>
      run(command, { cwd: repo, actor }) as Promise<any>;
    const { path } = await as({ kind: "open", id: "feature" });
    await commit(path, "feature.txt");
    await as({ kind: "publish", id: "feature" });
    await as({ kind: "ready", id: "feature" });
    await body({
      host,
      repo,
      git,
      path,
      commit,
      as,
      show: (file) => git(bare, "show", `main:${file}`),
      rewindBase: () => {
        git(bare, "update-ref", "refs/heads/main", "main^");
      },
      async moveBase(file = "elsewhere.txt", text) {
        git(other, "pull", "-q", "--ff-only");
        const sha = await commit(other, file, text);
        git(other, "push", "-q", "origin", "HEAD:main");
        git(repo, "fetch", "-q", "origin");
        return sha;
      },
    });
  } finally {
    server.stop(true);
    for (const [i, key] of ["LANES_GITHUB_API_URL", "LANES_GITHUB_TEST_TOKEN"].entries())
      if (old[i] === undefined) delete process.env[key];
      else process.env[key] = old[i];
    await rm(root, { recursive: true, force: true });
  }
}
const signature = async (as: (command: any, actor?: string) => Promise<any>) =>
  (await as({ kind: "review", id: "feature" }, "reviewer")).evidence.signature;
const approve = async (as: (command: any, actor?: string) => Promise<any>) =>
  as(
    { kind: "review", id: "feature", verdict: "approve", signature: await signature(as) },
    "reviewer",
  );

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
