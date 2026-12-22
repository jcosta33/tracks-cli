import { expect, test } from "bun:test";
import { GitHub } from "../src/adapters/github/host";
import { GitHubIssues } from "../src/adapters/github/issues";
import { issue, type IssueCommand } from "../src/commands/issues";
import { parseConfig } from "../src/platform/config";
import type { Lane } from "../src/platform/state";

const config = parseConfig(
  'version = 1\nbase = "main"\nrepository = "acme/repo"\n[tracker]\nprovider = "github"\n',
  "/repo",
);
const names = ["Backlog", "Todo", "In progress", "In review"];
const statuses = ["backlog", "planned", "started", "started"].map((key, i) => ({
  id: `S${i}`,
  name: names[i],
  category: { key, state: "OPEN" },
}));
type Entry = Record<string, unknown>;
type Item = {
  title: string;
  body: string;
  status: number | null;
  open: boolean;
  reason?: string;
  labels: string[];
  milestone?: number;
  timeline: Entry[];
};
// A GitHub with several issues, over the requests the adapter sends.
function hub() {
  const items = new Map<number, Item>();
  const github = {
    items,
    writes: [] as string[],
    // Runs before each write, so that a test can fail it or change something first.
    before: (_call: string): Response | void => {},
    add(number: number, item: Partial<Item> = {}) {
      const added = {
        title: `Issue ${number}`,
        body: "",
        status: 1,
        open: true,
        labels: [],
        timeline: [],
        ...item,
      };
      items.set(number, added);
      return added;
    },
    async fetch(url: URL, init: RequestInit): Promise<Response> {
      const method = init.method ?? "GET";
      const input = init.body ? JSON.parse(String(init.body)) : undefined;
      const path = url.pathname.replace("/repos/acme/repo", "");
      const query = path === "/graphql" && !input.query.startsWith("mutation");
      if (method !== "GET" && !query) {
        const call = path === "/graphql" ? "STATUS" : `${method} ${path}`;
        const early = github.before(call);
        if (early) return early;
        github.writes.push(call);
      }
      const status = (i: Item) => (i.status === null ? null : statuses[i.status]);
      if (query) {
        const n = input.variables.number;
        const item = items.get(n)!;
        return Response.json({
          data: {
            repository: {
              planningStatuses: { totalCount: 4, nodes: statuses },
              issue: {
                id: `I${n}`,
                title: item.title,
                url: `https://github.com/acme/repo/issues/${n}`,
                state: item.open ? "OPEN" : "CLOSED",
                status: status(item),
              },
            },
          },
        });
      }
      if (path === "/graphql") {
        const item = items.get(Number(input.variables.issueId.slice(1)))!;
        item.status = Number(input.variables.statusId.slice(1));
        return Response.json({
          data: {
            setIssueStatus: {
              issue: { id: input.variables.issueId, state: "OPEN", status: status(item) },
            },
          },
        });
      }
      const shown = (n: number, i: Item) => ({
        number: n,
        title: i.title,
        body: i.body,
        html_url: `https://github.com/acme/repo/issues/${n}`,
        state: i.open ? "open" : "closed",
        labels: i.labels.map((name) => ({ name })),
      });
      if (path === "/labels") return Response.json([{ name: "Bug" }, { name: "tracking" }]);
      if (path === "/milestones") return Response.json([{ number: 4, title: "Beta" }]);
      if (path === "/issues" && method === "GET")
        return Response.json([
          { ...shown(90, github.add(90, { title: "A pull request" })), pull_request: {} },
          ...[...items].filter(([n, i]) => i.open && n !== 90).map(([n, i]) => shown(n, i)),
        ]);
      if (path === "/issues") {
        const item = github.add(50, { status: null, ...input });
        return Response.json(shown(50, item), { status: 201 });
      }
      const [, n, rest] = /^\/issues\/(\d+)(\/\w+)?$/.exec(path) ?? [];
      if (!n) {
        const id = Number(/^\/issues\/comments\/(\d+)$/.exec(path)![1]);
        for (const i of items.values())
          for (const e of i.timeline) if (e.id === id) e.body = input.body;
        return Response.json({ id });
      }
      const item = items.get(Number(n))!;
      if (rest === "/timeline") return Response.json(item.timeline);
      if (rest === "/labels") {
        item.labels.push(...input.labels);
        return Response.json([]);
      }
      if (rest === "/comments") {
        const id = 100 + item.timeline.length;
        item.timeline.push(comment(id, input.body));
        return Response.json({ id }, { status: 201 });
      }
      if (method === "PATCH") {
        if (input.body !== undefined) item.body = input.body;
        if (input.state) Object.assign(item, { open: false, reason: input.state_reason });
      }
      return Response.json(shown(Number(n), item));
    },
  };
  return github;
}
const comment = (id: number, body: string) => ({
  event: "commented",
  id,
  body,
  user: { login: "jo" },
  author_association: "OWNER",
});
const T = "11111111-1111-4111-8111-111111111111";
const claimed = () => [comment(100, `Claimed with Tracks (${T}).`)];
type Input = IssueCommand extends infer C ? (C extends unknown ? Omit<C, "kind"> : never) : never;
const as = (
  github: ReturnType<typeof hub>,
  command: Input,
  { dryRun = false, lanes = [] as Partial<Lane>[] } = {},
) =>
  issue(
    { kind: "issue", ...command } as IssueCommand,
    config,
    { cwd: "/repo", dryRun },
    new GitHubIssues(
      new GitHub("acme/repo", {
        apiUrl: "http://127.0.0.1:1/",
        token: "x",
        fetcher: ((url: URL, init: RequestInit) => github.fetch(url, init)) as typeof fetch,
      }),
      config.tracker!,
    ),
    () => lanes as Lane[],
  ) as Promise<any>;

test("filing checks everything first and never files twice", async () => {
  const github = hub();
  const file = (extra: object = {}, dryRun = false) =>
    as(github, { action: "file", title: "Beat drifts", body: "It does.", ...extra }, { dryRun });
  for (const [extra, message] of [
    [{ title: " " }, "--title"],
    [{ title: "a\nb" }, "one line"],
    [{ body: "" }, "--body"],
    [{ body: "@/nowhere" }, "Cannot read"],
    [{ to: "active" }, "--to"],
    [{ labels: ["nope"] }, "no label nope"],
    [{ milestone: "Gamma" }, "no open milestone Gamma"],
  ] as const)
    await expect(file(extra)).rejects.toThrow(message);
  const extra = { labels: ["bug"], milestone: "beta", to: "ready" };
  expect(await file(extra, true)).toMatchObject({ dryRun: true, labels: ["Bug"] });
  expect(github.writes).toEqual([]);
  expect(await file(extra)).toMatchObject({ issue: { id: "50", state: "ready" } });
  expect(github.items.get(50)).toMatchObject({ labels: ["Bug"], milestone: 4, status: 1 });
  await expect(file({ title: "beat drifts " })).rejects.toThrow("issues/50");

  // The answer is lost after GitHub filed it.
  github.items.clear();
  github.before = (call) => {
    if (call !== "POST /issues") return;
    github.add(50, { title: "Beat drifts" });
    return new Response("", { status: 502 });
  };
  await expect(file()).rejects.toMatchObject({ code: "FILING_UNKNOWN" });
  await expect(file()).rejects.toMatchObject({ code: "ALREADY_FILED" });
  github.items.clear();
  github.before = (call) =>
    call === "STATUS" ? new Response("", { status: 502 }) : undefined;
  await expect(file({ to: "backlog" })).rejects.toThrow("Issue 50 is filed");
  await expect(file({ to: "backlog" })).rejects.toThrow("not backlog yet");
  github.items.clear();
  github.before = () => new Response("", { status: 422 });
  await expect(file()).rejects.toThrow("HTTP 422");
});

test("edits need text that is there once", async () => {
  const github = hub();
  const item = github.add(7, { body: "- [ ] one\r\n- [ ] two\r\n" });
  const edit = (edits: unknown, dryRun = false) =>
    as(github, { action: "edit", issue: "7", edits: JSON.stringify(edits) }, { dryRun });
  for (const bad of [[], {}, [{ from: "", to: "x" }], [{ from: "one" }], [null]])
    await expect(edit(bad)).rejects.toThrow("--edits");
  await expect(edit([{ from: "three", to: "x" }])).rejects.toThrow("edit 1 is not in");
  await expect(edit([{ from: "one", to: "1" }, { from: "[ ]", to: "x" }])).rejects.toThrow("more than once");
  const both = [{ from: "one\n- [ ] two", to: "$& one\n- [x] two" }];
  expect(await edit(both, true)).toMatchObject({ dryRun: true });
  expect(github.writes).toEqual([]);
  await edit(both);
  expect(item.body).toBe("- [ ] $& one\n- [x] two\n");

  // A lost answer, then the same command again.
  const grow = [{ from: "two\n", to: "two\n- [ ] three\n" }, { from: "[x]", to: "[X]" }];
  github.before = () => {
    item.body = "- [ ] $& one\n- [X] two\n- [ ] three\n";
    return new Response("", { status: 502 });
  };
  await expect(edit(grow)).rejects.toMatchObject({ code: "EDIT_UNKNOWN" });
  expect(await edit(grow)).toMatchObject({ changed: false });
  await expect(edit([{ from: "gone", to: "" }])).rejects.toThrow("not in issue");
});

test("closing says why and respects a claim", async () => {
  const github = hub();
  const item = github.add(7, { timeline: claimed() });
  github.add(8);
  const close = (extra: object) => as(github, { action: "close", issue: "7", ...extra });
  await expect(close({})).rejects.toThrow("--reason");
  await expect(close({ by: "7" })).rejects.toThrow("itself");
  await expect(close({ by: "8" })).rejects.toThrow("Somebody works on");
  item.timeline = [];
  github.before = (call) =>
    call === "PATCH /issues/7" ? new Response("", { status: 502 }) : undefined;
  await expect(close({ by: "8", reason: "Same\ncause" })).rejects.toThrow("502");
  // Whoever closes need not be one whose claims count.
  item.timeline[0]!.author_association = "NONE";
  github.before = () => {};
  expect(await close({ by: "8", reason: "Same\ncause" })).toMatchObject({ changed: true });
  expect(item).toMatchObject({ open: false, reason: "not_planned" });
  expect(item.timeline.map((e) => e.body)).toEqual(["Replaced by #8. Same cause"]);
  expect(await close({ by: "8" })).toMatchObject({ changed: false });
});

test("a delivered issue is handed back with its claim, status and label", async () => {
  const github = hub();
  const item = github.add(7, { status: 3, timeline: claimed() });
  const merged = { id: "part", issue: "7", phase: "merged", merged: { head: "a", result: "b" } } as const;
  const handback = (extra: object = {}, lanes: Partial<Lane>[] = [merged]) =>
    as(github, { action: "handback", issue: "7", claim: T, to: "backlog", label: "Tracking", ...extra }, { lanes });
  await expect(handback({ to: "review" })).rejects.toThrow("--to");
  await expect(handback({}, [])).rejects.toThrow("tracks issue release");
  await expect(
    handback({}, [merged, { id: "more", issue: "7", phase: "active" }]),
  ).rejects.toThrow("still work on issue 7: more");
  await expect(handback({ label: "nope" })).rejects.toThrow("no label nope");
  expect(github.writes).toEqual([]);
  github.before = (call) => (call === "STATUS" ? new Response("", { status: 502 }) : undefined);
  await expect(handback()).rejects.toThrow("run the same handback again");
  github.before = () => {};
  expect(await handback()).toMatchObject({ action: "handback", statusChanged: true });
  expect(item.status).toBe(0);
  expect(new Set(item.labels)).toEqual(new Set(["tracking"]));
  expect(item.timeline[0]!.body).toContain("Released with");
  // Somebody moved it already, which is theirs to decide.
  Object.assign(item, { status: 1, labels: [], timeline: claimed() });
  expect(await handback()).toMatchObject({ statusChanged: false, note: expect.stringContaining("left alone") });
  item.open = false;
  await expect(handback()).rejects.toThrow("nothing to hand back");
});
