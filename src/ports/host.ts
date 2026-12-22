export type Pull = {
  number: number;
  url: string;
  branch: string;
  base: string;
  head: string;
  baseHead: string;
  headRepository: string;
  baseRepository: string;
  author: string;
  state: "open" | "closed";
  merged: boolean;
  mergeSha?: string;
  draft: boolean;
  nodeId?: string;
};
export type Label = { name: string; description?: string };
export type PullText = {
  title: string;
  body: string;
  labels: Label[];
  milestone?: string;
};
export type HostedReview = {
  reviewer: string;
  association: string;
  head: string;
  state: string;
  body: string;
};
// A finding to attach to a changed line, on the new or the old version of the file.
export type Finding = {
  path: string;
  line: number;
  side: "new" | "old";
  text: string;
};
export type ReviewThread = {
  id: string;
  resolved: boolean;
  path: string;
  // Undefined when the line is gone from the current change.
  line?: number;
  // The revision the thread was started on, unless the service no longer knows it.
  head?: string;
  // Oldest first, and complete. A deleted account has no author.
  comments: { author?: string; body: string }[];
};
export type HostedCheck = {
  name: string;
  source: "check-run" | "status";
  state: "pass" | "pending" | "fail";
  // The service's own word for a result other than a pass, such as timed_out.
  reason?: string;
  // The program that reported it, where the service vouches for that.
  app?: string;
  // When it started, where the service says so.
  since?: string;
};
export type HostedComment = { author?: string; body: string };
export type MergeStrategy = "merge" | "squash" | "rebase";
export type RemoteGit = {
  run(args: readonly string[]): Promise<{ code: number | null; out: Buffer }>;
};

export interface Host {
  readonly name: string;
  readonly authenticated: boolean;
  // The host's part of the delivery scope digest stored in journals.
  readonly scope: readonly string[];
  // How Git reaches the repository as this host's account. The environment holds a secret, so it
  // goes only to Git.isolated. Undefined leaves Git to its own credentials and remote.
  gitAccess(): Promise<{ url: string; env: Record<string, string> } | undefined>;
  // Refuses remote URLs that do not name the configured repository.
  assertRemote(git: RemoteGit, fetchUrl: string, pushUrl: string): Promise<void>;
  pull(n: number): Promise<Pull>;
  findPull(branch: string): Promise<Pull | undefined>;
  publish(input: {
    branch: string;
    base: string;
    head: string;
    title?: string;
    body?: string;
    number?: number;
  }): Promise<Pull>;
  pullText(n: number): Promise<PullText>;
  // The phrases that make the service close something once the text lands.
  closingPhrases(text: string): string[];
  // One line that names an issue, and closes it when asked to.
  issueLine(id: string, closes: boolean, repository?: string): string;
  labels(): Promise<Label[]>;
  createLabel(label: { name: string; description: string }): Promise<void>;
  openMilestones(): Promise<string[]>;
  // Changes only what is named, and leaves other labels alone.
  classify(
    n: number,
    change: { add: string[]; remove: string[]; milestone?: string },
  ): Promise<void>;
  markReady(n: number, head: string): Promise<{ pull: Pull; changed: boolean }>;
  authenticatedActor(): Promise<string>;
  unresolvedThreads(n: number): Promise<number>;
  reviews(n: number): Promise<HostedReview[]>;
  // The conversation of a pull request, oldest first.
  comments(n: number): Promise<HostedComment[]>;
  comment(n: number, body: string): Promise<void>;
  // Closes a pull request without merging it.
  close(n: number): Promise<void>;
  // Open pull requests from or into a branch of the repository.
  openPullsOn(branch: string): Promise<number[]>;
  threads(n: number): Promise<ReviewThread[]>;
  reply(threadId: string, body: string): Promise<void>;
  resolveThread(threadId: string): Promise<void>;
  submitReview(
    n: number,
    input: {
      head: string;
      verdict: "approve" | "request-changes";
      body: string;
      findings?: Finding[];
    },
  ): Promise<HostedReview>;
  checks(head: string): Promise<HostedCheck[]>;
  branchHead(branch: string): Promise<string>;
  // Refuses a base that would accept an unchecked merge. With currentBase, the service must also
  // refuse a branch that is behind, unless its rules cannot express that.
  requireProtectedBase(
    branch: string,
    strategy: MergeStrategy,
    currentBase: boolean,
  ): Promise<void>;
  merge(
    n: number,
    head: string,
    strategy: MergeStrategy,
    // Without baseHead the base may have moved.
    expected: { base: string; baseHead?: string },
    // Without it, the service writes the commit message.
    message?: { title: string; body: string },
  ): Promise<{ sha: string }>;
}
