import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { LanesError } from "../runtime";
import { repositoryName, table } from "./config";

export const roles = ["author", "reviewer", "operator"] as const;
export type Role = (typeof roles)[number];
export type Identity =
  | {
      kind: "app";
      login: string;
      appId: string;
      installationId: string;
      privateKeyFile: string;
    }
  | { kind: "command"; login: string; command: string[] };
// What the person running Tracks says about one repository. It lives outside the repository, so
// work in progress there cannot change who Tracks acts as or which rules it follows.
export type UserRepository = {
  path: string;
  repository: string;
  // Read lanes.toml from this branch on the host instead of from lanes.policyRef.
  policyBranch?: string;
  // Uses these identities only with a simulated host on this machine, and never with the real one.
  simulated: boolean;
  identities?: Partial<Record<Role, Identity>>;
};

const bad = (message: string): never => {
  throw new LanesError("INVALID_USER_CONFIG", message);
};
export const userConfigPath = () =>
  process.env.LANES_USER_CONFIG ??
  join(homedir(), ".config", "tracks", "config.toml");

function text(data: Record<string, unknown>, key: string, shape: RegExp): string {
  const v = data[key];
  return typeof v === "string" && shape.test(v) ? v : bad(`Invalid ${key}`);
}
const login = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
const line = /^[^\x00-\x1f\x7f]+$/;

function parseIdentity(raw: unknown, role: Role): Identity {
  const name = `identities.${role}`;
  const data = table(raw, name, [
    "login",
    "appId",
    "installationId",
    "privateKeyFile",
    "command",
  ]);
  const account = text(data, "login", login);
  if (data.command !== undefined) {
    const { command } = data;
    if (
      ["appId", "installationId", "privateKeyFile"].some((k) => k in data) ||
      !Array.isArray(command) ||
      !command.length ||
      command.some((x) => typeof x !== "string" || !line.test(x))
    )
      return bad(`${name} needs either a command or a GitHub App`);
    return { kind: "command", login: account, command };
  }
  const privateKeyFile = text(data, "privateKeyFile", line);
  if (!isAbsolute(privateKeyFile)) bad("privateKeyFile must be an absolute path");
  return {
    kind: "app",
    login: account,
    appId: text(data, "appId", /^[1-9][0-9]{0,15}$/),
    installationId: text(data, "installationId", /^[1-9][0-9]{0,15}$/),
    privateKeyFile,
  };
}
export function parseUserConfig(source: string): UserRepository[] {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(source);
  } catch {
    return bad("Invalid TOML in the user configuration");
  }
  const data = table(raw, "user configuration", ["version", "repositories"]);
  if (data.version !== 1) bad("Unsupported user configuration version");
  const entries = data.repositories ?? [];
  if (!Array.isArray(entries)) return bad("Invalid repositories");
  const parsed = entries.map((entry): UserRepository => {
    const repo = table(entry, "repositories", [
      "path",
      "repository",
      "policyBranch",
      "simulated",
      "identities",
    ]);
    const path = text(repo, "path", line);
    if (!isAbsolute(path)) bad("Repository path must be absolute");
    if (repo.simulated !== undefined && typeof repo.simulated !== "boolean")
      bad("Invalid simulated");
    return {
      path: resolve(path),
      repository: text(repo, "repository", repositoryName),
      ...(repo.policyBranch === undefined
        ? {}
        : { policyBranch: text(repo, "policyBranch", /^[^\s~^:?*\\[\x00-\x1f]+$/) }),
      simulated: repo.simulated === true,
      ...(repo.identities === undefined
        ? {}
        : {
            identities: Object.fromEntries(
              Object.entries(table(repo.identities, "identities", roles)).map(
                ([role, value]) => [role, parseIdentity(value, role as Role)],
              ),
            ),
          }),
    };
  });
  if (new Set(parsed.map((r) => r.path)).size !== parsed.length)
    bad("A repository path is listed twice");
  return parsed;
}
// A secret or a trust setting that other accounts can change is not one.
export function readPrivate(path: string, forbidden: number): string {
  try {
    if (process.platform !== "win32" && statSync(path).mode & forbidden)
      bad(`${path} is open to other accounts; tighten its permissions`);
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof LanesError) throw e;
    return bad(`Cannot read ${path}`);
  }
}
function userRepositories(): UserRepository[] {
  const path = userConfigPath();
  if (!lstatSync(path, { throwIfNoEntry: false }))
    return process.env.LANES_USER_CONFIG === undefined
      ? []
      : bad(`LANES_USER_CONFIG names ${path}, which does not exist`);
  return parseUserConfig(readPrivate(path, 0o022));
}
// The entry for the primary checkout at root, if the person has one.
export function userRepository(root: string): UserRepository | undefined {
  return userRepositories().find((entry) => {
    try {
      return realpathSync(entry.path) === root;
    } catch {
      return false;
    }
  });
}
// A moved or second checkout would otherwise lose its accounts and trusted policy unnoticed.
export function assertNotListedElsewhere(repository: string, root: string): void {
  const entry = userRepositories().find(
    (r) => r.repository.toLowerCase() === repository.toLowerCase(),
  );
  if (entry)
    bad(
      `${repository} is configured for ${entry.path}; add ${root} to the user configuration`,
    );
}
