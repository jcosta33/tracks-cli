import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { run } from "../src/core";

test("publication recovery pins push destination and prior tip", async () => {
  const root = await mkdtemp(join(tmpdir(), "lanes-recovery-"));
  const repo = join(root, "repo"),
    a = join(root, "a.git"),
    b = join(root, "b.git");
  await mkdir(repo);
  const git = (cwd: string, ...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    if (p.status !== 0) throw new Error(p.stderr);
    return p.stdout.trim();
  };
  try {
    git(root, "init", "--bare", a);
    git(root, "init", "--bare", b);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "owner@example.test");
    await writeFile(
      join(repo, "lanes.toml"),
      'version=1\nbase="main"\nprovider="local"\nremote="origin"\n',
    );
    git(repo, "add", "lanes.toml");
    git(repo, "commit", "-m", "policy");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    git(repo, "remote", "add", "origin", a);
    const owner = { cwd: repo, actor: "owner" };
    const opened = await run({ kind: "open", id: "feature" }, owner);
    const path = String(opened.path);
    await writeFile(
      join(path, "f"),
      Buffer.from([72, 101, 108, 108, 111, 255, 10]),
    );
    git(path, "add", "f");
    git(path, "commit", "-m", "one");
    const prepared = await run({ kind: "review", id: "feature" }, owner);
    if (!("evidence" in prepared) || !("patchEncoding" in prepared))
      throw new Error("Expected encoded patch");
    expect(prepared.patchEncoding).toBe("base64");
    const { createHash } = await import("node:crypto");
    expect(
      createHash("sha256")
        .update(Buffer.from(prepared.patch, "base64"))
        .digest("hex"),
    ).toBe(prepared.evidence.patchDigest);
    await run({ kind: "publish", id: "feature" }, owner);
    const h1 = git(path, "rev-parse", "HEAD");
    await writeFile(join(path, "f"), "two");
    git(path, "add", "f");
    git(path, "commit", "-m", "two");
    const h2 = git(path, "rev-parse", "HEAD");
    const hook = join(a, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    await expect(
      run({ kind: "publish", id: "feature" }, owner),
    ).rejects.toThrow();
    expect(git(a, "rev-parse", "refs/heads/lanes/feature")).toBe(h1);
    git(path, "push", b, `${h2}:refs/heads/lanes/feature`);
    git(repo, "remote", "set-url", "origin", b);
    await expect(run({ kind: "recover" }, owner)).rejects.toThrow(
      "destination changed",
    );
    await expect(run({ kind: "sync", id: "feature" }, owner)).rejects.toThrow(
      "Recover the pending operation",
    );
    git(repo, "remote", "set-url", "origin", a);
    // Another track is not held up, except one stacked on the interrupted track.
    await run({ kind: "open", id: "other" }, owner);
    await expect(
      run({ kind: "open", id: "child", parent: "feature" }, owner),
    ).rejects.toThrow("Recover the pending operation");
    await expect(
      run({ kind: "publish", id: "other" }, owner),
    ).rejects.toThrow();
    await expect(run({ kind: "recover" }, owner)).rejects.toThrow(
      "name one: feature, other",
    );
    expect(await run({ kind: "recover", id: "other" }, owner)).toMatchObject({
      recovered: "no-effect",
    });
    expect(await run({ kind: "recover" }, owner)).toMatchObject({
      recovered: "no-effect",
    });
    await rm(hook);
    await run({ kind: "publish", id: "feature" }, owner);
    expect(git(a, "rev-parse", "refs/heads/lanes/feature")).toBe(h2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("hosted result verifies squash and rebase object shapes", async () => {
  const { discoverGit } = await import("../src/platform/git");
  const { loadConfig } = await import("../src/platform/config");
  const { verifyHostedResult } = await import("../src/commands/delivery");
  const { createHash } = await import("node:crypto");
  const root = await mkdtemp(join(tmpdir(), "lanes-shapes-")),
    repo = join(root, "repo"),
    bare = join(root, "remote.git");
  await mkdir(repo);
  const git = (cwd: string, ...args: string[]) => {
    const p = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    if (p.status !== 0) throw new Error(p.stderr);
    return p.stdout.trim();
  };
  try {
    git(root, "init", "--bare", bare);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.test");
    await writeFile(
      join(repo, "lanes.toml"),
      'version=1\nbase="main"\nprovider="local"\nremote="origin"\n',
    );
    git(repo, "add", "lanes.toml");
    git(repo, "commit", "-m", "base");
    git(repo, "config", "lanes.policyRef", "refs/heads/main");
    git(repo, "remote", "add", "origin", bare);
    const base = git(repo, "rev-parse", "HEAD");
    await writeFile(join(repo, "f"), "one");
    git(repo, "add", "f");
    git(repo, "commit", "-m", "one");
    const first = git(repo, "rev-parse", "HEAD");
    await writeFile(join(repo, "f"), "two");
    git(repo, "add", "f");
    git(repo, "commit", "-m", "two");
    const head = git(repo, "rev-parse", "HEAD");
    const tree1 = git(repo, "rev-parse", `${first}^{tree}`),
      tree2 = git(repo, "rev-parse", `${head}^{tree}`);
    const squash = git(repo, "commit-tree", tree2, "-p", base, "-m", "squash");
    const rebased1 = git(
      repo,
      "commit-tree",
      tree1,
      "-p",
      base,
      "-m",
      "rebased one",
    );
    const rebased2 = git(
      repo,
      "commit-tree",
      tree2,
      "-p",
      rebased1,
      "-m",
      "rebased two",
    );
    const g = await discoverGit(repo),
      policy = await loadConfig(g);
    const lane = {
      id: "x",
      branch: "lanes/x",
      path: repo,
      owner: "owner",
      target: { ref: "main", sha: base },
      phase: "active" as const,
      reviews: [],
    };
    const ctx = {
      git: g,
      ...policy,
      options: { cwd: repo },
      state: { version: 2 as const, lanes: { x: lane } },
      save: () => {},
      policy: async () => policy,
      tracker: () => {
        throw new Error("no tracker");
      },
      board: () => {
        throw new Error("no board");
      },
      exclusive: <T>(_: string, fn: () => Promise<T>) => fn(),
    };
    const hash = (x: string) => createHash("sha256").update(x).digest("hex");
    const scope = hash(JSON.stringify(["lanes-scope/v1", "local", null, null]));
    const fingerprint = hash(
      JSON.stringify(["lanes-push/v1", scope, "origin", bare]),
    );
    git(repo, "push", "origin", `${squash}:refs/heads/main`);
    await verifyHostedResult(
      ctx,
      lane,
      base,
      head,
      squash,
      "squash",
      fingerprint,
    );
    git(repo, "push", "--force", "origin", `${rebased2}:refs/heads/main`);
    await verifyHostedResult(
      ctx,
      lane,
      base,
      head,
      rebased2,
      "rebase",
      fingerprint,
    );
    await expect(
      verifyHostedResult(ctx, lane, base, head, rebased2, "merge", fingerprint),
    ).rejects.toThrow("does not match reviewed base");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
