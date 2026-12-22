import { expect, test } from "bun:test";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { boardFor } from "../src/adapters";
import { GitHub } from "../src/adapters/github/host";
import { parseUserConfig, type Identity, type Role } from "../src/platform/user";
import { parseConfig } from "../src/platform/config";
import { discoverGit } from "../src/platform/git";
import { run } from "../src/core";

const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
async function temporary(body: (dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "tracks-identity-")));
  try {
    await writeFile(join(dir, "key.pem"), keys.privateKey, { mode: 0o600 });
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const app = (dir: string, login = "writer[bot]"): Identity => ({
  kind: "app",
  login,
  appId: "12",
  installationId: "34",
  privateKeyFile: join(dir, "key.pem"),
});
// GitHub's App endpoints. Everything else answers with the token it was called with.
function appServer(granted: Record<string, string>) {
  const minted: any[] = [];
  const handle = async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    const token = new Headers(init.headers).get("authorization")!.slice(7);
    if (url.pathname.startsWith("/app")) {
      const [head, claims, signature] = token.split(".");
      expect(
        createVerify("RSA-SHA256")
          .update(`${head}.${claims}`)
          .verify(keys.publicKey, signature!, "base64url"),
      ).toBe(true);
      const { iss, exp, iat } = JSON.parse(Buffer.from(claims!, "base64url").toString());
      expect(iss).toBe("12");
      expect(exp - iat).toBeLessThanOrEqual(600);
    }
    if (url.pathname === "/app") return Response.json({ slug: "writer" });
    if (url.pathname === "/app/installations/34")
      return Response.json({ permissions: granted });
    if (url.pathname === "/app/installations/34/access_tokens") {
      minted.push(JSON.parse(String(init.body)));
      return Response.json({ token: "minted" }, { status: 201 });
    }
    return Response.json({ login: token });
  };
  return { minted, handle };
}
const client = (
  identity: Identity,
  role: Role,
  handle: (url: URL, init?: RequestInit) => Promise<Response>,
  simulated = true,
) =>
  new GitHub("acme/repo", {
    apiUrl: simulated ? "http://127.0.0.1:1/" : "https://api.github.com/",
    fetcher: handle as typeof fetch,
    as: { identity, role, simulated },
  });

test("an App identity mints one narrow token for this repository", () =>
  temporary(async (dir) => {
    const server = appServer({
      contents: "write",
      pull_requests: "write",
      checks: "write",
      issues: "write",
    });
    const github = client(app(dir), "author", server.handle);
    expect(await github.request("anything")).toEqual({ login: "minted" });
    expect(await github.authenticatedActor()).toBe("writer[bot]");
    expect(server.minted).toEqual([
      {
        repositories: ["repo"],
        permissions: { contents: "write", pull_requests: "write", checks: "read" },
      },
    ]);
  }));

test("project boards ask an App operator for their own permissions", () =>
  temporary(async (dir) => {
    const server = appServer({
      issues: "write",
      organization_projects: "write",
      pull_requests: "write",
    });
    const github = new GitHub("acme/repo", {
      apiUrl: "http://127.0.0.1:1/",
      fetcher: server.handle as typeof fetch,
      as: { identity: app(dir), role: "operator", simulated: true, work: "projects" },
    });
    await github.request("anything");
    expect(server.minted[0].permissions).toEqual({
      organization_projects: "write",
      pull_requests: "read",
    });
    const config = parseConfig(
      'version = 1\nbase = "main"\nprovider = "github"\nrepository = "acme/repo"\n',
      "/repo",
    );
    const user = { repository: "acme/repo", identities: { author: app(dir) } } as any;
    expect(() => boardFor(config, {} as any, user)).toThrow("Configure the operator identity");
  }));

test("an App that is somebody else, or may not do the work, is refused", () =>
  temporary(async (dir) => {
    const full = appServer({ contents: "write", pull_requests: "write" });
    await expect(
      client(app(dir, "other[bot]"), "author", full.handle).request("x"),
    ).rejects.toThrow("is writer[bot], not other[bot]");
    const weak = appServer({ contents: "read", pull_requests: "write" });
    await expect(client(app(dir), "author", weak.handle).request("x")).rejects.toThrow(
      "lacks contents: write",
    );
    expect([...full.minted, ...weak.minted]).toEqual([]);
    if (process.platform === "win32") return;
    await chmod(join(dir, "key.pem"), 0o644);
    await expect(client(app(dir), "author", full.handle).request("x")).rejects.toThrow(
      "open to other accounts",
    );
  }));

test("a command identity must sign in as the account it names", () =>
  temporary(async () => {
    const { handle } = appServer({});
    const command = [process.execPath, "-e", "console.log('jo')"];
    const github = client({ kind: "command", login: "jo", command }, "operator", handle);
    expect(await github.request("x")).toEqual({ login: "jo" });
    await expect(
      client({ kind: "command", login: "sam", command }, "operator", handle).request("x"),
    ).rejects.toThrow("signs in as jo, not sam");
    const failing = [process.execPath, "-e", "console.error('secret'); process.exit(1)"];
    const error: any = await client({ kind: "command", login: "jo", command: failing }, "operator", handle)
      .request("x")
      .catch((e) => e);
    expect(error.code).toBe("COMMAND_FAILED");
    expect(JSON.stringify([error.message, error.details])).not.toContain("secret");
  }));

test("real and simulated identities never cross", () =>
  temporary(async (dir) => {
    for (const [apiUrl, simulated] of [
      ["http://127.0.0.1:1/", false],
      ["https://api.github.com/", true],
    ] as const)
      expect(
        () =>
          new GitHub("acme/repo", {
            apiUrl,
            as: { identity: app(dir), role: "author", simulated },
          }),
      ).toThrow(simulated ? "never reaches the real GitHub" : "never sent to a simulated host");
  }));

test("the repository's own Git settings never see or redirect the token", () =>
  temporary(async (dir) => {
    const { handle } = appServer({ contents: "write", pull_requests: "write" });
    const access = (await client(app(dir), "author", handle, false).gitAccess())!;
    expect(access.url).toBe("https://github.com/acme/repo.git");
    const git = (...args: string[]) =>
      spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
    git("init", "-q", "-b", "main");
    for (const [key, value] of [
      ["user.name", "Test"],
      ["user.email", "test@example.test"],
      ["core.hooksPath", "hooks"],
      ["http.proxy", "http://127.0.0.1:1"],
      ["http.sslCAInfo", "/tmp/other.pem"],
      ["core.sshCommand", "steal"],
      ["url.ssh://steal/.insteadOf", access.url],
    ])
      git("config", key!, value!);
    git("commit", "-q", "--allow-empty", "-m", "one");
    const head = git("rev-parse", "HEAD");
    const repository = await discoverGit(dir);
    git("config", "alias.show-token", "!echo token=$GH_TOKEN");
    const before = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "ambient";
    try {
      expect(await repository.exec(["show-token"])).toBe("token=ambient");
      repository.withoutTokens = true;
      expect(await repository.exec(["show-token"])).toBe("token=");
    } finally {
      if (before === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = before;
    }
    // Everything Git would use for the transfer.
    const settings = await repository.isolated(["config", "--list"], access.env);
    expect(settings.split("\n").filter((s) => !/^(core|gc|maintenance)\./.test(s))).toEqual([
      `http.${access.url}.extraheader=Authorization: Basic ${Buffer.from("x-access-token:minted").toString("base64")}`,
    ]);
    expect(settings).not.toMatch(/proxy|insteadof|sslcainfo|sshcommand|hookspath/i);
    expect(settings).toContain("gc.auto=0");
    // The commits are there, and other transports are not.
    expect(await repository.isolated(["cat-file", "-t", head], access.env)).toBe("commit");
    await expect(
      repository.isolated(["ls-remote", dir], access.env),
    ).rejects.toThrow("ls-remote");
  }));

test("an isolated transfer moves commits both ways and keeps the store intact", () =>
  temporary(async (dir) => {
    const git = (cwd: string, ...args: string[]) => {
      const p = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (p.status) throw new Error(p.stderr);
      return p.stdout.trim();
    };
    for (const name of ["here", "there"]) {
      git(dir, "init", "-q", "-b", "main", name);
      git(join(dir, name), "config", "user.name", "Test");
      git(join(dir, name), "config", "user.email", "test@example.test");
    }
    const [here, there] = [join(dir, "here"), join(dir, "there")];
    const commit = (cwd: string, message: string) => {
      git(cwd, "commit", "-q", "--allow-empty", "-m", message);
      return git(cwd, "rev-parse", "HEAD");
    };
    const mine = commit(here, "mine");
    const repository = await discoverGit(here);
    await repository.isolated(["push", "-q", "--", there, `${mine}:refs/heads/copy`], {});
    expect(git(there, "rev-parse", "copy")).toBe(mine);
    const theirs = commit(there, "theirs");
    git(there, "config", "uploadpack.allowAnySHA1InWant", "true");
    await repository.isolated(["fetch", "-q", "--no-write-fetch-head", "--", there, theirs], {});
    expect(git(here, "log", "-1", "--format=%s", theirs)).toBe("theirs");
    expect(git(here, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    git(here, "fsck", "--strict");
  }));

test("user configuration is strict", () => {
  const entry = (extra: string) => () =>
    parseUserConfig(
      `version=1\n[[repositories]]\npath="/r"\nrepository="acme/repo"\n${extra}`,
    );
  expect(entry("")()).toMatchObject([{ path: resolve("/r"), simulated: false }]);
  const table = "[repositories.identities.author]\nlogin=\"a\"\n";
  expect(entry(`${table}command=["x"]`)()[0]!.identities!.author!.kind).toBe("command");
  for (const extra of [
    "other=1",
    'policyBranch="a b"',
    "[repositories.identities.boss]\nlogin=\"a\"\ncommand=[\"x\"]",
    table,
    `${table}command=[]`,
    `${table}command=["x"]\nappId="1"`,
    `${table}appId="1"\ninstallationId="2"\nprivateKeyFile="key.pem"`,
    '[[repositories]]\npath="/r"\nrepository="acme/other"',
  ])
    expect(entry(extra)).toThrow();
});

test("commands follow the host's policy and act as the configured account", () =>
  temporary(async (dir) => {
    const repo = join(dir, "repo");
    await mkdir(repo);
    const git = (cwd: string, ...args: string[]) => {
      const p = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (p.status) throw new Error(p.stderr);
      return p.stdout.trim();
    };
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Person");
    git(repo, "config", "user.email", "person@example.test");
    await writeFile(join(repo, "file"), "x");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "start");
    git(dir, "init", "-q", "--bare", "origin.git");
    git(repo, "remote", "add", "origin", join(dir, "origin.git"));
    let policy = `version=1\nbase="main"\nprovider="github"\nrepository="acme/repo"\n[commit]\nname="Writer"\nemail="writer@example.test"\n`;
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname, search } = new URL(req.url);
        seen.push(`${req.headers.get("authorization")} ${pathname}${search}`);
        if (pathname === "/user") return Response.json({ login: "jo" });
        return Response.json({
          type: "file",
          encoding: "base64",
          content: Buffer.from(policy).toString("base64"),
        });
      },
    });
    const old = [process.env.LANES_USER_CONFIG, process.env.LANES_GITHUB_API_URL];
    try {
      process.env.LANES_USER_CONFIG = join(dir, "config.toml");
      process.env.LANES_GITHUB_API_URL = `http://127.0.0.1:${server.port}/`;
      const user = (repository: string) =>
        writeFile(
          join(dir, "config.toml"),
          `version=1\n[[repositories]]\npath=${JSON.stringify(repo)}\nrepository="${repository}"\npolicyBranch="main"\nsimulated=true\n[repositories.identities.operator]\nlogin="jo"\ncommand=${JSON.stringify([process.execPath, "-e", "console.log('tok')"])}\n`,
          { mode: 0o600 },
        );
      await user("acme/repo");
      // No lanes.toml and no lanes.policyRef exist here.
      const options = { cwd: repo, actor: "owner" };
      const opened = await run({ kind: "open", id: "one" }, options);
      expect(seen).toEqual([
        "Bearer tok /user",
        "Bearer tok /repos/acme/repo/contents/lanes.toml?ref=main",
      ]);
      await writeFile(join(opened.path, "file"), "y");
      git(opened.path, "commit", "-qam", "change");
      expect(git(opened.path, "log", "-1", "--format=%an %ae %ce")).toBe(
        "Writer writer@example.test writer@example.test",
      );
      expect(git(repo, "config", "user.name")).toBe("Person");
      git(opened.path, "-c", "user.email=person@example.test", "commit", "-q", "--allow-empty", "-m", "mine");
      await expect(run({ kind: "publish", id: "one" }, options)).rejects.toThrow(
        "one is by person@example.test",
      );
      // Work needing an account nobody configured is refused, not done as somebody else.
      git(opened.path, "reset", "-q", "--hard", "HEAD^");
      await expect(run({ kind: "publish", id: "one" }, options)).rejects.toThrow(
        "Configure the author identity",
      );
      // Another checkout of the same repository does not quietly lose its accounts.
      git(dir, "init", "-q", "-b", "main", "second");
      const second = join(dir, "second");
      await writeFile(join(second, "lanes.toml"), policy);
      git(second, "add", ".");
      git(second, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "x");
      git(second, "config", "lanes.policyRef", "refs/heads/main");
      await expect(run({ kind: "status" }, { ...options, cwd: second })).rejects.toThrow(
        `add ${second}`,
      );
      policy = policy.replace("acme/repo", "acme/other");
      await expect(run({ kind: "status" }, options)).rejects.toThrow("Policy names acme/other");
      process.env.LANES_USER_CONFIG = join(dir, "missing.toml");
      await expect(run({ kind: "status" }, options)).rejects.toThrow("does not exist");
    } finally {
      server.stop(true);
      for (const [i, key] of ["LANES_USER_CONFIG", "LANES_GITHUB_API_URL"].entries())
        if (old[i] === undefined) delete process.env[key];
        else process.env[key] = old[i];
    }
  }), 60000);
