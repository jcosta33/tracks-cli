import { randomUUID } from "node:crypto";
import type { Config } from "../platform/config";
import { GitHub } from "../adapters/github/host";
import { GitHubIssues } from "../adapters/github/issues";
import { LanesError, type Options } from "../runtime";
import type {
  Issue,
  IssueEvent,
  Tracker,
  TrackerConfig,
  WorkState,
} from "../ports/tracker";

export type IssueCommand = {
  kind: "issue";
  action: "show" | "claim" | "release";
  issue: string;
  claim?: string;
};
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
  const [first, second, ...rest] = body.split(/\r?\n/);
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
function activeClaims(events: IssueEvent[], config: TrackerConfig): Claim[] {
  const boundary = events.findLastIndex((e) => e.kind !== "comment");
  return claimsIn(events.slice(boundary + 1), config).filter((c) => !c.released);
}
const describe = (claims: Claim[]) =>
  claims.map((c) => c.url ?? `comment ${c.commentId}`).join(", ");
const statusOf = (issue: Issue) =>
  issue.open ? (issue.statusName ?? "no status") : "closed";

export function trackerFor(config: Config, options: Options): Tracker {
  if (!config.tracker)
    throw new LanesError("NO_TRACKER", "Configure [tracker] in lanes.toml");
  return new GitHubIssues(
    new GitHub(config.tracker.repository, { signal: options.signal }),
    config.tracker,
  );
}

export async function issue(
  command: IssueCommand,
  config: Config,
  options: Options,
  tracker = trackerFor(config, options),
) {
  const settings = config.tracker!;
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
  return releaseIssue(
    tracker,
    settings,
    command.issue,
    command.claim,
    !!options.dryRun,
  );
}

function assertClaimable(found: Issue, config: TrackerConfig): void {
  if (!found.open || found.state !== "ready")
    blocked(
      `Issue ${found.id} is ${statusOf(found)}; only open ${config.statuses.ready} issues can be claimed`,
    );
}
async function confirmState(tracker: Tracker, id: string, state: WorkState) {
  await tracker.setState(id, state);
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
  const assertSole = async () => {
    const claims = activeClaims(await tracker.events(id), config);
    const others = claims.filter((c) => c.token !== token);
    if (others.length)
      blocked(`Issue ${id} was claimed at the same time: ${describe(others)}`);
    if (claims.length !== 1)
      blocked(
        `The claim on issue ${id} does not count; check that this account is an allowed claimant and the issue was not closed`,
      );
  };
  try {
    await assertSole();
    assertClaimable(await tracker.read(id), config);
    await assertSole();
  } catch (e) {
    // Withdrawing a claim that has not won can never create a second winner.
    try {
      await tracker.deleteComment(commentId);
    } catch (cleanup) {
      blocked(
        `${reason(e)}. Withdrawing claim comment ${commentId} also failed (${reason(cleanup)})`,
        { issue: id, token, commentId },
      );
    }
    throw e;
  }
  try {
    const active = await confirmState(tracker, id, "active");
    await assertSole();
    return { action: "claim", issue: active, token, commentId };
  } catch (e) {
    throw new LanesError(
      "CLAIM_INCOMPLETE",
      `Claim comment ${commentId} stays on issue ${id}, but the claim was not confirmed (${reason(e)}); undo it with tracks issue release ${id} --claim ${token}`,
      { issue: id, token, commentId },
    );
  }
}

async function releaseIssue(
  tracker: Tracker,
  config: TrackerConfig,
  id: string,
  token: string,
  dryRun: boolean,
) {
  const found = await tracker.read(id);
  if (!found.open) blocked(`Issue ${id} is closed`);
  if (found.statusName && !found.state)
    blocked(`Issue ${id} has an unmapped status: ${found.statusName}`);
  const events = await tracker.events(id);
  const active = activeClaims(events, config);
  if (active.length > 1)
    blocked(`Issue ${id} has several active claims: ${describe(active)}`);
  let claim = active[0];
  if (claim && claim.token !== token)
    blocked(`Issue ${id} is held by another claim: ${describe([claim])}`);
  if (!claim) {
    // The comment may already be released with the status write still missing. Finish that.
    const released = claimsIn(events, config).filter(
      (c) => c.released && c.token === token,
    );
    if (released.length !== 1)
      return blocked(`Issue ${id} has no active claim ${token}`);
    if (found.state === "backlog")
      blocked(`Issue ${id} was released and moved to ${found.statusName}`);
    claim = released[0]!;
  }
  if (dryRun) return { dryRun: true, action: "release", issue: found, claim };
  if (!claim.released) {
    await tracker.editComment(
      claim.commentId,
      `${fill(config.claimText, token)}\n${fill(config.releaseText, token)}`,
    );
    const after = await tracker.events(id);
    if (
      activeClaims(after, config).length ||
      !claimsIn(after, config).some((c) => c.released && c.token === token)
    )
      blocked(`Releasing claim comment ${claim.commentId} was not confirmed`);
  }
  if (found.state === "ready") return { action: "release", issue: found };
  try {
    return {
      action: "release",
      issue: await confirmState(tracker, id, "ready"),
    };
  } catch (e) {
    throw new LanesError(
      "RELEASE_INCOMPLETE",
      `The claim is released, but issue ${id} was not confirmed as ${config.statuses.ready} (${reason(e)}); run the same release again`,
      { issue: id, token },
    );
  }
}
