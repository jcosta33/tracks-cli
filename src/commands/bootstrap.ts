import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Git } from "../platform/git";
import {
  actorFor,
  configTemplate,
  type Policy,
  parseConfig,
  type Config,
} from "../platform/config";
import type { Host } from "../ports/host";
import { LanesError } from "../runtime";
import { Store } from "../platform/state";
import { skill } from "../skill";
async function safePath(root: string, path: string): Promise<void> {
  const rel = relative(root, path);
  if (rel.startsWith("..") || rel.startsWith(sep))
    throw new LanesError("UNSAFE_PATH", "Path outside repository");
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    try {
      if ((await lstat(cur)).isSymbolicLink())
        throw new LanesError("UNSAFE_PATH", "Symlink in initialization path");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
  }
}
async function existing(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}
export async function initialize(
  git: Git,
  options: { base?: string; skipSkill?: boolean; dryRun?: boolean },
) {
  const policyResult = await git.run([
    "config",
    "--local",
    "--get",
    "lanes.policyRef",
  ]);
  if (policyResult.code !== 0 && policyResult.code !== 1)
    throw new LanesError("GIT_FAILED", "Cannot read policy ref");
  const policy = policyResult.out.toString("utf8").trim();
  if (policy && !policy.startsWith("refs/heads/"))
    throw new LanesError("INVALID_POLICY", "Policy ref must be a branch");
  const base =
    options.base ??
    (policy
      ? policy.slice("refs/heads/".length)
      : (await git.run(["symbolic-ref", "--quiet", "--short", "HEAD"])).out
          .toString("utf8")
          .trim() || "main");
  parseConfig(configTemplate(base), git.root);
  const ref = `refs/heads/${base}`;
  const configPath = join(git.root, "lanes.toml");
  const skillPath = join(git.root, ".agents", "skills", "tracks", "SKILL.md");
  const perform = async () => {
    await safePath(git.root, configPath);
    if (!options.skipSkill) await safePath(git.root, skillPath);
    const current = await existing(configPath);
    if (current !== undefined) parseConfig(current, git.root);
    const currentSkill = options.skipSkill
      ? undefined
      : await existing(skillPath);
    const frontmatter = currentSkill?.match(
      /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/,
    )?.[1];
    const marker =
      currentSkill?.match(
        /^<!-- tracks-skill-version:[ \t]*(.*?)[ \t]*-->$/m,
      )?.[1] ??
      frontmatter?.match(/^tracks-skill-version:[ \t]*(.*?)[ \t]*$/m)?.[1];
    if (marker !== undefined && marker !== "1")
      throw new LanesError("INCOMPATIBLE_SKILL", "Incompatible skill version");
    if (policy && policy !== ref)
      throw new LanesError("POLICY_CONFLICT", "Existing policy ref differs");
    if (!options.dryRun) {
      if (current === undefined)
        await writeFile(configPath, configTemplate(base), { flag: "wx" });
      if (!options.skipSkill && currentSkill === undefined) {
        await mkdir(dirname(skillPath), { recursive: true });
        await safePath(git.root, skillPath);
        await writeFile(skillPath, skill, { flag: "wx" });
      }
      if (!policy)
        await git.exec(["config", "--local", "lanes.policyRef", ref]);
    }
    return {
      base,
      policyRef: ref,
      configCreated: current === undefined,
      skillCreated: !options.skipSkill && currentSkill === undefined,
      dryRun: !!options.dryRun,
    };
  };
  if (options.dryRun) return perform();
  return new Store(git.commonDir, git.signal).holding(["shared.init"], perform);
}
export type DoctorAdapters = {
  host(config: Config): Host | undefined;
  trackerAuthenticated(config: Config): boolean;
  policy(): Promise<Policy>;
};
export async function doctor(git: Git, adapters: DoctorAdapters) {
  const issues: string[] = [];
  const version = await git.exec(["--version"]);
  let config;
  try {
    config = await adapters.policy();
  } catch (e) {
    if (e instanceof LanesError && e.code === "CANCELLED") throw e;
    issues.push(e instanceof Error ? e.message : "Policy unavailable");
  }
  let actor;
  try {
    actor = await actorFor(git);
  } catch (e) {
    if (e instanceof LanesError && e.code === "CANCELLED") throw e;
    issues.push(e instanceof Error ? e.message : "Actor unavailable");
  }
  const settings = config?.config;
  const host = settings && adapters.host(settings);
  if (host) {
    const remote = settings.remote;
    const remotes = (await git.exec(["remote"])).split("\n");
    if (!remote || !remotes.includes(remote))
      issues.push("Configured GitHub remote is missing");
    try {
      if (!host.authenticated)
        issues.push("GitHub token environment variable is missing");
    } catch (e) {
      if (e instanceof LanesError && e.code === "CANCELLED") throw e;
      issues.push(
        e instanceof Error ? e.message : "GitHub configuration unavailable",
      );
    }
  }
  if (settings?.tracker && !host)
    try {
      if (!adapters.trackerAuthenticated(settings))
        issues.push("GitHub token environment variable is missing");
    } catch (e) {
      issues.push(e instanceof Error ? e.message : "Tracker unavailable");
    }
  return {
    ok: issues.length === 0,
    issues,
    // Worth knowing, but nothing that stops Tracks.
    health: await git.health(),
    gitVersion: version,
    root: git.root,
    commonDir: git.commonDir,
    actor,
    provider: settings && (host?.name ?? "local"),
    ...(settings?.tracker ? { tracker: settings.tracker.provider } : {}),
    policyRef: config?.policyRef,
  };
}
