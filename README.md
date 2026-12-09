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

canon is published privately to **GitHub Packages** as `@clockwork-kitten/canon`, scoped to the
clockwork-kitten org. It runs its TypeScript directly under Bun, so there is no build step — the
`canon` binary works straight from the installed source.

Consumers add a committed `.npmrc` that maps the scope to the GitHub Packages registry:

```ini
# .npmrc
@clockwork-kitten:registry=https://npm.pkg.github.com
```

Then install (pin to a version):

```sh
bun add -D @clockwork-kitten/canon        # latest
bun add -D @clockwork-kitten/canon@0.1.0  # pinned
```

**Auth.** GitHub Packages requires a token even for reads:

- **CI:** the consuming workflow reads with the auto-scoped `GITHUB_TOKEN` — add
  `permissions: { packages: read }` to the job, and grant the canon package access to the
  consuming repo (or make the package org-internal so all org repos can read it).
- **Local dev:** add a personal token with the `read:packages` scope to your `~/.npmrc` once:

  ```ini
  # ~/.npmrc
  //npm.pkg.github.com/:_authToken=<YOUR_READ_PACKAGES_TOKEN>
  ```

`conform` consumes canon this way (one tool among the studio's global check); any pure-documentation
repo can depend on it directly. Releases are cut deliberately by the `release` workflow, which tags,
publishes a GitHub Release, and publishes the package to GitHub Packages (see [ROADMAP.md](ROADMAP.md)).

> Moving to public npm later is a ~2-line change: drop `publishConfig.registry` from
> `package.json`, swap the publish token in `release.yml`, and delete the registry line from
> consumers' `.npmrc`. No package rename — the `@clockwork-kitten/canon` name is unchanged.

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

## Configuration

canon ships the studio markdownlint baseline as its default. A repo overrides it with a
`canon.config.ts` (or `.jsonc`) at its root, deep-merged over the baseline:

```ts
import { defineConfig } from "@clockwork-kitten/canon";

export default defineConfig({
  markdownlint: { MD013: { line_length: 120 } }, // deep-merged over the baseline
  references: { ignore: ["ops/docs/"] }, // backtick paths that live in another repo
  llms: {
    project: "My Docs",
    summary: "One-line description rendered as the llms.txt blockquote.",
    sections: [{ prefix: "", title: "Documentation" }],
  },
});
```

Set `extends: false` to opt out of the baseline and use only the rules you declare.

## Crux engine contract

Canon consumes the published `@clockwork-kitten/crux@0.1.0-alpha.2` package at the exact version
recorded in `package.json` and `bun.lock`. The package supplies the policy records, Canon vector
catalog, migration dispositions, JSON Schemas, and generated types; Canon does not copy or redefine
those records.

The public `getManifest()` exposes Canon's engine manifest, and `checkDocumentation()` accepts an
explicit parsed `lock` and resolved `effectivePolicy`. It does not discover Conform or silently
resolve repository policy. Standalone and integrated callers use the same check API and therefore
produce the same Canon findings, dispositions, and classification for the same lock, policy,
environment, scope, and run metadata. Lock validation rejects a different Crux version or integrity,
a second Crux package, a Canon manifest mismatch, and an effective-policy hash mismatch.

The `canon check` command accepts a lock and a JSONC file containing the resolved effective-policy
object:

```sh
node node_modules/@clockwork-kitten/canon/src/cli/main.ts check \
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

Crux 0.1.0-alpha.2 locks support verdicts from Node.js 24 or 26 only. Canon's `canon` executable
uses Bun, so a lock-driven CI check must invoke the TypeScript entry point with Node as shown above;
a Bun verdict is reported as `unsupported` and fails rather than claiming a supported environment.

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
bun run check       # canon check, dogfooded on this repo
bun run check:llms  # verify llms.txt is up to date
```

See [ROADMAP.md](ROADMAP.md) for what ships next (schema-aware entry operations and cross-repo
intake). The frozen Canon 0.1.0 behavior and consumer inventory used to evaluate the future T0
engine migration are documented in
[docs/migration-characterization.md](docs/migration-characterization.md).
