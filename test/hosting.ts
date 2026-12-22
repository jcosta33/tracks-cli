import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/core";

type Method = "merge" | "squash" | "rebase";
type Host = {
  extra: boolean;
  interrupt: boolean;
  refuse: boolean;
  title: string;
  body: string;
  comments: { user: { login: string }; body: string }[];
  checks: { name: string; app?: string; conclusion: string; since?: string }[];
  // The issue the track may name, and whether GitHub lets anyone close it.
  issue: { state: string; locked: boolean };
  // Runs while the issue is being read.
  onIssue?: () => void;
  // Runs once a comment has arrived.
  onComment?: () => void;
  // Open review threads, as path and text.
  findings: { id: string; path: string; line: number; text: string }[];
  // Closing the pull request goes through, but its answer is lost.
  loseClose: boolean;
  // Comments are refused.
  loseComment: boolean;
  // Somebody closes the pull request.
  close: () => void;
  // Pull requests other than the track's, by number.
  others: Record<number, object>;
  // Numbers of open pull requests that use the branch.
  using: number[];
  // The commit message the merge asked for.
  message?: { title: string; body: string };
};
// A loopback GitHub that merges for real in a local bare repository, like the hosted service.
export async function scenario(
  strategy: Method,
  policy: string,
  body: (h: {
    host: Host;
    repo: string;
    git: (cwd: string, ...args: string[]) => string;
    path: string;
    commit: (cwd: string, file: string, text?: string) => Promise<string>;
    // Another change lands on the base, and the local tracking ref learns of it.
    moveBase: (file?: string, text?: string) => Promise<string>;
    show: (file: string) => string;
    // Drops the newest base commit on the host only.
    rewindBase: () => void;
    // Somebody merges the pull request on the host, without Tracks.
    landByHand: () => void;
    // Pushes to a branch there, from a checkout Tracks does not know.
    bare: string;
    as: (command: Parameters<typeof run>[0], actor?: string, dryRun?: boolean, signal?: AbortSignal) => Promise<any>;
  }) => Promise<void>,
  details: { issue?: string } = {},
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
  const host: Host = {
    extra: false,
    interrupt: false,
    refuse: false,
    title: "Feature",
    body: "",
    comments: [],
    checks: [],
    issue: { state: "open", locked: false },
    findings: [],
    loseClose: false,
    loseComment: false,
    close: () => {
      state.closed = true;
    },
    others: {},
    using: [],
  };
  let user = "owner";
  const state = { opened: false, draft: true, merged: "", closed: false };
  const reviews: unknown[] = [];
  const tip = (branch: string) => git(bare, "rev-parse", `refs/heads/${branch}`);
  let head = "";
  // The host remembers the head of a pull request whose branch is gone.
  const headOf = () => {
    if (git(bare, "for-each-ref", "refs/heads/lanes/feature")) head = tip("lanes/feature");
    return head;
  };
  const pull = () => ({
    number: 1,
    node_id: "PR_1",
    html_url: "https://github.com/acme/repo/pull/1",
    state: state.merged || state.closed ? "closed" : "open",
    merged: !!state.merged,
    merge_commit_sha: state.merged || null,
    draft: state.draft,
    user: { login: "owner" },
    title: host.title,
    body: host.body,
    labels: [],
    head: { ref: "lanes/feature", sha: headOf(), repo: { full_name: "acme/repo" } },
    base: { ref: "main", sha: tip("main"), repo: { full_name: "acme/repo" } },
  });
  const land = () => {
    let tree = git(bare, "merge-tree", "--write-tree", "main", head);
    if (host.extra) tree = git(bare, "rev-parse", "main^{tree}");
    if (strategy === "rebase") {
      state.merged = tip("main");
      for (const commit of git(bare, "rev-list", "--reverse", `main..${head}`).split("\n"))
        state.merged = git(
          bare,
          "commit-tree",
          git(bare, "merge-tree", "--write-tree", state.merged, commit),
          "-p",
          state.merged,
          "-m",
          "rebased",
        );
      git(bare, "update-ref", "refs/heads/main", state.merged);
      return;
    }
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
        if (input.query.includes("reviewThreads"))
          return Response.json({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: host.findings.map((f) => ({
                      id: f.id,
                      isResolved: false,
                      path: f.path,
                      line: f.line,
                      diffSide: "RIGHT",
                      comments: {
                        nodes: [
                          {
                            body: f.text,
                            originalCommit: { oid: head },
                            author: { __typename: "User", login: "reviewer" },
                          },
                        ],
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                    })),
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          });
        state.draft = false;
        return Response.json({
          data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
        });
      }
      if (call === "GET /user") return Response.json({ login: user });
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
      if (call === "GET /pulls") {
        const open = state.opened && !state.merged && !state.closed;
        return Response.json([
          ...(open && !req.url.includes("base=") ? [pull()] : []),
          ...host.using.map((number) => ({ number })),
        ]);
      }
      if (call === "PATCH /pulls/1") {
        expect(input).toEqual({ state: "closed" });
        state.closed = true;
        return host.loseClose ? Response.json({}, { status: 502 }) : Response.json(pull());
      }
      const other = /^GET \/pulls\/(\d+)$/.exec(call)?.[1];
      if (other && host.others[Number(other)])
        return Response.json({
          ...pull(),
          number: Number(other),
          html_url: `https://github.com/acme/repo/pull/${other}`,
          ...host.others[Number(other)],
        });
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
      if (path.endsWith("/check-runs"))
        return Response.json({
          check_runs: host.checks.map((c) => ({
            name: c.name,
            head_sha: head,
            status: c.conclusion ? "completed" : "in_progress",
            conclusion: c.conclusion || null,
            started_at: c.since,
            app: c.app ? { slug: c.app } : null,
          })),
        });
      if (call === "GET /issues/1/comments") return Response.json(host.comments);
      if (call === "POST /issues/1/comments") {
        if (host.loseComment) return Response.json({}, { status: 502 });
        host.comments.push({ user: { login: user }, body: input.body });
        host.onComment?.();
        return Response.json({ body: input.body });
      }
      if (call === "GET /issues/12") {
        host.onIssue?.();
        return Response.json(host.issue);
      }
      if (call === "PATCH /issues/12") {
        if (host.issue.locked) return Response.json({}, { status: 403 });
        expect(input).toEqual({ state: "closed", state_reason: "completed" });
        host.issue.state = "closed";
        return Response.json(host.issue);
      }
      if (path.endsWith("/status"))
        return Response.json({ sha: head, statuses: [] });
      if (call === "PUT /pulls/1/merge") {
        const { commit_title, commit_message, ...merge } = input;
        expect(merge).toEqual({ sha: head, merge_method: strategy });
        if (commit_title) host.message = { title: commit_title, body: commit_message };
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
    const as = (command: Parameters<typeof run>[0], actor = "owner", dryRun = false, signal?: AbortSignal) => {
      user = actor;
      return run(command, { cwd: repo, actor, dryRun, ...(signal ? { signal } : {}) }) as Promise<any>;
    };
    const { path } = await as({ kind: "open", id: "feature", ...details });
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
      bare,
      landByHand: () => {
        headOf();
        land();
      },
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
export const signature = async (as: (command: any, actor?: string) => Promise<any>) =>
  (await as({ kind: "review", id: "feature" }, "reviewer")).evidence.signature;
export const approve = async (as: (command: any, actor?: string) => Promise<any>) =>
  as(
    { kind: "review", id: "feature", verdict: "approve", signature: await signature(as) },
    "reviewer",
  );
