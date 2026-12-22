import type { Config } from "../platform/config";
import type { Host } from "../ports/host";
import type { Tracker } from "../ports/tracker";
import { LanesError, type Options } from "../runtime";
import { GitHub, assertGitHubRemote, githubScope } from "./github/host";
import { GitHubIssues } from "./github/issues";

export function hostFor(config: Config, options: Options): Host | undefined {
  if (config.provider !== "github") return undefined;
  const repository = config.repository!;
  // The client is built on first use, so commands that never call the service do not
  // fail on its environment.
  let client: GitHub | undefined;
  const github = () =>
    (client ??= new GitHub(repository, { signal: options.signal }));
  return {
    name: "github",
    get authenticated() {
      return github().authenticated;
    },
    get scope() {
      return githubScope(repository);
    },
    assertRemote: (git, fetchUrl, pushUrl) =>
      assertGitHubRemote(repository, git, fetchUrl, pushUrl),
    pull: async (n) => github().pull(n),
    findPull: async (branch) => github().findPull(branch),
    publish: async (input) => github().publish(input),
    markReady: async (n, head) => github().markReady(n, head),
    authenticatedActor: async () => github().authenticatedActor(),
    unresolvedThreads: async (n) => github().unresolvedThreads(n),
    reviews: async (n) => github().reviews(n),
    submitReview: async (n, input) => github().submitReview(n, input),
    checks: async (head) => github().checks(head),
    branchHead: async (branch) => github().branchHead(branch),
    requireProtectedBase: async (branch, strategy, currentBase) =>
      github().requireProtectedBase(branch, strategy, currentBase),
    merge: async (n, head, strategy, expected) =>
      github().merge(n, head, strategy, expected),
  };
}

export function trackerFor(config: Config, options: Options): Tracker {
  if (!config.tracker)
    throw new LanesError("NO_TRACKER", "Configure [tracker] in lanes.toml");
  return new GitHubIssues(
    new GitHub(config.tracker.repository, { signal: options.signal }),
    config.tracker,
  );
}

export function trackerAuthenticated(config: Config): boolean {
  return new GitHub(config.tracker!.repository).authenticated;
}
