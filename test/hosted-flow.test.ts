import { test, expect } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { run } from "../src/core";

// The only network endpoint is this loopback server; the Git remote is a local bare repo.
type Protection =
  | "classic"
  | "ruleset"
  | "both"
  | "none"
  | "unreadable"
  | "bypassable";
for (const [optIn, protection] of [
  [false, "classic"],
  [true, "classic"],
  [false, "ruleset"],
  [true, "both"],
] as const) {
  // Windows CI measures 40-60 s per flow (main: 40 s before the protection steps); 120 s keeps headroom.
  test(
    `hosted recovery, approval binding and thread policy (opt-in ${optIn}, ${protection} protection)`,
    () => hostedFlow(optIn, protection),
    120000,
  );
}

async function hostedFlow(optIn: boolean, initialProtection: Protection) {
  const root = await mkdtemp(join(tmpdir(), "lanes-hosted-"));
  const repo = join(root, "repo"),
    bare = join(root, "origin.git");
  await mkdir(repo);
  const git = (cwd: string, ...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    if (p.status !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
    return p.stdout.trim();
  };
  const oldApi = process.env.LANES_GITHUB_API_URL,
    oldToken = process.env.LANES_GITHUB_TEST_TOKEN;
  let head = "",
    base = "",
    branch = "lanes/feature",
    baseRef = "main",
    draft = true,
    merged = false;
  let mergeSha = "",
    rejectedStatuses = [422, 403];
  let check: "missing" | "failure" | "success" = "missing";
  let resolved = true;
  let creates = 0,
    merges = 0;
  let protection = initialProtection;
  const reviews: Array<Record<string, unknown>> = [];
  const prefix = "/repos/acme/repo";
  const requests: Array<{ method: string; path: string }> = [];
  const pull = () => ({
    number: 1,
    html_url: "https://github.com/acme/repo/pull/1",
    state: merged ? "closed" : "open",
    merged,
    merge_commit_sha: merged ? mergeSha : null,
    draft,
    user: { login: "owner" },
    title: "Feature",
    body: "",
    head: { ref: branch, sha: head, repo: { full_name: "acme/repo" } },
    base: { ref: baseRef, sha: base, repo: { full_name: "acme/repo" } },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url),
        path = u.pathname;
      requests.push({ method: req.method, path });
      if (req.headers.get("authorization") !== "Bearer dummy")
        return new Response("unauthorized", { status: 401 });
      const json = (x: unknown, status = 200) => Response.json(x, { status });
      if (path === "/graphql" && req.method === "POST" && optIn) {
        const { variables } = await req.json();
        const first = variables.after === null;
        return json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [{ isResolved: first || resolved }],
                  pageInfo: {
                    hasNextPage: first,
                    endCursor: first ? "next" : null,
                  },
                },
              },
            },
          },
        });
      }
      if (path === "/user" && req.method === "GET")
        return json({ login: "reviewer" });
      if (path === `${prefix}/branches/main` && req.method === "GET")
        return json({ commit: { sha: base } });
      if (path === `${prefix}/branches/main/protection` && req.method === "GET")
        return protection === "classic" ||
          protection === "both" ||
          protection === "unreadable"
          ? json({
              required_status_checks: { strict: true, contexts: ["CI Build"] },
              enforce_admins: { enabled: true },
            })
          : json({ message: "Branch not protected" }, 404);
      if (path === `${prefix}/rules/branches/main` && req.method === "GET") {
        if (protection === "unreadable")
          return json({ message: "unavailable" }, 500);
        return json(
          protection === "ruleset" ||
            protection === "both" ||
            protection === "bypassable"
            ? [
                {
                  type: "required_status_checks",
                  ruleset_source_type: "Repository",
                  ruleset_id: 7,
                  parameters: {
                    strict_required_status_checks_policy: false,
                    required_status_checks: [{ context: "CI Build" }],
                  },
                },
                {
                  type: "pull_request",
                  parameters: { allowed_merge_methods: ["merge"] },
                },
              ]
            : [],
        );
      }
      if (path === `${prefix}/rulesets/7` && req.method === "GET")
        return json({
          enforcement: "active",
          current_user_can_bypass:
            protection === "bypassable" ? "always" : "never",
        });
      if (path === `${prefix}/pulls` && req.method === "GET")
        return json(creates ? [pull()] : []);
      if (path === `${prefix}/pulls` && req.method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        expect(body).toMatchObject({
          head: branch,
          base: "main",
          title: "Feature",
          draft: true,
        });
        creates++;
        return json({ message: "interrupted" }, 500);
      }
      if (path === `${prefix}/pulls/1` && req.method === "GET")
        return json(pull());
      if (path === `${prefix}/pulls/1/reviews` && req.method === "GET")
        return json(reviews);
      if (path === `${prefix}/pulls/1/reviews` && req.method === "POST") {
        const rejection = rejectedStatuses.shift();
        if (rejection) return json({ message: "rejected" }, rejection);
        const body = (await req.json()) as {
          commit_id: string;
          event: string;
          body: string;
        };
        expect(body.commit_id).toBe(head);
        expect(body.event).toBe("APPROVE");
        const review = {
          user: { login: "reviewer" },
          author_association: "MEMBER",
          commit_id: body.commit_id,
          state: "APPROVED",
          body: body.body,
        };
        reviews.push(review);
        return json(review);
      }
      if (
        path === `${prefix}/commits/${head}/check-runs` &&
        req.method === "GET"
      )
        return json({
          check_runs:
            check === "missing"
              ? []
              : [
                  {
                    name: "CI Build",
                    head_sha: head,
                    status: "completed",
                    conclusion: check,
                  },
                ],
        });
      if (path === `${prefix}/commits/${head}/status` && req.method === "GET")
        return json({ sha: head, statuses: [] });
      if (path === `${prefix}/pulls/1/merge` && req.method === "PUT") {
        const body = (await req.json()) as {
          sha: string;
          merge_method: string;
        };
        expect(body).toEqual({ sha: head, merge_method: "merge" });
        merges++;
        const tree = git(bare, "rev-parse", `${head}^{tree}`);
        const advanced = git(bare, "rev-parse", `${head}^`);
        mergeSha = git(
          bare,
          "commit-tree",
          tree,
          "-p",
          advanced,
          "-p",
          head,
          "-m",
          "wrong base",
        );
        git(bare, "update-ref", "refs/heads/main", mergeSha, base);
        merged = true;
        return json({ message: "interrupted after merge" }, 500);
      }
      return json({ unexpected: `${req.method} ${path}` }, 404);
    },
  });
  try {
    process.env.LANES_GITHUB_API_URL = `http://127.0.0.1:${server.port}/`;
    process.env.LANES_GITHUB_TEST_TOKEN = "dummy";
    git(root, "init", "--bare", bare);
    git(bare, "config", "user.name", "Test");
    git(bare, "config", "user.email", "test@example.test");
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.test");
    await writeFile(
      join(repo, "lanes.toml"),
      'version=1\nbase="main"\nprovider="github"\nrepository="acme/repo"\nremote="origin"\nrequiredChecks=["CI Build"]\nreviewers=["reviewer"]\n' +
        (optIn
          ? "allowGitHubApprovals=true\nrequireResolvedThreads=true\n"
          : ""),
    );
    git(repo, "add", "lanes.toml");
    git(repo, "commit", "-m", "policy");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "origin", "main");
    base = git(repo, "rev-parse", "HEAD");
    const owner = { cwd: repo, actor: "owner" },
      reviewer = { cwd: repo, actor: "reviewer" };
    const opened = await run({ kind: "open", id: "feature" }, owner);
    const path = String(opened.path);
    await writeFile(join(path, "feature.txt"), "first\n");
    git(path, "add", "feature.txt");
    git(path, "commit", "-m", "first");
    head = git(path, "rev-parse", "HEAD");
    await expect(
      run({ kind: "publish", id: "feature", title: "Feature" }, owner),
    ).rejects.toThrow("HTTP 500");
    await expect(run({ kind: "claim", id: "feature" }, owner)).rejects.toThrow(
      "Recover the pending operation",
    );
    const recoveredPublish = await run({ kind: "recover" }, owner);
    expect("recovered" in recoveredPublish && recoveredPublish.recovered).toBe(
      "published",
    );
    expect(creates).toBe(1);
    const readiness = () => run({ kind: "readiness", id: "feature" }, owner);
    const initial = await readiness();
    expect(initial.ready).toBe(false);
    expect(initial.blockers).toContain("Pull request is still a draft");
    expect(initial.draft).toBe(true);
    expect(initial.blockers).toContain(
      "Required current approvals are missing",
    );
    expect(initial.blockers).toContain("Required checks are not passing");
    draft = false;
    const prepared = await run({ kind: "review", id: "feature" }, reviewer);
    if (!("evidence" in prepared)) throw new Error("Expected review evidence");
    const signature = prepared.evidence.signature;
    for (const status of [422, 403]) {
      await expect(
        run(
          { kind: "review", id: "feature", verdict: "approve", signature },
          reviewer,
        ),
      ).rejects.toThrow(`HTTP ${status}`);
      const originalBase = base;
      base = head;
      if (status === 403) baseRef = "other-base";
      expect(await run({ kind: "recover" }, reviewer)).toMatchObject({
        recovered: "no-effect",
      });
      base = originalBase;
      baseRef = "main";
    }
    await run(
      { kind: "review", id: "feature", verdict: "approve", signature },
      reviewer,
    );
    await expect(run({ kind: "merge", id: "feature" }, owner)).rejects.toThrow(
      "Required checks",
    );
    check = "failure";
    await expect(run({ kind: "merge", id: "feature" }, owner)).rejects.toThrow(
      "Required checks",
    );
    await writeFile(join(path, "feature.txt"), "second\n");
    git(path, "add", "feature.txt");
    git(path, "commit", "-m", "second");
    head = git(path, "rev-parse", "HEAD");
    await expect(
      run(
        { kind: "review", id: "feature", verdict: "approve", signature },
        reviewer,
      ),
    ).rejects.toThrow("stale");
    await run({ kind: "publish", id: "feature", title: "Feature" }, owner);
    check = "success";
    await expect(run({ kind: "merge", id: "feature" }, owner)).rejects.toThrow(
      "approvals",
    );
    const native = {
      user: { login: "reviewer" },
      author_association: "MEMBER",
      commit_id: head,
      state: "APPROVED",
      body: "Reviewed in GitHub",
    };
    reviews.push({ ...native, body: "lanes-evidence/v1 " + signature });
    expect((await readiness()).reviews?.approvals).toBe(0);
    reviews.push({ ...native, commit_id: base });
    expect((await readiness()).reviews?.approvals).toBe(0);
    resolved = false;
    reviews.push(native);
    expect((await readiness()).reviews?.approvals).toBe(optIn ? 1 : 0);
    if (optIn) {
      expect((await readiness()).unresolvedThreads).toBe(1);
      await expect(
        run({ kind: "merge", id: "feature" }, owner),
      ).rejects.toThrow("Unresolved review threads");
      expect(merges).toBe(0);
      resolved = true;
      expect((await readiness()).ready).toBe(true);
      expect(
        await run({ kind: "merge", id: "feature" }, { ...owner, dryRun: true }),
      ).toMatchObject({ dryRun: true });
    } else {
      expect(requests.some((r) => r.path === "/graphql")).toBe(false);
      expect((await readiness()).ready).toBe(false);
    }
    reviews.push({ ...native, state: "CHANGES_REQUESTED" });
    expect((await readiness()).reviews?.blocked).toBe(true);
    const fresh = await run({ kind: "review", id: "feature" }, reviewer);
    if (!("evidence" in fresh)) throw new Error("Expected review evidence");
    await run(
      {
        kind: "review",
        id: "feature",
        verdict: "approve",
        signature: fresh.evidence.signature,
        summary: JSON.stringify({ scope: "Feature", checks: "Local suite" }),
      },
      reviewer,
    );
    expect(reviews.at(-1)?.body).toContain('"checks":"Local suite"');
    expect((await readiness()).ready).toBe(true);
    // Without an enforced required check, or with unreadable protection, nothing merges.
    for (const [mode, blocker] of [
      ["none", "required status check"],
      ["unreadable", "HTTP 500"],
      ["bypassable", "bypass"],
    ] as const) {
      protection = mode;
      const refused = await readiness();
      expect(refused.ready).toBe(false);
      expect(refused.blockers.some((b) => b.includes(blocker))).toBe(true);
      await expect(
        run({ kind: "merge", id: "feature" }, owner),
      ).rejects.toThrow(blocker);
      expect(merges).toBe(0);
      expect(requests.some((r) => r.path === `${prefix}/pulls/1/merge`)).toBe(
        false,
      );
    }
    protection = initialProtection;
    expect((await readiness()).ready).toBe(true);
    await expect(run({ kind: "merge", id: "feature" }, owner)).rejects.toThrow(
      "HTTP 500",
    );
    await expect(
      run({ kind: "cleanup", id: "feature" }, owner),
    ).rejects.toThrow("Recover the pending operation");
    await expect(run({ kind: "recover" }, owner)).rejects.toThrow(
      "does not match reviewed base",
    );
    await expect(
      run({ kind: "cleanup", id: "feature" }, owner),
    ).rejects.toThrow("Recover the pending operation");
    const tree = git(bare, "rev-parse", `${head}^{tree}`);
    const wrong = mergeSha;
    mergeSha = git(
      bare,
      "commit-tree",
      tree,
      "-p",
      base,
      "-p",
      head,
      "-m",
      "correct merge",
    );
    git(bare, "update-ref", "refs/heads/main", mergeSha, wrong);
    const recoveredMerge = await run({ kind: "recover" }, owner);
    expect("recovered" in recoveredMerge && recoveredMerge.recovered).toBe(
      "merged",
    );
    expect(merges).toBe(1);
    expect(git(bare, "rev-parse", "refs/heads/main")).toBe(mergeSha);
    await run({ kind: "cleanup", id: "feature" }, owner);
    expect(existsSync(path)).toBe(false);
    expect(git(repo, "rev-parse", `refs/heads/${branch}`)).toBe(head);
    expect(creates).toBe(1);
    expect(requests.some((r) => r.path === "/user")).toBe(true);
  } finally {
    server.stop(true);
    if (oldApi === undefined) delete process.env.LANES_GITHUB_API_URL;
    else process.env.LANES_GITHUB_API_URL = oldApi;
    if (oldToken === undefined) delete process.env.LANES_GITHUB_TEST_TOKEN;
    else process.env.LANES_GITHUB_TEST_TOKEN = oldToken;
    await rm(root, { recursive: true, force: true });
  }
}
