import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/core";
import { parseConfig } from "../src/platform/config";

type Thread = {
  id: string;
  isResolved: boolean;
  path: string;
  line: number;
  head: string | null;
  comments: { login: string; bot: boolean; body: string }[];
};
async function scenario(
  policy: string,
  body: (h: {
    host: { threads: Thread[]; reviews: any[]; pass: boolean; calls: string[] };
    path: string;
    as: (command: Parameters<typeof run>[0], actor?: string, dryRun?: boolean) => Promise<any>;
    commit: (file: string, text: string) => Promise<string>;
    publish: () => Promise<unknown>;
  }) => Promise<void>,
  provider = 'provider="github"\nrepository="acme/repo"\nremote="origin"\nrequiredChecks=["Gate"]\n',
) {
  const root = await mkdtemp(join(tmpdir(), "tracks-review-"));
  const [repo, bare] = [join(root, "repo"), join(root, "origin.git")];
  const kept = { ...process.env };
  const git = (cwd: string, ...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...kept, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (p.status) throw new Error(p.stderr);
    return p.stdout.trim();
  };
  const host = {
    opened: false,
    pass: true,
    threads: [] as Thread[],
    reviews: [] as any[],
    calls: [] as string[],
    user: "judge[bot]",
  };
  const full = { full_name: "acme/repo" };
  const tip = (ref: string) => git(bare, "rev-parse", `refs/heads/${ref}`);
  const pull = () => ({
    number: 1,
    html_url: "https://github.com/acme/repo/pull/1",
    state: "open",
    merged: false,
    merge_commit_sha: null,
    draft: true,
    user: { login: "writer[bot]" },
    title: "x",
    body: "",
    head: { ref: "lanes/feature", sha: tip("lanes/feature"), repo: full },
    base: { ref: "main", sha: tip("main"), repo: full },
  });
  const graphql = ({ query, variables: v }: any) => {
    if (query.includes("addPullRequestReviewThreadReply")) {
      host.calls.push(`reply ${v.threadId}`);
      const login = /^Confirmed/.test(v.body) ? "judge" : "writer";
      host.threads
        .find((t) => t.id === v.threadId)!
        .comments.push({ login, bot: true, body: v.body });
      return { addPullRequestReviewThreadReply: { comment: { body: v.body } } };
    }
    if (query.includes("resolveReviewThread")) {
      host.calls.push(`resolve ${v.threadId}`);
      host.threads.find((t) => t.id === v.threadId)!.isResolved = true;
      return { resolveReviewThread: { thread: { id: v.threadId, isResolved: true } } };
    }
    const comments = (t: Thread, from: number) => ({
      nodes: t.comments.slice(from, from + 2).map((c) => ({
        body: c.body,
        originalCommit: t.head && { oid: t.head },
        author: { __typename: c.bot ? "Bot" : "User", login: c.login },
      })),
      pageInfo: { hasNextPage: from + 2 < t.comments.length, endCursor: String(from + 2) },
    });
    if (v.threadId)
      return { node: { comments: comments(host.threads.find((t) => t.id === v.threadId)!, Number(v.after)) } };
    const at = Number(v.after ?? 0);
    return {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: host.threads.slice(at, at + 1).map((t) => ({
              ...t,
              diffSide: "RIGHT",
              comments: comments(t, 0),
            })),
            pageInfo: { hasNextPage: at + 1 < host.threads.length, endCursor: String(at + 1) },
          },
        },
      },
    };
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname.replace("/repos/acme/repo", "");
      const call = `${req.method} ${path}`;
      console.error("TRACE", Date.now() % 1e7, "server got", call);
      const input: any = req.method === "GET" ? undefined : await req.json();
      if (call === "POST /graphql") return Response.json({ data: graphql(input) });
      if (call === "GET /user") return Response.json({ login: host.user });
      if (call === "GET /branches/main") return Response.json({ commit: { sha: tip("main") } });
      if (call === "GET /pulls") return Response.json(host.opened ? [pull()] : []);
      if (call === "POST /pulls") {
        host.opened = true;
        return Response.json(pull());
      }
      if (call === "GET /pulls/1") return Response.json(pull());
      if (call === "GET /pulls/1/reviews") return Response.json(host.reviews);
      if (call === "POST /pulls/1/reviews") {
        const review = {
          user: { login: "judge[bot]" },
          author_association: "NONE",
          commit_id: input.commit_id,
          state: input.event === "APPROVE" ? "APPROVED" : "CHANGES_REQUESTED",
          body: input.body,
        };
        host.reviews.push(review);
        for (const c of input.comments ?? [])
          host.threads.push({
            id: `T${host.threads.length + 1}`,
            isResolved: false,
            path: c.path,
            line: c.line,
            head: input.commit_id,
            comments: [{ login: "judge", bot: true, body: `${c.side}: ${c.body}` }],
          });
        return Response.json(review);
      }
      if (path.endsWith("/check-runs"))
        return Response.json({
          check_runs: [
            {
              name: "Gate",
              status: "completed",
              conclusion: host.pass ? "success" : "failure",
              head_sha: path.split("/")[2],
            },
          ],
        });
      if (path.endsWith("/status"))
        return Response.json({ sha: path.split("/")[2], statuses: [] });
      return Response.json({ unexpected: call }, { status: 404 });
    },
  });
  try {
    process.env.LANES_GITHUB_API_URL = `http://127.0.0.1:${server.port}/`;
    process.env.LANES_GITHUB_TEST_TOKEN = "dummy";
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    git(root, "init", "-q", "-b", "main", "repo");
    for (const [key, value] of [
      ["user.name", "Test"],
      ["user.email", "test@example.test"],
      ["core.autocrlf", "false"],
      ["lanes.policyRef", "refs/heads/main"],
    ])
      git(repo, "config", key!, value!);
    await writeFile(join(repo, "lanes.toml"), `version=1\nbase="main"\n${provider}${policy}`);
    await writeFile(join(repo, "RULES.md"), "Be kind.\n");
    await writeFile(join(repo, "old.txt"), "1\n2\n3\n4\n5\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "start");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-q", "-u", "origin", "main");
    const as = (command: Parameters<typeof run>[0], actor = "owner", dryRun = false) => {
      host.user = actor === "owner" ? "writer[bot]" : "judge[bot]";
      return run(command, { cwd: repo, actor, dryRun }) as Promise<any>;
    };
    const { path } = await as({ kind: "open", id: "feature" });
    const commit = async (file: string, text: string) => {
      await mkdir(dirname(join(path, file)), { recursive: true });
      await writeFile(join(path, file), text);
      git(path, "add", ".");
      git(path, "commit", "-qm", file);
      return git(path, "rev-parse", "HEAD");
    };
    await body({ host, path, as, commit, publish: () => as({ kind: "publish", id: "feature" }) });
  } finally {
    server.stop(true);
    for (const key of ["LANES_GITHUB_API_URL", "LANES_GITHUB_TEST_TOKEN"])
      if (kept[key] === undefined) delete process.env[key];
      else process.env[key] = kept[key];
    await rm(root, { recursive: true, force: true });
  }
}
const id = "feature";
const strict = `reviewers=["judge[bot]"]
requireResolvedThreads=true
[review]
include=["RULES.md", "docs/missing.md"]
sensitive=["test/"]
roundLimit=2
requireSummary=true
requireFindings=true
approveAfterChecks=true
`;

test("review policy is strict", () => {
  const parse = (extra: string, provider = "github") =>
    parseConfig(`version=1\nbase="main"\nprovider="${provider}"\nrepository="a/b"\n[review]\n${extra}`, "/r");
  expect(parse('include=["a/b.md"]').review.include).toEqual(["a/b.md"]);
  for (const bad of ['include=["../a"]', 'include=["/a"]', 'include=["a/./b"]', "roundLimit=0", "other=1"])
    expect(() => parse(bad)).toThrow();
  expect(() => parse("requireFindings=true", "local")).toThrow();
});

test("findings are repaired by the author and confirmed by the reviewer", () =>
  scenario(strict, async ({ host, as, commit, publish }) => {
    await commit("old.txt", "1\n2\nthree\n4\n5\n6\n");
    const first = await commit("test/a é.txt", "a\nb\n");
    await publish();
    const { evidence, sensitiveChanges } = await as({ kind: "review", id });
    expect(sensitiveChanges).toEqual(["test/a é.txt"]);
    const judge = (extra: object) =>
      as({ kind: "review", id, signature: evidence.signature, ...extra } as any, "judge");
    const reject = (findings: unknown) =>
      judge({ verdict: "request-changes", findings: JSON.stringify(findings) });
    await expect(judge({ verdict: "request-changes" })).rejects.toThrow("requires --findings");
    await expect(judge({ verdict: "approve", findings: "[]" })).rejects.toThrow("belong");
    for (const [path, line, side] of [
      ["old.txt", 2, "new"],
      ["old.txt", 6, "old"],
      ["RULES.md", 1, "new"],
      ["*.txt", 3, "new"],
      ["test", 1, "new"],
    ])
      await expect(reject([{ path, line, side, text: "x" }])).rejects.toThrow("not a changed line");
    await expect(reject([{ path: "old.txt", line: 3, text: " " }])).rejects.toThrow("Finding 1");
    expect(host.reviews).toEqual([]);
    await reject([
      { path: "old.txt", line: 3, side: "old", text: "Keep the digit" },
      { path: "old.txt", line: 6, text: "Too many" },
      { path: "test/a é.txt", line: 2, text: "Unused" },
    ]);
    expect(host.threads.map((t) => [t.path, t.line, t.comments[0]!.body])).toEqual([
      ["old.txt", 3, "LEFT: Keep the digit"],
      ["old.txt", 6, "RIGHT: Too many"],
      ["test/a é.txt", 2, "RIGHT: Unused"],
    ]);

    const repair = (thread: string, summary = "Fixed it", extra = {}) =>
      as({ kind: "repair", id, thread, summary, ...extra });
    await expect(repair("T1")).rejects.toThrow("older than the finding");
    const fix = await commit("old.txt", "1\n2\n3\n4\n5\n");
    await expect(repair("T1")).rejects.toThrow("publish first");
    await publish();
    await expect(repair("T9")).rejects.toThrow("no such thread");
    await expect(repair("T1", "two\nlines")).rejects.toThrow("one-line");
    await expect(repair("T1", "x", { commit: first })).rejects.toThrow("older");
    expect(await repair("T1")).toMatchObject({ commit: fix, changed: true });
    expect(await repair("T1")).toMatchObject({ changed: false });
    await repair("T2");
    host.threads.push({
      id: "T4",
      isResolved: false,
      path: "old.txt",
      line: 1,
      head: first,
      comments: [{ login: "scanner", bot: true, body: "Hm" }],
    });
    await repair("T4");
    // Anyone can write a reply that looks like a repair. Only the author's counts.
    host.threads[2]!.comments.push({
      ...host.threads[0]!.comments[1]!,
      login: "stranger",
      body: host.threads[0]!.comments[1]!.body.replace('"T1"', '"T3"'),
    });
    const { findings } = await as({ kind: "findings", id });
    expect(findings.map((f: any) => f.repairedIn)).toEqual([fix, fix, undefined, fix]);

    // A later push keeps recorded repairs. The round limit only advises.
    const later = await commit("later.txt", "x\n");
    await publish();
    host.calls = [];
    expect(await as({ kind: "confirm", id }, "judge", true)).toMatchObject({ resolved: ["T1", "T2"] });
    expect(host.calls).toEqual([]);
    expect(await as({ kind: "confirm", id }, "judge")).toEqual({
      head: later,
      resolved: ["T1", "T2"],
      open: [
        { thread: "T3", reason: "No repair is recorded" },
        { thread: "T4", reason: "Started by scanner[bot]" },
      ],
    });
    expect(host.calls).toEqual(["reply T1", "resolve T1", "reply T2", "resolve T2"]);
    // An interrupted run left the reply without closing the thread.
    host.threads[0]!.isResolved = false;
    host.calls = [];
    expect(await as({ kind: "confirm", id, thread: "T1" }, "judge")).toMatchObject({ resolved: ["T1"] });
    expect(host.calls).toEqual(["resolve T1"]);
    // An objection stands until the reviewer names the thread.
    host.threads[0]!.isResolved = false;
    host.threads[0]!.comments.push({ login: "judge", bot: true, body: "Still broken" });
    host.threads[1]!.isResolved = false;
    host.threads[1]!.head = null;
    expect((await as({ kind: "confirm", id }, "judge")).open.slice(0, 2)).toEqual([
      { thread: "T1", reason: "You replied after the repair" },
      { thread: "T2", reason: "The reviewed commit is gone" },
    ]);
    for (const thread of ["T1", "T2", "T4"])
      expect(await as({ kind: "confirm", id, thread }, "judge")).toMatchObject({ resolved: [thread] });

    // A stranger's review changes nothing.
    host.reviews.push({ ...host.reviews[0], user: { login: "stranger" }, commit_id: fix });
    host.reviews.push({ ...host.reviews[0], user: { login: "judge[bot]" } });
    const again = await as({ kind: "review", id, bundle: true }, "judge");
    expect(again.rounds.changesRequested).toBe(2);
    expect(again.rounds.advice).toContain("Tell the person");
    expect(again.patch).toBeUndefined();
    const read = (name: string) => readFile(join(again.bundle, name), "utf8");
    expect(await read("context/RULES.md")).toBe("Be kind.\n");
    expect(await read("since-last-review.diff")).toContain("+x");
    expect(await read("since-last-review.diff")).not.toContain("a é.txt");
    expect(await read("patch.diff")).toContain("later.txt");
    expect(JSON.parse(await read("manifest.json"))).toMatchObject({
      track: id,
      changes: [
        { status: "A", path: "later.txt" },
        { status: "A", path: "test/a é.txt" },
      ],
      missingContext: ["docs/missing.md"],
      lastReview: { head: first, state: "CHANGES_REQUESTED" },
      findings: [{ thread: "T1", resolved: true }, {}, { resolved: false }, {}],
    });

    const approve = (extra = {}) =>
      as({ kind: "review", id, verdict: "approve", signature: again.evidence.signature, ...extra } as any, "judge");
    await expect(approve()).rejects.toThrow("requires --summary");
    const summary = JSON.stringify({ scope: "All", checks: "Read it" });
    host.pass = false;
    await expect(approve({ summary })).rejects.toThrow("pass: Gate");
    host.pass = true;
    await expect(approve({ summary })).rejects.toThrow("threads are resolved: 1");
    host.threads[2]!.isResolved = true;
    expect(await approve({ summary })).toMatchObject({ verdict: "approve" });
    const { rounds, sensitiveChanges: seen } = await as({ kind: "readiness", id });
    expect(rounds.changesRequested).toBe(2);
    expect(seen).toEqual(["test/a é.txt"]);
  }), 60000);

test("findings and repairs follow moved files, merges and lost commits", () =>
  scenario('reviewers=["judge[bot]"]\n', async ({ host, path, as, commit, publish }) => {
    const git = (...args: string[]) => {
      const p = spawnSync("git", args, { cwd: path, encoding: "utf8" });
      if (p.status) throw new Error(p.stderr);
      return p.stdout.trim();
    };
    git("mv", "old.txt", "new.txt");
    await commit("new.txt", "1\n2\n3\n4\nfive\n");
    await publish();
    const { evidence } = await as({ kind: "review", id });
    const reject = (line: number) =>
      as({ kind: "review", id, verdict: "request-changes", signature: evidence.signature, findings: JSON.stringify([{ path: "new.txt", line, text: "x" }]) }, "judge");
    await expect(reject(2)).rejects.toThrow("not a changed line");
    await reject(5);
    // Somebody else's account could post a repair, but it would not count.
    const repair = (commit?: string) =>
      as({ kind: "repair", id, thread: "T1", summary: "Fixed", commit });
    git("checkout", "-q", "-b", "side");
    const side = await commit("side.txt", "s\n");
    git("checkout", "-q", "lanes/feature");
    git("merge", "-q", "--no-ff", "--no-edit", "side");
    await publish();
    await expect(repair()).rejects.toThrow("only merges");
    await repair(side);
    host.reviews[0].commit_id = "a".repeat(40);
    const { bundle } = await as({ kind: "review", id, bundle: true }, "judge");
    expect(JSON.parse(await readFile(join(bundle, "manifest.json"), "utf8"))).toMatchObject({
      lastReview: { comparable: false },
    });
    host.threads[0]!.head = "b".repeat(40);
    expect((await as({ kind: "confirm", id }, "judge")).open).toEqual([
      { thread: "T1", reason: "The reviewed commit is gone" },
    ]);
  }), 180000);

test("a track can wait for a person", () =>
  scenario("[review]\nroundLimit=1\n", async ({ as, commit }) => {
    await commit("a.txt", "a\n");
    await expect(as({ kind: "hold", id })).rejects.toThrow("--reason");
    await expect(as({ kind: "hold", id, reason: "x" }, "someone")).rejects.toThrow("belongs to");
    await as({ kind: "hold", id, reason: "Which colour?" });
    const { evidence } = await as({ kind: "review", id });
    await as({ kind: "review", id, verdict: "approve", signature: evidence.signature }, "judge");
    expect((await as({ kind: "readiness", id })).blockers).toEqual(["Waiting for a person: Which colour?"]);
    await expect(as({ kind: "merge", id })).rejects.toThrow("Which colour?");
    expect((await as({ kind: "status" })).lanes[0].hold.reason).toBe("Which colour?");
    expect(await as({ kind: "resume", id })).toEqual({ id, resumed: true });
    // A local review keeps count too.
    await as({ kind: "review", id, verdict: "request-changes", signature: evidence.signature }, "judge");
    await as({ kind: "review", id, verdict: "approve", signature: evidence.signature }, "judge");
    const ready = await as({ kind: "readiness", id });
    expect(ready).toMatchObject({ ready: true, rounds: { changesRequested: 1 } });
    expect(ready.rounds.advice).toContain("changes: 1");
    await as({ kind: "merge", id });
  }, ""), 120000);
