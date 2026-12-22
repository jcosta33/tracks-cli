import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/platform/config";
import { approve, scenario } from "./hosting";

const id = "feature";
const policy = `requiredChecks=["Gate"]
[delivery]
requireReport=true
receipt=true
pullRequestMessage=true
checksFrom="github-actions"
closeIssue=true
[tracker]
provider="github"
`;

test("delivery policy is strict", () => {
  const parse = (extra: string, head = 'provider="github"\nrepository="a/b"\nstrategy="squash"') =>
    parseConfig(`version=1\nbase="main"\n${head}\n${extra}`, "/r").delivery;
  expect(parse("")).toEqual({
    requireReport: false,
    receipt: false,
    pullRequestMessage: false,
    closeIssue: false,
  });
  for (const bad of ["requireReport=true", "closeIssue=true", "receipt=1", 'checksFrom=""', "other=true"])
    expect(() => parse(`[delivery]\n${bad}`)).toThrow();
  expect(() => parse("[delivery]\nreceipt=true", 'provider="local"')).toThrow();
  expect(() =>
    parse("[delivery]\npullRequestMessage=true", 'provider="github"\nrepository="a/b"\nstrategy="rebase"'),
  ).toThrow("rebase");
});

test("a merge leaves a receipt with what was tried and closes the issue", () =>
  scenario("squash", policy, async ({ host, as, git, path, repo }) => {
    host.title = "feat: play";
    host.body = "It plays.\n\nCloses #12";
    const head = git(path, "rev-parse", "HEAD");
    await approve(as);
    const merge = (report?: unknown, dryRun = false) =>
      as({ kind: "merge", id, ...(report ? { report: JSON.stringify(report) } : {}) }, "owner", dryRun);
    const report = {
      head,
      tested: [{ action: "Pressed play", observed: "Heard\n a note" }],
      untested: [{ behavior: "Bluetooth", reason: "No speaker here" }],
    };

    // Only the named program's result counts.
    const gate = async () =>
      (await as({ kind: "checks", id })).results.find((r: any) => r.name === "Gate");
    expect(await gate()).toMatchObject({ state: "missing" });
    host.checks = [{ name: "Gate", conclusion: "success", app: "other" }];
    expect(await gate()).toMatchObject({ state: "untrusted", reason: expect.stringContaining("other") });
    await expect(merge(report)).rejects.toThrow("Required checks");
    host.checks = [{ name: "Gate", conclusion: "timed_out", app: "github-actions" }];
    expect(await gate()).toMatchObject({ state: "fail", reason: "timed_out" });
    host.checks = [{ name: "Gate", conclusion: "success", app: "github-actions" }];

    await expect(merge()).rejects.toThrow("requires --report");
    await expect(merge({ ...report, head: "a".repeat(40) })).rejects.toThrow("would land");
    await expect(merge({ ...report, tested: [{ action: "x" }] })).rejects.toThrow("exactly action and observed");
    await expect(merge({ head, tested: [], untested: [] })).rejects.toThrow("empty");
    await expect(merge({ ...report, mood: "good" })).rejects.toThrow("nothing else");
    // Somebody else's comment is no receipt.
    host.comments.push({
      user: { login: "stranger" },
      body: `lanes-delivery/v1 {"head":"${head}","report":true}`,
    });
    expect(await merge(report, true)).toMatchObject({ dryRun: true });
    expect(host.comments).toHaveLength(1);

    host.refuse = true;
    await expect(merge(report)).rejects.toThrow("405");
    await as({ kind: "recover", id });
    host.refuse = false;
    // The report is on the pull request already, so trying again does not need it.
    expect(await merge()).toMatchObject({ head, issue: { id: "12", closed: true } });
    expect(host.comments).toHaveLength(2);
    expect(host.comments[1]!.body).toContain(
      `Delivering ${head}, with 1 current approval.\n\n**Tried by hand**\n\n- Pressed play: Heard a note\n\n**Not tried**\n\n- Bluetooth: No speaker here\n`,
    );
    expect(host.message).toEqual({ title: "feat: play (#1)", body: host.body });
    expect(host.issue.state).toBe("closed");
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(head);
  }, { issue: "12" }), 60000);

test("an issue that cannot be closed does not undo a merge", () =>
  scenario("merge", policy.replace("requireReport=true\n", ""), async ({ host, as }) => {
    host.checks = [{ name: "Gate", conclusion: "success", app: "github-actions" }];
    host.body = "Closes #12";
    host.issue.locked = true;
    await approve(as);
    host.interrupt = true;
    await expect(as({ kind: "merge", id })).rejects.toThrow("502");
    expect(await as({ kind: "recover", id })).toMatchObject({
      recovered: "merged",
      issue: { closed: false, note: expect.stringContaining("Close it by hand") },
    });
    expect(host.comments).toHaveLength(1);
  }, { issue: "12" }), 60000);

test("an issue the change only relates to stays open", () =>
  scenario("squash", policy, async ({ host, as, git, path }) => {
    host.checks = [{ name: "Gate", conclusion: "success", app: "github-actions" }];
    host.body = "Related #12";
    await approve(as);
    const folder = await mkdtemp(join(tmpdir(), "tracks-report-"));
    const file = join(folder, "report.json");
    await writeFile(
      file,
      JSON.stringify({
        head: git(path, "rev-parse", "HEAD"),
        tested: [],
        untested: [{ behavior: "All", reason: "No screen" }],
      }),
    );
    expect(await as({ kind: "merge", id, report: `@${file}` })).toMatchObject({
      issue: { closed: false, note: "The pull request does not close it" },
    });
    expect(host.issue.state).toBe("open");
    await rm(folder, { recursive: true });
  }, { issue: "12" }), 60000);
