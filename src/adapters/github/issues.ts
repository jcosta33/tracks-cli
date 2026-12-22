import type { GitHub } from "./host";
import { LanesError } from "../../runtime";
import {
  workStates,
  type Classification,
  type Issue,
  type IssueEvent,
  type Tracker,
  type TrackerConfig,
  type WorkState,
} from "../../ports/tracker";

type Obj = Record<string, unknown>;
const malformed = (what: string): never => {
  throw new LanesError("github_response", `Malformed GitHub ${what}`);
};
const object = (v: unknown, what: string): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : malformed(what);
const string = (v: unknown, what: string): string =>
  typeof v === "string" && v ? v : malformed(what);

// GitHub names statuses freely but fixes the category each one belongs to.
const categories: Record<WorkState, string> = {
  backlog: "backlog",
  ready: "planned",
  active: "started",
  review: "started",
};
const statusFields = "id name category { key state }";
const readQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    planningStatuses(first: 50) { totalCount nodes { ${statusFields} } }
    issue(number: $number) { id title url state status { ${statusFields} } }
  }
}`;
const writeMutation = `mutation($issueId: ID!, $statusId: ID!) {
  setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) {
    issue { id state status { ${statusFields} } }
  }
}`;
// Deleting an entry while the timeline is being paged can hide another entry from that
// read. Such a read never equals the next one, so two equal reads prove nothing was skipped.
const maxTimelineReads = 4;

type Status = { id: string; name: string; category: string };
const parseStatus = (raw: unknown): Status => {
  const status = object(raw, "issue status");
  const category = object(status.category, "issue status");
  if (category.state !== "OPEN") malformed("issue status category");
  return {
    id: string(status.id, "issue status"),
    name: string(status.name, "issue status"),
    category: string(category.key, "issue status"),
  };
};

// GitHub issues with native issue statuses. GitHub mirrors those statuses to the Status
// field of linked projects that keep status sync on, so this adapter never writes a board.
export class GitHubIssues implements Tracker {
  constructor(
    private readonly api: GitHub,
    private readonly config: TrackerConfig,
  ) {}

  private number(id: string): number {
    const n = Number(id);
    if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(n))
      throw new LanesError("USAGE", "GitHub issues are named by number");
    return n;
  }
  private async graphql(query: string, variables: Obj): Promise<Obj> {
    const result = object(
      await this.api.request("graphql", "POST", { query, variables }),
      "response",
    );
    if (result.errors !== undefined)
      throw new LanesError("github_response", "GitHub refused the issue query");
    return object(result.data, "response");
  }
  private async load(id: string) {
    const [owner, name] = this.config.repository.split("/");
    const data = await this.graphql(readQuery, {
      owner,
      name,
      number: this.number(id),
    });
    const repository = object(data.repository, "repository");
    const planning = object(repository.planningStatuses, "planning statuses");
    const nodes = planning.nodes;
    if (!Array.isArray(nodes) || planning.totalCount !== nodes.length)
      return malformed("planning statuses");
    const available = nodes
      .filter((node) => object(object(node, "status").category, "status").state === "OPEN")
      .map(parseStatus);
    const statusIds = {} as Record<WorkState, string>;
    for (const state of workStates) {
      const matches = available.filter(
        (s) => s.name === this.config.statuses[state],
      );
      if (matches.length !== 1 || matches[0]!.category !== categories[state])
        throw new LanesError(
          "TRACKER_STATUS",
          `Repository needs exactly one "${this.config.statuses[state]}" status in the ${categories[state]} category`,
        );
      statusIds[state] = matches[0]!.id;
    }
    const raw = object(repository.issue, "issue");
    if (raw.state !== "OPEN" && raw.state !== "CLOSED")
      return malformed("issue state");
    const status = raw.status === null ? undefined : object(raw.status, "issue status");
    const issue: Issue = {
      id,
      title: string(raw.title, "issue title"),
      url: string(raw.url, "issue URL"),
      open: raw.state === "OPEN",
      state: status && workStates.find((s) => statusIds[s] === status.id),
      statusName: status && string(status.name, "issue status"),
    };
    return { issue, nodeId: string(raw.id, "issue"), statusIds };
  }

  async read(id: string): Promise<Issue> {
    return (await this.load(id)).issue;
  }
  async classification(id: string): Promise<Classification> {
    const raw = await this.raw(id);
    if (!Array.isArray(raw.labels)) return malformed("issue labels");
    return {
      labels: raw.labels.map((label) =>
        typeof label === "string"
          ? label
          : string(object(label, "issue label").name, "issue label"),
      ),
      ...(raw.milestone
        ? {
            milestone: string(
              object(raw.milestone, "milestone").title,
              "milestone",
            ),
          }
        : {}),
    };
  }
  async setState(
    id: string,
    state: WorkState,
    expected: WorkState | undefined,
  ): Promise<void> {
    const { issue, nodeId, statusIds } = await this.load(id);
    if (!issue.open) throw new LanesError("TRACKER_STATE", `Issue ${id} is closed`);
    if (issue.state !== expected)
      throw new LanesError(
        "TRACKER_STATE",
        `Issue ${id} is ${issue.statusName ?? "without a status"}, not ${expected ? this.config.statuses[expected] : "without one"}`,
      );
    const data = await this.graphql(writeMutation, {
      issueId: nodeId,
      statusId: statusIds[state],
    });
    const written = object(
      object(data.setIssueStatus, "status update").issue,
      "status update",
    );
    if (
      written.id !== nodeId ||
      written.state !== "OPEN" ||
      parseStatus(written.status).id !== statusIds[state]
    )
      throw new LanesError("github_response", "GitHub did not set the status");
  }
  async events(id: string): Promise<IssueEvent[]> {
    const path = `${this.api.root}/issues/${this.number(id)}/timeline`;
    let previous = await this.api.pages(path);
    for (let read = 2; read <= maxTimelineReads; read++) {
      const current = await this.api.pages(path);
      if (this.identity(current) === this.identity(previous))
        return current.flatMap((entry) => this.event(entry));
      previous = current;
    }
    throw new LanesError(
      "TRACKER_BUSY",
      `Issue ${id} kept changing while its timeline was read`,
    );
  }
  // Reactions and edits to unrelated comments do not affect claims, so they do not count as
  // a change.
  private identity(entries: unknown[]): string {
    return JSON.stringify(
      entries.map((raw) => {
        const entry = object(raw, "timeline");
        const [event] = this.event(raw);
        return [
          entry.event,
          entry.id ?? entry.node_id ?? entry.sha ?? entry.created_at,
          event?.kind === "comment" && event.eligible ? event.body : null,
        ];
      }),
    );
  }
  private event(raw: unknown): IssueEvent[] {
    const entry = object(raw, "timeline");
    if (entry.event === "closed" || entry.event === "reopened")
      return [{ kind: entry.event }];
    // A deleted account leaves a comment without a user; nobody can claim with it.
    if (entry.event !== "commented" || !entry.user) return [];
    const author = string(object(entry.user, "timeline").login, "timeline");
    const { claimants } = this.config;
    return [
      {
        kind: "comment",
        id: commentId(entry.id),
        author,
        eligible: claimants.length
          ? claimants.some((c) => c.toLowerCase() === author.toLowerCase())
          : ["OWNER", "MEMBER", "COLLABORATOR"].includes(
              String(entry.author_association),
            ),
        body: typeof entry.body === "string" ? entry.body : "",
        url: typeof entry.html_url === "string" ? entry.html_url : undefined,
      },
    ];
  }
  private path(id: string): string {
    return `${this.api.root}/issues/${this.number(id)}`;
  }
  private async raw(id: string): Promise<Obj> {
    const found = object(await this.api.request(this.path(id)), "issue");
    if (found.pull_request !== undefined)
      throw new LanesError("TRACKER_STATE", `${id} is a pull request, not an issue`);
    return found;
  }
  async labels(): Promise<string[]> {
    return (await this.api.labels()).map((l) => l.name);
  }
  async openMilestones(): Promise<string[]> {
    return this.api.openMilestones();
  }
  async create(input: {
    title: string;
    body: string;
    labels: string[];
    milestone?: string;
  }): Promise<string> {
    const { milestone, ...rest } = input;
    const number =
      milestone === undefined ? undefined : await this.api.milestoneNumber(milestone);
    const created = object(
      await this.api.request(`${this.api.root}/issues`, "POST", {
        ...rest,
        ...(number === undefined ? {} : { milestone: number }),
      }),
      "issue",
    );
    if (!Number.isSafeInteger(created.number)) return malformed("issue number");
    return String(created.number);
  }
  async openIssues() {
    return (await this.api.pages(`${this.api.root}/issues?state=open`)).flatMap((raw) => {
      const found = object(raw, "issue");
      return found.pull_request === undefined
        ? [
            {
              id: String(found.number),
              title: string(found.title, "issue title"),
              url: string(found.html_url, "issue URL"),
            },
          ]
        : [];
    });
  }
  async body(id: string): Promise<string> {
    const { body } = await this.raw(id);
    return body == null ? "" : typeof body === "string" ? body : malformed("issue body");
  }
  async setBody(id: string, body: string, expected: string): Promise<void> {
    if ((await this.body(id)) !== expected)
      throw new LanesError("TRACKER_STATE", `Issue ${id} changed meanwhile; nothing was written`);
    const written = object(
      await this.api.request(this.path(id), "PATCH", { body }),
      "issue",
    );
    if (written.body !== body)
      throw new LanesError("github_response", "GitHub did not store the text as written");
  }
  async addLabel(id: string, name: string): Promise<void> {
    await this.api.request(`${this.path(id)}/labels`, "POST", { labels: [name] });
    const { labels } = await this.classification(id);
    if (!labels.some((l) => l.toLowerCase() === name.toLowerCase()))
      throw new LanesError("github_response", "GitHub did not add the label");
  }
  mention(id: string): string {
    return `#${this.number(id)}`;
  }
  async close(id: string, as: "done" | "dropped" = "done"): Promise<void> {
    const path = this.path(id);
    const found = await this.raw(id);
    if (found.state === "closed") return;
    const closed = object(
      await this.api.request(path, "PATCH", {
        state: "closed",
        state_reason: as === "done" ? "completed" : "not_planned",
      }),
      "issue",
    );
    if (closed.state !== "closed")
      throw new LanesError("github_response", "GitHub did not close the issue");
  }
  async comment(id: string, body: string): Promise<{ id: string }> {
    const created = object(
      await this.api.request(
        `${this.api.root}/issues/${this.number(id)}/comments`,
        "POST",
        { body },
      ),
      "comment",
    );
    return { id: commentId(created.id) };
  }
  async editComment(id: string, body: string): Promise<void> {
    await this.api.request(`${this.api.root}/issues/comments/${id}`, "PATCH", {
      body,
    });
  }
  async deleteComment(id: string): Promise<void> {
    await this.api.request(`${this.api.root}/issues/comments/${id}`, "DELETE");
  }
}
const commentId = (v: unknown): string =>
  Number.isSafeInteger(v) && (v as number) > 0 ? String(v) : malformed("comment");
