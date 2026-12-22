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

const page = "pageInfo { hasNextPage endCursor }";
const ownerQuery = `query($owner: String!, $after: String) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner { projectsV2(first: 100, after: $after) { nodes { id title closed } ${page} } }
  }
}`;
const pullQuery = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      projectItems(first: 100, after: $after, includeArchived: true) { nodes { project { id title } } ${page} }
    }
  }
}`;
const addMutation = `mutation($projectId: ID!, $contentId: ID!) {
  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { project { id } } }
}`;
const project = (raw: unknown): Project => {
  const { id, title } = object(raw);
  return { id: string(id), title: string(title) };
};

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
    if (result.errors !== undefined)
      throw new LanesError(
        "github_response",
        "GitHub refused the projects request; the account needs the project permission, and an App cannot reach projects that a person owns",
      );
    return object(result.data);
  }
  private async all(read: (after: string | null) => Promise<Obj>): Promise<unknown[]> {
    const nodes: unknown[] = [];
    let after: string | null = null;
    for (let i = 0; i < 100; i++) {
      const connection = await read(after);
      if (!Array.isArray(connection.nodes)) return malformed();
      // GitHub gives an empty entry for a project this account may not see.
      nodes.push(...connection.nodes.filter((node) => node !== null));
      const info = object(connection.pageInfo);
      if (info.hasNextPage === false) return nodes;
      after = string(info.endCursor);
    }
    return malformed();
  }
  private async pull(number: number, after: string | null = null): Promise<Obj> {
    const data = await this.query(pullQuery, {
      owner: this.owner,
      name: this.name,
      number,
      after,
    });
    return object(object(data.repository).pullRequest);
  }
  async projects(): Promise<Project[]> {
    const nodes = await this.all(async (after) =>
      object(
        object(
          (await this.query(ownerQuery, { owner: this.owner, after })).repositoryOwner,
        ).projectsV2,
      ),
    );
    return nodes.filter((node) => object(node).closed === false).map(project);
  }
  async projectsOf(number: number): Promise<Project[]> {
    const nodes = await this.all(async (after) =>
      object((await this.pull(number, after)).projectItems),
    );
    return nodes.flatMap((node) => {
      const { project: on } = object(node);
      return on == null ? [] : [project(on)];
    });
  }
  async add(number: number, target: Project): Promise<void> {
    const contentId = string((await this.pull(number)).id);
    const data = await this.query(addMutation, { projectId: target.id, contentId });
    const item = object(object(data.addProjectV2ItemById).item);
    if (object(item.project).id !== target.id) malformed();
  }
}
