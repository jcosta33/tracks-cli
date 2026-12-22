import type { readiness } from "./delivery";
import type { status } from "./lifecycle";

type Track = Awaited<ReturnType<typeof status>>["lanes"][number];
type Readiness = Awaited<ReturnType<typeof readiness>>;

// Where a track stands, in the order a person wants to hear about it.
export const stages = [
  "held",
  "broken",
  "pending",
  "ready",
  "changes",
  "failing",
  "blocked",
  "review",
  "checks",
  "working",
  "merged",
  "retired",
  "cleaned",
] as const;
export type Stage = {
  name: (typeof stages)[number];
  // What this stage is about, where the name does not say it.
  note?: string;
  // The command that moves the track on, for whoever may run it.
  next?: string;
};

const failed = (r: Readiness) => [
  ...(r.checks ?? []).filter((c) => r.requiredChecks.includes(c.name) && c.state === "fail"),
  ...(r.verified ?? [])
    .filter((c) => c.required && c.state === "fail")
    .map((c) => ({ name: c.check })),
];
const waiting = (r: Readiness) =>
  (r.checks ?? []).filter(
    (c) => r.requiredChecks.includes(c.name) && ["pending", "missing"].includes(c.state),
  );

// Without readiness, which can take a while to arrive, it says only what the stored state shows.
export function stageOf(track: Track, r?: Readiness): Stage {
  const { id, hold, pending, error, publication } = track;
  if (track.phase === "cleaned") return { name: "cleaned" };
  if (hold) return { name: "held", note: hold.reason, next: `tracks resume ${id}` };
  if (pending)
    return {
      name: "pending",
      note: `${pending.kind} is running or was interrupted`,
      next: `tracks recover ${id} --dry-run`,
    };
  if (track.phase === "merged") return { name: "merged", next: `tracks cleanup ${id}` };
  if (track.phase === "retired")
    return { name: "retired", note: track.retired?.reason, next: `tracks cleanup ${id}` };
  if (error) return { name: "broken", note: error };
  if (!r) return { name: publication ? "review" : "working" };
  if (r.ready) return { name: "ready", next: `tracks merge ${id}` };
  if (track.clean === false) return { name: "working", note: "Uncommitted changes" };
  if (r.reviews?.blocked)
    return {
      name: "changes",
      note: r.rounds?.advice,
      ...(publication?.number ? { next: `tracks findings ${id}` } : {}),
    };
  if (!publication && !r.reviews?.approvals) return { name: "working" };
  if (!r.evidence)
    return {
      name: "blocked",
      note: r.blockers.at(-1),
      ...(track.drift ? { next: `tracks sync ${id}` } : {}),
    };
  const bad = failed(r);
  if (bad.length) return { name: "failing", note: bad.map((c) => c.name).join(", ") };
  if (r.draft) return { name: "working", note: "Draft pull request", next: `tracks ready ${id}` };
  if (r.reviews && r.reviews.approvals < r.requiredApprovals)
    return {
      name: "review",
      note: `${r.reviews.approvals} of ${r.requiredApprovals} approvals`,
      next: `tracks review ${id}`,
    };
  const open = waiting(r);
  if (open.length) return { name: "checks", note: open.map((c) => c.name).join(", ") };
  return { name: "blocked", note: r.blockers[0] };
}

// The five steps from the first commit to the merge, and how far each has come.
export type Progress = "done" | "started" | "failed" | "open";
export function progressOf(track: Track, r?: Readiness): Record<
  "commit" | "publish" | "review" | "checks" | "merge",
  Progress
> {
  const { phase, publication, head } = track;
  // A cleaned track can have ended either way, and keeps the record of which.
  if (track.merged)
    return { commit: "done", publish: "done", review: "done", checks: "done", merge: "done" };
  const checks = r?.checks ?? [];
  const settled = checks.length > 0 || !!r?.verified?.length;
  return {
    commit:
      publication || (head && head !== track.target.sha)
        ? "done"
        : track.clean === false
          ? "started"
          : "open",
    publish: !publication ? "open" : head && publication.head !== head ? "started" : "done",
    review: r?.reviews?.blocked
      ? "failed"
      : r?.reviews && r.reviews.approvals >= r.requiredApprovals
        ? "done"
        : publication && !r?.draft
          ? "started"
          : "open",
    checks: !r
      ? "open"
      : failed(r).length
        ? "failed"
        : waiting(r).length || checks.some((c) => c.state === "pending")
          ? "started"
          : settled &&
              checks.every((c) => c.state === "pass" || !r.requiredChecks.includes(c.name)) &&
              (r.verified ?? []).every((c) => !c.required || c.state === "pass")
            ? "done"
            : "open",
    merge: phase === "active" ? "open" : "failed",
  };
}
