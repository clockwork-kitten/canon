import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const repository = "clockwork-kitten/canon";
const workflow = 352535095;

type Run = {
  id: number;
  repository: { full_name: string };
  workflow_id: number;
  path: string;
  event: string;
  head_branch: string;
  head_sha: string;
  pull_requests: { number: number }[];
  run_number: number;
  run_attempt: number;
  status: string;
};

type Scope =
  | { event: "pull_request"; number: number }
  | { event: "push"; ref: string };

function direct(run: Run, scope: Scope): boolean {
  return (
    run.repository.full_name === repository &&
    run.workflow_id === workflow &&
    run.path === ".github/workflows/ci.yml" &&
    run.event === scope.event
  );
}

/** Diagnose stale first attempts only. A snapshot is never authority to cancel. */
export function inspectRuns(scope: Scope, head: string, runs: Run[]) {
  const ordinary = runs.filter((run) => direct(run, scope));
  const matching = ordinary.filter((run) =>
    scope.event === "push"
      ? scope.ref === "refs/heads/main" && run.head_branch === "main"
      : run.pull_requests.length === 1 &&
        run.pull_requests[0]?.number === scope.number,
  );
  const [latest, ...older] = matching.sort(
    (a, b) => b.run_number - a.run_number,
  );
  const withheld = { scope, head, cancellation: "withheld", stale: [] };
  if (
    !latest ||
    !/^[a-f0-9]{40}$/.test(head) ||
    latest.head_sha !== head ||
    latest.run_attempt !== 1 ||
    matching.some((run) => !Number.isSafeInteger(run.run_number)) ||
    new Set(matching.map((run) => run.run_number)).size !== matching.length ||
    (scope.event === "pull_request" &&
      ordinary.some(
        (run) =>
          run.run_number >= latest.run_number && run.pull_requests.length !== 1,
      ))
  ) {
    return {
      ...withheld,
      reason: "unverified head, order, association or attempt",
    };
  }
  const stale = older
    .filter(
      (run) =>
        run.run_attempt === 1 &&
        ["queued", "pending", "in_progress"].includes(run.status) &&
        /^[a-f0-9]{40}$/.test(run.head_sha) &&
        run.head_sha !== head,
    )
    .map((run) => run.id);
  return { ...withheld, latest: latest.id, stale, reason: "read-only snapshot" };
}

function read(path: string, ...flags: string[]): string {
  return execFileSync("gh", ["api", `repos/${repository}/${path}`, ...flags], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

function main(target: string | undefined): void {
  let scope: Scope;
  let head: string;
  if (target === "refs/heads/main") {
    scope = { event: "push", ref: target };
    head = JSON.parse(read("git/ref/heads/main")).object.sha;
  } else if (
    target &&
    /^[1-9]\d*$/.test(target) &&
    Number.isSafeInteger(Number(target))
  ) {
    scope = { event: "pull_request", number: Number(target) };
    const pr = JSON.parse(read(`pulls/${target}`));
    if (pr.state !== "open") throw new Error("Expected an open PR");
    head = pr.head.sha;
  } else {
    throw new Error("Expected an open PR number or refs/heads/main");
  }
  const pages: { total_count: number; workflow_runs: Run[] }[] = JSON.parse(
    read(
      `actions/workflows/${workflow}/runs?event=${scope.event}&per_page=100`,
      "--paginate",
      "--slurp",
    ),
  );
  const runs = pages.flatMap((page) => page.workflow_runs);
  if (
    !pages.length ||
    pages.some((page) => page.total_count !== runs.length) ||
    new Set(runs.map((run) => run.id)).size !== runs.length
  ) {
    throw new Error("Incomplete run inventory; withholding supersession");
  }
  const report = inspectRuns(scope, head, runs);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]);
}
