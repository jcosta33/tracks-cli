import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Identity, Role } from "../../platform/user";
import { LanesError, checkCancelled } from "../../runtime";
import type {
  Finding,
  Host,
  HostedCheck,
  HostedComment,
  HostedReview,
  Label,
  MergeStrategy,
  Pull,
  PullText,
  RemoteGit,
  ReviewThread,
} from "../../ports/host";

import { credentialFor, type Credential, type Work } from "./credentials";

type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new LanesError("github_response", "Malformed GitHub response");
  return v as Obj;
};
const string = (v: unknown): string => {
  if (typeof v !== "string" || !v)
    throw new LanesError("github_response", "Malformed GitHub response");
  return v;
};
const text = (v: unknown): string => {
  if (typeof v !== "string")
    throw new LanesError("github_response", "Malformed GitHub response");
  return v;
};
const number = (v: unknown): number => {
  if (!Number.isSafeInteger(v) || (v as number) < 1)
    throw new LanesError("github_response", "Malformed GitHub response");
  return v as number;
};
const bool = (v: unknown): boolean => {
  if (typeof v !== "boolean")
    throw new LanesError("github_response", "Malformed GitHub response");
  return v;
};
const array = (v: unknown): unknown[] => {
  if (!Array.isArray(v))
    throw new LanesError("github_response", "Malformed GitHub response");
  return v;
};
const sha = (v: unknown): string => {
  const s = string(v);
  if (!/^[a-f0-9]{40}$/i.test(s))
    throw new LanesError("github_response", "Malformed GitHub revision");
  return s;
};
const threadComments = `nodes { body originalCommit { oid } author { __typename login } }
  pageInfo { hasNextPage endCursor }`;
const enc = (s: string) => encodeURIComponent(s);
const label = (v: unknown): Label => {
  const l = object(v);
  return {
    name: string(l.name),
    ...(typeof l.description === "string" ? { description: l.description } : {}),
  };
};
// GitHub acts on these words before an issue number, a repository's issue or a full address.
const closing =
  /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?\s+(?:(?:[\w.-]+\/[\w.-]+)?#\d+|GH-\d+|https?:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+)\b/gi;
export const closingPhrases = (value: string): string[] => value.match(closing) ?? [];
export function issueLine(id: string, closes: boolean, repository = ""): string {
  const name = /^\d+$/.test(id) ? `${repository}#${id}` : id;
  return `${closes ? "Closes" : "Related"} ${name}`;
}

export const githubScope = (repository: string): readonly string[] => [
  repository.toLowerCase(),
  process.env.LANES_GITHUB_API_URL ?? "https://api.github.com/",
];
export async function assertGitHubRemote(
  repository: string,
  git: RemoteGit,
  fetchUrl: string,
  pushUrl: string,
): Promise<void> {
  const refuse = (message: string): never => {
    throw new LanesError("lane_state", message);
  };
  if (
    isAbsolute(fetchUrl) &&
    isAbsolute(pushUrl) &&
    realpathSync(fetchUrl) !== realpathSync(pushUrl)
  )
    return refuse("Fetch and push remotes differ");
  for (const value of [fetchUrl, pushUrl]) {
    let identity: string | undefined;
    const scp = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/.exec(value);
    if (scp) identity = scp[1];
    else {
      try {
        const u = new URL(value);
        if (
          ((u.protocol === "https:" && !u.username && !u.password) ||
            (u.protocol === "ssh:" && u.username === "git" && !u.password)) &&
          u.hostname === "github.com" &&
          !u.port &&
          !u.search &&
          !u.hash
        )
          identity = u.pathname.replace(/^\//, "").replace(/\.git$/, "");
      } catch {}
    }
    let simulated = false;
    try {
      const u = new URL(process.env.LANES_GITHUB_API_URL ?? "");
      simulated =
        u.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) &&
        !u.username &&
        !u.password &&
        u.pathname === "/" &&
        !u.search &&
        !u.hash;
    } catch {}
    if (simulated) {
      if (!isAbsolute(value))
        return refuse("Simulation requires an absolute local bare remote");
      const bare = await git.run([
        "--git-dir",
        value,
        "rev-parse",
        "--is-bare-repository",
      ]);
      if (bare.code !== 0 || bare.out.toString().trim() !== "true")
        return refuse("Simulation requires a local bare remote");
    } else if (
      !(
        identity &&
        identity.toLowerCase() === repository.toLowerCase()
      )
    )
      return refuse("Remote does not match configured GitHub repository");
  }
}

export class GitHub implements Host {
  readonly name = "github";
  readonly simulated: boolean;
  private readonly api: URL;
  private readonly repo: string;
  private readonly owner: string;
  private readonly signal?: AbortSignal;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly token?: string;
  private readonly credential?: Credential;
  private readonly rulesetsOnly: boolean;
  constructor(
    repository: string,
    opts: {
      signal?: AbortSignal;
      fetcher?: typeof fetch;
      timeoutMs?: number;
      apiUrl?: string;
      token?: string;
      // Acts as this account instead of the token from the environment.
      as?: {
        identity: Identity;
        role: Role;
        simulated: boolean;
        // Asks for what resolving review threads takes.
        work?: Work;
      };
      rulesetsOnly?: boolean;
    } = {},
  ) {
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      repository.split("/").some((x) => x === "." || x === "..")
    )
      throw new LanesError("github_config", "Invalid GitHub repository");
    this.repo = repository;
    this.owner = repository.split("/")[0]!;
    let api: URL;
    try {
      api = new URL(
        opts.apiUrl ??
          process.env.LANES_GITHUB_API_URL ??
          "https://api.github.com/",
      );
    } catch {
      throw new LanesError("github_config", "Invalid GitHub API URL");
    }
    const loopback =
      api.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(api.hostname);
    if (
      (!loopback &&
        !(
          api.protocol === "https:" &&
          api.hostname === "api.github.com" &&
          !api.port
        )) ||
      api.username ||
      api.password ||
      api.search ||
      api.hash ||
      api.pathname !== "/"
    )
      throw new LanesError("github_config", "Unsupported GitHub API URL");
    this.api = api;
    this.simulated = loopback;
    this.signal = opts.signal;
    this.fetcher = opts.fetcher ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60000;
    this.rulesetsOnly = !!opts.rulesetsOnly;
    if (opts.as) {
      const { identity, role, simulated, work } = opts.as;
      if (simulated !== loopback)
        throw new LanesError(
          "github_config",
          simulated
            ? "A simulated identity never reaches the real GitHub"
            : "A real identity is never sent to a simulated host",
        );
      this.credential = credentialFor(
        identity,
        role,
        repository,
        (path, method, token, body) => this.send(token, path, method, body),
        opts.signal,
        work,
      );
      return;
    }
    this.token =
      opts.token ??
      (loopback
        ? process.env.LANES_GITHUB_TEST_TOKEN
        : (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN));
  }
  get authenticated(): boolean {
    return !!this.token || !!this.credential;
  }
  get scope(): readonly string[] {
    return githubScope(this.repo);
  }
  assertRemote(git: RemoteGit, fetchUrl: string, pushUrl: string) {
    return assertGitHubRemote(this.repo, git, fetchUrl, pushUrl);
  }
  get root(): string {
    return `repos/${this.repo.split("/").map(enc).join("/")}`;
  }
  // request, pages and root are shared with the issue tracker adapter.
  async request(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<unknown> {
    const token = this.credential
      ? await this.credential.token()
      : this.token;
    if (!token) throw new LanesError("github_auth", "GitHub token required");
    // GitHub now and then answers a read like this for a moment. A write might have happened.
    for (let wait = 500; ; wait *= 2)
      try {
        return await this.send(token, path, method, body);
      } catch (error) {
        const status =
          error instanceof LanesError && (error.details as Obj | undefined)?.status;
        if (method !== "GET" || wait > 1000 || ![502, 503, 504].includes(Number(status)))
          throw error;
        await new Promise((done) => setTimeout(done, wait));
      }
  }
  private async send(
    token: string,
    path: string,
    method: string,
    body?: unknown,
  ): Promise<unknown> {
    checkCancelled(this.signal);
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    // Without a limit, a connection that goes silent would hold the command forever.
    const silent = AbortSignal.timeout(this.timeoutMs);
    const unanswered = () => {
      if (silent.aborted)
        throw new LanesError(
          "github_transport",
          `GitHub did not answer within ${this.timeoutMs / 1000} seconds`,
        );
    };
    let response: Response;
    try {
      response = await this.fetcher(new URL(path, this.api), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: this.signal ? AbortSignal.any([this.signal, silent]) : silent,
      });
    } catch {
      checkCancelled(this.signal);
      unanswered();
      throw new LanesError("github_transport", "GitHub request failed");
    }
    if (!response.ok)
      throw new LanesError(
        response.status === 401 || response.status === 403
          ? "github_auth"
          : "github_http",
        `GitHub request failed (HTTP ${response.status}): ${method} ${path.split("?")[0]}`,
        { status: response.status },
      );
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      checkCancelled(this.signal);
      unanswered();
      throw new LanesError("github_response", "Malformed GitHub response");
    }
  }
  async pages(
    path: string,
    field?: string,
    validate?: (data: Obj) => void,
  ): Promise<unknown[]> {
    const result: unknown[] = [];
    for (let page = 1; page <= 1000; page++) {
      const data = await this.request(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      if (validate) validate(object(data));
      const items = array(field ? object(data)[field] : data);
      result.push(...items);
      if (items.length < 100) return result;
    }
    throw new LanesError("github_response", "GitHub pagination limit exceeded");
  }
  private parsePull(raw: unknown): Pull {
    const p = object(raw),
      h = object(p.head),
      b = object(p.base),
      hr = object(h.repo),
      br = object(b.repo),
      user = object(p.user);
    const state = string(p.state);
    if (state !== "open" && state !== "closed")
      throw new LanesError("github_response", "Malformed GitHub pull state");
    const url = string(p.html_url),
      n = number(p.number),
      headRepository = string(hr.full_name),
      baseRepository = string(br.full_name);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new LanesError("github_response", "Malformed GitHub pull URL");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "github.com" ||
      parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname.toLowerCase() !==
        `/${this.repo}/pull/${n}`.toLowerCase() ||
      baseRepository.toLowerCase() !== this.repo.toLowerCase()
    )
      throw new LanesError("github_response", "GitHub pull identity mismatch");
    const merged = bool(p.merged);
    const mergeSha =
      p.merge_commit_sha == null ? undefined : sha(p.merge_commit_sha);
    return {
      number: n,
      url,
      branch: string(h.ref),
      base: string(b.ref),
      head: sha(h.sha),
      baseHead: sha(b.sha),
      headRepository,
      baseRepository,
      author: string(user.login),
      state,
      merged,
      mergeSha,
      draft: bool(p.draft),
      ...(typeof p.node_id === "string" && p.node_id
        ? { nodeId: p.node_id }
        : {}),
    };
  }
  async pull(n: number): Promise<Pull> {
    number(n);
    const p = this.parsePull(await this.request(`${this.root}/pulls/${n}`));
    if (p.number !== n)
      throw new LanesError("github_response", "GitHub pull identity mismatch");
    return p;
  }
  async findPull(branch: string): Promise<Pull | undefined> {
    const entries = await this.pages(
      `${this.root}/pulls?state=open&head=${enc(`${this.owner}:${branch}`)}`,
    );
    if (entries.length > 1)
      throw new LanesError(
        "github_ambiguous",
        "Multiple matching pull requests",
      );
    if (!entries.length) return undefined;
    const p = await this.pull(number(object(entries[0]).number));
    if (
      p.state !== "open" ||
      p.branch !== branch ||
      p.headRepository.toLowerCase() !== this.repo.toLowerCase()
    )
      throw new LanesError("github_response", "GitHub pull identity mismatch");
    return p;
  }
  async openPullsOn(branch: string): Promise<number[]> {
    const found = new Set<number>();
    for (const query of [
      `head=${enc(`${this.owner}:${branch}`)}`,
      `base=${enc(branch)}`,
    ])
      for (const entry of await this.pages(
        `${this.root}/pulls?state=open&${query}`,
      ))
        found.add(number(object(entry).number));
    return [...found];
  }
  async close(n: number): Promise<void> {
    await this.request(`${this.root}/pulls/${number(n)}`, "PATCH", {
      state: "closed",
    });
    const closed = await this.pull(n);
    if (closed.state !== "closed" || closed.merged)
      throw new LanesError("github_identity", "The pull request could not be closed");
  }
  async publish(input: {
    branch: string;
    base: string;
    head: string;
    title?: string;
    body?: string;
    number?: number;
  }): Promise<Pull> {
    sha(input.head);
    string(input.branch);
    string(input.base);
    if (input.title !== undefined) string(input.title);
    const existing =
      input.number === undefined
        ? await this.findPull(input.branch)
        : await this.pull(input.number);
    if (existing) {
      if (
        existing.state !== "open" ||
        existing.branch !== input.branch ||
        existing.head !== input.head ||
        existing.headRepository.toLowerCase() !== this.repo.toLowerCase()
      )
        throw new LanesError(
          "github_identity",
          "Existing pull request does not match",
        );
      const current = object(
        await this.request(`${this.root}/pulls/${existing.number}`),
      );
      const changes: Obj = {};
      if (input.title !== undefined && text(current.title) !== input.title)
        changes.title = input.title;
      if (existing.base !== input.base) changes.base = input.base;
      if (input.body !== undefined && (current.body ?? "") !== input.body)
        changes.body = input.body;
      if (Object.keys(changes).length)
        await this.request(
          `${this.root}/pulls/${existing.number}`,
          "PATCH",
          changes,
        );
      const updated = await this.pull(existing.number);
      if (
        updated.branch !== input.branch ||
        updated.base !== input.base ||
        updated.head !== input.head ||
        updated.headRepository.toLowerCase() !== this.repo.toLowerCase() ||
        updated.state !== "open"
      )
        throw new LanesError(
          "github_identity",
          "Updated pull request does not match",
        );
      return updated;
    }
    if (input.number !== undefined)
      throw new LanesError("github_identity", "Pull request not found");
    const created = object(
      await this.request(`${this.root}/pulls`, "POST", {
        head: input.branch,
        base: input.base,
        title: input.title ?? input.branch,
        ...(input.body === undefined ? {} : { body: input.body }),
        draft: true,
      }),
    );
    const p = await this.pull(number(created.number));
    if (
      p.branch !== input.branch ||
      p.base !== input.base ||
      p.head !== input.head ||
      p.headRepository.toLowerCase() !== this.repo.toLowerCase() ||
      p.state !== "open" ||
      !p.draft
    )
      throw new LanesError(
        "github_identity",
        "Created pull request does not match",
      );
    return p;
  }
  closingPhrases = closingPhrases;
  issueLine = issueLine;
  async pullText(n: number): Promise<PullText> {
    const p = object(await this.request(`${this.root}/pulls/${number(n)}`));
    return {
      title: string(p.title),
      body: p.body == null ? "" : text(p.body),
      labels: array(p.labels).map(label),
      ...(p.milestone == null
        ? {}
        : { milestone: string(object(p.milestone).title) }),
    };
  }
  async labels(): Promise<Label[]> {
    return (await this.pages(`${this.root}/labels`)).map(label);
  }
  async createLabel(input: { name: string; description: string }) {
    const created = label(
      await this.request(`${this.root}/labels`, "POST", {
        ...input,
        color: "8250df",
      }),
    );
    if (created.name !== input.name)
      throw new LanesError("github_identity", "Created label does not match");
  }
  private async milestones(): Promise<{ number: number; title: string }[]> {
    return (await this.pages(`${this.root}/milestones?state=open`)).map((raw) => {
      const m = object(raw);
      return { number: number(m.number), title: string(m.title) };
    });
  }
  async milestoneNumber(title: string): Promise<number> {
    const found = (await this.milestones()).find((m) => m.title === title);
    if (!found)
      throw new LanesError("github_identity", "The milestone is no longer open");
    return found.number;
  }
  async openMilestones(): Promise<string[]> {
    return (await this.milestones()).map((m) => m.title);
  }
  async classify(
    n: number,
    change: { add: string[]; remove: string[]; milestone?: string },
  ): Promise<void> {
    const issue = `${this.root}/issues/${number(n)}`;
    if (change.add.length)
      await this.request(`${issue}/labels`, "POST", { labels: change.add });
    for (const name of change.remove)
      await this.request(`${issue}/labels/${enc(name)}`, "DELETE");
    if (change.milestone !== undefined) {
      await this.request(issue, "PATCH", {
        milestone: await this.milestoneNumber(change.milestone),
      });
    }
    const now = await this.pullText(n);
    const has = (name: string) =>
      now.labels.some((l) => l.name.toLowerCase() === name.toLowerCase());
    if (
      !change.add.every(has) ||
      change.remove.some(has) ||
      (change.milestone !== undefined && now.milestone !== change.milestone)
    )
      throw new LanesError(
        "github_identity",
        "Labels or milestone could not be verified",
      );
  }
  async markReady(
    n: number,
    head: string,
  ): Promise<{ pull: Pull; changed: boolean }> {
    sha(head);
    const p = await this.pull(n);
    if (p.state !== "open" || p.merged || p.head !== head)
      throw new LanesError(
        "github_identity",
        "Pull request is not eligible to be marked ready",
      );
    if (!p.draft) return { pull: p, changed: false };
    if (!p.nodeId)
      throw new LanesError("github_response", "Malformed GitHub response");
    const result = object(
      await this.request("graphql", "POST", {
        query: `mutation($pullRequestId: ID!) {
      markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
        pullRequest { isDraft }
      }
    }`,
        variables: { pullRequestId: p.nodeId },
      }),
    );
    if (result.errors !== undefined)
      throw new LanesError("github_response", "Cannot mark pull request ready");
    const converted = object(
      object(object(result.data).markPullRequestReadyForReview).pullRequest,
    );
    if (bool(converted.isDraft))
      throw new LanesError(
        "github_response",
        "Pull request is still a draft after conversion",
      );
    const current = await this.pull(n);
    if (current.draft || current.state !== "open" || current.head !== head)
      throw new LanesError(
        "github_identity",
        "Pull request was not marked ready",
      );
    return { pull: current, changed: true };
  }
  async gitAccess() {
    if (!this.credential || this.simulated) return undefined;
    const url = `https://github.com/${this.repo}.git`;
    const basic = Buffer.from(
      `x-access-token:${await this.credential.token()}`,
    ).toString("base64");
    // The environment keeps the token off the command line.
    return {
      url,
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "https",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${url}.extraHeader`,
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      },
    };
  }
  // A regular file at the head of a branch.
  async file(path: string, branch: string): Promise<Buffer> {
    const found = object(
      await this.request(`${this.root}/contents/${enc(path)}?ref=${enc(branch)}`),
    );
    if (found.type !== "file" || found.encoding !== "base64")
      throw new LanesError("github_response", `${path} is not a regular file`);
    return Buffer.from(text(found.content), "base64");
  }
  async authenticatedActor(): Promise<string> {
    if (this.credential) {
      await this.credential.token();
      return this.credential.login;
    }
    return string(object(await this.request("user")).login);
  }
  async comments(n: number): Promise<HostedComment[]> {
    const entries = await this.pages(`${this.root}/issues/${number(n)}/comments`);
    return entries.map((raw) => {
      const c = object(raw);
      return {
        ...(c.user == null ? {} : { author: string(object(c.user).login) }),
        body: c.body == null ? "" : text(c.body),
      };
    });
  }
  async comment(n: number, body: string): Promise<void> {
    const written = object(
      await this.request(`${this.root}/issues/${number(n)}/comments`, "POST", { body }),
    );
    if (text(written.body) !== body)
      throw new LanesError("github_identity", "The comment could not be verified");
  }
  private async graphql(query: string, variables: Obj, what: string): Promise<Obj> {
    const result = object(
      await this.request("graphql", "POST", { query, variables }),
    );
    if (result.errors !== undefined)
      throw new LanesError("github_response", `GitHub refused to ${what}`);
    return object(result.data);
  }
  async threads(n: number): Promise<ReviewThread[]> {
    const query = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviewThreads(first: 50, after: $after) {
            nodes {
              id isResolved path line diffSide
              comments(first: 100) { ${threadComments} }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }`;
    const found: ReviewThread[] = [];
    let after: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const data: Obj = await this.graphql(
        query,
        {
          owner: this.owner,
          name: this.repo.split("/")[1],
          number: number(n),
          after,
        },
        "list review threads",
      );
      const pull = object(object(data.repository).pullRequest);
      const threads = object(pull.reviewThreads);
      for (const raw of array(threads.nodes)) {
        const thread = object(raw);
        const nodes = await this.threadComments(string(thread.id), thread.comments);
        const origin = nodes[0]!.originalCommit;
        found.push({
          id: string(thread.id),
          resolved: bool(thread.isResolved),
          path: string(thread.path),
          ...(thread.line == null ? {} : { line: number(thread.line) }),
          ...(origin == null ? {} : { head: sha(object(origin).oid) }),
          comments: nodes.map((comment) => {
            const author = comment.author == null ? undefined : object(comment.author);
            // GraphQL leaves out the ending that REST gives an App's login.
            return {
              ...(author
                ? {
                    author: `${string(author.login)}${author.__typename === "Bot" ? "[bot]" : ""}`,
                  }
                : {}),
              body: text(comment.body),
            };
          }),
        });
      }
      const info = object(threads.pageInfo);
      if (!bool(info.hasNextPage)) return found;
      after = string(info.endCursor);
    }
    throw new LanesError("github_response", "Incomplete review thread pagination");
  }
  private async threadComments(threadId: string, first: unknown): Promise<Obj[]> {
    const nodes: Obj[] = [];
    let connection = object(first);
    for (let page = 0; page < 1000; page++) {
      nodes.push(...array(connection.nodes).map(object));
      const info = object(connection.pageInfo);
      if (!bool(info.hasNextPage)) {
        if (!nodes.length)
          throw new LanesError("github_response", "Incomplete review thread");
        return nodes;
      }
      const data = await this.graphql(
        `query($threadId: ID!, $after: String!) {
          node(id: $threadId) {
            ... on PullRequestReviewThread {
              comments(first: 100, after: $after) { ${threadComments} }
            }
          }
        }`,
        { threadId, after: string(info.endCursor) },
        "list review comments",
      );
      connection = object(object(data.node).comments);
    }
    throw new LanesError("github_response", "Incomplete review comment pagination");
  }
  async reply(threadId: string, body: string): Promise<void> {
    const data = await this.graphql(
      `mutation($threadId: ID!, $body: String!) {
        addPullRequestReviewThreadReply(
          input: { pullRequestReviewThreadId: $threadId, body: $body }
        ) { comment { body } }
      }`,
      { threadId, body },
      "reply",
    );
    const reply = object(data.addPullRequestReviewThreadReply);
    if (text(object(reply.comment).body) !== body)
      throw new LanesError("github_identity", "The reply could not be verified");
  }
  async resolveThread(threadId: string): Promise<void> {
    const data = await this.graphql(
      `mutation($threadId: ID!) {
        resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
      }`,
      { threadId },
      "resolve the thread",
    );
    const thread = object(object(data.resolveReviewThread).thread);
    if (thread.id !== threadId || thread.isResolved !== true)
      throw new LanesError("github_identity", "The thread is not resolved");
  }
  async unresolvedThreads(n: number): Promise<number> {
    const query = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviewThreads(first: 100, after: $after) {
            nodes { isResolved }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }`;
    const cursors = new Set<string>();
    let after: string | null = null;
    let unresolved = 0;
    for (;;) {
      const result = object(
        await this.request("graphql", "POST", {
          query,
          variables: {
            owner: this.owner,
            name: this.repo.split("/")[1],
            number: number(n),
            after,
          },
        }),
      );
      if (result.errors !== undefined)
        throw new LanesError("github_response", "Cannot verify review threads");
      const repo = object(object(result.data).repository);
      const threads = object(object(repo.pullRequest).reviewThreads);
      for (const node of array(threads.nodes))
        if (!bool(object(node).isResolved)) unresolved++;
      const page = object(threads.pageInfo);
      if (!bool(page.hasNextPage)) return unresolved;
      after = string(page.endCursor);
      if (cursors.has(after) || cursors.size >= 1000)
        throw new LanesError(
          "github_response",
          "Incomplete review thread pagination",
        );
      cursors.add(after);
    }
  }
  async reviews(n: number): Promise<HostedReview[]> {
    number(n);
    const entries = await this.pages(`${this.root}/pulls/${n}/reviews`);
    return entries.map((raw) => {
      const r = object(raw);
      return {
        reviewer: string(object(r.user).login),
        association: string(r.author_association),
        head: sha(r.commit_id),
        state: string(r.state),
        body: r.body == null ? "" : text(r.body),
      };
    });
  }
  async submitReview(
    n: number,
    input: {
      head: string;
      verdict: "approve" | "request-changes";
      body: string;
      findings?: Finding[];
    },
  ): Promise<HostedReview> {
    number(n);
    sha(input.head);
    text(input.body);
    if (input.verdict !== "approve" && input.verdict !== "request-changes")
      throw new LanesError("github_input", "Invalid review verdict");
    const r = object(
      await this.request(`${this.root}/pulls/${n}/reviews`, "POST", {
        commit_id: input.head,
        event: input.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES",
        body: input.body,
        ...(input.findings?.length
          ? {
              comments: input.findings.map((f) => ({
                path: f.path,
                line: f.line,
                side: f.side === "new" ? "RIGHT" : "LEFT",
                body: f.text,
              })),
            }
          : {}),
      }),
    );
    const result = {
      reviewer: string(object(r.user).login),
      association: string(r.author_association),
      head: sha(r.commit_id),
      state: string(r.state),
      body: r.body == null ? "" : text(r.body),
    };
    if (result.head !== input.head)
      throw new LanesError("github_identity", "Review revision mismatch");
    return result;
  }
  async checks(head: string): Promise<HostedCheck[]> {
    sha(head);
    const runs = await this.pages(
      `${this.root}/commits/${enc(head)}/check-runs?filter=latest`,
      "check_runs",
    );
    const statuses = await this.pages(
      `${this.root}/commits/${enc(head)}/status`,
      "statuses",
      (data) => {
        if (sha(data.sha) !== head)
          throw new LanesError("github_identity", "Status revision mismatch");
      },
    );
    return [
      ...runs.map((raw) => {
        const r = object(raw),
          status = string(r.status);
        if (sha(r.head_sha) !== head)
          throw new LanesError("github_identity", "Check revision mismatch");
        const conclusion = r.conclusion;
        return {
          name: string(r.name),
          source: "check-run" as const,
          state:
            status !== "completed"
              ? ("pending" as const)
              : conclusion === "success"
                ? ("pass" as const)
                : ("fail" as const),
          ...(status === "completed" && conclusion !== "success"
            ? { reason: String(conclusion) }
            : {}),
          ...(r.app == null ? {} : { app: string(object(r.app).slug) }),
          ...(status !== "completed" && typeof r.started_at === "string"
            ? { since: r.started_at }
            : {}),
        };
      }),
      ...statuses.map((raw) => {
        const s = object(raw),
          state = string(s.state);
        return {
          name: string(s.context),
          source: "status" as const,
          state:
            state === "success"
              ? ("pass" as const)
              : state === "pending"
                ? ("pending" as const)
                : ("fail" as const),
          ...(state === "success" || state === "pending" ? {} : { reason: state }),
        };
      }),
    ];
  }
  async branchHead(branch: string): Promise<string> {
    return sha(
      object(
        object(await this.request(`${this.root}/branches/${enc(branch)}`))
          .commit,
      ).sha,
    );
  }
  // Classic branch protection: whether it alone enforces administrator-inclusive required checks, strict
  // ones when the base must be current, and whether it requires linear history. A 404 means the branch has no classic protection; any other failure blocks.
  private async classicProtection(
    branch: string,
    currentBase: boolean,
  ): Promise<{ satisfying: boolean; linearHistory: boolean }> {
    let raw: unknown;
    try {
      raw = await this.request(
        `${this.root}/branches/${enc(branch)}/protection`,
      );
    } catch (e) {
      if (
        e instanceof LanesError &&
        e.code === "github_http" &&
        (e.details as { status?: number } | undefined)?.status === 404
      )
        return { satisfying: false, linearHistory: false };
      throw e;
    }
    const p = object(raw);
    let linearHistory = false;
    if (p.required_linear_history !== undefined) {
      const history = object(p.required_linear_history);
      if (history.enabled !== undefined) linearHistory = bool(history.enabled);
    }
    const checks =
      p.required_status_checks === undefined
        ? {}
        : object(p.required_status_checks);
    const contexts =
      checks.contexts === undefined ? [] : array(checks.contexts).map(string);
    const required =
      checks.checks === undefined
        ? []
        : array(checks.checks).map((item) => string(object(item).context));
    return {
      satisfying:
        (!currentBase || checks.strict === true) &&
        object(p.enforce_admins).enabled === true &&
        contexts.length + required.length > 0,
      linearHistory,
    };
  }
  // Active rules that apply to the branch, from repository and organization rulesets.
  private async branchRules(branch: string): Promise<{
    contexts: string[];
    checkRulesets: number[];
    mergeQueue: boolean;
    linearHistory: boolean;
    allowedMethods?: string[];
  }> {
    const rules = await this.pages(
      `${this.root}/rules/branches/${enc(branch)}`,
    );
    const result: {
      contexts: string[];
      checkRulesets: number[];
      mergeQueue: boolean;
      linearHistory: boolean;
      allowedMethods?: string[];
    } = {
      contexts: [],
      checkRulesets: [],
      mergeQueue: false,
      linearHistory: false,
    };
    for (const raw of rules) {
      const rule = object(raw);
      const type = string(rule.type);
      if (type === "required_status_checks") {
        const parameters = object(rule.parameters);
        // Only rejects a malformed rule; ruleset strictness is not required.
        bool(parameters.strict_required_status_checks_policy);
        const rulesetId = number(rule.ruleset_id);
        const contexts = array(parameters.required_status_checks).map((item) =>
          string(object(item).context),
        );
        result.contexts.push(...contexts);
        if (contexts.length > 0 && !result.checkRulesets.includes(rulesetId))
          result.checkRulesets.push(rulesetId);
      } else if (type === "merge_queue") {
        result.mergeQueue = true;
      } else if (type === "required_linear_history") {
        result.linearHistory = true;
      } else if (type === "pull_request" && rule.parameters !== undefined) {
        const methods = object(rule.parameters).allowed_merge_methods;
        if (methods === undefined) continue;
        const allowed = array(methods).map(string);
        result.allowedMethods = result.allowedMethods
          ? result.allowedMethods.filter((m) => allowed.includes(m))
          : allowed;
      }
    }
    return result;
  }
  // What this token's account may do to a ruleset (always, pull_requests_only, never or exempt)
  // and whether the ruleset is enforced (active, evaluate or disabled).
  private async rulesetBypass(
    id: number,
  ): Promise<{ bypass: string; enforcement: string }> {
    const detail = object(await this.request(`${this.root}/rulesets/${id}`));
    const { current_user_can_bypass: bypass, enforcement } = detail;
    if (typeof bypass !== "string" || typeof enforcement !== "string")
      throw new LanesError("github_response", "Malformed GitHub response");
    return { bypass, enforcement };
  }
  async requireProtectedBase(
    branch: string,
    strategy: MergeStrategy,
    currentBase = true,
  ): Promise<void> {
    const classic = this.rulesetsOnly
      ? { satisfying: false, linearHistory: false }
      : await this.classicProtection(branch, currentBase);
    const rules = await this.branchRules(branch);
    const refuse = (message: string): never => {
      throw new LanesError("github_protection", message);
    };
    if (rules.mergeQueue)
      refuse("Base uses a merge queue, which Tracks cannot merge through");
    if (rules.allowedMethods && !rules.allowedMethods.includes(strategy))
      refuse(`Base rules do not allow the ${strategy} merge method`);
    if (strategy === "merge" && (rules.linearHistory || classic.linearHistory))
      refuse(
        "Base rules require linear history, which the merge method cannot satisfy",
      );
    if (classic.satisfying) return;
    if (rules.contexts.length === 0)
      refuse(
        `Base needs an enforced required status check from branch protection (${currentBase ? "strict, " : ""}administrators included) or a ruleset`,
      );
    // A ruleset only counts when it is active and this account cannot bypass it, like administrator enforcement on classic protection.
    const reported: string[] = [];
    let enforced = false;
    for (const id of rules.checkRulesets) {
      const { bypass, enforcement } = await this.rulesetBypass(id);
      if (enforcement === "active") {
        reported.push(bypass);
        if (bypass === "never") enforced = true;
      } else reported.push(`${bypass} (enforcement: ${enforcement})`);
    }
    if (enforced) return;
    refuse(
      `Base rulesets with required checks are not active or can be bypassed by this account (current_user_can_bypass: ${[...new Set(reported)].join(", ")})`,
    );
  }
  async merge(
    n: number,
    head: string,
    strategy: MergeStrategy,
    expected: { base: string; baseHead?: string },
    message?: { title: string; body: string },
  ): Promise<{ sha: string }> {
    number(n);
    sha(head);
    const { baseHead } = expected;
    if (baseHead !== undefined) sha(baseHead);
    const moved = (seen: string) => baseHead !== undefined && seen !== baseHead;
    string(expected.base);
    if (!["merge", "squash", "rebase"].includes(strategy))
      throw new LanesError("github_input", "Invalid merge strategy");
    const p = await this.pull(n);
    if (p.state !== "open" || p.draft || p.head !== head)
      throw new LanesError(
        "github_identity",
        "Pull request is not eligible for merge",
      );
    if (
      p.base !== expected.base ||
      moved(p.baseHead) ||
      p.headRepository.toLowerCase() !== this.repo.toLowerCase()
    ) {
      throw new LanesError(
        "github_identity",
        "Pull request base or repository changed",
      );
    }
    await this.requireProtectedBase(
      expected.base,
      strategy,
      baseHead !== undefined,
    );
    const current = await this.pull(n);
    if (
      current.state !== "open" ||
      current.draft ||
      current.branch !== p.branch ||
      current.head !== head ||
      current.base !== expected.base ||
      moved(current.baseHead) ||
      current.headRepository.toLowerCase() !== this.repo.toLowerCase() ||
      (baseHead !== undefined && moved(await this.branchHead(expected.base)))
    ) {
      throw new LanesError(
        "github_identity",
        "Pull request or base changed before merge",
      );
    }
    const result = object(
      await this.request(`${this.root}/pulls/${n}/merge`, "PUT", {
        sha: head,
        merge_method: strategy,
        ...(message
          ? { commit_title: message.title, commit_message: message.body }
          : {}),
      }),
    );
    if (result.merged !== true)
      throw new LanesError(
        "github_merge",
        "GitHub did not merge the pull request",
      );
    return { sha: sha(result.sha) };
  }
}
