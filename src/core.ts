import { basename } from "node:path";
import { discoverGit } from "./platform/git";
import { loadConfig, type Policy } from "./platform/config";
import {
  assertNotListedElsewhere,
  userRepository,
  type Role,
} from "./platform/user";
import { initialize, doctor } from "./commands/bootstrap";
import { history, remember, type Step } from "./platform/history";
import { Store, type State } from "./platform/state";
import { LanesError, checkCancelled, type Options } from "./runtime";
import {
  boardFor,
  hostFor,
  hostedPolicy,
  trackerFor,
  trackerAuthenticated,
} from "./adapters";
import {
  status,
  open,
  claim,
  sync,
  cleanup,
  hold,
  resume,
  recoverLocal,
  type TrackOptions,
} from "./commands/lifecycle";
import { confirm, findings, repair } from "./commands/findings";
import {
  publish,
  ready,
  review,
  checks,
  readiness,
  merge,
  recordMerged,
  recoverDelivery,
} from "./commands/delivery";
import {
  prune,
  recoverRetirement,
  retire,
  type RetireOptions,
} from "./commands/closing";
import type { PublishOptions } from "./commands/publication";
import { stats } from "./commands/stats";
import { verify } from "./commands/checks";
import { issue, type IssueCommand } from "./commands/issues";
import { assertSettled, laneFor, type Context } from "./commands/context";

export type Command =
  | IssueCommand
  | { kind: "init"; base?: string; skipSkill?: boolean }
  | { kind: "doctor" }
  // A screen that reads again and again leaves out Git's view of tracks that cannot change.
  | { kind: "status"; skipCleaned?: boolean }
  | { kind: "stats"; days?: number }
  | { kind: "recover"; id?: string }
  | ({ kind: "open"; id: string } & TrackOptions)
  | ({ kind: "claim"; id: string; path?: string } & TrackOptions)
  | {
      kind:
        | "sync"
        | "ready"
        | "readiness"
        | "checks";
      id: string;
    }
  // Without an ID it takes every finished track, and leaves what needs a person.
  | { kind: "cleanup"; id?: string; unattended?: boolean }
  | { kind: "prune"; id?: string }
  | ({ kind: "retire"; id: string } & RetireOptions)
  | ({ kind: "publish"; id: string } & PublishOptions)
  | { kind: "verify"; id: string; check?: string }
  | {
      kind: "review";
      id: string;
      verdict?: "approve" | "request-changes";
      signature?: string;
      summary?: string;
      body?: string;
      findings?: string;
      bundle?: boolean;
    }
  | { kind: "findings" | "resume"; id: string }
  | {
      kind: "repair";
      id: string;
      thread?: string;
      commit?: string;
      summary?: string;
    }
  | { kind: "confirm"; id: string; thread?: string }
  | { kind: "merge"; id: string; report?: string }
  | { kind: "hold"; id: string; reason?: string };
export type RunResults = {
  issue: Awaited<ReturnType<typeof issue>>;
  init: Awaited<ReturnType<typeof initialize>>;
  doctor: Awaited<ReturnType<typeof doctor>>;
  status: Awaited<ReturnType<typeof status>>;
  stats: ReturnType<typeof stats>;
  open: Awaited<ReturnType<typeof open>>;
  claim: Awaited<ReturnType<typeof claim>>;
  sync: Awaited<ReturnType<typeof sync>>;
  cleanup: Awaited<ReturnType<typeof cleanup>> | Awaited<ReturnType<typeof tidy>>;
  prune: Awaited<ReturnType<typeof prune>>;
  retire: Awaited<ReturnType<typeof retire>>;
  publish: Awaited<ReturnType<typeof publish>>;
  verify: Awaited<ReturnType<typeof verify>>;
  ready: Awaited<ReturnType<typeof ready>>;
  review: Awaited<ReturnType<typeof review>>;
  findings: Awaited<ReturnType<typeof findings>>;
  repair: Awaited<ReturnType<typeof repair>>;
  confirm: Awaited<ReturnType<typeof confirm>>;
  hold: Awaited<ReturnType<typeof hold>>;
  resume: Awaited<ReturnType<typeof resume>>;
  readiness: Awaited<ReturnType<typeof readiness>>;
  checks: Awaited<ReturnType<typeof checks>>;
  merge: Awaited<ReturnType<typeof merge>>;
  recover:
    | Awaited<ReturnType<typeof recoverLocal>>
    | Awaited<ReturnType<typeof recoverDelivery>>
    | Awaited<ReturnType<typeof recoverRetirement>>
    | { pending: null; status: Awaited<ReturnType<typeof status>> };
};
// Records merges made on the host, then removes the folders of finished tracks. Each track is its
// own command, so one that has to wait stops none of the others.
async function tidy(store: Store, options: Options) {
  const cleaned: string[] = [];
  const recorded: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const lane of Object.values(store.read().lanes)) {
    const { id } = lane;
    try {
      let ended = ["merged", "retired"].includes(lane.phase);
      if (lane.phase === "active" && lane.publication?.number) {
        ended = !!(await runCommand({ kind: "record", id }, options));
        if (ended) recorded.push(id);
        // A preview has recorded nothing that the cleanup could see.
        if (ended && options.dryRun) continue;
      }
      if (!ended) continue;
      await runCommand({ kind: "cleanup", id, unattended: true }, options);
      cleaned.push(id);
    } catch (error) {
      if (!(error instanceof LanesError) || error.code === "CANCELLED") throw error;
      skipped.push({ id, reason: error.message });
    }
  }
  return {
    action: "cleanup",
    cleaned,
    recorded,
    skipped,
    ...(options.dryRun ? { dryRun: true } : {}),
  };
}
type Internal = Command | { kind: "record"; id: string };
type Remembered = Map<Role, { at: number; policy: Policy }>;
const policyLastsMs = 60_000;
async function runCommand(
  command: Internal,
  options: Options,
  remembered?: Remembered,
): Promise<unknown> {
  checkCancelled(options.signal);
  const git = await discoverGit(options.cwd, options.signal);
  if (command.kind === "init")
    return initialize(git, {
      base: command.base,
      skipSkill: command.skipSkill,
      dryRun: options.dryRun,
    });
  if (command.kind === "stats") return stats(history(git.commonDir), command.days);
  git.withoutTokens = !!userRepository(git.root)?.identities;
  const policy = async (role: Role = "author"): Promise<Policy> => {
    const user = userRepository(git.root);
    const known = user?.policyBranch ? remembered?.get(role) : undefined;
    if (known && Date.now() - known.at < policyLastsMs) return known.policy;
    const loaded = await loadConfig(
      git,
      user?.policyBranch ? () => hostedPolicy(user, options, role) : undefined,
    );
    const { repository, tracker } = loaded.config;
    // Another project may track its issues in a listed repository.
    if (!user && repository) assertNotListedElsewhere(repository, git.root);
    for (const name of user ? [repository, tracker?.repository] : [])
      if (name && name.toLowerCase() !== user!.repository.toLowerCase())
        throw new LanesError(
          "INVALID_USER_CONFIG",
          `Policy names ${name}, but this checkout is configured for ${user!.repository}`,
        );
    remembered?.set(role, { at: Date.now(), policy: loaded });
    return loaded;
  };
  if (command.kind === "doctor")
    return doctor(git, {
      host: (config) => hostFor(config, options, userRepository(git.root)),
      trackerAuthenticated: (config) =>
        trackerAuthenticated(config, userRepository(git.root)),
      policy: () => policy(),
    });
  // Issue claims live on the tracker, so a pending track operation never blocks them.
  if (command.kind === "issue") {
    const { config } = await policy("operator");
    const tracker = trackerFor(config, options, userRepository(git.root));
    return issue(command, config, options, tracker, () =>
      Object.values(new Store(git.commonDir, options.signal).read().lanes),
    );
  }
  const store = new Store(git.commonDir, options.signal);
  if (command.kind === "cleanup" && command.id === undefined) return tidy(store, options);
  const readOnly =
    options.dryRun ||
    command.kind === "status" ||
    command.kind === "readiness" ||
    command.kind === "checks" ||
    command.kind === "findings" ||
    (command.kind === "review" && !command.verdict);
  const id =
    command.kind === "recover"
      ? (command.id ?? onlyPending(store.read()))
      : "id" in command
        ? command.id
        : undefined;
  const execute = async () => {
    const state = store.read();
    const pending = id === undefined ? undefined : state.lanes[id]?.pending;
    const reviewing =
      command.kind === "review" ||
      command.kind === "confirm" ||
      (command.kind === "recover" && pending?.kind === "review");
    const role = reviewing ? "reviewer" : "author";
    const { config, policyDigest, policyBranch } = await policy(role);
    const ctx: Context = {
      git,
      config,
      host: hostFor(
        config,
        options,
        userRepository(git.root),
        role,
        command.kind === "confirm" && !options.dryRun ? "threads" : undefined,
      ),
      tracker: () => trackerFor(config, options, userRepository(git.root)),
      board: () => boardFor(config, options, userRepository(git.root)),
      policyDigest,
      policyBranch,
      policy: () => policy(role),
      options,
      state,
      save(lane, check) {
        if (readOnly)
          throw new LanesError(
            "READ_ONLY",
            "State changes are forbidden in read-only mode",
          );
        const own = state.lanes[lane]!;
        const newest = store.update((current) => {
          check?.(current);
          current.lanes[lane] = own;
        });
        // Keep this command's own object, which its caller still holds.
        Object.assign(state.lanes, newest.lanes, { [lane]: own });
      },
      exclusive: (resource, fn) =>
        // Creating a checkout of a large repository takes a while, and several can wait in line.
        store.holding([`shared.${resource}`], fn, resource === "worktrees" ? 600000 : 60000),
    };
    if (id !== undefined && Object.hasOwn(state.lanes, id))
      if (!["status", "checks", "readiness", "recover", "findings", "hold", "resume"].includes(command.kind))
        assertSettled(state.lanes[id]!);
    switch (command.kind) {
      case "status":
        return status(ctx, command);
      case "open":
        return open(ctx, command.id, command);
      case "claim":
        return claim(ctx, command.id, command);
      case "sync":
        return sync(ctx, command.id);
      case "cleanup":
        return cleanup(ctx, command.id!, command);
      case "retire":
        return retire(ctx, command.id, command);
      case "prune":
        return prune(ctx, command.id);
      case "record":
        return recordMerged(ctx, command.id);
      case "publish":
        return publish(ctx, command.id, command);
      case "verify":
        return verify(ctx, command.id, command.check);
      case "ready":
        return ready(ctx, command.id);
      case "review":
        return review(ctx, command.id, {
          verdict: command.verdict,
          signature: command.signature,
          summary: command.summary,
          body: command.body,
          findings: command.findings,
          bundle: command.bundle,
        });
      case "findings":
        return findings(ctx, command.id);
      case "repair":
        return repair(ctx, command.id, command);
      case "confirm":
        return confirm(ctx, command.id, command.thread);
      case "hold":
        return hold(ctx, command.id, command.reason);
      case "resume":
        return resume(ctx, command.id);
      case "readiness":
        return readiness(ctx, command.id);
      case "checks":
        return checks(ctx, command.id);
      case "merge":
        return merge(ctx, command.id, command);
      case "recover": {
        if (id !== undefined) laneFor(ctx, id);
        if (!pending) return { pending: null, status: await status(ctx) };
        if (pending.kind === "retire") return recoverRetirement(ctx, pending);
        return ["open", "sync", "cleanup"].includes(pending.kind)
          ? recoverLocal(ctx, pending)
          : recoverDelivery(ctx, pending);
      }
    }
    throw new LanesError("USAGE", "Unknown command");
  };
  if (readOnly || id === undefined) return execute();
  const started = performance.now();
  const note = (outcome: Partial<Step>) => {
    try {
      // What was typed for a track that does not exist can be anything.
      if (!Object.hasOwn(store.read().lanes, id)) return;
    } catch {
      return;
    }
    remember(git.commonDir, {
      at: new Date().toISOString(),
      id,
      step: command.kind === "record" ? "merge" : command.kind,
      ms: Math.round(performance.now() - started),
      ...outcome,
    });
  };
  // One command at a time per track. Starting on a parent also keeps the parent from being
  // merged or cleaned up meanwhile.
  const names = [id];
  if ((command.kind === "open" || command.kind === "claim") && command.parent)
    names.push(command.parent);
  try {
    const result = await store.holding(names, execute);
    // Looking for a merge made on the host is a step only when there was one, and so is claiming
    // a track that is claimed already.
    const { path } = (result ?? {}) as { path?: string };
    if (command.kind === "record" ? result : command.kind !== "claim" || path)
      note({
        ...(command.kind === "recover" ? recoveredStep(result) : {}),
        ...(command.kind === "review" ? { verdict: command.verdict } : {}),
        ...((result as { replaced?: unknown } | undefined)?.replaced
          ? { replaced: true }
          : {}),
      });
    return result;
  } catch (error) {
    if (command.kind !== "record")
      note({ code: error instanceof LanesError ? error.code : "UNEXPECTED" });
    throw error;
  }
}
// A recovery that finds the step done finishes that step.
function recoveredStep(result: unknown): Partial<Step> {
  const { recovered, kind, disposition, verdict } = (result ?? {}) as Record<string, unknown>;
  if (recovered === "reviewed")
    return { step: "review", verdict: verdict as Step["verdict"] };
  if (kind === "open" && disposition === "completed") return { step: "open" };
  if (recovered === "merged") return { step: "merge" };
  if (recovered === "published") return { step: "publish" };
  return kind === "retire" && disposition === "completed" ? { step: "retire" } : {};
}
function onlyPending(state: State): string | undefined {
  const ids = Object.values(state.lanes)
    .filter((lane) => lane.pending)
    .map((lane) => lane.id);
  if (ids.length > 1)
    throw new LanesError(
      "USAGE",
      `Several tracks have pending operations; name one: ${ids.join(", ")}`,
    );
  return ids[0];
}

// Reads the same repository again and again, and can change nothing. Policy that comes from the
// host is asked for once a minute, so that an open screen does not use up the account's requests.
export function watch(options: Options) {
  const remembered: Remembered = new Map();
  const read = <C extends Command>(command: C, actor = options.actor) =>
    runCommand(command, { ...options, actor, dryRun: true }, remembered) as Promise<
      RunResults[C["kind"]]
    >;
  return {
    status: () => read({ kind: "status", skipCleaned: true }),
    // Readiness as the owner would see it. Whoever watches usually owns none of the tracks.
    readiness: (id: string, owner: string) => read({ kind: "readiness", id }, owner),
    async activity(days?: number) {
      const git = await discoverGit(options.cwd, options.signal);
      const recorded = history(git.commonDir);
      return {
        repository: basename(git.root),
        steps: recorded.steps,
        stats: stats(recorded, days),
      };
    },
  };
}
export { progressOf, stageOf, stages, type Progress, type Stage } from "./commands/stage";

export function run<C extends Command>(
  command: C,
  options: Options,
): Promise<RunResults[C["kind"]]>;
export async function run(command: Command, options: Options) {
  const laneId = "id" in command ? command.id : undefined;
  const progress = (step: string) =>
    options.onProgress?.({ step, ...(laneId ? { laneId } : {}) });
  progress(`${command.kind}:start`);
  try {
    const result = await runCommand(command, options);
    progress(`${command.kind}:complete`);
    return result;
  } catch (error) {
    progress(`${command.kind}:failure`);
    throw error;
  }
}
