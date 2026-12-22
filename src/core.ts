import { discoverGit } from "./platform/git";
import { loadConfig } from "./platform/config";
import { initialize, doctor } from "./commands/bootstrap";
import { Store } from "./platform/state";
import { LanesError, checkCancelled, type Options } from "./runtime";
import { hostFor, trackerFor, trackerAuthenticated } from "./adapters";
import { status, open, claim, sync, cleanup, recoverLocal } from "./commands/lifecycle";
import {
  publish,
  ready,
  review,
  checks,
  readiness,
  merge,
  recoverDelivery,
} from "./commands/delivery";
import { issue, type IssueCommand } from "./commands/issues";
import type { Context } from "./commands/context";

export type Command =
  | IssueCommand
  | { kind: "init"; base?: string; skipSkill?: boolean }
  | { kind: "doctor" | "status" | "recover" }
  | { kind: "open"; id: string; parent?: string }
  | {
      kind:
        | "claim"
        | "sync"
        | "ready"
        | "readiness"
        | "checks"
        | "merge"
        | "cleanup";
      id: string;
    }
  | { kind: "publish"; id: string; title?: string; body?: string }
  | {
      kind: "review";
      id: string;
      verdict?: "approve" | "request-changes";
      signature?: string;
      summary?: string;
      body?: string;
    };
export type RunResults = {
  issue: Awaited<ReturnType<typeof issue>>;
  init: Awaited<ReturnType<typeof initialize>>;
  doctor: Awaited<ReturnType<typeof doctor>>;
  status: Awaited<ReturnType<typeof status>>;
  open: Awaited<ReturnType<typeof open>>;
  claim: Awaited<ReturnType<typeof claim>>;
  sync: Awaited<ReturnType<typeof sync>>;
  cleanup: Awaited<ReturnType<typeof cleanup>>;
  publish: Awaited<ReturnType<typeof publish>>;
  ready: Awaited<ReturnType<typeof ready>>;
  review: Awaited<ReturnType<typeof review>>;
  readiness: Awaited<ReturnType<typeof readiness>>;
  checks: Awaited<ReturnType<typeof checks>>;
  merge: Awaited<ReturnType<typeof merge>>;
  recover:
    | Awaited<ReturnType<typeof recoverLocal>>
    | Awaited<ReturnType<typeof recoverDelivery>>
    | { pending: null; status: Awaited<ReturnType<typeof status>> };
};
async function runCommand(command: Command, options: Options) {
  checkCancelled(options.signal);
  const git = await discoverGit(options.cwd, options.signal);
  if (command.kind === "init")
    return initialize(git, {
      base: command.base,
      skipSkill: command.skipSkill,
      dryRun: options.dryRun,
    });
  if (command.kind === "doctor")
    return doctor(git, {
      host: (config) => hostFor(config, options),
      trackerAuthenticated,
    });
  // Issue claims live on the tracker, so a pending track operation never blocks them.
  if (command.kind === "issue") {
    const { config } = await loadConfig(git);
    return issue(command, config, options, trackerFor(config, options));
  }
  const store = new Store(git.commonDir, options.signal);
  const execute = async (
    state: ReturnType<Store["read"]>,
    save: () => void,
  ) => {
    const { config, policyDigest } = await loadConfig(git);
    const host = hostFor(config, options);
    const ctx: Context = {
      git,
      config,
      host,
      policyDigest,
      options,
      state,
      save,
    };
    if (
      state.pending &&
      !["status", "checks", "readiness", "recover"].includes(command.kind)
    )
      throw new LanesError(
        "PENDING_OPERATION",
        "Recover the pending operation before making changes",
        state.pending,
      );
    switch (command.kind) {
      case "status":
        return status(ctx);
      case "open":
        return open(ctx, command.id, command.parent);
      case "claim":
        return claim(ctx, command.id);
      case "sync":
        return sync(ctx, command.id);
      case "cleanup":
        return cleanup(ctx, command.id);
      case "publish":
        return publish(ctx, command.id, command.title, command.body);
      case "ready":
        return ready(ctx, command.id);
      case "review":
        return review(ctx, command.id, {
          verdict: command.verdict,
          signature: command.signature,
          summary: command.summary,
          body: command.body,
        });
      case "readiness":
        return readiness(ctx, command.id);
      case "checks":
        return checks(ctx, command.id);
      case "merge":
        return merge(ctx, command.id);
      case "recover":
        if (!state.pending) return { pending: null, status: await status(ctx) };
        return ["open", "sync", "cleanup"].includes(state.pending.kind)
          ? recoverLocal(ctx, state.pending)
          : recoverDelivery(ctx, state.pending);
    }
    throw new LanesError("USAGE", "Unknown command");
  };
  const readOnly =
    command.kind === "status" ||
    command.kind === "readiness" ||
    command.kind === "checks" ||
    (command.kind === "review" && !command.verdict);
  if (readOnly || options.dryRun)
    return execute(store.read(), () => {
      throw new LanesError(
        "READ_ONLY",
        "State changes are forbidden in read-only mode",
      );
    });
  return store.locked(execute);
}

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
