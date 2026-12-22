import packageInfo from "../package.json";
import { run, type Command } from "./core";
import { LanesError } from "./runtime";
import { show } from "./tui";
const help = `tracks — manage changes in isolated Git worktrees

Usage: tracks [global options] <command> [arguments] [options]
Commands: init, doctor, issue, status, stats, tui, open, claim, sync, verify, publish, ready, review, findings, repair, confirm, hold, resume, checks, readiness, merge, retire, recover, cleanup, prune
  init [--base BRANCH] [--skip-skill]
  issue show|claim NUMBER
  issue release NUMBER --claim TOKEN
  issue handback NUMBER --claim TOKEN --to ready|backlog [--label NAME]
  issue file --title TITLE --body TEXT|@FILE [--label NAME]... [--milestone TITLE] [--to ready|backlog]
  issue edit NUMBER --edits JSON|@FILE
  issue close NUMBER [--by NUMBER] [--reason TEXT]
  stats [--days N]
  tui   (a live screen for people; needs a terminal and changes nothing)
  open ID [--parent ID] [--type TYPE] [--issue ISSUE] [--model MODEL]
  claim ID [--path PATH] [the options of open]
  verify ID [--check NAME]
  publish ID [--title TITLE] [--body BODY | --summary TEXT --test TEXT --link closes|relates]
             [--model MODEL] [--label NAME]... [--milestone TITLE] [--project TITLE]...
  review ID [--bundle]
  review ID --verdict approve|request-changes --signature SHA [--body BODY] [--summary JSON]
            [--findings JSON|@FILE]
  repair ID --thread THREAD --summary TEXT [--commit SHA]
  confirm ID [--thread THREAD]
  hold ID --reason TEXT
  sync|ready|findings|resume|checks|readiness ID
  merge ID [--report JSON|@FILE]
  retire ID --reason TEXT [--by PULL_REQUEST] [--findings JSON|@FILE]
  cleanup ID | cleanup --all
  prune [ID]
  recover [ID]
Global: --repo PATH  --actor ACTOR  --dry-run  --json  --non-interactive  --help  --version
`;
const issueOptions: Record<
  Extract<Command, { kind: "issue" }>["action"],
  string[]
> = {
  show: [],
  claim: [],
  release: ["claim"],
  handback: ["claim", "to", "label"],
  file: ["title", "body", "label", "milestone", "to"],
  edit: ["edits"],
  close: ["by", "reason"],
};
function parse(args: string[]): {
  command?: Command | { kind: "tui" };
  cwd: string;
  actor?: string;
  dryRun: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
} {
  const flags = new Map<string, string | boolean>();
  const labels: string[] = [];
  const projects: string[] = [];
  const positional: string[] = [];
  const values = new Set([
    "repo",
    "actor",
    "base",
    "parent",
    "type",
    "issue",
    "model",
    "path",
    "title",
    "body",
    "verdict",
    "signature",
    "summary",
    "claim",
    "check",
    "test",
    "link",
    "label",
    "milestone",
    "findings",
    "thread",
    "commit",
    "reason",
    "report",
    "by",
    "days",
    "project",
    "to",
    "edits",
  ]);
  const booleans = new Set([
    "all",
    "json",
    "dry-run",
    "non-interactive",
    "help",
    "version",
    "skip-skill",
    "bundle",
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (!values.has(name) && !booleans.has(name))
        throw new LanesError("USAGE", `Unknown option: ${arg}`);
      if (flags.has(name) && !["label", "project"].includes(name))
        throw new LanesError("USAGE", `Duplicate option: ${arg}`);
      if (values.has(name)) {
        const v = args[++i];
        if (!v || v.startsWith("--"))
          throw new LanesError("USAGE", `Missing value for ${arg}`);
        flags.set(name, v);
        if (name === "label") labels.push(v);
        if (name === "project") projects.push(v);
      } else flags.set(name, true);
    } else if (arg.startsWith("-"))
      throw new LanesError("USAGE", `Unknown option: ${arg}`);
    else positional.push(arg);
  }
  const str = (k: string) => flags.get(k) as string | undefined;
  const globals = new Set([
    "repo",
    "actor",
    "dry-run",
    "json",
    "non-interactive",
    "help",
    "version",
  ]);
  const kind = positional[0];
  const allowed: Record<string, string[]> = {
    init: ["base", "skip-skill"],
    doctor: [],
    issue: [...new Set(Object.values(issueOptions).flat())],
    status: [],
    stats: ["days"],
    tui: [],
    recover: [],
    open: ["parent", "type", "issue", "model"],
    claim: ["parent", "type", "issue", "model", "path"],
    sync: [],
    ready: [],
    publish: [
      "title",
      "body",
      "summary",
      "test",
      "link",
      "model",
      "label",
      "milestone",
      "project",
    ],
    verify: ["check"],
    review: ["verdict", "signature", "body", "summary", "findings", "bundle"],
    findings: [],
    repair: ["thread", "commit", "summary"],
    confirm: ["thread"],
    hold: ["reason"],
    resume: [],
    readiness: [],
    checks: [],
    merge: ["report"],
    retire: ["reason", "by", "findings"],
    cleanup: ["all"],
    prune: [],
  };
  if (flags.has("help") || flags.has("version")) {
    if (flags.has("help") && flags.has("version"))
      throw new LanesError("USAGE", "Choose help or version");
    if (positional.length || [...flags.keys()].some((k) => !globals.has(k)))
      throw new LanesError("USAGE", "Unexpected arguments");
    return {
      cwd: str("repo") ?? process.cwd(),
      actor: str("actor"),
      dryRun: flags.has("dry-run"),
      json: flags.has("json"),
      help: flags.has("help"),
      version: flags.has("version"),
    };
  }
  if (!kind || !Object.hasOwn(allowed, kind))
    throw new LanesError("USAGE", "Unknown or missing command");
  for (const k of flags.keys())
    if (!globals.has(k) && !allowed[kind]!.includes(k))
      throw new LanesError("USAGE", `Option --${k} is not valid for ${kind}`);
  if (kind === "issue") {
    const [, name, number] = positional;
    if (
      !name ||
      !Object.hasOwn(issueOptions, name) ||
      positional.length !== (name === "file" ? 2 : 3)
    )
      throw new LanesError(
        "USAGE",
        "Expected issue show|claim|release|handback|edit|close NUMBER, or issue file",
      );
    const action = name as keyof typeof issueOptions;
    for (const k of flags.keys())
      if (!globals.has(k) && !issueOptions[action].includes(k))
        throw new LanesError("USAGE", `Option --${k} is not valid for issue ${action}`);
    if (action === "handback" && labels.length > 1)
      throw new LanesError("USAGE", "issue handback takes one --label");
    if (["release", "handback"].includes(action) && !flags.has("claim"))
      throw new LanesError("USAGE", `issue ${action} needs --claim TOKEN`);
    return {
      command:
        action === "file"
          ? {
              kind,
              action,
              title: str("title"),
              body: str("body"),
              milestone: str("milestone"),
              to: str("to"),
              labels,
            }
          : {
              kind,
              action,
              issue: number!,
              claim: str("claim"),
              to: str("to"),
              label: str("label"),
              edits: str("edits"),
              by: str("by"),
              reason: str("reason"),
            },
      cwd: str("repo") ?? process.cwd(),
      actor: str("actor"),
      dryRun: flags.has("dry-run"),
      json: flags.has("json"),
      help: false,
      version: false,
    };
  }
  const needsId =
    !["init", "doctor", "status", "stats", "tui", "recover", "prune"].includes(kind) &&
    !flags.has("all");
  if (
    kind === "recover" || kind === "prune"
      ? positional.length > 2
      : positional.length !== (needsId ? 2 : 1)
  )
    throw new LanesError(
      "USAGE",
      needsId ? "Exactly one track ID is required" : "Unexpected arguments",
    );
  const id = positional[1]!;
  let command: Command | { kind: "tui" };
  switch (kind) {
    case "init":
      command = { kind, base: str("base"), skipSkill: flags.has("skip-skill") };
      break;
    case "stats": {
      const days = str("days");
      if (days !== undefined && !/^[1-9]\d{0,4}$/.test(days))
        throw new LanesError("USAGE", "--days takes a whole number of days");
      command = { kind, ...(days === undefined ? {} : { days: Number(days) }) };
      break;
    }
    case "tui":
      for (const k of ["json", "non-interactive"])
        if (flags.has(k)) throw new LanesError("USAGE", `tui is for a person; --${k} has status`);
      command = { kind };
      break;
    case "doctor":
    case "status":
      command = { kind };
      break;
    case "recover":
      command = { kind, ...(positional[1] ? { id: positional[1] } : {}) };
      break;
    case "open":
    case "claim":
      command = {
        kind,
        id,
        parent: str("parent"),
        type: str("type"),
        issue: str("issue"),
        model: str("model"),
        ...(kind === "claim" ? { path: str("path") } : {}),
      };
      break;
    case "publish":
      {
        const link = str("link");
        if (link !== undefined && link !== "closes" && link !== "relates")
          throw new LanesError("USAGE", "--link must be closes or relates");
        command = {
          kind,
          id,
          title: str("title"),
          body: str("body"),
          summary: str("summary"),
          test: str("test"),
          link,
          model: str("model"),
          labels,
          milestone: str("milestone"),
          projects,
        };
      }
      break;
    case "verify":
      command = { kind, id, check: str("check") };
      break;
    case "review": {
      const v = str("verdict");
      if (v !== undefined && v !== "approve" && v !== "request-changes")
        throw new LanesError("USAGE", "Invalid verdict");
      if ((v && !str("signature")) || (!v && str("signature")))
        throw new LanesError(
          "USAGE",
          "A verdict and signature must be supplied together",
        );
      command = {
        kind,
        id,
        verdict: v,
        signature: str("signature"),
        summary: str("summary"),
        body: str("body"),
        findings: str("findings"),
        bundle: flags.has("bundle"),
      };
      break;
    }
    case "repair":
      command = {
        kind,
        id,
        thread: str("thread"),
        commit: str("commit"),
        summary: str("summary"),
      };
      break;
    case "confirm":
      command = { kind, id, thread: str("thread") };
      break;
    case "merge":
      command = { kind, id, report: str("report") };
      break;
    case "retire": {
      const by = str("by");
      if (by !== undefined && !/^[1-9]\d{0,14}$/.test(by))
        throw new LanesError("USAGE", "--by takes the number of a pull request");
      command = {
        kind,
        id,
        reason: str("reason"),
        findings: str("findings"),
        ...(by === undefined ? {} : { by: Number(by) }),
      };
      break;
    }
    case "cleanup":
    case "prune":
      command = { kind, ...(positional[1] ? { id: positional[1] } : {}) };
      break;
    case "hold":
      command = { kind, id, reason: str("reason") };
      break;
    case "findings":
    case "resume":
    case "sync":
    case "ready":
    case "readiness":
    case "checks":
      command = { kind, id };
      break;
    default:
      throw new LanesError("USAGE", "Unknown command");
  }
  return {
    command,
    cwd: str("repo") ?? process.cwd(),
    actor: str("actor"),
    dryRun: flags.has("dry-run"),
    json: flags.has("json"),
    help: false,
    version: false,
  };
}
const json = process.argv.slice(2).includes("--json");
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
process.once("SIGHUP", () => controller.abort());
try {
  const p = parse(process.argv.slice(2));
  if (p.help)
    console.log(p.json ? JSON.stringify({ ok: true, result: { help } }) : help);
  else if (p.version)
    console.log(
      p.json
        ? JSON.stringify({ ok: true, result: { version: packageInfo.version } })
        : packageInfo.version,
    );
  else if (p.command!.kind === "tui")
    await show({ cwd: p.cwd, actor: p.actor, signal: controller.signal });
  else {
    const result = await run(p.command!, {
      cwd: p.cwd,
      actor: p.actor,
      dryRun: p.dryRun,
      signal: controller.signal,
    });
    if (p.json) console.log(JSON.stringify({ ok: true, result }));
    else {
      for (const [key, value] of Object.entries(result)) {
        const label = key === "lanes" ? "tracks" : key;
        if (key === "patch" && typeof value === "string") {
          console.log(
            "patchEncoding" in result && result.patchEncoding === "base64"
              ? "Patch (base64):\n" + value
              : "Patch:\n" + value,
          );
        } else if (typeof value === "object" && value !== null)
          console.log(`${label}: ${JSON.stringify(value, null, 2)}`);
        else console.log(`${label}: ${String(value)}`);
      }
    }
  }
} catch (e) {
  const err =
    e instanceof LanesError
      ? e
      : new LanesError("INTERNAL", "Unexpected error");
  const payload = {
    ok: false,
    error: {
      code: err.code,
      message: err.message,
      ...(err.details === undefined ? {} : { details: err.details }),
    },
  };
  if (json) console.log(JSON.stringify(payload));
  else console.error(`${err.code}: ${err.message}`);
  process.exitCode = 1;
}
