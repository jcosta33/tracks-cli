// The port every issue tracker adapter implements. Workflow rules live in commands/issues.ts;
// an adapter only translates between these types and its service.
export const workStates = ["backlog", "ready", "active", "review"] as const;
export type WorkState = (typeof workStates)[number];

export type Issue = {
  id: string;
  title: string;
  url: string;
  open: boolean;
  // Undefined when the service reports no status, or one the policy does not map.
  state?: WorkState;
  // The service's own name for the status, mapped or not.
  statusName?: string;
};

export type Classification = { labels: string[]; milestone?: string };

export type IssueEvent =
  | {
      kind: "comment";
      id: string;
      author: string;
      // Whether the policy lets this author's comments take part in claims.
      eligible: boolean;
      body: string;
      url?: string;
    }
  | { kind: "closed" | "reopened" };

export interface Tracker {
  read(id: string): Promise<Issue>;
  // How the issue is filed, for a change that inherits it.
  classification(id: string): Promise<Classification>;
  // Oldest first, and complete: an adapter refuses instead of returning a partial history.
  events(id: string): Promise<IssueEvent[]>;
  // Reads the issue right before writing. Unless it is open and in the expected state, throws
  // TRACKER_STATE without writing. Services without a conditional write leave a short gap.
  setState(
    id: string,
    state: WorkState,
    expected: WorkState | undefined,
  ): Promise<void>;
  // Closes the issue as done unless told otherwise. A closed issue stays as it is.
  close(id: string, as?: "done" | "dropped"): Promise<void>;
  labels(): Promise<string[]>;
  openMilestones(): Promise<string[]>;
  // Labels and the milestone must exist. Returns the new issue's ID.
  create(input: {
    title: string;
    body: string;
    labels: string[];
    milestone?: string;
  }): Promise<string>;
  openIssues(): Promise<{ id: string; title: string; url: string }[]>;
  body(id: string): Promise<string>;
  // Writes only while the body is still the expected one, apart from a short gap.
  setBody(id: string, body: string, expected: string): Promise<void>;
  addLabel(id: string, name: string): Promise<void>;
  // How a text on the service refers to an issue, without closing it.
  mention(id: string): string;
  comment(id: string, body: string): Promise<{ id: string }>;
  editComment(commentId: string, body: string): Promise<void>;
  deleteComment(commentId: string): Promise<void>;
}

export type TrackerConfig = {
  provider: "github";
  repository: string;
  claimants: string[];
  claimText: string;
  releaseText: string;
  statuses: Record<WorkState, string>;
};
