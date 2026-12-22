import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseConfig } from "../src/platform/config";
import { GitHub } from "../src/adapters/github/host";
import { GitHubIssues } from "../src/adapters/github/issues";
import { issue } from "../src/commands/issues";

const policy = (extra = "") =>
  parseConfig(
    `version = 1\nbase = "main"\nrepository = "acme/repo"\n[tracker]\nprovider = "github"\n${extra}`,
    "/repo",
  );
const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const claimBody = (token: string) => `Claimed with Tracks (${token}).`;
const releasedBody = (token: string) =>
  `${claimBody(token)}\nReleased with Tracks (${token}).`;

type Entry = Record<string, unknown> & { event: string; id?: number };
const names = ["Backlog", "Todo", "In progress", "In review", "Done"];
const keys = ["backlog", "planned", "started", "started", "completed"];
const statusNode = (name: string) => {
  const i = names.indexOf(name);
  return {
    id: `S${i}`,
    name,
    category: { key: keys[i], state: name === "Done" ? "CLOSED" : "OPEN" },
  };
};
// An in-memory GitHub that serves one issue over the same requests the adapter sends.
function fakeGitHub(status: string | null = "Todo") {
  const hub = {
    status,
    open: true,
    timeline: [] as Entry[],
    writes: [] as string[],
    nextId: 100,
    // Runs before each request, so a test can interleave another actor or fail a call.
    before: (_call: string): Response | void => {},
    add(body: string, login = "jo", association = "OWNER") {
      const id = hub.nextId++;
      hub.timeline.push({
        event: "commented",
        id,
        body,
        user: { login },
        author_association: association,
        html_url: `https://github.com/acme/repo/issues/7#c${id}`,
      });
      return id;
    },
    bodies: () => hub.timeline.map((e) => e.body),
    async handle(url: URL, init: RequestInit): Promise<Response> {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const mutation = body?.query?.startsWith("mutation");
      const call = url.pathname === "/graphql" ? (mutation ? "SET" : "READ") : method;
      const early = hub.before(call);
      if (early) return early;
      if (call === "SET" || (call !== "READ" && call !== "GET")) hub.writes.push(call);
      const node = () => ({
        id: "I7",
        title: "Fix it",
        url: "https://github.com/acme/repo/issues/7",
        state: hub.open ? "OPEN" : "CLOSED",
        status: hub.status === null ? null : statusNode(hub.status),
      });
      if (call === "READ") {
        expect(body.variables).toEqual({ owner: "acme", name: "repo", number: 7 });
        const nodes = names.map(statusNode);
        return Response.json({
          data: {
            repository: {
              planningStatuses: { totalCount: nodes.length, nodes },
              issue: node(),
            },
          },
        });
      }
      if (call === "SET") {
        expect(body.variables.issueId).toBe("I7");
        hub.status = names[Number(body.variables.statusId.slice(1))]!;
        return Response.json({ data: { setIssueStatus: { issue: node() } } });
      }
      const issues = "/repos/acme/repo/issues";
      if (method === "GET" && url.pathname === `${issues}/7/timeline`) {
        const page = Number(url.searchParams.get("page"));
        return Response.json(hub.timeline.slice((page - 1) * 100, page * 100));
      }
      if (method === "POST" && url.pathname === `${issues}/7/comments`)
        return Response.json({ id: hub.add(body.body) }, { status: 201 });
      const id = Number(url.pathname.split("/").at(-1));
      const at = hub.timeline.findIndex((e) => e.id === id);
      expect(url.pathname).toBe(`${issues}/comments/${id}`);
      if (method === "PATCH") {
        hub.timeline[at]!.body = body.body;
        return Response.json({ id });
      }
      expect(method).toBe("DELETE");
      hub.timeline.splice(at, 1);
      return new Response(null, { status: 204 });
    },
  };
  return hub;
}
type Hub = ReturnType<typeof fakeGitHub>;
function run(
  hub: Hub,
  action: "show" | "claim" | "release",
  claim?: string,
  options: { dryRun?: boolean; extra?: string } = {},
) {
  const config = policy(options.extra);
  const api = new GitHub("acme/repo", {
    apiUrl: "http://127.0.0.1:1/",
    token: "x",
    fetcher: ((url: URL, init: RequestInit) => hub.handle(url, init)) as typeof fetch,
  });
  return issue(
    { kind: "issue", action, issue: "7", claim },
    config,
    { cwd: "/repo", dryRun: options.dryRun },
    new GitHubIssues(api, config.tracker!),
  ) as Promise<any>;
}

test("claim elects one comment and starts the issue; release returns it", async () => {
  const hub = fakeGitHub();
  const claimed = await run(hub, "claim");
  expect(hub.status).toBe("In progress");
  expect(hub.bodies()).toEqual([claimBody(claimed.token)]);
  expect((await run(hub, "show")).claims).toMatchObject([
    { token: claimed.token, author: "jo" },
  ]);
  await expect(run(hub, "claim")).rejects.toThrow("only open Todo issues");
  await expect(run(hub, "release", T1)).rejects.toThrow("has no claim");
  await run(hub, "release", claimed.token);
  expect(hub.status).toBe("Todo");
  expect(hub.bodies()).toEqual([releasedBody(claimed.token)]);
  expect((await run(hub, "claim")).token).not.toBe(claimed.token);
});

test("dry runs and refusals write nothing", async () => {
  const hub = fakeGitHub();
  expect((await run(hub, "claim", undefined, { dryRun: true })).dryRun).toBe(true);
  for (const status of ["Backlog", "In review", null]) {
    hub.status = status;
    await expect(run(hub, "claim")).rejects.toThrow("can be claimed");
  }
  hub.status = "Todo";
  hub.open = false;
  await expect(run(hub, "claim")).rejects.toThrow("is closed");
  hub.open = true;
  hub.add(claimBody(T1));
  await expect(run(hub, "claim")).rejects.toThrow("already claimed");
  await run(hub, "release", T1, { dryRun: true });
  expect(hub.writes).toEqual([]);
});

test("a rival claim posted at the same time makes this one withdraw", async () => {
  const hub = fakeGitHub();
  hub.before = (call) => {
    if (call === "POST") hub.add(claimBody(T1), "sam", "MEMBER");
  };
  const error: any = await run(hub, "claim").catch((e) => e);
  expect(error.message).toContain("claimed at the same time");
  expect(error.message).not.toContain("failed");
  expect(hub.bodies()).toEqual([claimBody(T1)]);
  expect(hub.status).toBe("Todo");
});

test("a rival arriving after the first check is still caught before the status write", async () => {
  const hub = fakeGitHub();
  let reads = 0;
  hub.before = (call) => {
    if (call === "READ" && ++reads === 2) hub.add(claimBody(T1), "sam", "MEMBER");
  };
  await expect(run(hub, "claim")).rejects.toThrow("claimed at the same time");
  expect(hub.writes).toEqual(["POST", "DELETE"]);
});

test("an issue that stops being ready during the election is not claimed", async () => {
  const hub = fakeGitHub();
  hub.before = (call) => {
    if (call === "POST") hub.status = "Backlog";
  };
  await expect(run(hub, "claim")).rejects.toThrow("is Backlog");
  expect(hub.timeline).toEqual([]);
  expect(hub.status).toBe("Backlog");
});

test("only eligible authors and exact text count as claims", async () => {
  const hub = fakeGitHub();
  hub.add(claimBody(T1), "stranger", "NONE");
  hub.add(`> ${claimBody(T1)}`);
  hub.add(`${claimBody(T1)}\nthanks`);
  hub.add(claimBody("not-a-token"));
  hub.add(`${releasedBody(T1)}\nmore`);
  hub.add(claimBody(T1), "past", "CONTRIBUTOR");
  expect((await run(hub, "show")).claims).toEqual([]);
  const formatted = fakeGitHub();
  formatted.add(`${claimBody(T1)}\r\n`, "helper", "COLLABORATOR");
  formatted.add(releasedBody(T2).replace("\n", "\r\n"));
  expect((await run(formatted, "show")).claims).toMatchObject([{ token: T1 }]);
  // Naming claimants replaces the association rule, in both directions.
  const extra = 'claimants = ["Stranger"]';
  expect((await run(hub, "show", undefined, { extra })).claims).toHaveLength(1);
  const other = fakeGitHub();
  await expect(run(other, "claim", undefined, { extra })).rejects.toThrow("does not count");
  expect(other.timeline).toEqual([]);
});

test("closing or reopening ends earlier claims", async () => {
  const hub = fakeGitHub();
  hub.add(claimBody(T1));
  hub.timeline.push({ event: "closed" });
  expect((await run(hub, "show")).claims).toEqual([]);
  hub.add(claimBody(T1));
  hub.timeline.push({ event: "reopened" });
  expect((await run(hub, "show")).claims).toEqual([]);
  await run(hub, "claim");
  expect(hub.status).toBe("In progress");
});

test("a failed status write keeps the claim and names its recovery", async () => {
  const hub = fakeGitHub();
  hub.before = (call) =>
    call === "SET" ? new Response("no", { status: 502 }) : undefined;
  const error: any = await run(hub, "claim").catch((e) => e);
  expect(error.code).toBe("CLAIM_INCOMPLETE");
  expect(error.message).toContain(`--claim ${error.details.token}`);
  expect(hub.bodies()).toEqual([claimBody(error.details.token)]);
  hub.before = () => {};
  await run(hub, "release", error.details.token);
  expect(hub.bodies()).toEqual([releasedBody(error.details.token)]);
});

test("a claim whose post had no clear outcome reports its token", async () => {
  const hub = fakeGitHub();
  hub.before = (call) => {
    if (call === "POST") return new Response("no", { status: 502 });
  };
  const error: any = await run(hub, "claim").catch((e) => e);
  expect(error.code).toBe("CLAIM_UNKNOWN");
  expect(error.details.token).toMatch(/^[0-9a-f-]{36}$/);
});

test("an interrupted release finishes on a repeat, and a handed-back issue stays put", async () => {
  const hub = fakeGitHub("In progress");
  hub.add(claimBody(T1));
  hub.before = (call) =>
    call === "SET" ? new Response("no", { status: 502 }) : undefined;
  await expect(run(hub, "release", T1)).rejects.toThrow("run the same release again");
  hub.before = () => {};
  await run(hub, "release", T1);
  expect(hub.status).toBe("Todo");
  expect(hub.writes.filter((w) => w === "PATCH")).toHaveLength(1);
  hub.status = "Backlog";
  expect((await run(hub, "release", T1)).statusChanged).toBe(false);
  expect(hub.status).toBe("Backlog");
});

test("release ends the claim but leaves a status someone else chose", async () => {
  for (const status of ["Backlog", "In review", "Todo", "Done", null]) {
    const hub = fakeGitHub(status);
    hub.add(claimBody(T1));
    expect((await run(hub, "release", T1)).statusChanged).toBe(false);
    expect(hub.bodies()).toEqual([releasedBody(T1)]);
    expect(hub.status).toBe(status);
  }
  const closed = fakeGitHub("In progress");
  closed.add(claimBody(T1));
  closed.timeline.push({ event: "closed" });
  closed.open = false;
  expect((await run(closed, "release", T1)).statusChanged).toBe(false);
  expect(closed.writes).toEqual(["PATCH"]);
});

test("a claim from before a reopen cannot move the issue", async () => {
  const hub = fakeGitHub("In progress");
  hub.add(claimBody(T1));
  hub.timeline.push({ event: "reopened" });
  expect((await run(hub, "release", T1)).statusChanged).toBe(false);
  expect(hub.status).toBe("In progress");
});

test("the last of several claims returns the issue, in either order", async () => {
  for (const [first, last] of [[T1, T2], [T2, T1]] as const) {
    const hub = fakeGitHub("In progress");
    hub.add(claimBody(T1));
    hub.add(claimBody(T2));
    expect((await run(hub, "release", first)).statusChanged).toBe(false);
    expect((await run(hub, "release", last)).statusChanged).toBe(true);
    expect(hub.status).toBe("Todo");
  }
});

test("repeating an old release does not disturb newer work", async () => {
  const hub = fakeGitHub("In progress");
  hub.add(releasedBody(T1));
  hub.add(releasedBody(T2));
  const repeat = await run(hub, "release", T1);
  expect(repeat.statusChanged).toBe(false);
  expect(repeat.note).toContain("by hand");
  expect(hub.status).toBe("In progress");
});

test("a release that is not confirmed says so", async () => {
  const hub = fakeGitHub("In progress");
  hub.add(claimBody(T1));
  hub.before = (call) => (call === "PATCH" ? Response.json({}) : undefined);
  await expect(run(hub, "release", T1)).rejects.toThrow("was not confirmed");
  expect(hub.status).toBe("In progress");
  hub.add(claimBody(T1));
  await expect(run(hub, "release", T1)).rejects.toThrow("several comments");
});

test("a status changed just before the write is not overwritten", async () => {
  const hub = fakeGitHub("In progress");
  hub.add(claimBody(T1));
  let reads = 0;
  hub.before = (call) => {
    if (call === "READ" && ++reads === 3) hub.status = "In review";
  };
  await expect(run(hub, "release", T1)).rejects.toThrow("is In review, not In progress");
  expect(hub.status).toBe("In review");
  const taken = fakeGitHub();
  reads = 0;
  taken.before = (call) => {
    if (call === "READ" && ++reads === 3) taken.status = "In progress";
  };
  await expect(run(taken, "claim")).rejects.toThrow("is In progress, not Todo");
  expect(taken.status).toBe("In progress");
  expect(taken.timeline).toEqual([]);
  const closing = fakeGitHub();
  reads = 0;
  closing.before = (call) => {
    if (call === "READ" && ++reads === 3) closing.open = false;
  };
  await expect(run(closing, "claim")).rejects.toThrow("is closed");
  expect(closing.writes).toEqual(["POST", "DELETE"]);
});

test("a slow release does not undo a claim made after a parallel run finished it", async () => {
  const hub = fakeGitHub("In progress");
  hub.add(claimBody(T1));
  let reads = 0;
  let raced = false;
  let rival: any;
  // The second status read comes after the release is written. Let the other run finish the
  // release and a rival claim the issue just before it.
  const handle = hub.handle.bind(hub);
  hub.handle = async (url, init) => {
    if (!raced && url.pathname === "/graphql" && ++reads === 2) {
      raced = true;
      await run(hub, "release", T1);
      rival = await run(hub, "claim");
    }
    return handle(url, init);
  };
  const slow = await run(hub, "release", T1);
  expect(slow).toMatchObject({ statusChanged: false });
  expect(slow.note).toContain("Still claimed");
  expect(hub.status).toBe("In progress");
  expect((await run(hub, "show")).claims).toMatchObject([{ token: rival.token }]);
});

test("a failed withdrawal prints the release that finishes it", async () => {
  const hub = fakeGitHub();
  hub.before = (call) => {
    if (call === "POST") hub.add(claimBody(T1), "sam", "MEMBER");
    if (call === "DELETE") return new Response("no", { status: 502 });
  };
  const error: any = await run(hub, "claim").catch((e) => e);
  expect(error.code).toBe("CLAIM_INCOMPLETE");
  expect(error.message).toContain(`issue release 7 --claim ${error.details.token}`);
  hub.before = () => {};
  await run(hub, "release", error.details.token);
  expect((await run(hub, "show")).claims).toMatchObject([{ token: T1 }]);
});

test("the claim is checked again after the status write", async () => {
  const rival = fakeGitHub();
  rival.before = (call) => {
    if (call === "SET") rival.add(claimBody(T1), "sam", "MEMBER");
  };
  const contested: any = await run(rival, "claim").catch((e) => e);
  expect(contested.code).toBe("CLAIM_INCOMPLETE");
  expect(contested.message).toContain("undo it with");
  const lost = fakeGitHub();
  lost.before = (call) => {
    if (call === "SET") lost.timeline.length = 0;
  };
  const gone: any = await run(lost, "claim").catch((e) => e);
  expect(gone.code).toBe("CLAIM_INCOMPLETE");
  expect(gone.message).toContain("by hand");
  expect(gone.message).not.toContain("issue release");
});

test("a status that does not stick is reported", async () => {
  const hub = fakeGitHub();
  let written = false;
  hub.before = (call) => {
    if (call === "SET") written = true;
    else if (written) hub.status = "Backlog";
  };
  await expect(run(hub, "claim")).rejects.toThrow("read back as Backlog");
  const ignored = fakeGitHub();
  ignored.before = (call) =>
    call === "SET"
      ? Response.json({
          data: {
            setIssueStatus: {
              issue: { id: "I7", state: "OPEN", status: statusNode("Todo") },
            },
          },
        })
      : undefined;
  await expect(run(ignored, "claim")).rejects.toThrow("did not set the status");
});

test("a status in the wrong category is refused", async () => {
  await expect(
    run(fakeGitHub(), "show", undefined, { extra: '[tracker.statuses]\nready = "In review"\nreview = "Todo"' }),
  ).rejects.toThrow("in the planned category");
});

test("reactions while reading do not count as changes, but claim edits do", async () => {
  const hub = fakeGitHub();
  hub.add(claimBody(T1));
  let count = 0;
  hub.before = (call) => {
    if (call === "GET") hub.timeline[0]!.reactions = { total_count: ++count };
  };
  expect((await run(hub, "show")).claims).toHaveLength(1);
  hub.before = (call) => {
    if (call === "GET") hub.timeline[0]!.body = `${claimBody(T1)}${++count}`;
  };
  await expect(run(hub, "show")).rejects.toThrow("kept changing");
});

test("a comment skipped between timeline pages is not missed", async () => {
  const hub = fakeGitHub();
  for (let i = 0; i < 100; i++) hub.add("chat");
  hub.add(claimBody(T1));
  let reads = 0;
  // Deleting an entry after page one is served moves the claim onto that page.
  hub.before = (call) => {
    if (call === "GET" && ++reads === 2) hub.timeline.splice(0, 1);
  };
  expect((await run(hub, "show")).claims).toHaveLength(1);
  hub.before = (call) => {
    if (call === "GET") hub.add("more chat");
  };
  await expect(run(hub, "show")).rejects.toThrow("kept changing");
});

test("an existing claim wording can be kept while another tool still reads it", async () => {
  const extra = `claimText = "Claimed by pnpm issue:claim (sourdaw-claim:v2:{token})."\nreleaseText = "Released by pnpm issue:release (sourdaw-release:v1:{token})."`;
  const hub = fakeGitHub();
  const { token } = await run(hub, "claim", undefined, { extra });
  await run(hub, "release", token, { extra });
  expect(hub.bodies()).toEqual([
    `Claimed by pnpm issue:claim (sourdaw-claim:v2:${token}).\nReleased by pnpm issue:release (sourdaw-release:v1:${token}).`,
  ]);
});

test("tracker policy is strict and optional", () => {
  expect(parseConfig('version = 1\nbase = "main"\n', "/repo").tracker).toBeUndefined();
  expect(policy().tracker?.repository).toBe("acme/repo");
  expect(policy('claimants = ["my-app[bot]"]').tracker?.claimants).toEqual(["my-app[bot]"]);
  for (const extra of [
    'provider2 = "x"',
    'claimText = "no token"',
    'claimText = "{token} {token}"',
    'repository = "acme/.."',
    'claimants = ["a b"]',
    '[tracker.statuses]\nready = "Backlog"',
    '[tracker.statuses]\ndone = "Done"',
  ])
    expect(() => policy(extra)).toThrow();
  expect(() =>
    parseConfig('version = 1\nbase = "main"\n[tracker]\nprovider = "github"\n', "/repo"),
  ).toThrow("repository");
});

test("the command line runs a claim against committed policy", async () => {
  const hub = fakeGitHub();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) =>
      hub.handle(new URL(req.url), {
        method: req.method,
        body: (await req.text()) || undefined,
      }),
  });
  const dir = await mkdtemp(join(tmpdir(), "tracks-issue-"));
  try {
    const git = (...args: string[]) => {
      const p = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      if (p.status) throw new Error(p.stderr);
    };
    git("init", "-b", "main");
    git("config", "user.email", "jo@example.test");
    git("config", "user.name", "Jo");
    git("config", "lanes.policyRef", "refs/heads/main");
    await writeFile(
      join(dir, "lanes.toml"),
      'version = 1\nbase = "main"\n[tracker]\nprovider = "github"\nrepository = "acme/repo"\n',
    );
    git("add", ".");
    git("commit", "-m", "policy");
    // Not spawnSync: the simulated host answers from this process.
    const tracks = async (...args: string[]) => {
      const p = Bun.spawn(
        [process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "--json", ...args],
        {
          cwd: dir,
          env: {
            ...process.env,
            LANES_GITHUB_API_URL: `http://127.0.0.1:${server.port}/`,
            LANES_GITHUB_TEST_TOKEN: "x",
          },
        },
      );
      return JSON.parse(await new Response(p.stdout).text());
    };
    const claimed = await tracks("issue", "claim", "7");
    expect(claimed).toMatchObject({ ok: true, result: { action: "claim" } });
    expect(hub.status).toBe("In progress");
    const token = claimed.result.token;
    expect((await tracks("issue", "release", "7", "--claim", token)).ok).toBe(true);
    expect(hub.status).toBe("Todo");
    for (const args of [
      ["issue"],
      ["issue", "close", "7"],
      ["issue", "claim"],
      ["issue", "claim", "seven"],
      ["issue", "release", "7"],
      ["issue", "claim", "7", "--claim", token],
    ])
      expect((await tracks(...args)).error.code).toBe("USAGE");
    expect((await tracks("doctor")).result).toMatchObject({ ok: true, tracker: "github" });
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
