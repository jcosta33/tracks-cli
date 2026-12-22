import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Evidence, Lane } from "../platform/state";
import type { Finding, HostedReview } from "../ports/host";
import { LanesError } from "../runtime";
import { obtain, type Context } from "./context";
import { listFindings } from "./findings";

const usage = (message: string): never => {
  throw new LanesError("USAGE", message);
};
async function diff(
  ctx: Context,
  from: string,
  to: string,
  options: string[],
  paths: string[] = [],
): Promise<Buffer> {
  const result = await ctx.git.run([
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    ...(options.includes("-M") ? [] : ["--no-renames"]),
    ...options,
    from,
    to,
    "--",
    ...paths.map((path) => `:(literal)${path}`),
  ]);
  if (result.code)
    throw new LanesError("GIT_FAILED", "Cannot compare the reviewed revisions");
  return result.out;
}
// What policy wants pointed out: changes to the things that judge the change.
export async function sensitiveChanges(ctx: Context, ev: Evidence): Promise<string[]> {
  const { sensitive } = ctx.config.review;
  if (!sensitive.length) return [];
  const files = await diff(ctx, ev.mergeBase, ev.head, ["--name-only", "-z"]);
  return files
    .toString("utf8")
    .split("\0")
    .filter((file) => file && sensitive.some((path) => file.startsWith(path)));
}
export function roundsOf(ctx: Context, lane: Lane, reviews: HostedReview[]) {
  const count = ctx.host
    ? reviews.filter((r) => r.state.toUpperCase() === "CHANGES_REQUESTED").length
    : (lane.rounds ?? 0);
  const { roundLimit } = ctx.config.review;
  return {
    changesRequested: count,
    ...(roundLimit !== undefined && count >= roundLimit
      ? {
          advice: `Review rounds that asked for changes: ${count}. Tell the person what keeps going wrong and ask whether to continue; do not start over on another track without asking`,
        }
      : {}),
  };
}
// Whether policy lets this account's reviews count. Anyone can review a public pull request.
export function eligible(ctx: Context, review: HostedReview, author: string): boolean {
  const { reviewers } = ctx.config;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return (
    !same(review.reviewer, author) &&
    (reviewers.length
      ? reviewers.some((r) => same(r, review.reviewer))
      : ["OWNER", "MEMBER", "COLLABORATOR"].includes(review.association.toUpperCase()))
  );
}
export async function publicReviews(ctx: Context, lane: Lane): Promise<HostedReview[]> {
  const number = lane.publication?.number;
  if (!ctx.host || !number) return [];
  const { author } = await ctx.host.pull(number);
  return (await ctx.host.reviews(number)).filter((r) => eligible(ctx, r, author));
}

// Reads findings from JSON, or from a file named after @, and checks each against the change.
export async function parseFindings(
  ctx: Context,
  ev: Evidence,
  raw: string,
): Promise<Finding[]> {
  let value: unknown;
  try {
    value = JSON.parse(raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw);
  } catch {
    return usage("Findings must be JSON, or @FILE with JSON in it");
  }
  if (!Array.isArray(value) || !value.length)
    return usage("Findings must be a list with at least one entry");
  const findings = value.map((entry: Partial<Finding> | null, i): Finding => {
    const { path, line, side = "new", text, ...rest } = entry ?? {};
    if (
      typeof path !== "string" ||
      !path ||
      !Number.isSafeInteger(line) ||
      (side !== "new" && side !== "old") ||
      typeof text !== "string" ||
      !text.trim() ||
      Object.keys(rest).length
    )
      return usage(
        `Finding ${i + 1} needs path, line, text and optionally side (new or old)`,
      );
    return { path, line: line!, side, text };
  });
  // Compared the way the host shows it, where a moved file only shows what else changed in it.
  const shown = ["-M", "--diff-algorithm=myers"];
  const entries = (await diff(ctx, ev.mergeBase, ev.head, [...shown, "--name-status", "-z"]))
    .toString("utf8")
    .split("\0");
  const files = new Map<string, string[]>();
  while (entries.length > 1) {
    const paths = entries.splice(0, entries[0]!.startsWith("R") ? 3 : 2).slice(1);
    files.set(paths.at(-1)!, paths);
  }
  for (const { path, line, side } of findings) {
    const patch = files.has(path)
      ? await diff(
          ctx,
          ev.mergeBase,
          ev.head,
          [...shown, "-U0", "--inter-hunk-context=0"],
          files.get(path),
        )
      : "";
    const changed = [
      ...patch.toString("utf8").matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm),
    ].some((hunk) => {
      const [start, count] = side === "old" ? [hunk[1], hunk[2]] : [hunk[3], hunk[4]];
      return line >= Number(start) && line < Number(start) + Number(count ?? 1);
    });
    if (!changed)
      usage(`${path}:${line} (${side}) is not a changed line of this track`);
  }
  return findings;
}
// Writes everything a reviewer needs into one folder, so a large patch does not have to travel
// through a command's output.
export async function writeBundle(
  ctx: Context,
  lane: Lane,
  evidence: Evidence,
  patch: Buffer,
  extra: Record<string, unknown>,
) {
  const folder = join(
    ctx.git.commonDir,
    "lanes",
    "reviews",
    lane.id,
    evidence.signature.slice(0, 16),
  );
  const write = (name: string, content: string | Buffer) => {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o600 });
  };
  const files = (await diff(ctx, evidence.mergeBase, evidence.head, ["--name-status", "-z"]))
    .toString("utf8")
    .split("\0");
  const changes: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < files.length; i += 2)
    changes.push({ status: files[i]!, path: files[i + 1]! });
  write("patch.diff", patch);
  const missing: string[] = [];
  for (const path of ctx.config.review.include) {
    // From the merge base, so the change cannot rewrite the rules it is judged by.
    const entry = await ctx.git.exec(["ls-tree", evidence.mergeBase, "--", `:(literal)${path}`]);
    // A link or a folder has no text of its own.
    if (!/^100(644|755) blob /.test(entry)) missing.push(path);
    else {
      const file = await ctx.git.run(["show", `${evidence.mergeBase}:${path}`]);
      if (file.code) throw new LanesError("GIT_FAILED", `Cannot read ${path}`);
      write(join("context", path), file.out);
    }
  }
  const reviews = await publicReviews(ctx, lane);
  const last = reviews.findLast(
    (r) =>
      r.head !== evidence.head &&
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state.toUpperCase()),
  );
  const comparable = !!last && (await obtain(ctx, last.head));
  if (comparable)
    write("since-last-review.diff", await diff(ctx, last.head, evidence.head, ["--binary"]));
  const findings = ctx.host && lane.publication?.number ? await listFindings(ctx, lane) : [];
  write(
    "manifest.json",
    `${JSON.stringify(
      {
        track: lane.id,
        type: lane.type,
        issue: lane.issue,
        pullRequest: lane.publication?.url,
        evidence,
        changes,
        ...extra,
        ...(missing.length ? { missingContext: missing } : {}),
        ...(last
          ? {
              lastReview: {
                head: last.head,
                state: last.state,
                reviewer: last.reviewer,
                // False when the reviewed commit is gone, so there is nothing to compare with.
                comparable,
              },
            }
          : {}),
        findings,
      },
      null,
      2,
    )}\n`,
  );
  return folder;
}
