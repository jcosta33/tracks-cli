import { randomUUID } from "node:crypto";
import type { Config } from "../platform/config";
import type { Lane } from "../platform/state";
import { LanesError, type Options } from "../runtime";
import type {
  Issue,
  IssueEvent,
  Tracker,
  TrackerConfig,
  WorkState,
} from "../ports/tracker";
import { closeIssue, editIssue, fileIssue, known, type FileOptions } from "./filing";

export type IssueCommand =
  | {
  kind: "issue";
  action: "show" | "claim" | "release" | "handback" | "edit" | "close";
  issue: string;
  claim?: string;
  // Where a handed back issue goes, and a label that says why.
  to?: string;
  label?: string;
  edits?: string;
  by?: string;
  reason?: string;
} | ({ kind: "issue"; action: "file" } & FileOptions);
export type Claim = {
  token: string;
  commentId: string;
  author: string;
  released: boolean;
  url?: string;
};

const tokenPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const blocked = (message: string, details?: unknown): never => {
  throw new LanesError("CLAIM_BLOCKED", message, details);
};
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fill = (template: string, token: string) =>
  template.replace("{token}", () => token);

// A claim is a comment holding exactly the claim text. Releasing appends the release text as
// a second line. Anything else, such as a quotation, never takes part.
function parseClaim(
  body: string,
  config: TrackerConfig,
): { token: string; released: boolean } | undefined {
  const [first, second, ...rest] = body.trimEnd().split(/\r?\n/);
  const [before, after] = config.claimText.split("{token}") as [string, string];
  const token = first!.slice(before.length, first!.length - after.length);
  if (
    rest.length ||
    !tokenPattern.test(token) ||
    first !== fill(config.claimText, token)
  )
    return undefined;
  if (second === undefined) return { token, released: false };
  return second === fill(config.releaseText, token)
    ? { token, released: true }
    : undefined;
}
function claimsIn(events: IssueEvent[], config: TrackerConfig): Claim[] {
  return events.flatMap((event) => {
    if (event.kind !== "comment" || !event.eligible) return [];
    const parsed = parseClaim(event.body, config);
    return parsed
      ? [{ ...parsed, commentId: event.id, author: event.author, url: event.url }]
      : [];
  });
}
// Closing or reopening an issue ends every earlier claim.
function currentClaims(events: IssueEvent[], config: TrackerConfig): Claim[] {
  const boundary = events.findLastIndex((e) => e.kind !== "comment");
  return claimsIn(events.slice(boundary + 1), config);
}
const activeClaims = (events: IssueEvent[], config: TrackerConfig) =>
  currentClaims(events, config).filter((c) => !c.released);
const describe = (claims: Claim[]) =>
  claims.map((c) => c.url ?? `comment ${c.commentId}`).join(", ");
const statusOf = (issue: Issue) =>
  issue.open ? (issue.statusName ?? "no status") : "closed";

export async function issue(
  command: IssueCommand,
  config: Config,
  options: Options,
  tracker: Tracker,
  // The tracks of this repository, to see what became of an issue.
  lanes: () => Lane[] = () => [],
) {
  const settings = config.tracker!;
  if (command.action === "file") return fileIssue(tracker, command, options);
  if (command.action === "edit")
    return editIssue(tracker, command.issue, command.edits, options);
  if (command.action === "close")
    return closeIssue(
      tracker,
      command.issue,
      command,
      (events) => describe(activeClaims(events, settings)),
      options,
    );
  if (command.action === "show") {
    const found = await tracker.read(command.issue);
    return {
      issue: found,
      claims: activeClaims(await tracker.events(command.issue), settings),
    };
  }
  if (command.action === "claim")
    return claimIssue(tracker, settings, command.issue, !!options.dryRun);
  if (!command.claim || !tokenPattern.test(command.claim))
    throw new LanesError("USAGE", "Release needs --claim with the claim token");
  let ending: Ending = { action: "release", from: ["active"], to: "ready" };
  if (command.action === "handback") {
    const { to, label } = command;
    if (to !== "ready" && to !== "backlog")
      throw new LanesError("USAGE", "Handback needs --to ready or --to backlog");
    assertDelivered(command.issue, lanes());
    const found = await tracker.read(command.issue);
    if (!found.open)
      blocked(`Issue ${command.issue} is closed, so there is nothing to hand back`);
    ending = {
      action: "handback",
      from: ["active", "review"],
      to,
      ...(label === undefined
        ? {}
        : { label: known([label], await tracker.labels(), "label")[0] }),
    };
  }
  return releaseIssue(
    tracker,
    settings,
    command.issue,
    command.claim,
    !!options.dryRun,
    ending,
  );
}

function assertClaimable(found: Issue, config: TrackerConfig): void {
  if (!found.open || found.state !== "ready")
    blocked(
      `Issue ${found.id} is ${statusOf(found)}; only open ${config.statuses.ready} issues can be claimed`,
    );
}
async function moveTo(
  tracker: Tracker,
  id: string,
  state: WorkState,
  expected: WorkState,
) {
  await tracker.setState(id, state, expected);
  const found = await tracker.read(id);
  if (!found.open || found.state !== state)
    blocked(`Issue ${id} read back as ${statusOf(found)}`);
  return found;
}

// Election: post a claim, then win only when it is the sole active claim in a complete
// history. Two simultaneous claims can both withdraw, but can never both win.
async function claimIssue(
  tracker: Tracker,
  config: TrackerConfig,
  id: string,
  dryRun: boolean,
) {
  const found = await tracker.read(id);
  assertClaimable(found, config);
  const existing = activeClaims(await tracker.events(id), config);
  if (existing.length)
    blocked(`Issue ${id} is already claimed: ${describe(existing)}`);
  if (dryRun) return { dryRun: true, action: "claim", issue: found };

  const token = randomUUID();
  let commentId: string;
  try {
    commentId = (await tracker.comment(id, fill(config.claimText, token))).id;
  } catch (e) {
    throw new LanesError(
      "CLAIM_UNKNOWN",
      `The claim on issue ${id} may or may not have been posted (${reason(e)}); inspect tracks issue show ${id}`,
      { issue: id, token },
    );
  }
  const undo = `tracks issue release ${id} --claim ${token}`;
  const assertSole = async () => {
    const claims = activeClaims(await tracker.events(id), config);
    const others = claims.filter((c) => c.token !== token);
    if (others.length)
      blocked(`Issue ${id} was claimed at the same time: ${describe(others)}`);
    if (claims.length !== 1)
      throw new LanesError(
        "CLAIM_LOST",
        `The claim on issue ${id} does not count; check that this account is an allowed claimant and the issue was not closed`,
      );
  };
  const withdraw = async (cause: unknown): Promise<never> => {
    // Withdrawing a claim that has not won can never create a second winner.
    try {
      await tracker.deleteComment(commentId);
    } catch (cleanup) {
      throw new LanesError(
        "CLAIM_INCOMPLETE",
        `${reason(cause)}. Withdrawing claim comment ${commentId} also failed (${reason(cleanup)}); undo it with ${undo}, or delete the comment by hand`,
        { issue: id, token, commentId },
      );
    }
    throw cause;
  };
  try {
    await assertSole();
    assertClaimable(await tracker.read(id), config);
    await assertSole();
  } catch (e) {
    return withdraw(e);
  }
  try {
    const active = await moveTo(tracker, id, "active", "ready");
    await assertSole();
    return { action: "claim", issue: active, token, commentId };
  } catch (e) {
    const code = e instanceof LanesError ? e.code : undefined;
    // Refused before writing: the status is somebody else's, so this claim never won.
    if (code === "TRACKER_STATE") return withdraw(e);
    throw new LanesError(
      "CLAIM_INCOMPLETE",
      // Without its claim comment, a release has nothing to end and cannot restore the status.
      code === "CLAIM_LOST"
        ? `Issue ${id} was moved to ${config.statuses.active}, but its claim no longer counts (${reason(e)}); check the issue and set its status by hand`
        : `Claim comment ${commentId} stays on issue ${id}, but the claim was not confirmed (${reason(e)}); undo it with ${undo}`,
      { issue: id, token, commentId },
    );
  }
}

// How a claim ends: from which states the issue moves, where to, and with which label.
type Ending = {
  action: "release" | "handback";
  from: WorkState[];
  to: WorkState;
  label?: string;
};
// Handing back says that a part landed and the rest is for somebody else.
function assertDelivered(id: string, lanes: Lane[]): void {
  const own = lanes.filter((lane) => lane.issue === id);
  const working = own.filter((lane) => lane.phase === "active");
  if (working.length)
    blocked(
      `Tracks still work on issue ${id}: ${working.map((l) => l.id).join(", ")}`,
    );
  if (!own.some((lane) => lane.merged))
    blocked(
      `No track for issue ${id} has merged here; use tracks issue release instead`,
    );
}

// Release always ends the named claim. The status goes back to ready only when it still says
// active and nobody else holds the issue, so a release never undoes a later move.
async function releaseIssue(
  tracker: Tracker,
  config: TrackerConfig,
  id: string,
  token: string,
  dryRun: boolean,
  ending: Ending,
) {
  const { action, from, to, label } = ending;
  const found = await tracker.read(id);
  const events = await tracker.events(id);
  const matches = claimsIn(events, config).filter((c) => c.token === token);
  if (matches.length !== 1)
    return blocked(
      matches.length
        ? `Issue ${id} has several comments for claim ${token}: ${describe(matches)}`
        : `Issue ${id} has no claim ${token}`,
    );
  const claim = matches[0]!;
  if (dryRun) return {
      dryRun: true,
      action,
      issue: found,
      claim,
      ...(action === "handback" ? { to, label } : {}),
    };
  if (!claim.released) {
    await tracker.editComment(
      claim.commentId,
      `${fill(config.claimText, token)}\n${fill(config.releaseText, token)}`,
    );
    const after = await tracker.events(id);
    if (
      !claimsIn(after, config).some(
        (c) => c.commentId === claim.commentId && c.released,
      )
    )
      throw new LanesError(
        "RELEASE_INCOMPLETE",
        `Releasing claim comment ${claim.commentId} was not confirmed; run the same ${action} again`,
        { issue: id, token },
      );
  }
  try {
    const now = await tracker.read(id);
    const kept = (note?: string) => ({
      action,
      issue: now,
      statusChanged: false,
      ...(note ? { note } : {}),
    });
    if (!now.open || !now.state || !from.includes(now.state))
      return kept(
        action === "handback" && now.state !== to
          ? `Issue ${id} is ${statusOf(now)}, so its status and labels were left alone`
          : undefined,
      );
    // Read the claims after the status. A claim that made the issue active is then visible.
    const current = currentClaims(await tracker.events(id), config);
    const holders = current.filter((c) => !c.released);
    if (holders.length) return kept(`Still claimed: ${describe(holders)}`);
    // A repeat finishes an interrupted release only while no newer claim has followed it.
    const owns = claim.released
      ? current.at(-1)?.commentId === claim.commentId
      : current.some((c) => c.commentId === claim.commentId);
    if (!owns)
      return kept(
        `Issue ${id} is still ${now.statusName} with no active claim, but this claim did not put it there; set its status by hand if nobody is working on it`,
      );
    if (label !== undefined) await tracker.addLabel(id, label);
    return {
      action,
      issue: await moveTo(tracker, id, to, now.state),
      statusChanged: true,
    };
  } catch (e) {
    throw new LanesError(
      "RELEASE_INCOMPLETE",
      `The claim is released, but issue ${id} was not confirmed as ${config.statuses[to]} (${reason(e)}); run the same ${action} again`,
      { issue: id, token },
    );
  }
}
