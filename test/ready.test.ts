import { test, expect } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { run } from "../src/core";

// The only network endpoint is this loopback server; the Git remote is a local bare repo.
type Mode =
  | "ok" // convert and report success
  | "convert-then-500" // convert, then fail the response (unknown outcome)
  | "fail-before-convert" // fail without converting
  | "errors-body" // HTTP 200 with a GraphQL errors array and no conversion
  | "stays-draft" // HTTP 200 success shape, but the PR is still a draft
  | "convert-moves-base"; // convert and report success, but the base moves at conversion time

async function scenario(
  provider: "github" | "local",
  body: (h: Harness) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "tracks-ready-"));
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
  const host = {
    head: "",
    base: "",
    draft: true,
    state: "open",
    merged: false,
    baseRef: "main",
    headRef: "lanes/feature",
    headRepo: "acme/repo",
    baseRepo: "acme/repo",
    number: 1,
    creates: 0,
    mode: "ok" as Mode,
    // When set, each pull read consumes one, and the pull converts to ready
    // elsewhere (outside this client) once none are left.
    draftReads: undefined as number | undefined,
    mutations: [] as string[],
    patches: [] as unknown[],
  };
  const pull = () => ({
    number: host.number,
    node_id: "PR_node1",
    html_url: "https://github.com/acme/repo/pull/1",
    state: host.state,
    merged: host.merged,
    merge_commit_sha: null,
    draft: host.draft,
    user: { login: "owner" },
    title: "Feature",
    body: "",
    head: {
      ref: host.headRef,
      sha: host.head,
      repo: { full_name: host.headRepo },
    },
    base: {
      ref: host.baseRef,
      sha: host.base,
      repo: { full_name: host.baseRepo },
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.headers.get("authorization") !== "Bearer dummy")
        return new Response("unauthorized", { status: 401 });
      const json = (x: unknown, status = 200) => Response.json(x, { status });
      if (path === "/graphql" && req.method === "POST") {
        const { query, variables } = (await req.json()) as {
          query: string;
          variables: { pullRequestId: string };
        };
        if (!/markPullRequestReadyForReview\s*\(\s*input/.test(query))
          return json({ unexpected: "graphql" }, 404);
        if (
          !/\$pullRequestId:\s*ID!/.test(query) ||
          !/pullRequestId:\s*\$pullRequestId/.test(query) ||
          !/pullRequest\s*\{\s*isDraft\s*\}/.test(query)
        )
          return json({ message: "malformed mutation" }, 400);
        host.mutations.push(variables.pullRequestId);
        const convert = () => {
          host.draft = false;
        };
        if (host.mode === "fail-before-convert")
          return json({ message: "interrupted" }, 500);
        if (host.mode === "convert-then-500") {
          convert();
          return json({ message: "interrupted after conversion" }, 500);
        }
        if (host.mode === "errors-body")
          return json({
            data: { markPullRequestReadyForReview: null },
            errors: [{ message: "denied" }],
          });
        if (host.mode === "ok") convert();
        if (host.mode === "convert-moves-base") {
          convert();
          host.base = "f".repeat(40);
        }
        return json({
          data: {
            markPullRequestReadyForReview: {
              pullRequest: { isDraft: host.draft },
            },
          },
        });
      }
      const prefix = "/repos/acme/repo";
      if (path === `${prefix}/branches/main` && req.method === "GET")
        return json({ commit: { sha: host.base } });
      if (path === `${prefix}/branches/main/protection` && req.method === "GET")
        return json({
          required_status_checks: { strict: true, contexts: ["CI Build"] },
          enforce_admins: { enabled: true },
        });
      if (path === `${prefix}/pulls` && req.method === "GET")
        return json(host.creates ? [pull()] : []);
      if (path === `${prefix}/pulls` && req.method === "POST") {
        host.creates++;
        return json({ number: 1 });
      }
      if (path === `${prefix}/pulls/1` && req.method === "GET") {
        if (host.draftReads !== undefined) {
          if (host.draftReads > 0) host.draftReads--;
          else host.draft = false;
        }
        return json(pull());
      }
      if (path === `${prefix}/pulls/1` && req.method === "PATCH") {
        host.patches.push(await req.json());
        return json(pull());
      }
      if (path === `${prefix}/pulls/1/reviews` && req.method === "GET")
        return json([]);
      if (
        path === `${prefix}/commits/${host.head}/check-runs` &&
        req.method === "GET"
      )
        return json({ check_runs: [] });
      if (
        path === `${prefix}/commits/${host.head}/status` &&
        req.method === "GET"
      )
        return json({ sha: host.head, statuses: [] });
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
      provider === "github"
        ? 'version=1\nbase="main"\nprovider="github"\nrepository="acme/repo"\nremote="origin"\nrequiredChecks=["CI Build"]\n'
        : 'version=1\nbase="main"\nprovider="local"\nremote="origin"\n',
    );
    git(repo, "add", "lanes.toml");
    git(repo, "commit", "-m", "policy");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "origin", "main");
    host.base = git(repo, "rev-parse", "HEAD");
    const owner = { cwd: repo, actor: "owner" };
    const opened = await run({ kind: "open", id: "feature" }, owner);
    const path = String(opened.path);
    const commit = async (name: string) => {
      await writeFile(join(path, `${name}.txt`), `${name}\n`);
      git(path, "add", `${name}.txt`);
      git(path, "commit", "-m", name);
      return git(path, "rev-parse", "HEAD");
    };
    const harness: Harness = {
      host,
      path,
      git: (...args: string[]) => git(path, ...args),
      repoGit: (...args: string[]) => git(repo, ...args),
      owner,
      other: { cwd: repo, actor: "intruder" },
      commit,
      publish: async () => {
        const head = await commit("first");
        host.head = head;
        await run({ kind: "publish", id: "feature", title: "Feature" }, owner);
        return head;
      },
      noPending: async () =>
        expect(await run({ kind: "recover" }, owner)).toMatchObject({
          pending: null,
        }),
    };
    await body(harness);
  } finally {
    server.stop(true);
    if (oldApi === undefined) delete process.env.LANES_GITHUB_API_URL;
    else process.env.LANES_GITHUB_API_URL = oldApi;
    if (oldToken === undefined) delete process.env.LANES_GITHUB_TEST_TOKEN;
    else process.env.LANES_GITHUB_TEST_TOKEN = oldToken;
    await rm(root, { recursive: true, force: true });
  }
}
type Harness = {
  host: {
    head: string;
    base: string;
    draft: boolean;
    state: string;
    merged: boolean;
    baseRef: string;
    headRef: string;
    headRepo: string;
    baseRepo: string;
    number: number;
    creates: number;
    mode: Mode;
    draftReads: number | undefined;
    mutations: string[];
    patches: unknown[];
  };
  path: string;
  git: (...args: string[]) => string;
  repoGit: (...args: string[]) => string;
  owner: { cwd: string; actor: string };
  other: { cwd: string; actor: string };
  commit: (name: string) => Promise<string>;
  publish: () => Promise<string>;
  noPending: () => Promise<void>;
};

const T = 60000;

test(
  "owner marks a published draft pull request ready through GraphQL",
  () =>
    scenario("github", async (h) => {
      const head = await h.publish();
      expect(h.host.draft).toBe(true);
      const before = await run({ kind: "readiness", id: "feature" }, h.owner);
      expect(before.blockers).toContain("Pull request is still a draft");
      const result = await run({ kind: "ready", id: "feature" }, h.owner);
      expect(result).toMatchObject({
        changed: true,
        draft: false,
        publication: expect.objectContaining({
          number: 1,
          head,
          base: h.host.base,
        }),
      });
      expect(h.host.mutations).toEqual(["PR_node1"]);
      expect(h.host.draft).toBe(false);
      expect(h.host.patches).toEqual([]);
      const after = await run({ kind: "readiness", id: "feature" }, h.owner);
      expect(after.blockers).not.toContain("Pull request is still a draft");
      await h.noPending();
    }),
  T,
);

test(
  "a non-owner cannot mark a pull request ready",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      await expect(
        run({ kind: "ready", id: "feature" }, h.other),
      ).rejects.toThrow("belongs to");
      expect(h.host.mutations).toEqual([]);
      expect(h.host.draft).toBe(true);
      await h.noPending();
    }),
  T,
);

test(
  "marking an already ready pull request ready is a no-op",
  () =>
    scenario("github", async (h) => {
      const head = await h.publish();
      h.host.draft = false;
      const publication = expect.objectContaining({
        number: 1,
        head,
        base: h.host.base,
      });
      // A dry run on an already ready pull request must not claim a change.
      const preview = await run(
        { kind: "ready", id: "feature" },
        { ...h.owner, dryRun: true },
      );
      expect(preview).toMatchObject({
        changed: false,
        draft: false,
        publication,
      });
      expect(preview).not.toHaveProperty("dryRun");
      expect(h.host.mutations).toEqual([]);
      const result = await run({ kind: "ready", id: "feature" }, h.owner);
      expect(result).toMatchObject({
        changed: false,
        draft: false,
        publication,
      });
      expect(h.host.mutations).toEqual([]);
      expect(h.host.patches).toEqual([]);
      await h.noPending();
    }),
  T,
);

test(
  "ready refuses stale, unpublished and local tracks",
  async () => {
    await scenario("github", async (h) => {
      await h.commit("unpublished");
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("publish first");
      await h.publish();
      await h.commit("second");
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("publish first");
      expect(h.host.mutations).toEqual([]);
      expect(h.host.draft).toBe(true);
      await h.noPending();
    });
    await scenario("local", async (h) => {
      await h.commit("first");
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("Only GitHub tracks");
      await h.noPending();
    });
  },
  T,
);

test(
  "dry run reports the change without mutating the host or journal",
  () =>
    scenario("github", async (h) => {
      const head = await h.publish();
      const result = await run(
        { kind: "ready", id: "feature" },
        { ...h.owner, dryRun: true },
      );
      expect(result).toMatchObject({
        dryRun: true,
        changed: true,
        draft: true,
        head,
        base: h.host.base,
        number: 1,
      });
      expect(h.host.mutations).toEqual([]);
      expect(h.host.draft).toBe(true);
      await h.noPending();
    }),
  T,
);

test(
  "an interrupted conversion is recovered as ready",
  () =>
    scenario("github", async (h) => {
      const head = await h.publish();
      h.host.mode = "convert-then-500";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("HTTP 500");
      // The refusal carries the journal: it records the local head, the synced
      // target and the publication the conversion was started against.
      const refusal = await run({ kind: "claim", id: "feature" }, h.owner).then(
        () => undefined,
        (error: unknown) => error as { details?: unknown },
      );
      expect(head).not.toBe(h.host.base);
      expect(refusal?.details).toMatchObject({
        kind: "ready",
        laneId: "feature",
        before: head,
        target: { sha: h.host.base },
        publication: { number: 1, head, base: h.host.base },
      });
      await expect(
        run({ kind: "claim", id: "feature" }, h.owner),
      ).rejects.toThrow("Recover the pending operation");
      const recovered = await run({ kind: "recover" }, h.owner);
      expect(recovered).toMatchObject({ recovered: "ready" });
      expect(h.host.mutations).toEqual(["PR_node1"]);
      await h.noPending();
    }),
  T,
);

test(
  "a failure with no effect recovers and the retry succeeds",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "fail-before-convert";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("HTTP 500");
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "no-effect",
      });
      expect(h.host.draft).toBe(true);
      h.host.mode = "ok";
      expect(await run({ kind: "ready", id: "feature" }, h.owner)).toMatchObject(
        { changed: true },
      );
      expect(h.host.mutations).toEqual(["PR_node1", "PR_node1"]);
      expect(h.host.draft).toBe(false);
      await h.noPending();
    }),
  T,
);

test(
  "a GraphQL errors response is a failure, never a success",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "errors-body";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("Cannot mark pull request ready");
      expect(h.host.draft).toBe(true);
      // The failure leaves the journal pending until it is recovered.
      await expect(
        run({ kind: "claim", id: "feature" }, h.owner),
      ).rejects.toThrow("Recover the pending operation");
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "no-effect",
      });
      await h.noPending();
      h.host.mode = "stays-draft";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("Pull request is still a draft after conversion");
      expect(h.host.draft).toBe(true);
      await expect(
        run({ kind: "claim", id: "feature" }, h.owner),
      ).rejects.toThrow("Recover the pending operation");
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "no-effect",
      });
      await h.noPending();
      expect(h.host.mutations).toEqual(["PR_node1", "PR_node1"]);
    }),
  T,
);

test(
  "recovery of a completed conversion survives base and head drift",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "convert-then-500";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("HTTP 500");
      h.host.base = "f".repeat(40);
      h.host.head = "e".repeat(40);
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "ready",
        state: "open",
      });
      await h.noPending();
      await run({ kind: "claim", id: "feature" }, h.owner);
    }),
  T,
);

test(
  "recovery of a failed conversion clears the journal after the pull request closes",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "fail-before-convert";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("HTTP 500");
      h.host.state = "closed";
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "no-effect",
        state: "closed",
      });
      expect(h.host.draft).toBe(true);
      await h.noPending();
    }),
  T,
);

test(
  "recovery reports ready for a closed pull request that is no longer a draft",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "convert-then-500";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("HTTP 500");
      h.host.state = "closed";
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "ready",
        state: "closed",
      });
      await h.noPending();
    }),
  T,
);

test(
  "ready rejects a retargeted pull request without mutating anything",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.baseRef = "elsewhere";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("does not match");
      expect(h.host.mutations).toEqual([]);
      expect(h.host.draft).toBe(true);
      await h.noPending();
    }),
  T,
);

test(
  "recovery of a pending ready rejects a pull request with a different identity",
  async () => {
    const drift: Array<(h: Harness) => void> = [
      (h) => (h.host.headRef = "lanes/other"),
      (h) => (h.host.headRepo = "fork/repo"),
    ];
    for (const mode of ["convert-then-500", "fail-before-convert"] as const) {
      for (const change of drift) {
        await scenario("github", async (h) => {
          await h.publish();
          h.host.mode = mode;
          await expect(
            run({ kind: "ready", id: "feature" }, h.owner),
          ).rejects.toThrow("HTTP 500");
          change(h);
          await expect(run({ kind: "recover" }, h.owner)).rejects.toThrow(
            "does not match",
          );
          await expect(
            run({ kind: "claim", id: "feature" }, h.owner),
          ).rejects.toThrow("Recover the pending operation");
        });
      }
    }
  },
  T * 4,
);

test(
  "recovery reports a merged pull request as merged, not as its closed state",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "convert-then-500";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("HTTP 500");
      h.host.state = "closed";
      h.host.merged = true;
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "ready",
        state: "merged",
      });
      await h.noPending();
    }),
  T,
);

test(
  "ready verifies the converted pull request and leaves the journal pending when it drifted",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "convert-moves-base";
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("does not match");
      expect(h.host.draft).toBe(false);
      await expect(
        run({ kind: "claim", id: "feature" }, h.owner),
      ).rejects.toThrow("Recover the pending operation");
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "ready",
      });
      await h.noPending();
    }),
  T,
);

test(
  "ready requires the publication base to match the synced target",
  () =>
    scenario("github", async (h) => {
      const c1 = await h.commit("c1");
      await h.publish();
      const head = h.host.head;
      const staleBase = h.host.base;
      // Advance origin's main to c1, an ancestor of the track head, and sync.
      const repo = h.owner.cwd;
      const bare = join(repo, "..", "origin.git");
      const push = spawnSync("git", ["push", bare, `${c1}:refs/heads/main`], {
        cwd: repo,
        encoding: "utf8",
      });
      expect(push.status).toBe(0);
      h.host.base = c1;
      const synced = await run({ kind: "sync", id: "feature" }, h.owner);
      expect(synced).toMatchObject({ head, target: { sha: c1 } });
      expect(c1).not.toBe(staleBase);
      // The pull request's recorded base is now older than the target, so the
      // publication is not current even though head and host base both agree.
      await expect(
        run({ kind: "ready", id: "feature" }, h.owner),
      ).rejects.toThrow("Current publication required; publish first");
      expect(h.host.mutations).toEqual([]);
      expect(h.host.draft).toBe(true);
      await h.noPending();
      // Republishing records the new base, after which ready succeeds.
      await run({ kind: "publish", id: "feature", title: "Feature" }, h.owner);
      expect(await run({ kind: "ready", id: "feature" }, h.owner)).toMatchObject(
        { changed: true, draft: false },
      );
      expect(h.host.mutations).toEqual(["PR_node1"]);
      await h.noPending();
    }),
  T,
);

const ready = (h: Harness, dryRun = false, who = h.owner) =>
  run({ kind: "ready", id: "feature" }, dryRun ? { ...who, dryRun } : who);
const untouched = async (h: Harness) => {
  expect(h.host.mutations).toEqual([]);
  expect(h.host.draft).toBe(true);
  await h.noPending();
};

test(
  "ready refuses a dirty checkout or an operation in progress without mutating",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      await writeFile(join(h.path, "scratch.txt"), "uncommitted\n");
      await expect(ready(h)).rejects.toThrow("dirty");
      await expect(ready(h, true)).rejects.toThrow("dirty");
      await untouched(h);
      await rm(join(h.path, "scratch.txt"));
      const marker = resolve(
        h.path,
        h.git("rev-parse", "--git-path", "MERGE_HEAD"),
      );
      await writeFile(marker, `${h.host.head}\n`);
      await expect(ready(h)).rejects.toThrow("operation in progress");
      await untouched(h);
      await rm(marker);
      expect(await ready(h)).toMatchObject({ changed: true, draft: false });
    }),
  T,
);

test(
  "ready refuses a stale target until the track is synced",
  () =>
    scenario("github", async (h) => {
      const c1 = await h.commit("c1");
      await h.publish();
      // The remote-tracking base advances but the track is not synced.
      h.repoGit("update-ref", "refs/remotes/origin/main", c1);
      await expect(ready(h)).rejects.toThrow(
        "Track target is stale or not integrated; sync first",
      );
      await expect(ready(h, true)).rejects.toThrow("sync first");
      await untouched(h);
    }),
  T,
);

test(
  "a non-owner is refused before any dry-run or no-op outcome",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      await expect(ready(h, true, h.other)).rejects.toThrow("belongs to");
      h.host.draft = false;
      await expect(ready(h, true, h.other)).rejects.toThrow("belongs to");
      await expect(ready(h, false, h.other)).rejects.toThrow("belongs to");
      expect(h.host.mutations).toEqual([]);
      await h.noPending();
    }),
  T,
);

test(
  "a dry run applies the same refusals as a real run",
  async () => {
    await scenario("github", async (h) => {
      await h.commit("unpublished");
      await expect(ready(h, true)).rejects.toThrow("publish first");
      await h.publish();
      await h.commit("second");
      await expect(ready(h, true)).rejects.toThrow("publish first");
      await untouched(h);
    });
    await scenario("github", async (h) => {
      await h.publish();
      h.host.baseRef = "elsewhere";
      await expect(ready(h, true)).rejects.toThrow("does not match");
      await untouched(h);
    });
    await scenario("local", async (h) => {
      await h.commit("first");
      await expect(ready(h, true)).rejects.toThrow("Only GitHub tracks");
      await h.noPending();
    });
  },
  T * 3,
);

test(
  "an already ready pull request with a different identity is rejected, not a no-op",
  async () => {
    const drift: Array<(h: Harness) => void> = [
      (h) => (h.host.baseRef = "elsewhere"),
      (h) => (h.host.headRef = "lanes/other"),
    ];
    for (const change of drift)
      await scenario("github", async (h) => {
        await h.publish();
        h.host.draft = false;
        change(h);
        await expect(ready(h)).rejects.toThrow("does not match");
        await expect(ready(h, true)).rejects.toThrow("does not match");
        expect(h.host.mutations).toEqual([]);
        await h.noPending();
      });
  },
  T * 2,
);

test(
  "ready and its dry run are refused while an operation is pending",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "convert-then-500";
      await expect(ready(h)).rejects.toThrow("HTTP 500");
      await expect(ready(h)).rejects.toThrow("Recover the pending operation");
      await expect(ready(h, true)).rejects.toThrow(
        "Recover the pending operation",
      );
      expect(h.host.mutations).toEqual(["PR_node1"]);
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "ready",
      });
    }),
  T,
);

test(
  "ready and its dry run reject a pull request that drifted, draft or not, without mutating",
  async () => {
    const drift: Array<[string, (h: Harness) => void]> = [
      ["head", (h) => (h.host.head = "e".repeat(40))],
      ["closed", (h) => (h.host.state = "closed")],
      [
        "merged and closed",
        (h) => {
          h.host.state = "closed";
          h.host.merged = true;
        },
      ],
      ["merged but open", (h) => (h.host.merged = true)],
      ["head repository", (h) => (h.host.headRepo = "fork/repo")],
      ["base head", (h) => (h.host.base = "f".repeat(40))],
      ["head branch", (h) => (h.host.headRef = "lanes/other")],
      ["base branch", (h) => (h.host.baseRef = "elsewhere")],
    ];
    for (const [name, change] of drift)
      await scenario("github", async (h) => {
        await h.publish();
        change(h);
        for (const draft of [true, false]) {
          h.host.draft = draft;
          for (const dryRun of [false, true])
            await expect(
              ready(h, dryRun),
              `${name} (draft=${draft}, dryRun=${dryRun})`,
            ).rejects.toThrow("does not match");
          expect(h.host.draft).toBe(draft);
          expect(h.host.mutations).toEqual([]);
          await h.noPending();
        }
      });
  },
  T * 8,
);

test(
  "recovery of a pending ready is refused to a non-owner and keeps the journal",
  async () => {
    for (const [mode, recovered] of [
      ["convert-then-500", "ready"],
      ["fail-before-convert", "no-effect"],
    ] as const)
      await scenario("github", async (h) => {
        await h.publish();
        h.host.mode = mode;
        await expect(ready(h)).rejects.toThrow("HTTP 500");
        const converted = h.host.draft;
        await expect(
          run({ kind: "recover" }, h.other),
        ).rejects.toThrow("belongs to");
        await expect(
          run({ kind: "recover" }, { ...h.other, dryRun: true }),
        ).rejects.toThrow("belongs to");
        await expect(
          run({ kind: "claim", id: "feature" }, h.owner),
        ).rejects.toThrow("Recover the pending operation");
        expect(h.host.draft).toBe(converted);
        expect(h.host.mutations).toEqual(["PR_node1"]);
        expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
          recovered,
        });
        await h.noPending();
      });
  },
  T * 2,
);

test(
  "ready rejects a pull request whose base repository is not the configured one",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.baseRepo = "fork/repo";
      for (const draft of [true, false]) {
        h.host.draft = draft;
        await expect(ready(h)).rejects.toThrow("identity mismatch");
        await expect(ready(h, true)).rejects.toThrow("identity mismatch");
        expect(h.host.mutations).toEqual([]);
        await h.noPending();
      }
    }),
  T,
);

test(
  "ready reports no change when the pull request is converted elsewhere before the mutation",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      // The first read sees a draft; the read inside markReady sees it ready.
      h.host.draftReads = 1;
      expect(await ready(h)).toMatchObject({ changed: false, draft: false });
      expect(h.host.mutations).toEqual([]);
      expect(h.host.draft).toBe(false);
      await h.noPending();
    }),
  T,
);

test(
  "recovery of a pending ready is refused when the delivery scope changed",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "convert-then-500";
      await expect(ready(h)).rejects.toThrow("HTTP 500");
      const api = process.env.LANES_GITHUB_API_URL;
      process.env.LANES_GITHUB_API_URL = "http://127.0.0.1:9/";
      try {
        await expect(run({ kind: "recover" }, h.owner)).rejects.toThrow(
          "Delivery scope changed",
        );
      } finally {
        process.env.LANES_GITHUB_API_URL = api;
      }
      await expect(
        run({ kind: "claim", id: "feature" }, h.owner),
      ).rejects.toThrow("Recover the pending operation");
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "ready",
      });
      await h.noPending();
    }),
  T,
);

test(
  "a dry run of recovery reports the pending ready without recovering it",
  () =>
    scenario("github", async (h) => {
      await h.publish();
      h.host.mode = "convert-then-500";
      await expect(ready(h)).rejects.toThrow("HTTP 500");
      expect(
        await run({ kind: "recover" }, { ...h.owner, dryRun: true }),
      ).toEqual({ dryRun: true, kind: "ready", id: "feature" });
      await expect(
        run({ kind: "claim", id: "feature" }, h.owner),
      ).rejects.toThrow("Recover the pending operation");
      expect(h.host.mutations).toEqual(["PR_node1"]);
      expect(await run({ kind: "recover" }, h.owner)).toMatchObject({
        recovered: "ready",
      });
      await h.noPending();
    }),
  T,
);
