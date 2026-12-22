import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { capture } from "../../platform/process";
import { readPrivate, type Identity, type Role } from "../../platform/user";
import { LanesError } from "../../runtime";

// An account GitHub requests are made with. The token is fetched on first use.
export type Credential = { login: string; token: () => Promise<string> };
type Request = (
  path: string,
  method: string,
  token: string,
  body?: unknown,
) => Promise<unknown>;

const refuse = (message: string): never => {
  throw new LanesError("github_auth", message);
};
const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;

// What each role needs from a GitHub App. Optional ones are asked for only if the App has them.
const permissions: Record<
  Role,
  { needed: Record<string, string>; optional: Record<string, string> }
> = {
  author: {
    needed: { contents: "write", pull_requests: "write" },
    optional: {
      workflows: "write",
      checks: "read",
      statuses: "read",
      administration: "read",
    },
  },
  reviewer: {
    needed: { pull_requests: "write" },
    optional: { contents: "read", checks: "read", statuses: "read" },
  },
  operator: { needed: { issues: "write" }, optional: { contents: "read" } },
};
// Work that needs other permissions than the rest of its role.
export type Work = "threads" | "projects";
const special: Record<Work, (typeof permissions)[Role]> = {
  // GitHub lets an App resolve a review thread only with write access to contents.
  threads: {
    needed: { pull_requests: "write", contents: "write" },
    optional: permissions.reviewer.optional,
  },
  projects: {
    needed: { organization_projects: "write", pull_requests: "read" },
    optional: {},
  },
};
const rank = (level: unknown) => ["read", "write", "admin"].indexOf(String(level));

function appToken(appId: string, key: KeyObject): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = `${part({ alg: "RS256", typ: "JWT" })}.${part({
    // GitHub allows ten minutes, and clocks can differ.
    iat: now - 60,
    exp: now + 540,
    iss: appId,
  })}`;
  return `${data}.${createSign("RSA-SHA256").update(data).sign(key, "base64url")}`;
}
async function mint(
  identity: Extract<Identity, { kind: "app" }>,
  role: Role,
  repository: string,
  request: Request,
  work?: Work,
): Promise<string> {
  let key: KeyObject;
  const pem = readPrivate(identity.privateKeyFile, 0o077);
  try {
    key = createPrivateKey(pem);
  } catch {
    return refuse(`The ${role} private key is not a valid key`);
  }
  const jwt = appToken(identity.appId, key);
  const slug = field(await request("app", "GET", jwt), "slug");
  if (`${slug}[bot]`.toLowerCase() !== identity.login.toLowerCase())
    refuse(`The ${role} App is ${slug}[bot], not ${identity.login}`);
  const installation = `app/installations/${identity.installationId}`;
  const granted = field(await request(installation, "GET", jwt), "permissions");
  const { needed, optional } = work ? special[work] : permissions[role];
  const has = ([name, level]: [string, string]) =>
    rank(field(granted, name)) >= rank(level);
  const missing = Object.entries(needed).filter((p) => !has(p));
  if (missing.length)
    refuse(
      `The ${role} App lacks ${missing.map(([n, l]) => `${n}: ${l}`).join(", ")}`,
    );
  const minted = await request(`${installation}/access_tokens`, "POST", jwt, {
    repositories: [repository.split("/")[1]],
    permissions: {
      ...Object.fromEntries(Object.entries(optional).filter(has)),
      ...needed,
    },
  });
  const token = field(minted, "token");
  return typeof token === "string" && token
    ? token
    : refuse(`GitHub returned no token for the ${role} App`);
}
async function commandToken(
  identity: Extract<Identity, { kind: "command" }>,
  role: Role,
  request: Request,
  signal?: AbortSignal,
): Promise<string> {
  const token = await capture(identity.command, signal);
  if (!token) refuse(`The ${role} command returned no token`);
  const login = field(await request("user", "GET", token), "login");
  if (String(login).toLowerCase() !== identity.login.toLowerCase())
    refuse(`The ${role} command signs in as ${login}, not ${identity.login}`);
  return token;
}
export function credentialFor(
  identity: Identity,
  role: Role,
  repository: string,
  request: Request,
  signal?: AbortSignal,
  work?: Work,
): Credential {
  let token: Promise<string> | undefined;
  return {
    login: identity.login,
    token: () =>
      (token ??=
        identity.kind === "app"
          ? mint(identity, role, repository, request, work)
          : commandToken(identity, role, request, signal)),
  };
}
