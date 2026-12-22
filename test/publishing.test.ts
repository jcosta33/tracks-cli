import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closingPhrases, issueLine } from "../src/adapters/github/host";
import { run } from "../src/core";
import { parseConfig } from "../src/platform/config";

const sections = `[[pullRequest.sections]]
heading = "### What"
from = "summary"
[[pullRequest.sections]]
heading = "### How to test"
from = "test"
[[pullRequest.sections]]
heading = "### Issues"
from = "issue"
`;
const rules = `[pullRequest]
title = '^(feat|fix)(\\([^)]+\\))?: .+$'
maxBodyBytes = 400
milestoneFromIssue = true
[pullRequest.labels]
fromIssue = true
exclude = ["priority:"]
types = { fix = "bug" }
model = true
${sections}[tracker]
provider = "github"
`;
const bun = JSON.stringify(process.execPath);
const check = (name: string, script: string, extra = "") =>
  `[[checks]]\nname="${name}"\ncommand=[${bun}, "-e", ${JSON.stringify(script)}]\n${extra}\n`;

async function scenario(
  policy: string,
  body: (h: {
    host: ReturnType<typeof service>["host"];
    path: string;
    as: (command: Parameters<typeof run>[0], dryRun?: boolean) => Promise<any>;
    commit: (file: string, message: string) => Promise<string>;
    git: (cwd: string, ...args: string[]) => string;
    bare: string;
  }) => Promise<void>,
  open: { issue?: string; type?: string; model?: string } = {},
  provider = 'provider="github"\nrepository="acme/repo"\nremote="origin"\n',
) {
  const root = await mkdtemp(join(tmpdir(), "tracks-publishing-"));
  const { host, server } = service();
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
  try {
    process.env.LANES_GITHUB_API_URL = `http://127.0.0.1:${server.port}/`;
    process.env.LANES_GITHUB_TEST_TOKEN = "dummy";
    process.env.GH_TOKEN = "ambient";
    const [repo, bare] = [join(root, "repo"), join(root, "origin.git")];
    git(root, "init", "-q", "--bare", bare);
    git(root, "init", "-q", "-b", "main", "repo");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.test");
    // Tracks reads the machine's settings and this helper does not, so fix the one that rewrites files.
    git(repo, "config", "core.autocrlf", "false");
    await writeFile(join(repo, "lanes.toml"), `version=1\nbase="main"\n${provider}${policy}`);
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "policy");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-q", "-u", "origin", "main");
    host.base = git(repo, "rev-parse", "HEAD");
    host.head = () => git(bare, "rev-parse", "refs/heads/lanes/feature");
    const as = (command: Parameters<typeof run>[0], dryRun = false) =>
      run(command, { cwd: repo, actor: "owner", dryRun });
    const { path } = await run(
      { kind: "open", id: "feature", ...open },
      { cwd: repo, actor: "owner" },
    );
    const commit = async (file: string, message: string) => {
      await writeFile(join(path, file), `${message}\n`);
      git(path, "add", ".");
      git(path, "commit", "-qm", message);
      return git(path, "rev-parse", "HEAD");
    };
    await body({ host, path, as, commit, git, bare });
  } finally {
    server.stop(true);
    for (const key of ["LANES_GITHUB_API_URL", "LANES_GITHUB_TEST_TOKEN", "GH_TOKEN"])
      if (kept[key] === undefined) delete process.env[key];
      else process.env[key] = kept[key];
    await rm(root, { recursive: true, force: true });
  }
}
type Label = { name: string; description: string | null };
function service() {
  const host = {
    base: "",
    head: () => "",
    pull: undefined as undefined | { title: string; body: string },
    attached: [] as string[],
    milestone: undefined as string | undefined,
    labels: [
      { name: "Bug", description: "Broken" },
      { name: "audio", description: null },
      { name: "old-model-1", description: "Authored by old-model-1" },
    ] as Label[],
    milestones: ["Beta"],
    issue: {
      labels: [{ name: "audio" }, { name: "Priority: high" }, { name: "gone" }],
      milestone: { title: "Beta" } as { title: string } | null,
    } as Record<string, unknown>,
    writes: [] as string[],
    failLabels: false,
    failProject: false,
    projects: [
      { id: "P1", title: "Roadmap", closed: false },
      { id: "P2", title: "Old", closed: true },
      { id: "P3", title: "Twice", closed: false },
      { id: "P4", title: "twice", closed: false },
      { id: "P5", title: "Launch", closed: false },
    ],
    on: [] as string[],
  };
  const graphql = ({ query, variables: v }: any) => {
    if (query.includes("repositoryOwner(")) {
      expect(v.owner).toBe("acme");
      expect(query).toContain("minPermissionLevel: WRITE");
      // Two a page, so that more pages are needed.
      const from = Number(v.after);
      return {
        repositoryOwner: {
          projectsV2: {
            nodes: host.projects.slice(from, from + 2),
            pageInfo: {
              hasNextPage: from + 2 < host.projects.length,
              endCursor: String(from + 2),
            },
          },
        },
      };
    }
    if (query.startsWith("query")) return { repository: { pullRequest: { id: "PR" } } };
    expect(v.contentId).toBe("PR");
    if (host.failProject) return undefined;
    if (!host.on.includes(v.projectId)) host.on.push(v.projectId);
    return { addProjectV2ItemById: { item: { project: { id: v.projectId } } } };
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname.replace("/repos/acme/repo", ""));
      const call = `${req.method} ${path}`;
      const input = ["POST", "PATCH"].includes(req.method) ? ((await req.json()) as any) : {};
      if (call === "POST /graphql") {
        const data = graphql(input);
        return Response.json(data ? { data } : { errors: [{ type: "FORBIDDEN", message: "secret" }] });
      }
      if (req.method !== "GET") host.writes.push(call);
      const repo = { full_name: "acme/repo" };
      const pull = () => ({
        number: 1,
        html_url: "https://github.com/acme/repo/pull/1",
        state: "open",
        merged: false,
        merge_commit_sha: null,
        draft: true,
        user: { login: "owner" },
        ...host.pull,
        labels: host.labels.filter((l) => host.attached.includes(l.name)),
        milestone: host.milestone ? { title: host.milestone } : null,
        head: { ref: "lanes/feature", sha: host.head(), repo },
        base: { ref: "main", sha: host.base, repo },
      });
      switch (call) {
        case "GET /branches/main":
          return Response.json({ commit: { sha: host.base } });
        case "GET /pulls":
          return Response.json(host.pull ? [pull()] : []);
        case "POST /pulls":
          host.pull = { title: input.title, body: input.body ?? "" };
          return Response.json({ number: 1 });
        case "GET /pulls/1":
          return Response.json(pull());
        case "PATCH /pulls/1":
          Object.assign(host.pull!, input);
          return Response.json(pull());
        case "GET /issues/12":
          return Response.json(host.issue);
        case "GET /labels":
          return Response.json(host.labels);
        case "POST /labels":
          host.labels.push({ name: input.name, description: input.description });
          return Response.json(input);
        case "GET /milestones":
          return Response.json(host.milestones.map((title, i) => ({ number: i + 1, title })));
        case "POST /issues/1/labels":
          if (host.failLabels) return new Response("no", { status: 500 });
          host.attached.push(...input.labels);
          return Response.json([]);
        case "PATCH /issues/1":
          host.milestone = host.milestones[input.milestone - 1];
          return Response.json({});
      }
      if (call.startsWith("DELETE /issues/1/labels/")) {
        host.attached = host.attached.filter((l) => !call.endsWith(`/${l}`));
        return Response.json([]);
      }
      return new Response("unexpected", { status: 404 });
    },
  });
  return { host, server };
}
const publish = (extra: object = {}) => ({ kind: "publish" as const, id: "feature", ...extra });
const texts = { summary: "Notes start on time.", test: "Play a song." };

test("publishing rules are strict", () => {
  const github = 'version=1\nbase="main"\nprovider="github"\nrepository="a/b"\n';
  expect(parseConfig(`${github}${rules}`, "/r").naming.required).toEqual(["model"]);
  for (const bad of [
    "[pullRequest]\ntitle='('",
    "[pullRequest]\nmaxBodyBytes=0",
    "[pullRequest]\nmilestoneFromIssue=true",
    "[pullRequest.labels]\nfromIssue=true",
    '[[pullRequest.sections]]\nheading="x"\nfrom="other"',
    '[[pullRequest.sections]]\nheading="x"\nfrom="test"\nempty="None."',
    `${sections}[[pullRequest.sections]]\nheading="x"\nfrom="test"`,
    '[[checks]]\nname="../x"\ncommand=["a"]',
    '[[checks]]\nname="x"\ncommand=[]',
    '[[checks]]\nname="x"\ncommand="a b"',
    '[[checks]]\nname="x"\ncommand=["a"]\n[[checks]]\nname="x"\ncommand=["b"]',
  ])
    expect(() => parseConfig(`${github}${bad}`, "/r")).toThrow();
  expect(() => parseConfig('version=1\nbase="main"\n[pullRequest]\ntitle="x"', "/r")).toThrow();
});

test("knows the phrases that close issues on GitHub", () => {
  for (const phrase of [
    "Closes #1",
    "fixed: #1",
    "RESOLVE a/b#2",
    "close https://github.com/a/b/issues/3",
    "Fixes GH-9",
    "fixes https://www.github.com/a/b/pull/3",
  ])
    expect(closingPhrases(`x ${phrase} y`)).toEqual([phrase]);
  for (const text of ["prefixes #1", "Related #1", "closes the gap", "fix 12"])
    expect(closingPhrases(text)).toEqual([]);
  expect(issueLine("4", true)).toBe("Closes #4");
  expect(issueLine("4", false, "a/b")).toBe("Related a/b#4");
});

test("writes the body from its sections and files the pull request like its issue", () =>
  scenario(
    rules,
    async ({ host, as, commit, git, bare }) => {
      await commit("a.txt", "fix(audio): start on time");
      await expect(as(publish({ summary: "x" }))).rejects.toThrow("--test");
      await expect(as(publish({ ...texts, title: "Start on time" }))).rejects.toThrow("does not match");
      await expect(as(publish({ ...texts, title: "fix: closes #3" }))).rejects.toThrow("closes an issue");
      await expect(as(publish({ ...texts, summary: "Start on  time" }))).rejects.toThrow("repeats");
      await expect(as(publish({ ...texts, summary: "Also fixes #4." }))).rejects.toThrow("outside");
      await expect(as(publish({ ...texts, test: "### What" }))).rejects.toThrow("repeats the section");
      await expect(as(publish({ ...texts, test: "x".repeat(400) }))).rejects.toThrow("400 bytes");
      await expect(as(publish({ ...texts, labels: ["nope"] }))).rejects.toThrow("no label nope");
      await expect(as(publish({ ...texts, labels: ["old-model-1"] }))).rejects.toThrow("--model");
      await expect(as(publish({ ...texts, milestone: "Gamma" }))).rejects.toThrow("Gamma");
      // Nothing refused has reached the host.
      expect(host.writes).toEqual([]);
      expect(git(bare, "for-each-ref", "refs/heads/lanes")).toBe("");
      expect(await as(publish({ ...texts, labels: ["bug"] }), true)).toMatchObject({
        plan: { title: "fix(audio): start on time", add: ["audio", "Bug", "new-model-2"] },
      });

      const first = await as(publish({ ...texts, labels: ["bug"] }));
      expect(first.notes).toEqual(["Label gone of the issue does not exist here"]);
      expect(host.pull).toEqual({
        title: "fix(audio): start on time",
        body: "### What\nNotes start on time.\n\n### How to test\nPlay a song.\n\n### Issues\nCloses #12\n",
      });
      expect(host.attached).toEqual(["audio", "Bug", "new-model-2"]);
      expect(host.labels.at(-1)).toEqual({ name: "new-model-2", description: "Authored by new-model-2" });
      expect(host.milestone).toBe("Beta");

      // Publishing more work leaves the text and labels alone, but drops another model's label.
      host.attached.push("old-model-1");
      host.writes = [];
      await commit("b.txt", "wip");
      await as(publish());
      expect(host.writes).toEqual(["DELETE /issues/1/labels/old-model-1"]);

      // One new part keeps the others.
      await as(publish({ test: "Play two songs.", link: "relates" }));
      expect(host.pull!.body).toContain("on time.\n\n### How to test\nPlay two songs.\n\n### Issues\nRelated #12\n");
      await as(publish({ summary: "Better." }));
      expect(host.pull!.body).toContain("Related #12");

      // Text written by hand on GitHub stays.
      host.pull!.body = `Hello.\n\n${host.pull!.body}\nMore notes.\n`;
      await as(publish({ test: "```sh\n### What\n```" }));
      expect(host.pull!.body).toBe(
        "Hello.\n\n### What\nBetter.\n\n### How to test\n```sh\n### What\n```\n\n### Issues\nRelated #12\n\nMore notes.\n",
      );
      for (const [before, after] of [["<!--", "-->"], ["```", "```"], ["~~~", ""]]) {
        const whole = host.pull!.body;
        const hidden = `${before}\n${whole.replaceAll("```", "")}\n${after}`;
        await expect(as(publish({ body: hidden }))).rejects.toThrow("lacks the section");
      }
      await expect(as(publish({ test: "<!-- nothing -->" }))).rejects.toThrow("is empty");

      // A body edited on GitHub still has to follow the rules, here and before a merge.
      host.pull!.body = "Fixes #9";
      await expect(as(publish())).rejects.toThrow("lacks the section");
      const { blockers } = await as({ kind: "readiness", id: "feature" });
      expect(blockers).toContain("The body lacks the section ### What");
      await expect(as(publish(texts))).rejects.toThrow("every section");
      await as(publish({ ...texts, link: "closes" }));
      expect(host.pull!.body).toContain("Closes #12");
    },
    { issue: "12", model: "new-model-2" },
  ), 120000);

test("a track without an issue says so and takes its label from its type", () =>
  scenario(
    rules,
    async ({ host, as, commit }) => {
      await commit("a.txt", "fix: start on time");
      await expect(as(publish({ ...texts, link: "closes" }))).rejects.toThrow("--link");
      host.failLabels = true;
      await expect(as(publish(texts))).rejects.toThrow("Publish again");
      expect(host.pull!.body).toContain("### Issues\nNone.\n");
      // The publication itself is done, so publishing again only finishes the labels.
      host.failLabels = false;
      await as(publish());
      expect(host.attached).toEqual(["Bug", "new-model-2"]);
      expect(host.milestone).toBeUndefined();
    },
    { type: "fix", model: "new-model-2" },
  ), 120000);

test("without rules nothing new is asked of the host", () =>
  scenario("", async ({ host, as, commit }) => {
    await commit("a.txt", "wip");
    await expect(as(publish({ summary: "x" }))).rejects.toThrow("pullRequest.sections");
    await as(publish({ title: "Anything closes #1" }));
    expect(host.writes).toEqual(["POST /pulls"]);
    await as(publish({ labels: ["AUDIO"] }));
    expect(host.attached).toEqual(["audio"]);
    await expect(as({ kind: "verify", id: "feature" })).rejects.toThrow("names no checks");
  }), 120000);

test("a pull request goes on the projects somebody names", () =>
  scenario("", async ({ host, as, commit, git, bare }) => {
    await commit("a.txt", "wip");
    for (const [name, message] of [
      ["Old", "no open project named Old"],
      ["Twice", "Several projects"],
    ] as const)
      for (const dry of [true, false])
        await expect(as(publish({ projects: ["roadmap", name] }), dry)).rejects.toThrow(message);
    expect(git(bare, "for-each-ref", "refs/heads/lanes")).toBe("");
    const projects = ["roadmap", "Launch", "ROADMAP"];
    expect(await as(publish({ projects }), true)).toMatchObject({
      projects: ["Roadmap", "Launch"],
    });
    expect(host.on).toEqual([]);
    host.failProject = true;
    const error: any = await as(publish({ projects })).catch((e) => e);
    expect(error).toMatchObject({ code: "PROJECTS_INCOMPLETE" });
    expect(error.message).toContain("(FORBIDDEN)");
    expect(error.message).not.toContain("secret");
    host.failProject = false;
    host.on = ["P3", "P4", "P1"];
    expect(await as(publish({ projects }))).toMatchObject({ projects: ["Roadmap", "Launch"] });
    expect(host.on).toEqual(["P3", "P4", "P1", "P5"]);
    await as(publish({ projects }));
    expect(host.on).toHaveLength(4);
  }), 120000);

test("a failing check stops the push and says why", () =>
  scenario(
    check("lint", 'const t = await Bun.stdin.json(); console.log(t.files.join(), t.title, process.env.GH_TOKEN, process.env.TRACKS_HEAD === t.head); process.exit(await Bun.file("bad.txt").exists() ? 3 : 0)', "publish=true") +
      check("docs", "process.exit(9)", 'publish=true\npaths=["docs/"]') +
      check("slow", "await Bun.sleep(60000)", "timeoutSeconds=1") +
      check("messy", 'await Bun.write("left.txt", "x")'),
    async ({ host, path, as, commit, git }) => {
      await commit("bad.txt", "bad");
      const failure = await as(publish({ title: "T" })).catch((e) => e);
      expect(failure).toMatchObject({
        code: "CHECK_FAILED",
        message: "Check lint failed with exit code 3",
      });
      expect(failure.details.output).toBe("bad.txt T undefined true\n");
      expect(await readFile(failure.details.log, "utf8")).toBe(failure.details.output);
      expect(host.writes).toEqual([]);
      git(path, "rm", "-q", "bad.txt");
      await commit("good.txt", "good");
      await as(publish({ title: "T" }));
      expect(host.writes).toEqual(["POST /pulls"]);
      const slow = as({ kind: "verify", id: "feature", check: "slow" });
      await expect(slow).rejects.toThrow("longer than 1 seconds");
      await expect(as({ kind: "verify", id: "feature", check: "messy" })).rejects.toThrow("changed the track");
      await rm(join(path, "left.txt"));
      await expect(as({ kind: "verify", id: "feature", check: "none" })).rejects.toThrow("no check named");
      // Nothing in docs changed, so that check does not apply.
      const { verified } = await as({ kind: "review", id: "feature" });
      expect(verified.map((v: any) => [v.check, v.state])).toEqual([
        ["lint", "pass"],
        ["slow", "fail"],
        ["messy", "fail"],
      ]);
      expect(await as({ kind: "status" })).toMatchObject({ pending: [] });
    },
  ), 120000);

test("a check ends with its program, whatever that left running", () =>
  scenario(
    check("daemon", `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { detached: true, stdio: "inherit", cwd: require("node:os").tmpdir() }).unref()`),
    async ({ as, commit }) => {
      await commit("a.txt", "a");
      const { results } = await as({ kind: "verify", id: "feature" });
      expect(results[0]).toMatchObject({ code: 0, timedOut: false });
      expect(results[0].durationMs).toBeLessThan(15000);
    },
    {},
    "",
  ), 120000);

test("a required check must have passed on exactly the revision that merges", () =>
  scenario(
    check("unit", "", "required=true"),
    async ({ as, commit, path }) => {
      await commit("a.txt", "a");
      const blockers = async () => (await as({ kind: "readiness", id: "feature" })).blockers;
      const missing = "Check unit has not run on this revision; run tracks verify feature";
      expect(await blockers()).toContain(missing);
      expect(await as({ kind: "verify", id: "feature" }, true)).toMatchObject({
        checks: [{ check: "unit", state: "missing" }],
      });
      const { results } = await as({ kind: "verify", id: "feature" });
      expect(results).toMatchObject([{ check: "unit", code: 0, timedOut: false }]);
      expect(await blockers()).not.toContain(missing);
      await commit("b.txt", "b");
      expect(await blockers()).toContain(missing);
      await expect(
        run({ kind: "verify", id: "feature" }, { cwd: path, actor: "someone" }),
      ).rejects.toThrow("belongs to");
      await expect(as({ kind: "merge", id: "feature" })).rejects.toThrow();
    },
    {},
    "",
  ), 120000);
