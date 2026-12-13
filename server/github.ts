import { exec } from "./proc.js";

export interface Issue {
  number: number; title: string; body?: string; url?: string; labels?: string[]; blockedBy?: number[]; state?: "open" | "closed";
  /** GitHub's issue status (Backlog, Todo, In progress, ...), if it has one. */
  status?: string;
  /** Someone picked it: its status is past Backlog. No other loopsmith may pick it. */
  taken?: boolean;
}
export interface PullRequest { number: number; url: string; state?: string }

export interface GitHost {
  listIssues(): Promise<Issue[]>;
  getIssue(n: number): Promise<Issue>;
  /** Open issues labelled `spec`. */
  listSpecs(): Promise<Issue[]>;
  /** The tickets of spec `spec`, open and closed, with `state` and `blockedBy` set. */
  listTickets(spec: number): Promise<Issue[]>;
  findPr(branch: string): Promise<PullRequest | undefined>;
  createPr(pr: { head: string; base: string; title: string; body: string }): Promise<PullRequest>;
  /** Mark issue `n` as picked: status Backlog (or none) → Todo. Throws if it is taken already. A closed issue, or a repo without issue statuses, is left alone. */
  claim(n: number): Promise<void>;
  /** Give issue `n` back: status Todo → Backlog. Any other status is left alone. */
  release(n: number): Promise<void>;
}

/** The error for an issue someone else picked. */
export const takenError = (n: number, status: string) => new Error(`#${n} is already taken on GitHub (status: ${status}). Set it back to Backlog to pick it here.`);

interface Status { id?: string; name: string; category: { key: string; state: string } }
/** Past Backlog and still open. No status, or one in the Backlog category, is free. */
const isTaken = (s?: Status | null) => !!s && s.category.state === "OPEN" && s.category.key !== "backlog";

interface GqlIssue { id: string; state: "OPEN" | "CLOSED"; status: Status | null }
/**
 * The status id that claims issue `n` (Todo), or none when there is nothing to claim. Throws if someone took it.
 * A closed issue is left alone: setting a status reopens it. A repo without issue statuses has no Todo.
 */
export function claimTarget(n: number, issue: GqlIssue, statuses: Status[]): string | undefined {
  const todo = statuses.find((s) => s.category.key === "planned");
  if (!todo || issue.state !== "OPEN") return undefined;
  if (isTaken(issue.status)) throw takenError(n, issue.status!.name);
  return todo.id;
}

/** Talks to GitHub through the `gh` CLI, so it uses your existing gh login. */
export class GhCli implements GitHost {
  constructor(private repo: string) {}

  async listIssues(): Promise<Issue[]> {
    const [out, statuses] = await Promise.all([
      exec("gh", ["issue", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,url,labels"], this.repo),
      this.openStatuses().catch(() => new Map<number, Status>()), // only shown here; claim reads GitHub again and decides
    ]);
    return this.withBlockers(JSON.parse(out).map(fromGh).map((i: Issue) => {
      const s = statuses.get(i.number);
      return s ? { ...i, status: s.name, taken: isTaken(s) } : i;
    }));
  }

  /** The status of every open issue. `gh issue list` cannot print it. */
  private async openStatuses(): Promise<Map<number, Status>> {
    const q = "query($owner:String!,$repo:String!,$endCursor:String){ repository(owner:$owner,name:$repo){ issues(states:OPEN,first:100,after:$endCursor){ nodes{ number status{ name category{ key state } } } pageInfo{ hasNextPage endCursor } } } }";
    const out = await exec("gh", ["api", "graphql", "--paginate", "-F", "owner={owner}", "-F", "repo={repo}", "-f", `query=${q}`, "--jq", ".data.repository.issues.nodes[]"], this.repo);
    return new Map(out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((n) => n.status).map((n) => [n.number, n.status]));
  }

  async claim(n: number) {
    const { issue, statuses } = await this.statusOf(n);
    const todo = claimTarget(n, issue, statuses);
    // ponytail: read, then set. Two loopsmiths claiming the same issue in the same second can both win: GitHub has no compare-and-set for status.
    if (todo) await this.setStatus(issue.id, todo);
  }

  async release(n: number) {
    const { issue, statuses } = await this.statusOf(n);
    const backlog = statuses.find((s) => s.category.key === "backlog");
    if (backlog && issue.state === "OPEN" && issue.status?.category.key === "planned") await this.setStatus(issue.id, backlog.id!);
  }

  /** Issue `n`'s node id and status, and the statuses this repo offers. */
  private async statusOf(n: number): Promise<{ issue: GqlIssue; statuses: Status[] }> {
    const q = "query($owner:String!,$repo:String!,$n:Int!){ repository(owner:$owner,name:$repo){ planningStatuses(first:50){ nodes{ id name category{ key state } } } issue(number:$n){ id state status{ name category{ key state } } } } }";
    const { repository: r } = JSON.parse(await exec("gh", ["api", "graphql", "-F", "owner={owner}", "-F", "repo={repo}", "-F", `n=${n}`, "-f", `query=${q}`], this.repo)).data;
    return { issue: r.issue, statuses: r.planningStatuses?.nodes ?? [] };
  }

  private setStatus(issueId: string, statusId: string) {
    const q = "mutation($i:ID!,$s:ID!){ setIssueStatus(input:{issueId:$i,statusId:$s}){ clientMutationId } }";
    return exec("gh", ["api", "graphql", "-f", `i=${issueId}`, "-f", `s=${statusId}`, "-f", `query=${q}`], this.repo);
  }

  async listSpecs(): Promise<Issue[]> {
    const specs: Issue[] = [];
    for await (const page of this.pages(`repos/{owner}/{repo}/issues?state=open&labels=${SPEC_LABEL}`)) specs.push(...page.filter((i) => !i.pull_request).map(fromRest));
    return specs;
  }

  async listTickets(spec: number): Promise<Issue[]> {
    const subs: any[] = [];
    for await (const page of this.pages(`repos/{owner}/{repo}/issues/${spec}/sub_issues`)) subs.push(...page);
    const subNums = new Set(subs.map((s) => s?.number));
    // Every issue in the repo, so old text-parent tickets are found too. One page at a time,
    // keeping only the spec and its tickets, so a big repo never builds one huge result.
    // ponytail: reads all issues on each call. Use a search query if this gets slow.
    const kept: any[] = [];
    for await (const page of this.pages("repos/{owner}/{repo}/issues?state=all")) {
      kept.push(...page.filter((i) => !i.pull_request && (i.number === spec || subNums.has(i.number) || parseParent(i.body) === spec)));
    }
    return this.withBlockers(ticketsFromRest(spec, subs, kept));
  }

  /** A REST list endpoint, 100 items per call, until a short page. */
  private async *pages(path: string): AsyncGenerator<any[]> {
    for (let page = 1; ; page++) {
      const items = JSON.parse(await exec("gh", ["api", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`], this.repo));
      if (!Array.isArray(items)) throw new Error(`Unexpected reply from GitHub for ${path}`);
      yield items;
      if (items.length < 100) return;
    }
  }

  private async withBlockers(issues: Issue[]): Promise<Issue[]> {
    // ponytail: one `gh api` call per issue, 10 at a time. Use one GraphQL query if big repos make this slow.
    const result: Issue[] = [];
    for (let k = 0; k < issues.length; k += 10) result.push(...(await Promise.all(issues.slice(k, k + 10).map((i) => withNativeBlockers(i, this.dependencies)))));
    return result;
  }

  async getIssue(n: number): Promise<Issue> {
    const out = await exec("gh", ["issue", "view", String(n), "--json", "number,title,body,url,state"], this.repo);
    const issue = JSON.parse(out);
    return withNativeBlockers({ ...issue, state: issue.state?.toLowerCase() }, this.dependencies);
  }

  /** Raw JSON of an issue's native "blocked by" links. gh fills in {owner} and {repo}. */
  private dependencies = (n: number) => exec("gh", ["api", `repos/{owner}/{repo}/issues/${n}/dependencies/blocked_by?per_page=100`], this.repo);

  async findPr(branch: string): Promise<PullRequest | undefined> {
    const out = await exec("gh", ["pr", "list", "--head", branch, "--state", "all", "--limit", "1", "--json", "number,url,state"], this.repo);
    return JSON.parse(out)[0];
  }

  async createPr(pr: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const url = (await exec("gh", ["pr", "create", "--head", pr.head, "--base", pr.base, "--title", pr.title, "--body", pr.body], this.repo)).trim().split("\n").at(-1)!;
    return { number: Number(url.match(/(\d+)$/)?.[1]), url };
  }
}

export const SPEC_LABEL = "spec";

/** An issue as `gh issue list --json ...` prints it. */
const fromGh = (i: any): Issue => ({ number: i.number, title: i.title, body: i.body, url: i.url, labels: i.labels?.map((l: any) => l.name) ?? [], ...(i.state ? { state: i.state.toLowerCase() } : {}) });

/** An issue as the REST API returns it. */
const fromRest = (i: any): Issue => fromGh({ ...i, url: i.html_url });

/**
 * The tickets of a spec from REST issue objects: its sub-issues plus all issues with a parent line for it.
 * A sub-issue missing from `all` is still used, from the sub-issues response itself.
 */
export function ticketsFromRest(spec: number, subIssues: any[], all: any[]): Issue[] {
  const issues = all.map(fromRest);
  const known = new Set(issues.map((i) => i.number));
  const specUrl = issues.find((i) => i.number === spec)?.url;
  const subs = parseSubIssues(subIssues, { number: spec, url: specUrl });
  const own = subIssues.filter((d) => subs.includes(d?.number) && !known.has(d.number)).map(fromRest);
  return ticketsOf(spec, [...issues, ...own], subs);
}

/**
 * Issue numbers after a "Blocked by" line or heading (the format /to-issues writes).
 * Reads until the next markdown heading.
 */
export function parseBlockers(body: string | undefined, self?: number): number[] {
  const m = body?.match(/blocked by/i);
  if (!m || !body) return [];
  let rest = body.slice(m.index! + m[0].length, m.index! + 800);
  const nextHeading = rest.search(/\n#{1,6}\s/);
  if (nextHeading >= 0) rest = rest.slice(0, nextHeading);
  const nums = [...rest.matchAll(/#(\d+)/g)].map((x) => Number(x[1])).filter((n) => n !== self);
  return [...new Set(nums)];
}

/**
 * Issue numbers from the JSON of GitHub's issue dependencies endpoint (`.../dependencies/blocked_by`):
 * a list of issues. Blockers in another repo are skipped, because their number means nothing in this one.
 */
export function parseDependencies(json: unknown, issue: Pick<Issue, "number" | "url">): number[] {
  if (!Array.isArray(json)) return [];
  const repoOf = (url?: string) => url?.replace(/\/issues\/\d+$/, "");
  const own = repoOf(issue.url);
  const nums = json
    .filter((d) => Number.isInteger(d?.number) && (!own || !d.html_url || repoOf(d.html_url) === own))
    .map((d) => d.number as number)
    .filter((n) => n !== issue.number);
  return [...new Set(nums)];
}

/**
 * Ticket numbers from the JSON of GitHub's sub-issues endpoint (`.../issues/N/sub_issues`).
 * It is a list of issues like the dependencies endpoint, so the same rules apply.
 */
export const parseSubIssues = parseDependencies;

/** The spec number from a `Part of #N` line or a `## Parent` heading followed by `#N`. */
export function parseParent(body: string | undefined): number | undefined {
  const m = body?.match(/^[ \t>*_-]*(?:part of|#{1,6}[ \t]*parent)[\s:*_]*#(\d+)/im);
  return m ? Number(m[1]) : undefined;
}

/** The tickets of a spec: its sub-issues plus issues with a parent line for it. Each once, never the spec itself. */
export function ticketsOf(spec: number, all: Issue[], subIssues: number[]): Issue[] {
  const subs = new Set(subIssues);
  return all.filter((i) => i.number !== spec && (subs.has(i.number) || parseParent(i.body) === spec)).sort((a, b) => a.number - b.number);
}

/**
 * The issue with `blockedBy` set to its native "blocked by" links plus its "Blocked by" text.
 * If the dependencies call fails, the text blockers are still used.
 */
export async function withNativeBlockers(issue: Issue, fetchDependencies: (n: number) => Promise<string>): Promise<Issue> {
  let native: number[] = [];
  try { native = parseDependencies(JSON.parse(await fetchDependencies(issue.number)), issue); } catch {}
  return { ...issue, blockedBy: [...new Set([...native, ...parseBlockers(issue.body, issue.number)])] };
}
