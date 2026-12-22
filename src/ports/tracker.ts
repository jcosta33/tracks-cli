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
  // Oldest first, and complete: an adapter refuses instead of returning a partial history.
  events(id: string): Promise<IssueEvent[]>;
  // Refuses unless the issue is open and in the expected state when the write is made.
  setState(id: string, state: WorkState, expected: WorkState): Promise<void>;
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
