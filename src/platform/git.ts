import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { checkCancelled, LanesError } from "../runtime";
import { isHostingToken } from "./process";

async function command(
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  extra?: Record<string, string>,
  withoutTokens = false,
): Promise<{ code: number; out: Buffer; err: string }> {
  checkCancelled(signal);
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GCM_INTERACTIVE: "Never",
      GIT_OPTIONAL_LOCKS: "0",
    };
    // Repository selection must come from cwd, not inherited shell state.
    for (const key of Object.keys(env))
      if (
        /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(
          key,
        )
      )
        delete env[key as keyof typeof env];
    if (withoutTokens)
      for (const key of Object.keys(env))
        if (isHostingToken(key)) delete env[key as keyof typeof env];
    Object.assign(env, extra);
    const child = spawn("git", [...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (data: Buffer) => out.push(data));
    child.stderr.on("data", (data: Buffer) => err.push(data));
    child.on("error", (e) =>
      reject(
        signal?.aborted
          ? new LanesError("CANCELLED", "Operation cancelled")
          : new LanesError("GIT_FAILED", "Could not execute Git", {
              cause: e.message,
            }),
      ),
    );
    child.on("close", (code) =>
      resolve({
        code: code ?? 1,
        out: Buffer.concat(out),
        err: Buffer.concat(err).toString("utf8"),
      }),
    );
  });
}
export class Git {
  // Set when Tracks signs in by itself, so hooks and filters never see hosting tokens.
  withoutTokens = false;
  constructor(
    readonly root: string,
    readonly commonDir: string,
    readonly signal?: AbortSignal,
  ) {}
  run(args: readonly string[], cwd = this.root, env?: Record<string, string>) {
    return command(args, cwd, this.signal, env, this.withoutTokens);
  }
  async exec(
    args: readonly string[],
    cwd = this.root,
    env?: Record<string, string>,
  ): Promise<string> {
    const r = await this.run(args, cwd, env);
    if (r.code !== 0)
      throw new LanesError(
        "GIT_FAILED",
        `Git command failed: ${args[0] ?? "git"}`,
        { exitCode: r.code },
      );
    return r.out.toString("utf8").trim();
  }
  // Runs one network command that carries a secret. The repository's configuration is writable by
  // the work in it and could send the secret elsewhere through a proxy, a rewritten address or a
  // hook, so the command sees an empty repository that shares only the objects.
  async isolated(
    args: readonly string[],
    env: Record<string, string>,
  ): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "tracks-git-"));
    try {
      for (const part of ["refs", "objects"]) await mkdir(join(dir, part));
      await writeFile(join(dir, "HEAD"), "ref: refs/heads/none\n");
      // Maintenance here would treat every object as unused, and asking an alternate store for its
      // refs would load that store's settings.
      await writeFile(
        join(dir, "config"),
        "[core]\n\trepositoryformatversion = 0\n\tbare = true\n\talternateRefsCommand = true\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n",
      );
      // Git needs to know what is already here, or it transfers and checks the whole history.
      const known = await this.exec([
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        "refs/heads",
        "refs/remotes",
      ]);
      await writeFile(join(dir, "packed-refs"), known ? `${known}\n` : "");
      const shallow = join(this.commonDir, "shallow");
      if (existsSync(shallow)) await copyFile(shallow, join(dir, "shallow"));
      return await this.exec(args, dir, {
        ...env,
        GIT_DIR: dir,
        GIT_OBJECT_DIRECTORY: join(this.commonDir, "objects"),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async resolve(ref: string, cwd = this.root): Promise<string> {
    const sha = await this.exec(
      ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
      cwd,
    );
    if (!/^[0-9a-f]{40,64}$/.test(sha))
      throw new LanesError(
        "INVALID_REF",
        "Reference did not resolve to a commit",
      );
    return sha;
  }
  async isAncestor(older: string, newer: string): Promise<boolean> {
    const r = await this.run(["merge-base", "--is-ancestor", older, newer]);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new LanesError("GIT_FAILED", "Could not compare revisions");
  }
  async worktrees(): Promise<
    Array<{
      path: string;
      branch?: string;
      head?: string;
      prunable: boolean;
      locked: boolean;
    }>
  > {
    const r = await this.run(["worktree", "list", "--porcelain", "-z"]);
    if (r.code) throw new LanesError("GIT_FAILED", "Could not list worktrees");
    const entries: Array<{
      path: string;
      branch?: string;
      head?: string;
      prunable: boolean;
      locked: boolean;
    }> = [];
    let current: (typeof entries)[number] | undefined;
    for (const field of r.out.toString("utf8").split("\0")) {
      if (!field) {
        if (current) {
          entries.push(current);
          current = undefined;
        }
        continue;
      }
      const [key, ...rest] = field.split(" ");
      const value = rest.join(" ");
      if (key === "worktree") {
        if (current) entries.push(current);
        current = { path: value, prunable: false, locked: false };
      } else if (current && key === "HEAD") current.head = value;
      else if (current && key === "branch") current.branch = value;
      else if (current && key === "prunable") current.prunable = true;
      else if (current && key === "locked") current.locked = true;
    }
    if (current) entries.push(current);
    return entries;
  }
  async clean(cwd: string): Promise<boolean> {
    const result = await this.run(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      cwd,
    );
    if (result.code !== 0)
      throw new LanesError("GIT_FAILED", "Could not inspect worktree");
    return result.out.length === 0;
  }
}
export async function discoverGit(
  cwd: string,
  signal?: AbortSignal,
): Promise<Git> {
  const r = await command(
    [
      "rev-parse",
      "--is-bare-repository",
      "--git-common-dir",
      "--show-toplevel",
    ],
    cwd,
    signal,
  );
  if (r.code)
    throw new LanesError(
      "NOT_REPOSITORY",
      "A non-bare Git worktree is required",
    );
  const lines = r.out.toString("utf8").trim().split("\n");
  if (lines[0] !== "false" || lines.length < 3)
    throw new LanesError(
      "NOT_REPOSITORY",
      "A non-bare Git worktree is required",
    );
  const commonDir = await realpath(pathResolve(cwd, lines[1]!));
  const probe = new Git(await realpath(lines[2]!), commonDir, signal);
  const trees = await probe.worktrees();
  const primary = trees[0]?.path;
  if (!primary)
    throw new LanesError("NOT_REPOSITORY", "Primary worktree unavailable");
  return new Git(await realpath(primary), commonDir, signal);
}
