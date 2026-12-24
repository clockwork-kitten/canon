# Hosted runner recovery: manual retries only

**No-go for automatic recovery.** Canon can identify a strong historical
signal of hosted runner non-acquisition. It cannot yet prove that retrying
is safe. A missing proof stays unsatisfied.

This decision concludes only the investigation in
[clockwork-kitten/studio-board#178](https://github.com/clockwork-kitten/studio-board/issues/178).
The recovery requirement in
[clockwork-kitten/studio-board#166](https://github.com/clockwork-kitten/studio-board/issues/166)
remains open under [the approved brief, section D](https://github.com/clockwork-kitten/studio-board/issues/167).
No canary ran. No controller, permissions change or automatic retry is proposed.

## Manual operator checks

1. Inspect the original run and **all attempts**. Record its URL, repository,
   workflow ID and path, caller, event, full ref or PR number, SHA and attempt.
   Compare the effective workflow and all possible downstream jobs with the
   reviewed graph below. Stop on drift, untrusted revisions, dispatch, release
   effects or any possibility of renewing approval.
2. Match every attempt job to its linked check, suite, Actions app, name, SHA,
   conclusion and annotations. Check pagination and counts. Require the exact
   failure below on a cancelled hosted job with no assigned runner and no
   executed steps. Inspect all siblings. Stop on incomplete evidence, a real
   failure, an unexpected skip or multiple affected jobs. Do not mistake a
   registry error, timeout or capacity warning for runner loss.
3. Coordinate with the run owner. Immediately before acting, recheck the
   current head, highest run number in the same event and scope, completed
   attempt, cancellation intent and any prior or pending retry. A stale run,
   manual cancellation, supersession, ambiguous intent or concurrent action
   means stop and escalate. Separate reads cannot eliminate races.
4. Only a maintainer who has resolved those checks may consider the affected
   direct CI job alone. Never retry the whole run or failed set as a fallback.
   Count manual attempts too: at most 1→2→3→4, never 5. Record job/check IDs,
   evidence, reason, decision and response, including refusals. On an uncertain
   submission, do not resubmit. Reinspect history and retained sibling proofs
   after each transition. Stop on success, real failure or exhaustion.

## Reviewed identities

Snapshot: [Canon main at 8b62d38](https://github.com/clockwork-kitten/canon/tree/8b62d3802fa80c1d5bd806e87d8ad28a2e93a092/.github/workflows),
repository ID `1360558162`. Revalidate on any graph change. These are
boundaries for review, not an allowlist for execution.

| Workflow and caller | Graph and automatic decision |
| --- | --- |
| `352535095` `.github/workflows/ci.yml`, direct push to `refs/heads/main` | Four independent read-only leaves: `packed-node (ubuntu-latest, 24)`, `packed-node (ubuntu-latest, 26)`, `conform`, `packed-node-macos`. No downstream jobs or environments. macOS verifies 24 then 26 in separate workspaces with conditional continuation and requires both proofs. No individual leg retry. No-go even for macOS: intent, race and API behavior unproven. Linux is outside the proposed pilot. |
| Same ID, direct `pull_request` | Same expected leaves, distinct PR scope. No-go: names do not attest to the effective merge revision, caller or dependents. |
| `352535495` `.github/workflows/release.yml`, `workflow_dispatch` | Main-only `release` writes release state; owner-conditional `publish` uses the npm environment and OIDC; then `verify-public` calls `ci.yml` with target and integrity. Public consumers are terminal and `conform` is expected to skip. Exclude the entire manual caller, even on the same SHA. |
| `364390560` `.github/workflows/drain.yml`, historical proof workflows and unknown identities | Exclude the separate conditional push writer and anything outside the reviewed graph. A registered workflow need not exist on main. |

## Observed on GitHub

- [Push 35, attempt 1](https://github.com/clockwork-kitten/canon/actions/runs/51427450186/attempts/1)
  ended in **failure**, not cancellation. In suite `138959241596` (Actions app
  `15368`), [macOS job/check 158911350558](https://github.com/clockwork-kitten/canon/actions/runs/51427450186/job/158911350558)
  was cancelled with runner ID `0`, empty runner name and zero steps. It had
  a capacity notice **and** the failure quoted below. Linux 24, conform and
  Linux 26 (`158911350083`, `158911350466`, `158911350500`) succeeded.
  Refuse: stale head, different CI blob and no independent intent evidence.
  Filtering only cancelled runs misses this case.
- [Push 40, attempt 1](https://github.com/clockwork-kitten/canon/actions/runs/51489641188/attempts/1)
  at the reviewed SHA had four successes. macOS `159122029936` passed both
  versions and the final gate **with the same capacity notice**.
  [PR run 39](https://github.com/clockwork-kitten/canon/actions/runs/51454583964/attempts/1)
  also passed all four jobs. Neither demonstrates a safe rerun.
- [Conform's two cancelled macOS jobs](https://github.com/clockwork-kitten/conform/actions/runs/51404526934/attempts/1)
  had the same failure and no steps. This is sibling evidence, not Canon
  authorization. [Canon's older release](https://github.com/clockwork-kitten/canon/actions/runs/50119845020/attempts/1)
  had successful publication and two executed Linux consumer failures.
  Attempt 2 lists new IDs even for release and publish; it does not prove
  single-job retention.

> The job was not acquired by Runner of type hosted even after multiple attempts

Read-only reproduction in Bash from a trusted checkout with `gh`:

```bash
set -eo pipefail
repo=repos/clockwork-kitten/canon
for run in 51427450186 51489641188; do
  path="$repo/actions/runs/$run"
  gh api "$path" --jq '[.workflow_id,.event,.head_sha,.check_suite_id,.run_attempt,.conclusion]'
  gh api --paginate "$path/attempts/1/jobs" --jq '.jobs[] |
    [.id,.name,.conclusion,.runner_id,.runner_name,(.steps|length),.check_run_url]'
  gh api --paginate "$path/attempts/1/jobs" --jq '.jobs[].check_run_url' |
    while read -r check; do
      gh api "$check" --jq '[.id,.name,.app.id,.check_suite.id,.head_sha,.conclusion,.output.annotations_count]'
      gh api --paginate "$check/annotations" --jq '.[] | [.annotation_level,.message]'
    done
done
```

Compare `git rev-parse <sha>:.github/workflows/ci.yml` for each head:
`8d4c34ab0b4014e27c998f1218a89f515ed36bab` then
`610044267dcd1a42c34f5ca000efa58840bca91c`. Missing or expired evidence
means unknown, not a clean result.

## Modeled decision table

These are synthetic inputs, not observations of GitHub accepting a request.
Start from a reviewed direct main macOS cancellation with the exact failure,
no execution, successful siblings, complete joins, clear intent, unused
reservation and unchanged fresh reads. Apply one change at a time.

| Change | Result | Cases |
| --- | --- | ---: |
| Different identity or unsafe dependent closure | Refuse | 8 |
| Incomplete check joins or unfinished attempt | Hold | 5 |
| Stale head/run or unclear cancellation intent | Refuse | 5 |
| Duplicate or uncertain submission | Hold | 2 |
| Failed, skipped, missing or second cancelled sibling | Hold | 4 |
| Successful execution | Stop | 1 |
| Weak or mixed signal, execution or unknown runner data | Refuse | 9 |
| Invalid, missing or exhausted attempt | Stop | 4 |
| All assumptions satisfied at attempt 1, 2 or 3 | Model next attempt only | 3 |
| Final reread unavailable or changed | Stop | 7 |

Run this block locally with Python 3, without optimization. It tests the
decision rules on normalized facts, not the collection of those facts,
serialization or delivery. Expected: 45 stops and 3 hypothetical transitions.

```python
base = dict(graph="main", closure="safe", joins="complete", done=True,
            head="current", newest=True, intent="clear", ledger="unused",
            siblings="success", job="cancelled", errors=("exact",),
            runner=0, steps=0, attempt=1)

def decide(old, fresh):
    if old != fresh:
        return "stop"
    if any(old[k] != base[k] for k in (
        "graph", "closure", "joins", "done", "head", "newest", "intent",
        "ledger", "siblings"
    )):
        return "stop"
    if (old["job"] != "cancelled" or old["errors"] != ("exact",)
            or old["runner"] != 0 or old["steps"] != 0):
        return "stop"
    n = old["attempt"]
    return n + 1 if n in (1, 2, 3) else "stop"

changes = dict(
    graph=["dispatch", "PR", "caller", "changed", "unknown"],
    closure=["conditional publish", "approval", "unknown"],
    joins=["missing check", "duplicate", "partial page", "wrong SHA"],
    done=[False], head=["old"], newest=[False],
    intent=["manual", "superseded", "unknown"], ledger=["seen", "uncertain"],
    siblings=["failed", "skipped", "second cancelled", "missing"],
    errors=[(), ("notice",), ("exact", "ETARGET")],
    job=["timed_out", "failure"], steps=[1, None], runner=[1, None],
    attempt=[0, 4, 5, None],
)
stops = [dict(base, **{k: v}) for k, values in changes.items() for v in values]
stops.append(dict(base, job="success", errors=(), runner=1, steps=15))
races = [None, dict(base, head="old"), dict(base, newest=False),
         dict(base, attempt=2), dict(base, done=False),
         dict(base, intent="manual"), dict(base, ledger="seen")]
assert len(stops) + len(races) == 45
for sample in stops:
    assert decide(sample, sample) == "stop", sample
for fresh in races:
    assert decide(base, fresh) == "stop", fresh
for current, expected in [(1, 2), (2, 3), (3, 4)]:
    sample = dict(base, attempt=current)
    assert decide(sample, sample) == expected
print("45 stops; 3 hypothetical transitions")
```

## Deferred canary, not authorized

1. Obtain separate human approval for a supervised, cost- and time-limited,
   non-publishing push-only test identity with three inert Linux siblings and
   one macOS leaf. Pin repository, workflow ID/path, revision, event, caller,
   jobs and all conditional, reusable and environment dependents. Use a trusted
   default-branch observer with only the built-in token, Actions write and
   minimum metadata/check/PR reads. No checkout, PR code, artifacts, caches,
   secrets, OIDC or untrusted shell interpolation. If graph or cancellation
   intent cannot be established within these permissions, stop.
2. Wait for genuine non-acquisition. No manufactured load or substitute manual
   cancellation. No qualifying event means inconclusive. Serialize per run,
   durably reserve repository/run/attempt and repeat the operator checks
   immediately before one single-job submission. Capture the response,
   completion delivery, IDs, dependent executions and retained conclusions.
   Stop for review after the first transition.
3. Before reconsidering automation, separately demonstrate inert dependents,
   two affected siblings rediscovered serially from history after each change,
   duplicate delivery, stale head/run, cancellation races, manual budget use,
   success, later failure and exhaustion at 4. Never fan out from one snapshot.
   If delivery fails, test at most six reads 30 seconds apart within three
   minutes for that run only, under the same guards. No blind resubmission.

[Job reruns include dependents](https://docs.github.com/en/rest/actions/workflow-runs#re-run-a-job-from-a-workflow-run);
[`requested` is absent on reruns](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run).
Neither proves cancelled-job acceptance, token-triggered completion delivery,
safe sibling retention, durable deduplication or exclusion of concurrent
manual actions. Any unresolved path stays disabled. Preserve the evidence
and escalate rather than widening permissions or weakening checks.
