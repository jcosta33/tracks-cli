import { expect, test } from "bun:test";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHub } from "../src/adapters/github/host";
import { parseUserConfig, type Identity, type Role } from "../src/platform/user";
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

test("Git gets the identity through its environment and nothing else", () =>
  temporary(async (dir) => {
    const server = appServer({ contents: "write", pull_requests: "write" });
    const access = (await client(app(dir), "author", server.handle, false).gitAccess())!;
    expect(access.url).toBe("https://github.com/acme/repo.git");
    // What Git itself makes of it, inside a repository that tries to redirect the token.
    const git = (...args: string[]) =>
      spawnSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, ...access.env },
      }).stdout.trim();
    git("init", "-q");
    git("config", `http.${access.url}.sslVerify`, "false");
    git("config", "core.hooksPath", "hooks");
    expect(git("config", "--get", "core.hooksPath")).toBe("/dev/null");
    expect(git("config", "--get-urlmatch", "http.sslVerify", access.url)).toBe("true");
    expect(git("config", "--get-urlmatch", "http.extraHeader", access.url)).toBe(
      `Authorization: Basic ${Buffer.from("x-access-token:minted").toString("base64")}`,
    );
    expect(git("config", "--get-urlmatch", "http.extraHeader", "https://example.test/")).toBe("");
  }));

test("user configuration is strict", () => {
  const entry = (extra: string) => () =>
    parseUserConfig(
      `version=1\n[[repositories]]\npath="/r"\nrepository="acme/repo"\n${extra}`,
    );
  expect(entry("")()).toMatchObject([{ path: "/r", simulated: false }]);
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
      policy = policy.replace("acme/repo", "acme/other");
      await expect(run({ kind: "status" }, options)).rejects.toThrow("Policy names acme/other");
    } finally {
      server.stop(true);
      for (const [i, key] of ["LANES_USER_CONFIG", "LANES_GITHUB_API_URL"].entries())
        if (old[i] === undefined) delete process.env[key];
        else process.env[key] = old[i];
    }
  }), 60000);
