import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { defaultConfig } from "./config.js";
import { withNativeBlockers, ticketsOf, parseSubIssues, takenError, SPEC_LABEL, type GitHost, type Issue, type PullRequest } from "./github.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Make the throwaway git repo for demo mode. */
export function setupDemoRepo(): string {
  const repo = path.join(os.tmpdir(), "loopsmith-demo-repo");
  if (!fs.existsSync(path.join(repo, ".git"))) {
    fs.mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), ".loopsmith/\nloopsmith.config.json\n");
    git("add", ".");
    git("-c", "user.email=demo@example.com", "-c", "user.name=demo", "commit", "-qm", "init");
  }
  return repo;
}

export function defaultDemoConfig() {
  const cfg = defaultConfig();
  const fake = path.resolve(here, "../demo/fake-agent.mjs");
  for (const h of Object.values(cfg.harnesses)) {
    h.command = process.execPath;
    h.args = [fake, "{{prompt}}"];
    h.continueArgs = undefined;
    h.resumeArgs = [fake, "--resume", "{{sessionId}}", "{{prompt}}"];
    h.sessionIdPattern = "session id:\\s*(\\S+)";
    h.format = "text";
  }
  cfg.harnesses.claude.env = { FAKE_ASK: "1" }; // the fake implementer asks one question
  const merge = cfg.pipeline.find((s) => s.id === "merge");
  if (merge?.type === "shell") merge.command = `echo "(demo) gh pr merge {{pr.number}} --squash --delete-branch" && sleep 1`;
  return cfg;
}

export class DemoHost implements GitHost {
  issues: Issue[] = [
    { number: 1, title: "Add order model and storage", labels: ["backend"] },
    { number: 2, title: "Create order API endpoint", labels: ["backend", "api"] },
    { number: 3, title: "Show order list in the dashboard", labels: ["frontend"] },
    { number: 4, title: "Send email when an order ships", labels: ["backend"] },
    { number: 5, title: "Export orders as CSV", labels: ["backend"] },
  ].map((i) => ({ ...i, body: `Demo issue body for #${i.number}.\n\n## Blocked by\n\n${i.number === 1 || i.number === 5 ? "None - can start immediately" : `- #${i.number - 1}`}\n`, url: `https://github.com/demo/repo/issues/${i.number}` }));

  /** Native "blocked by" links, as the GitHub dependencies endpoint returns them. #5 and #13 have no text blocker. */
  dependencies: Record<number, { number: number }[]> = { 5: [{ number: 2 }], 13: [{ number: 11 }], 14: [{ number: 13 }] };
  /** Sub-issues, as the GitHub sub-issues endpoint returns them. #13 and #14 are linked by a parent line instead. */
  subIssues: Record<number, { number: number }[]> = { 10: [{ number: 11 }, { number: 12 }] };

  constructor() {
    // One spec. Its tickets are a chain with a fork: #11 → #12 and #13 → #14.
    const spec = (number: number, title: string, body: string, labels = ["backend"]): Issue => ({ number, title, body, labels, url: `https://github.com/demo/repo/issues/${number}` });
    this.issues.push(
      spec(10, "Spec: let customers return an order", "## Problem\n\nCustomers cannot return an order.\n\n## Solution\n\n- A `returns` table and API\n- A **Return** button in the dashboard\n- An email when the refund is sent\n", [SPEC_LABEL]),
      spec(11, "Add returns table", "Demo ticket. Linked to the spec as a sub-issue.\n"),
      spec(12, "Create returns API endpoint", "Demo ticket. Linked to the spec as a sub-issue.\n\n## Blocked by\n\n- #11\n", ["backend", "api"]),
      spec(13, "Show a Return button in the dashboard", "Part of #10\n\nDemo ticket. Its blocker (#11) is a native link.\n", ["frontend"]),
      spec(14, "Send email when a refund is sent", "## Parent\n\n#10\n\n## Blocked by\n\n- #12\n\nDemo ticket. #13 also blocks it, by a native link.\n"),
    );
  }

  /** GitHub issue statuses by number. None = Backlog. */
  statuses: Record<number, string> = {};
  async claim(n: number) {
    if (this.issues.find((i) => i.number === n)?.state === "closed") return;
    const s = this.statuses[n] ?? "Backlog";
    if (s !== "Backlog") throw takenError(n, s);
    this.statuses[n] = "Todo";
  }
  async release(n: number) { if (this.statuses[n] === "Todo") this.statuses[n] = "Backlog"; }

  private withBlockers(issues: Issue[]) {
    const status = (n: number) => this.statuses[n] ? { status: this.statuses[n], taken: this.statuses[n] !== "Backlog" } : {};
    return Promise.all(issues.map((i) => withNativeBlockers({ state: "open", ...i, ...status(i.number) }, async (n) => JSON.stringify(this.dependencies[n] ?? []))));
  }
  private open() { return this.issues.filter((i) => i.state !== "closed"); }

  async listIssues() { return this.withBlockers(this.open()); }
  async getIssue(n: number) { return (await this.withBlockers(this.issues.filter((i) => i.number === n)))[0]; }
  async listSpecs() { return this.open().filter((i) => i.labels?.includes(SPEC_LABEL)); }
  async listTickets(spec: number) { return this.withBlockers(ticketsOf(spec, this.issues, parseSubIssues(this.subIssues[spec] ?? [], { number: spec }))); }
  /** PRs made with createPr, by head branch. */
  prs: Record<string, PullRequest & { head: string; base: string; title: string; body: string }> = {};
  async createPr(pr: { head: string; base: string; title: string; body: string }) {
    const number = 900 + Object.keys(this.prs).length;
    return (this.prs[pr.head] = { ...pr, number, url: `https://github.com/demo/repo/pull/${number}` });
  }
  async findPr(branch: string) {
    if (this.prs[branch]) return this.prs[branch];
    const n = Number(branch.match(/issue-(\d+)$/)?.[1]);
    return n ? { number: 100 + n, url: `https://github.com/demo/repo/pull/${100 + n}` } : undefined;
  }
}
