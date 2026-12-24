# canon

Standalone **documentation-repo conformance** tool for the clockwork-kitten studio: markdown lint,
reference integrity, and `llms.txt` generation over one pinned mdast/GFM parser and one config —
with explicit Crux engine contracts and Canon-owned documentation dispositions.

`canon` runs on any documentation repo by itself, and is invoked by
[`conform`](https://github.com/clockwork-kitten/standards) as one tool in the studio's global check
(alongside `bedrock` and the code toolchain).

> Extracted from `clockwork-kitten/standards` (the `@clockwork-kitten/conform` engine). Its
> documentation surface — the pinned parser, the markdownlint/reference/`llms.txt` operations, and
> the config machinery — was lifted out and adapted to stand alone.

## Why one parser, one config

canon's core value is that every doc operation shares the **single** pinned mdast/GFM parser and the
**single** resolved config object in-process. The linter and the structural operations agree on
document structure and settings, so a precondition can't drift from its postcondition. Keeping that
guarantee intact is the whole point of the tool.

## Install

The approved publication target is public npm as `@clockwork-kitten/canon`. The package ships
compiled ESM, TypeScript declarations and a Node CLI. Use **Node.js 24 or 26 on Linux or macOS**.
Windows and the Bun runtime are unsupported. Both npm (`package-lock.json`) and Bun (`bun.lock`)
can install Canon. Commit one lockfile and restore it with `npm ci` or `bun install --frozen-lockfile`.
Run `node_modules/.bin/canon` with Node on `PATH`, not `bun --bun` or a source `.ts` entry.
No TypeScript loader, compiler or Bun runtime is needed by adopters.

After the `0.2.0-alpha.1` prerelease is published under npm's `next` tag and verified,
pin the exact version rather than the moving tag:

```sh
npm install --save-dev --save-exact @clockwork-kitten/canon@0.2.0-alpha.1
# Or, in a Bun-managed repo:
bun add --dev --exact @clockwork-kitten/canon@0.2.0-alpha.1
```

The release workflow targets npm's trusted publishing with provenance. Before the first public
release, administrators must confirm the scoped package is available, protect the GitHub `npm`
environment with required reviewers and configure npm's trusted publisher for
`clockwork-kitten/canon`, `release.yml` and that environment. These external gates and the
public artifact cannot be verified by a local build.

`conform` consumes Canon as a pinned package dependency; any pure-documentation repo can use the
same public package. Releases are cut deliberately by the `release` workflow (see
[ROADMAP.md](ROADMAP.md)).

## Usage

```sh
canon check                 # markdown lint + reference integrity over **/*.md
canon check --no-references # markdown lint only
canon fix                   # autofix fixable markdown rules, then regenerate llms.txt
canon fix --no-llms         # autofix only
canon llms                  # write llms.txt from the configured sections
canon llms --check          # fail if llms.txt is out of date (CI gate)
```

`check` is the failing gate CI runs; `fix` is authoring-time only (it never fails on unfixable
residue) so it can't fight the human-merge gate.

## Decision log (event-sourced docs)

canon can also treat a folder of records as an **append-only event log** whose docs are a
deterministic projection — the log is the source of truth, and every `.md` under `decisions/`
plus `graph.json` is generated from it. Capture is conflict-free; a single serialized "drain"
assigns IDs, so concurrent authors never race for a number:

```sh
canon add-decision "Adopt Bun" --actor jc --body "Use Bun everywhere."   # stage intake/ (no ID yet)
canon add-decision "Drop npm" --supersedes DEC-0001                      # supersede an earlier one
canon drain                 # single writer: assign DEC-000N, commit to log/
canon build                 # project log/ -> decisions/*.md + graph.json
canon build --check         # fail if generated docs were hand-edited or are stale (CI gate)
```

The flow is: `add-decision` writes a conflict-free file to `intake/` with **no** ID; the
`canon-drain` Action (a single-concurrency writer, the "elected leader") runs on merge to `main`,
assigns each a monotonic `DEC-000N` display ID plus an opaque content-addressed canonical ID, and
appends it to `log/`. `canon build` folds the log into docs. Because assignment happens once, in
one writer, IDs are stable and re-running either step is idempotent.

### Wiring the drain (deployment)

The `.github/workflows/drain.yml` Action is inert until an `intake/` folder exists, and
pushing its results to a **protected `main`** needs a trusted identity on the branch's
bypass list. Two supported setups:

- **GitHub App (packaged, multi-repo).** Install a GitHub App with `contents: write` on
  each adopting repo, then set the repo/org variable `CANON_DRAIN_APP_ID` and the secret
  `CANON_DRAIN_APP_PRIVATE_KEY`. The Action mints a short-lived installation token and
  pushes as the app. Add that app to the branch-protection (or ruleset) **bypass** list so
  its push lands without opening a PR. This is one install vector that works identically
  across every repo on the log.
- **Built-in `GITHUB_TOKEN` (single-repo fallback).** Leave `CANON_DRAIN_APP_ID` unset and
  the Action pushes as `github-actions[bot]` using the workflow token. Add
  `github-actions[bot]` to the branch's bypass list (or a ruleset bypass) for the push to
  land.

The Action serializes on a single-concurrency group (the elected leader), skips its own
drain commit to avoid a re-trigger loop, and rebases-and-retries if an unrelated merge
reaches `main` between checkout and push. Everything else — ID assignment and projection —
is the same pure, tested code `canon drain` / `canon build` run locally.

## Configuration

canon ships the studio markdownlint baseline as its default. A repo overrides it with a
`canon.config.jsonc` at its root, deep-merged over the baseline:

```jsonc
{
  "markdownlint": { "MD013": { "line_length": 120 } },
  "references": { "ignore": ["ops/docs/"] },
  "llms": {
    "project": "My Docs",
    "summary": "One-line description rendered as the llms.txt blockquote.",
    "sections": [{ "prefix": "", "title": "Documentation" }]
  }
}
```

Set `extends: false` to opt out of the baseline and use only the rules you declare.
Executable TypeScript configuration is unsupported; static checks never load repository code.

## Crux engine contract

Canon consumes the published `@clockwork-kitten/crux@0.1.0-alpha.3` package at the exact version
recorded in `package.json` and `bun.lock`. The package supplies the policy records, Canon vector
catalog, migration dispositions, JSON Schemas, and generated types; Canon does not copy or redefine
those records.

The public `getManifest()` exposes Canon's engine manifest, and `checkDocumentation()` accepts an
explicit parsed `lock` and resolved `effectivePolicy`. It does not discover Conform or silently
resolve repository policy. Standalone and integrated callers use the same check API and therefore
produce the same Canon findings, dispositions, and classification for the same lock, policy,
environment, scope, and run metadata. Lock validation rejects a different Crux version or integrity,
a second Crux package, a Canon manifest mismatch, and an effective-policy hash mismatch.

The installed Node CLI and public imports target the compiled package:

```sh
canon check \
  --lock .conform/lock.json --policy .conform/effective-policy.jsonc \
  --profile static --json
```

`--json` emits the canonical `EngineResult`. For an unlocked local run, use
`canon check --profile local --json`; the result is explicitly `unlocked`. A CI profile such as
`static` or `full` without a lock returns a failing classification and exit code. The policy file
contains the explicit `effectivePolicyHash`, Crux `policy`, selected `profile`, and any repository
policy, exception ledger, or baseline objects used by that resolution.
Canonical CLI output requires a Git `HEAD` or a valid `GITHUB_SHA` for its
repository revision.

The effective-policy hash excludes the derived baseline, which records that hash itself.
For locked runs, the supplied effective-policy hash must match the lock; the lock
authority is responsible for resolving the input objects, and Canon independently
recomputes the hash from the resolved policy, profile, exception ledger, and
repository policy before comparing it with both the supplied hash and lock.
This rejects changed policy contents even when the caller leaves the original
hash strings unchanged.
API callers supplying exception records should set `policySourcePath` to their
repository-relative source so invalid or removed rule references can be reported
as integrity findings; the CLI uses the `--policy` file as that source.

Locked Canon checks bind the resolved markdownlint and reference settings to the
`repository-config` input record. Pass the same `repositoryConfig: { inputId, content }` through
the public API; `--no-references`, extra `--reference-ignore` values, unrecorded configs, or
config-derived options that differ from that record produce an integrity failure. Conform remains
the authority that verifies lock input provenance, package registry/SRI, and the installed
dependency graph. The standalone CLI requires the compiled package entry, re-packs its executing
package contents with `npm pack --ignore-scripts`, and compares that SRI with both lock records;
it fails closed if npm or matching package-manager evidence is unavailable. Canon also checks its
runtime package name/version/manifest and recomputes the supplied effective-policy hash.

Regenerate older locks with the exact Crux version and registry integrity recorded in `bun.lock`;
Canon does not accept previous prereleases. Crux locks support verdicts from Node.js 24 or 26 only.
Bun verdicts are reported as `unsupported` and fail rather than claiming a supported environment.

Canon only selects Markdown documentation files for the engine API. It does not scan TypeScript or
other source files, so source-language comments cannot become Canon findings. Code fences remain
part of their containing Markdown document and are not handed to a source-code engine. In canonical
mode, legacy markdownlint suppression directives are integrity failures, not aliases; fenced examples
are not directives. The published
Crux Canon records are still `proposed`; the manifest therefore claims no implemented rule IDs.
Proposed findings are `not-enforced`, while an applicable rule absent from the Canon manifest is
reported as `unimplemented` and fails the canonical CI result.

## Development

```sh
bun install
bun run test        # vitest with an 80% coverage gate
bun run typecheck   # tsc --noEmit
bun run test:package # isolated npm and Bun installs; Node ESM, declarations and CLI
bun run check       # canon check, dogfooded on this repo
bun run check:llms  # verify llms.txt is up to date
```

The packed check runs on both supported operating systems and Node majors. It installs
the tarball with lifecycle scripts disabled, checks types in strict NodeNext mode and runs
the installed CLI and API. Local tarballs lack a public registry record, so only the local
locked parity and tamper checks use fixture registry entries after the frozen install.
After publication, the release workflow repeats the matrix against the exact public version
with unmodified locks, compares the tarball SRI, requires SLSA provenance and runs
`npm audit signatures`. To repeat that check from the release commit after a successful
publish, use the target from the publish step and the SRI from the original `npm pack
--json`, never values inferred from the registry:

```sh
CANON_PUBLISHED_TARGET='https://registry.npmjs.org/@clockwork-kitten/canon@<exact-version>' \
CANON_EXPECTED_INTEGRITY='<candidate SRI>' bun run test:package --public
```

Public metadata, download, offline pack, provenance and lock-only resolution share 180 seconds
including client time, at most 31 starts spaced at least six seconds apart. The public
proof requires `curl` for a single download with no redirects or retries. It checks
the original SRI before inspecting the archive with offline `npm pack`. Only an explicit
missing exact version retries the current read, including npm view's version-specific
E404 after a successful metadata fetch. HTTP 404, ambiguous errors, failed verification
and exhaustion block the proof. Keep the redacted attempt trace and escalate to
maintainers; revert the consumer and workflow wiring together on false recovery or
timing regressions. Never republish, rerun release jobs or bypass a check to recover.

Direct CI and `verify-public` share one macOS runner per attempt. Node 24 and 26 run
in order with separate checkouts and caches; Linux runs both in parallel. A failed
24 proof does not suppress 26 when setup is safe. Require both named outcomes to
succeed. Missing, skipped or cancelled evidence is not a pass. `verify-public` is
the final release check: failure blocks a green release run, not the earlier publication.
At the next authorized release, compare the two proof results, runner count, queue
and total time against the prior matrix. Escalate missing checks or unsafe timing
and revert the shared job to the matrix rather than weakening the gate.

See [ROADMAP.md](ROADMAP.md) for what ships next (schema-aware entry operations and cross-repo
intake). The frozen Canon 0.1.0 behavior and consumer inventory used to evaluate the future T0
engine migration are documented in
[docs/migration-characterization.md](docs/migration-characterization.md).

### CI supersession

Automatic cancellation is **withheld**. GitHub can replace a pending run in a
shared concurrency group even with `cancel-in-progress: false`. A delayed event
can arrive after the current head. Neither direct CI nor the reusable release
proof shares a slot, so retries cannot evict pending or running work. Stale
jobs may still consume runners.

From a trusted checkout with read-only `gh` access, run
`bun scripts/ci-supersession.ts refs/heads/main` or pass an open PR number
instead. The report compares the live head with the highest matching Canon
CI run number, not arrival time. `stale` lists older active first attempts
on different SHAs, **not** permission to cancel. Dispatch, release approval,
publication and `verify-public` belong to the caller, never direct CI.

An ambiguous newest run, retry or head mismatch yields no candidates. An API
error or incomplete inventory stops inspection.
Leave checks running and escalate to a maintainer: separate reads cannot
guarantee the head and attempt will still match at cancellation time. Do not
rerun a release to test this. If scope or gates differ, retain the run links
and revert this diagnostic change; no settings or release rollback is needed.

### Hosted runner recovery

Retries remain manual. A cancelled job or capacity notice alone does not
establish runner non-acquisition. Follow the [operator checks and no-go
decision](docs/hosted-runner-recovery.md) before considering a single-job
retry. Never replay a release or treat missing proof as success.
