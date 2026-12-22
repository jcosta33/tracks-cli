import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { progressOf, run, stageOf, watch } from "../src/core";
import { keys, press, rows, start, type Data, type Readiness, type Track } from "../src/tui/model";
import { render } from "../src/tui/screen";
import { ago, fit, painter, scrub, width, wrap } from "../src/tui/text";
import { approve, scenario } from "./hosting";

const now = Date.parse("2026-01-02T12:00:00Z");
const track = (id: string, more: Partial<Track> = {}): Track => ({
  id,
  branch: `lanes/${id}`,
  path: `/work/${id}`,
  owner: "author",
  target: { ref: "main", sha: "b".repeat(40) },
  phase: "active",
  reviews: [],
  head: "a".repeat(40),
  clean: true,
  currentTarget: undefined,
  drift: false,
  activeDescendants: [],
  error: undefined,
  ...more,
});
const published = { publication: { head: "a".repeat(40), base: "b".repeat(40), number: 7 } };
const evidence = { head: "a", base: "b", mergeBase: "b", patchDigest: "c", signature: "d" };
const readiness = (more: Partial<Readiness> = {}): Readiness => ({
  ready: false,
  identity: "local-label",
  approvalBinding: "signature",
  requiredApprovals: 1,
  requiredChecks: ["test"],
  requireResolvedThreads: false,
  blockers: ["Something"],
  evidence,
  reviews: { approvals: 1, blocked: false },
  checks: [{ name: "test", state: "pass" }],
  ...more,
});
const data = (tracks: Track[], known: Record<string, Readiness> = {}): Data => ({
  tracks,
  readiness: new Map(Object.entries(known)),
  activity: {
    repository: "repo",
    steps: tracks.map((t) => ({ at: "2026-01-02T10:00:00Z", id: t.id, step: "open", ms: 1200 })),
    stats: {
      tracks: { seen: 1, merged: 0, retired: 0 },
      hours: { openToPublish: undefined, publishToFirstVerdict: undefined, approvalToMerge: undefined, openToMerge: undefined, onHold: undefined },
      changesRequested: { total: 0, tracksByRounds: {} },
      pushesOverRunningChecks: 0,
      refusals: { "merge: DELIVERY_BLOCKED": 2 },
    },
  },
  at: now,
});
const plain = painter(false);
const text = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");

test("a stage names what the track waits for", () => {
  const t = track("x", published);
  const name = (track: Track, r?: Readiness) => stageOf(track, r).name;
  expect(name(track("x"))).toBe("working");
  expect(name(t)).toBe("review");
  expect(name(t, readiness({ ready: true, blockers: [] }))).toBe("ready");
  expect(name({ ...t, hold: { reason: "Which?", at: "" } }, readiness({ ready: true }))).toBe("held");
  expect(name({ ...t, pending: { kind: "merge", laneId: "x" } })).toBe("pending");
  expect(name({ ...t, error: "Folder is gone" }, readiness())).toBe("broken");
  expect(name({ ...t, clean: false }, readiness())).toBe("working");
  expect(name(t, readiness({ reviews: { approvals: 0, blocked: true } }))).toBe("changes");
  expect(name(t, readiness({ checks: [{ name: "test", state: "fail" }] }))).toBe("failing");
  expect(name(t, readiness({ draft: true, reviews: { approvals: 0, blocked: false } }))).toBe("working");
  expect(name(t, readiness({ reviews: { approvals: 0, blocked: false } }))).toBe("review");
  expect(name(t, readiness({ checks: [{ name: "test", state: "pending" }] }))).toBe("checks");
  expect(name(t, readiness())).toBe("blocked");
  // A check that policy does not require holds nothing up.
  expect(
    name(t, readiness({ checks: [{ name: "test", state: "pass" }, { name: "extra", state: "fail" }] })),
  ).toBe("blocked");
  expect(stageOf({ ...t, drift: true }, readiness({ evidence: undefined, reviews: undefined }))).toEqual({
    name: "blocked",
    note: "Something",
    next: "tracks sync x",
  });
  expect(name({ ...t, phase: "merged" })).toBe("merged");
  expect(name({ ...t, phase: "cleaned" })).toBe("cleaned");
});

test("progress separates a new commit from a published one", () => {
  expect(progressOf(track("x", published), readiness())).toEqual({
    commit: "done",
    publish: "done",
    review: "done",
    checks: "done",
    merge: "open",
  });
  expect(progressOf(track("x", { ...published, head: "c".repeat(40) })).publish).toBe("started");
  expect(progressOf(track("x", { head: "b".repeat(40) })).commit).toBe("open");
  expect(progressOf(track("x", { phase: "retired" })).merge).toBe("failed");
});

test("text from elsewhere cannot act on the terminal", () => {
  expect(scrub({ a: ["\x1b[2Jhi\r\nthere\u202e", 1], "k\x07": null } as unknown)).toEqual({
    a: [" [2Jhi there", 1],
    "k ": null,
  });
});

test("text fits its columns, whatever its characters", () => {
  for (const value of ["", "short", "a much longer text than fits", "日本語のテキスト", "👩‍💻 emoji 👍🏽 text"])
    for (const columns of [1, 2, 7, 12]) {
      expect(width(fit(value, columns))).toBe(columns);
      for (const line of wrap(value, Math.max(2, columns)))
        expect(width(line)).toBeLessThanOrEqual(Math.max(2, columns));
    }
  expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
  expect(ago("2026-01-02T10:00:00Z", now)).toBe("2h");
});

test("every view fills the window exactly", () => {
  const long = "a-very-long-track-name-that-does-not-fit-anywhere-on-a-small-screen";
  const all = data(
    [
      track(long, { ...published, hold: { reason: "日本語 ".repeat(40), at: "2026-01-02T10:00:00Z" } }),
      ...Array.from({ length: 60 }, (_, i) => track(`t-${i}`, { parent: long })),
    ],
    { [long]: readiness({ blockers: ["x".repeat(300)] }) },
  );
  for (const used of [all, data([])])
   for (const view of ["tracks", "activity", "stats", "help"] as const)
    for (const focus of ["list", "detail"] as const)
      for (const columns of [20, 40, 63, 80, 100, 180])
        for (const rows of [5, 10, 24, 50]) {
          const lines = render({ ...start(), view, focus }, used, { columns, rows }, now, plain);
          expect(lines).toHaveLength(rows);
          expect(lines.filter((line) => width(line) > columns)).toEqual([]);
        }
});

test("the list puts first what waits for a person, and keeps the choice in view", () => {
  const all = data(
    [
      track("busy"),
      track("done", { phase: "cleaned" }),
      track("ask", { hold: { reason: "Which one?", at: "2026-01-02T10:00:00Z" } }),
      ...Array.from({ length: 40 }, (_, i) => track(`more-${i}`)),
    ],
  );
  const model = start();
  expect(rows(model, all)[0]!.track.id).toBe("ask");
  expect(rows(model, all).some((r) => r.track.id === "done")).toBe(false);
  const size = { columns: 80, rows: 20 };
  const shown = () => text(render(model, all, size, now, plain));
  expect(shown()).toContain("Waiting for a person 1");
  press(model, "\x1b[B", all, 10);
  expect(model.selected).toBe("busy");
  press(model, "G", all, 10);
  expect(shown()).toContain(`▸ ${model.selected}`);
  press(model, "a", all, 10);
  press(model, "G", all, 10);
  expect(model.selected).toBe("done");
});

test("keys filter, open and leave", () => {
  const all = data([track("alpha"), track("beta", { owner: "quinn" })]);
  const model = start();
  const type = (input: string) => keys(input).map((k) => press(model, k, all, 10)).at(-1);
  expect(keys("a\x1b[A\x1b[5~\x1bOB\x1b")).toEqual(["a", "\x1b[A", "\x1b[5~", "\x1bOB", "\x1b"]);
  // While typing, letters are text. That includes q.
  expect(type("/q")).toBeUndefined();
  expect(rows(model, all).map((r) => r.track.id)).toEqual(["beta"]);
  type("\r\r");
  expect(model).toMatchObject({ typing: false, focus: "detail", selected: "beta" });
  type("\x1b\x1b");
  expect(model).toMatchObject({ focus: "list", filter: "" });
  type("3");
  expect(model.view).toBe("stats");
  expect(type("d")).toBe("refresh");
  expect(model.days).toBe(7);
  type("\t");
  expect(model.view).toBe("tracks");
  expect(type("r")).toBe("refresh");
  expect(type("q")).toBe("quit");
  expect(type("/\x03")).toBe("quit");
});

test("an old or failed reading is said to be one", () => {
  const all = data([track("x")]);
  const bottom = (d: Data, at: number) =>
    text(render(start(), d, { columns: 90, rows: 12 }, at, plain).slice(-1));
  expect(bottom(all, now + 5000)).toContain("q quit");
  expect(bottom(all, now + 120_000)).toContain("Not updated since");
  expect(bottom({ ...all, failed: "Cannot read state" }, now)).toContain("Cannot read state");
});

let repo = "";
const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (r.status) throw new Error(r.stderr);
};
beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), "tracks-tui-"));
  git("init", "-b", "main");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "file"), "base\n");
  await run({ kind: "init", skipSkill: true }, { cwd: repo });
  git("add", ".");
  git("commit", "-m", "base");
  await run({ kind: "open", id: "one" }, { cwd: repo });
}, 30000);
afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(`${repo}-lanes`, { recursive: true, force: true });
});

test("watching reads as the owner and writes nothing", async () => {
  const folder = join(repo, ".git", "lanes");
  const state = () =>
    readdirSync(folder)
      .filter((f) => !f.startsWith("locks"))
      .map((f) => [f, readFileSync(join(folder, f)).toString("base64")]);
  const before = state();
  const source = watch({ cwd: repo, actor: "somebody-else" });
  const { lanes } = await source.status();
  expect(lanes).toMatchObject([{ id: "one", clean: true }]);
  const r = await source.readiness("one", lanes[0]!.owner);
  expect(r.blockers).toEqual(["Required current approvals are missing"]);
  expect((await source.activity()).steps).toMatchObject([{ id: "one", step: "open" }]);
  expect(state()).toEqual(before);
}, 30000);

const cli = resolve(import.meta.dir, "../src/cli.ts");
test("tui refuses to run without a terminal or for a program", () => {
  const tui = (...args: string[]) =>
    spawnSync(process.execPath, [cli, "tui", ...args], { cwd: repo, encoding: "utf8" });
  const piped = tui();
  expect(piped.status).toBe(1);
  expect(piped.stdout).toBe("");
  expect(piped.stderr).toContain("NO_TERMINAL");
  expect(JSON.parse(tui("--json").stdout).error.code).toBe("USAGE");
  expect(tui("extra").stderr).toContain("USAGE");
}, 30000);

// Bun has no terminal to offer on Windows.
test.skipIf(process.platform === "win32")("the screen follows changes and gives the terminal back", async () => {
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, cli, "tui"], {
    cwd: repo,
    env: { ...process.env, TERM: "xterm-256color" },
    terminal: { cols: 120, rows: 30, data: (_, chunk) => void (output += decoder.decode(chunk, { stream: true })) },
  });
  const until = async (wanted: string) => {
    const limit = Date.now() + 20000;
    while (!output.includes(wanted)) {
      if (Date.now() > limit) throw new Error(`Never showed ${wanted}: ${output.slice(-2000)}`);
      await Bun.sleep(50);
    }
  };
  try {
    await until("In progress");
    expect(output).toContain("\x1b[?1049h");
    await run({ kind: "hold", id: "one", reason: "Pick a colour" }, { cwd: repo });
    await until("Pick a colour");
    child.terminal!.write("q");
    expect(await child.exited).toBe(0);
    await until("\x1b[?1049l");
    expect(output.lastIndexOf("\x1b[?25h")).toBeGreaterThan(output.lastIndexOf("\x1b[?25l"));
  } finally {
    child.kill();
    child.terminal!.close();
  }
}, 60000);

test("a hosted track moves from review through its checks to ready", async () => {
  await scenario("merge", 'requiredChecks=["Gate"]\n', async ({ repo, as, host }) => {
    const source = watch({ cwd: repo });
    const seen = async () => {
      const t = (await source.status()).lanes[0]!;
      return stageOf(t, await source.readiness(t.id, t.owner));
    };
    expect(await seen()).toMatchObject({ name: "review", next: "tracks review feature" });
    host.checks = [{ name: "Gate", conclusion: "failure" }];
    expect(await seen()).toEqual({ name: "failing", note: "Gate" });
    host.checks = [{ name: "Gate", conclusion: "" }];
    await approve(as);
    expect(await seen()).toEqual({ name: "checks", note: "Gate" });
    host.checks = [{ name: "Gate", conclusion: "success" }];
    expect(await seen()).toEqual({ name: "ready", next: "tracks merge feature" });
  });
}, 60000);
