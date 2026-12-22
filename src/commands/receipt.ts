import { readFileSync } from "node:fs";
import type { Evidence, Lane } from "../platform/state";
import type { PullText } from "../ports/host";
import { LanesError } from "../runtime";
import type { Context } from "./context";
import { linkLine, visible } from "./publication";

export type Report = {
  head: string;
  tested: { action: string; observed: string }[];
  untested: { behavior: string; reason: string }[];
};
const usage = (message: string): never => {
  throw new LanesError("USAGE", message);
};
const mark = "lanes-delivery/v1 ";

export function parseReport(raw: string, head: string): Report {
  let value: Partial<Report> | null;
  try {
    value = JSON.parse(raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw);
  } catch {
    return usage("The report must be JSON, or @FILE with JSON in it");
  }
  const entries = (list: unknown, name: string, keys: string[]) => {
    if (!Array.isArray(list)) return usage(`The report needs a list named ${name}`);
    for (const entry of list)
      if (
        !entry ||
        typeof entry !== "object" ||
        Object.keys(entry).sort().join() !== [...keys].sort().join() ||
        !Object.values(entry).every((v) => typeof v === "string" && v.trim())
      )
        usage(`Each entry of ${name} needs exactly ${keys.join(" and ")}`);
    return list;
  };
  const { head: tried, tested, untested, ...rest } = value ?? {};
  if (Object.keys(rest).length) usage("The report has head, tested and untested, nothing else");
  entries(tested, "tested", ["action", "observed"]);
  entries(untested, "untested", ["behavior", "reason"]);
  if (!tested!.length && !untested!.length) usage("The report is empty");
  if (tried !== head)
    throw new LanesError(
      "DELIVERY_BLOCKED",
      `The report is about ${tried ?? "no commit"}, but ${head} would land; try that one`,
    );
  return value as Report;
}
// One line, without HTML that could hide the lines after it.
const item = (text: string) =>
  `- ${text.trim().replace(/\s*\n\s*/g, " ").replaceAll("<", "&lt;")}`;
// The service reads closing words in a commit message without knowing Markdown.
export function commitMessage(ctx: Context, number: number, text: PullText): PullText {
  const body = text.body.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?(-->|$)/g, "").trim();
  const count = (part: string) => ctx.host!.closingPhrases(part).length;
  if (count(text.title) || count(body) !== count(visible(text.body)))
    throw new LanesError(
      "DELIVERY_BLOCKED",
      "The pull request's title or a code block in its text would close an issue from the commit message; reword it",
    );
  return { ...text, title: `${text.title} (#${number})`, body };
}
function render(ev: Evidence, lane: Lane, approvals: number, report?: Report): string {
  const part = (heading: string, lines: string[]) =>
    lines.length ? [`**${heading}**`, "", ...lines, ""] : [];
  const ran = (lane.verified ?? []).filter((v) => v.head === ev.head);
  return [
    `Delivering ${ev.head}, with ${approvals} current approval${approvals === 1 ? "" : "s"}.`,
    "",
    ...part("Tried by hand", (report?.tested ?? []).map((t) => item(`${t.action}: ${t.observed}`))),
    ...part("Not tried", (report?.untested ?? []).map((u) => item(`${u.behavior}: ${u.reason}`))),
    ...part(
      "Checks Tracks ran",
      ran.map((v) => item(`${v.check}: ${v.code === 0 ? "passed" : "did not pass"} (${Math.ceil(v.durationMs / 1000)} s)`)),
    ),
    `${mark}${JSON.stringify({ head: ev.head, signature: ev.signature, report: !!report })}`,
  ].join("\n");
}
// Leaves one receipt for each revision and report. A repeated merge finds the one it left.
export async function leaveReceipt(
  ctx: Context,
  lane: Lane,
  ev: Evidence,
  pull: { number: number; author: string },
  approvals: number,
  report?: Report,
): Promise<void> {
  const { requireReport, receipt } = ctx.config.delivery;
  if (!receipt) return;
  const host = ctx.host!;
  const body = render(ev, lane, approvals, report);
  const last = (text: string) => text.trimEnd().split(/\r?\n/).at(-1)!;
  const actor = (await host.authenticatedActor()).toLowerCase();
  const own = (await host.comments(pull.number)).filter(
    (c) => c.author?.toLowerCase() === actor,
  );
  if (!report) {
    const reported = `${mark}${JSON.stringify({ head: ev.head, signature: ev.signature, report: true })}`;
    if (own.some((c) => last(c.body) === reported)) return;
    if (requireReport)
      throw new LanesError(
        "DELIVERY_BLOCKED",
        `Policy requires --report on what was tried by hand on ${ev.head}`,
      );
  }
  if (own.some((c) => c.body.trimEnd() === body) || ctx.options.dryRun) return;
  await host.comment(pull.number, body);
}
// The change has landed, so a refusal here is reported and never fails the merge. The journal is
// still open, so recovery repeats this after an interruption.
export async function finishIssue(ctx: Context, lane: Lane, text?: PullText) {
  if (!ctx.config.delivery.closeIssue || !lane.issue) return {};
  const id = lane.issue;
  try {
    const found = text ?? (await ctx.host!.pullText(lane.publication!.number!));
    if (!visible(found.body).split("\n").some((l) => l.trim() === linkLine(ctx, lane, true)))
      return { issue: { id, closed: false, note: "The pull request does not close it" } };
    await ctx.tracker().close(id);
    return { issue: { id, closed: true } };
  } catch (error) {
    if (!(error instanceof LanesError) || error.code === "CANCELLED") throw error;
    return {
      issue: {
        id,
        closed: false,
        note: `The change landed, but the issue could not be closed: ${error.message}. Close it by hand`,
      },
    };
  }
}
