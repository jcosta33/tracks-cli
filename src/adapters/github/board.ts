import type { GitHub } from "./host";
import type { Board, Project } from "../../ports/board";
import { LanesError } from "../../runtime";

type Obj = Record<string, unknown>;
const malformed = (): never => {
  throw new LanesError("github_response", "Malformed GitHub projects response");
};
const object = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : malformed();
const string = (v: unknown): string => (typeof v === "string" && v ? v : malformed());

const ownerQuery = `query($owner: String!, $after: String) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner { projectsV2(first: 100, after: $after, minPermissionLevel: WRITE) { nodes { id title closed } pageInfo { hasNextPage endCursor } } }
  }
}`;
const pullQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;
// GitHub returns the existing item when the pull request is on the project already.
const addMutation = `mutation($projectId: ID!, $contentId: ID!) {
  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { project { id } } }
}`;

export class GitHubProjects implements Board {
  private readonly owner: string;
  private readonly name: string;
  constructor(
    private readonly api: GitHub,
    repository: string,
  ) {
    [this.owner, this.name] = repository.split("/") as [string, string];
  }
  private async query(query: string, variables: Obj): Promise<Obj> {
    const result = object(
      await this.api.request("graphql", "POST", { query, variables }),
    );
    if (result.errors !== undefined) {
      const [first] = Array.isArray(result.errors) ? result.errors : [];
      const type = String(first?.type);
      throw new LanesError(
        "github_response",
        `GitHub refused the projects request${/^[A-Z_]{1,40}$/.test(type) ? ` (${type})` : ""}. The operator needs permission to change projects, and an App cannot reach projects that a person owns`,
      );
    }
    return object(result.data);
  }
  async projects(): Promise<Project[]> {
    const found: Project[] = [];
    let after: string | null = null;
    for (let i = 0; i < 100; i++) {
      const data = await this.query(ownerQuery, { owner: this.owner, after });
      const connection = object(object(data.repositoryOwner).projectsV2);
      if (!Array.isArray(connection.nodes)) return malformed();
      for (const node of connection.nodes) {
        const { id, title, closed } = object(node);
        if (typeof closed !== "boolean") malformed();
        if (!closed) found.push({ id: string(id), title: string(title) });
      }
      const info = object(connection.pageInfo);
      if (info.hasNextPage === false) return found;
      after = string(info.endCursor);
    }
    return malformed();
  }
  async add(number: number, target: Project): Promise<void> {
    const pull = await this.query(pullQuery, {
      owner: this.owner,
      name: this.name,
      number,
    });
    const contentId = string(object(object(pull.repository).pullRequest).id);
    const data = await this.query(addMutation, { projectId: target.id, contentId });
    const item = object(object(data.addProjectV2ItemById).item);
    if (object(item.project).id !== target.id) malformed();
  }
}
