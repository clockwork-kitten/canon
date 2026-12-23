import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inspectRuns } from "./ci-supersession.ts";

const pr = { event: "pull_request", number: 7 } as const;
const push = { event: "push", ref: "refs/heads/main" } as const;
const head = "c".repeat(40);
const current = {
  repository: { full_name: "clockwork-kitten/canon" },
  workflow_id: 352535095,
  path: ".github/workflows/ci.yml",
  event: pr.event,
  pull_requests: [{ number: pr.number }],
  head_branch: "main",
  head_sha: head,
  id: 103,
  run_number: 3,
  run_attempt: 1,
  status: "pending",
};
const old = {
  ...current,
  id: 101,
  run_number: 1,
  head_sha: "a".repeat(40),
  status: "in_progress",
};

describe("read-only CI supersession", () => {
  it("orders rapid updates by workflow run number, not delivery order", () => {
    const middle = {
      ...old,
      id: 102,
      run_number: 2,
      head_sha: "b".repeat(40),
      status: "queued",
    };
    for (const scope of [pr, push]) {
      const runs = [middle, current, old].map((run) => ({
        ...run,
        event: scope.event,
      }));
      expect(inspectRuns(scope, head, runs)).toMatchObject({
        latest: 103,
        stale: [102, 101],
        cancellation: "withheld",
      });
    }
  });

  it("refuses delayed heads, ambiguous ordering and missing PR associations", () => {
    for (const extra of [
      { ...old, run_number: 4 },
      { ...old, run_number: 3 },
      { ...old, run_number: 4, pull_requests: [] },
      { ...current, run_number: 4, run_attempt: 2 },
    ]) {
      expect(inspectRuns(pr, head, [old, current, extra]).stale).toEqual([]);
    }
  });

  it.each(["pending", "in_progress"])("isolates old retries from %s work", (status) => {
    for (const run_attempt of [2, 3, 4]) {
      const report = inspectRuns(pr, head, [
        { ...current, status },
        { ...old, run_attempt },
      ]);
      expect(report).toMatchObject({ latest: 103, stale: [], cancellation: "withheld" });
    }
  });

  it("excludes other scopes, completed work and same-SHA release callers", () => {
    const release = {
      ...old,
      event: "workflow_dispatch",
      path: ".github/workflows/release.yml",
      workflow_id: 999,
      run_number: 4,
      head_sha: head,
    };
    for (const excluded of [
      { ...old, repository: { full_name: "other/canon" } },
      { ...old, workflow_id: 999 },
      { ...old, path: release.path },
      { ...old, event: "workflow_dispatch" },
      { ...old, event: "push" },
      { ...old, pull_requests: [{ number: 8 }] },
      { ...old, head_sha: head },
      { ...old, status: "completed" },
      { ...old, status: "waiting" },
    ]) {
      expect(inspectRuns(pr, head, [current, release, excluded])).toMatchObject({
        latest: 103,
        stale: [],
      });
    }
    expect(inspectRuns(push, head, [
      { ...current, event: "push" },
      { ...old, event: "push", head_branch: "other/main" },
      old,
      release,
    ])).toMatchObject({ latest: 103, stale: [] });
  });

  it("keeps the live caller and callee free of preempting slots", () => {
    for (const file of ["ci", "release"]) {
      const yaml = readFileSync(`.github/workflows/${file}.yml`, "utf8");
      expect(yaml).not.toMatch(/^\s*concurrency\s*:/m);
      if (file === "ci") {
        expect(yaml).not.toMatch(/:\s*write\b|write-all|\/cancel\b/);
      } else {
        expect(yaml).toMatch(/verify-public:[\s\S]*uses: \.\/\.github\/workflows\/ci\.yml/);
      }
    }
  });
});
