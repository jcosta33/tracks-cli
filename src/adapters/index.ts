import type { Config } from "../platform/config";
import { roles, type Role, type UserRepository } from "../platform/user";
import type { Board } from "../ports/board";
import type { Host } from "../ports/host";
import type { Tracker } from "../ports/tracker";
import { LanesError, type Options } from "../runtime";
import {
  GitHub,
  assertGitHubRemote,
  closingPhrases,
  githubScope,
  issueLine,
} from "./github/host";
import type { Work } from "./github/credentials";
import { GitHubProjects } from "./github/board";
import { GitHubIssues } from "./github/issues";

// The account to act as. Without identities in the user configuration, the environment's token
// is used for everything.
function accountFor(user: UserRepository | undefined, role: Role, work?: Work) {
  if (!user?.identities) return {};
  const identity = user.identities[role];
  if (!identity)
    throw new LanesError(
      "github_auth",
      `Configure the ${role} identity for ${user.repository}`,
    );
  return { as: { identity, role, simulated: user.simulated, work } };
}
export function hostFor(
  config: Config,
  options: Options,
  user?: UserRepository,
  role: Role = "author",
  work?: Work,
): Host | undefined {
  if (config.provider !== "github") return undefined;
  const repository = config.repository!;
  // The client is built on first use, so commands that never call the service do not
  // fail on its environment.
  let client: GitHub | undefined;
  const github = () =>
    (client ??= new GitHub(repository, {
      signal: options.signal,
      rulesetsOnly: config.protectedBy === "rulesets",
      ...accountFor(user, role, work),
    }));
  return {
    name: "github",
    get authenticated() {
      return github().authenticated;
    },
    get scope() {
      return githubScope(repository);
    },
    gitAccess: async () => github().gitAccess(),
    assertRemote: (git, fetchUrl, pushUrl) =>
      assertGitHubRemote(repository, git, fetchUrl, pushUrl),
    pull: async (n) => github().pull(n),
    findPull: async (branch) => github().findPull(branch),
    publish: async (input) => github().publish(input),
    pullText: async (n) => github().pullText(n),
    closingPhrases,
    issueLine,
    labels: async () => github().labels(),
    createLabel: async (label) => github().createLabel(label),
    openMilestones: async () => github().openMilestones(),
    classify: async (n, change) => github().classify(n, change),
    markReady: async (n, head) => github().markReady(n, head),
    authenticatedActor: async () => github().authenticatedActor(),
    unresolvedThreads: async (n) => github().unresolvedThreads(n),
    reviews: async (n) => github().reviews(n),
    comments: async (n) => github().comments(n),
    comment: async (n, body) => github().comment(n, body),
    close: async (n) => github().close(n),
    openPullsOn: async (branch) => github().openPullsOn(branch),
    threads: async (n) => github().threads(n),
    reply: async (threadId, body) => github().reply(threadId, body),
    resolveThread: async (threadId) => github().resolveThread(threadId),
    submitReview: async (n, input) => github().submitReview(n, input),
    checks: async (head) => github().checks(head),
    branchHead: async (branch) => github().branchHead(branch),
    requireProtectedBase: async (branch, strategy, currentBase) =>
      github().requireProtectedBase(branch, strategy, currentBase),
    merge: async (n, head, strategy, expected, message) =>
      github().merge(n, head, strategy, expected, message),
  };
}

// Projects of a person are out of reach for an App, so this acts as the operator.
export function boardFor(
  config: Config,
  options: Options,
  user?: UserRepository,
): Board {
  if (config.provider !== "github")
    throw new LanesError("USAGE", "--project needs a provider with project boards");
  return new GitHubProjects(
    new GitHub(config.repository!, {
      signal: options.signal,
      ...accountFor(user, "operator", "projects"),
    }),
    config.repository!,
  );
}

export function trackerFor(
  config: Config,
  options: Options,
  user?: UserRepository,
): Tracker {
  if (!config.tracker)
    throw new LanesError("NO_TRACKER", "Configure [tracker] in lanes.toml");
  return new GitHubIssues(
    new GitHub(config.tracker.repository, {
      signal: options.signal,
      ...accountFor(user, "operator"),
    }),
    config.tracker,
  );
}

export function trackerAuthenticated(
  config: Config,
  user?: UserRepository,
): boolean {
  return new GitHub(config.tracker!.repository, accountFor(user, "operator"))
    .authenticated;
}

// Committed policy as the host has it, which work in the local repository cannot move.
// Any listed account may read it, the one the command acts as first.
export async function hostedPolicy(
  user: UserRepository,
  options: Options,
  preferred: Role,
) {
  const role = [preferred, ...roles].find((r) => user.identities?.[r]) ?? preferred;
  const branch = user.policyBranch!;
  const github = new GitHub(user.repository, {
    signal: options.signal,
    ...accountFor(user, role),
  });
  return {
    content: await github.file("lanes.toml", branch),
    ref: `${user.repository}@${branch}`,
    branch,
  };
}
