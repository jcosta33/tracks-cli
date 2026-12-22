import type { Step } from "../platform/history";
import { LanesError } from "../runtime";

const hours = (ms: number) => Math.round(ms / 36_000) / 100;
function spread(values: number[]) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number) => hours(sorted[Math.ceil(sorted.length * share) - 1]!);
  return { tracks: sorted.length, median: at(0.5), slowest: at(1) };
}
const tally = (names: string[]) => {
  const counts: Record<string, number> = {};
  for (const name of names) counts[name] = (counts[name] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
};

// What the recorded steps say about how work moves. A period counts what ended in it, wherever it
// began, so that old results do not come back with a late cleanup.
export function stats(
  recorded: { steps: Step[]; unreadable: number },
  days: number | undefined,
  now = Date.now(),
) {
  if (days !== undefined && !(days > 0))
    throw new LanesError("USAGE", "--days takes a positive number");
  const since = days === undefined ? 0 : now - days * 86_400_000;
  const recent = recorded.steps.filter((s) => Date.parse(s.at) >= since);
  const ids = new Set(
    recent.filter((s) => !s.code && s.step !== "cleanup").map((s) => s.id),
  );
  const tracks = [...ids].map((id) => {
    const own = recorded.steps.filter((s) => s.id === id && !s.code);
    const time = (found: Step | undefined) => found && Date.parse(found.at);
    const first = (...steps: string[]) =>
      time(own.find((s) => steps.includes(s.step)));
    const last = (...steps: string[]) =>
      time(own.findLast((s) => steps.includes(s.step)));
    const within = (n: number | undefined) =>
      n !== undefined && n >= since ? n : undefined;
    let held = 0;
    let from: number | undefined;
    for (const s of own) {
      if (s.step === "hold") from ??= Date.parse(s.at);
      else if (from !== undefined && ["resume", "retire", "merge"].includes(s.step)) {
        held += Math.max(0, Date.parse(s.at) - Math.max(from, since));
        from = undefined;
      }
    }
    if (from !== undefined) held += now - Math.max(from, since);
    return {
      opened: first("open", "claim"),
      published: first("publish"),
      judged: time(own.find((s) => s.verdict)),
      approved: time(own.findLast((s) => s.verdict === "approve")),
      merged: within(last("merge")),
      retired: within(last("retire")),
      verdicts: recent.filter((s) => s.id === id && !s.code && s.verdict).length,
      rounds: recent.filter(
        (s) => s.id === id && !s.code && s.verdict === "request-changes",
      ).length,
      replaced: recent.filter((s) => s.id === id && s.replaced).length,
      held,
    };
  });
  type Track = (typeof tracks)[number];
  const between = (from: keyof Track, to: keyof Track) =>
    spread(
      tracks.flatMap((t) => {
        const [a, b] = [t[from], t[to]];
        return a !== undefined && b !== undefined && b >= a && b >= since
          ? [b - a]
          : [];
      }),
    );
  const sum = (key: "rounds" | "replaced") => tracks.reduce((n, t) => n + t[key], 0);
  return {
    ...(recorded.steps[0] ? { recordedSince: recorded.steps[0].at } : {}),
    ...(days === undefined ? {} : { days }),
    tracks: {
      seen: tracks.length,
      merged: tracks.filter((t) => t.merged !== undefined).length,
      retired: tracks.filter((t) => t.retired !== undefined).length,
    },
    hours: {
      openToPublish: between("opened", "published"),
      publishToFirstVerdict: between("published", "judged"),
      approvalToMerge: between("approved", "merged"),
      openToMerge: between("opened", "merged"),
      onHold: spread(tracks.flatMap((t) => (t.held ? [t.held] : []))),
    },
    changesRequested: {
      total: sum("rounds"),
      tracksByRounds: tally(
        tracks.filter((t) => t.verdicts).map((t) => String(t.rounds)),
      ),
    },
    pushesOverRunningChecks: sum("replaced"),
    refusals: tally(recent.flatMap((s) => (s.code ? [`${s.step}: ${s.code}`] : []))),
    ...(recorded.unreadable ? { unreadableLines: recorded.unreadable } : {}),
  };
}
