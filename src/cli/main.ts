#!/usr/bin/env node
import "../runtime.ts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import type { EngineResult, PolicyLock } from "@clockwork-kitten/crux/types";
import {
  parse as parseJsonc,
  type ParseError,
} from "jsonc-parser";

import {
  ConfigError,
  resolveConfig,
  type ResolvedConfig,
} from "../config/resolve.ts";
import {
  CANON_EXISTING_BEHAVIOR,
  checkDocumentation,
  getManifest,
  getWorkspaceEngineIdentity,
  hashEffectivePolicy,
  selectDocumentationFiles,
  type CanonEffectivePolicy,
} from "../engine/contracts.ts";
import { fixContents, formatIssues, lintFiles } from "../lint/markdown.ts";
import { checkReferences, formatReferenceIssues } from "../lint/references.ts";
import { drain } from "../log/drain.ts";
import { createIntake } from "../log/events.ts";
import { project } from "../log/project.ts";
import { type RenderedFile, renderProjection } from "../log/render.ts";
import {
  readIntake,
  readLog,
  removeIntake,
  writeEvent,
  writeIntake,
} from "../log/store.ts";
import { generateLlms } from "../ops/llms.ts";

/** Directory names never descended into when expanding globs. */
export const IGNORE_DIRS = new Set([".git", ".canon", "node_modules"]);

/** Default glob when the user passes no positional patterns. */
export const DEFAULT_GLOBS = ["**/*.md"] as const;

const USAGE =
  "usage: canon check [globs...] [--config <path>] [--no-references] [--reference-ignore <substr>] [--lock <path> --policy <path>] [--profile <id>] [--json]";
const CANON_PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CANON_RUNTIME_ENTRY = fileURLToPath(import.meta.url);
const CANON_PACKAGE_NAME = "@clockwork-kitten/canon";
const CANON_REGISTRY_URL = "https://registry.npmjs.org/";
const SHA512_SRI_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** Parsed arguments for `canon check`. */
export type CheckArgs = {
  configPath: string | undefined;
  globs: string[];
  /** Extra ignore substrings for the reference checker, added to config. */
  referenceIgnore: string[];
  /** Whether to run the internal cross-reference checker (default true). */
  references: boolean;
  lockPath: string | undefined;
  policyPath: string | undefined;
  profile: string | undefined;
  json: boolean;
};

/** Expand globs relative to `cwd`, dropping ignored directories. Sorted, unique. */
export function expandGlobs(globs: string[], cwd: string): string[] {
  const found = new Set<string>();
  for (const pattern of globs) {
    const matches = globSync(pattern, { cwd });
    for (const relative of matches) {
      const normalized = relative.replaceAll("\\", "/");
      const segments = normalized.split("/");
      if (segments.every((segment) => !IGNORE_DIRS.has(segment))) {
        found.add(normalized);
      }
    }
  }
  return [...found].toSorted();
}

/**
 * Parse the arguments to `canon check`. Positional args are globs (defaulting
 * to `**\/*.md`); `--config`/`-c` selects a config file; `--no-references`
 * disables the reference checker; `--reference-ignore` (repeatable) adds ignore
 * substrings. `--lock`, `--policy`, and `--profile` opt into canonical-result
 * mode; `--json` writes that result to stdout. Throws on unknown flags or a
 * missing option value.
 */
export function parseCheckArgs(argv: string[]): CheckArgs {
  const globs: string[] = [];
  let configPath: string | undefined;
  let lockPath: string | undefined;
  let policyPath: string | undefined;
  let profile: string | undefined;
  let isJson = false;
  let isReferences = true;
  const referenceIgnore: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--config" || arg === "-c") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a path`);
      }
      configPath = next;
      index += 1;
    } else if (arg === "--lock" || arg === "--policy" || arg === "--profile") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a value`);
      }
      if (arg === "--lock") {
        lockPath = next;
      } else if (arg === "--policy") {
        policyPath = next;
      } else {
        profile = next;
      }
      index += 1;
    } else if (arg.startsWith("--lock=")) {
      lockPath = arg.slice("--lock=".length);
    } else if (arg.startsWith("--policy=")) {
      policyPath = arg.slice("--policy=".length);
    } else if (arg.startsWith("--profile=")) {
      profile = arg.slice("--profile=".length);
    } else if (arg === "--json") {
      isJson = true;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else if (arg === "--no-references") {
      isReferences = false;
    } else if (arg === "--reference-ignore") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a substring`);
      }
      referenceIgnore.push(next);
      index += 1;
    } else if (arg.startsWith("--reference-ignore=")) {
      referenceIgnore.push(arg.slice("--reference-ignore=".length));
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      globs.push(arg);
    }
  }
  return {
    configPath,
    globs: globs.length > 0 ? globs : [...DEFAULT_GLOBS],
    referenceIgnore,
    references: isReferences,
    lockPath,
    policyPath,
    profile,
    json: isJson,
  };
}

/** Run `canon check`; returns a process exit code. */
export async function runCheck(argv: string[], cwd: string): Promise<number> {
  let args: CheckArgs;
  try {
    args = parseCheckArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }

  const canonicalMode =
    args.json ||
    args.lockPath !== undefined ||
    args.policyPath !== undefined ||
    args.profile !== undefined;
  let resolved;
  try {
    resolved = await resolveConfig({
      configPath: args.configPath,
      cwd,
      stable: canonicalMode,
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }

  const files = selectDocumentationFiles(expandGlobs(args.globs, cwd));
  if (canonicalMode) {
    try {
      return await runCanonicalCheck(args, files, resolved, cwd);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }

  // markdownlint reads files relative to process.cwd(); pass absolute paths so
  // a caller-supplied cwd is honored, then relativize findings for display.
  const absolute = files.map((file) => join(cwd, file));
  const found = await lintFiles(absolute, resolved.markdownlint);
  const issues = found.map((issue) => ({
    ...issue,
    file: relative(cwd, issue.file),
  }));

  console.error(`canon check · markdown lint · ${resolved.source}`);
  let exitCode = 0;
  if (issues.length > 0) {
    console.error(formatIssues(issues));
    console.error(`\n${issues.length} issue(s) across ${files.length} file(s)`);
    exitCode = 1;
  } else {
    console.error(`${files.length} file(s) conformant`);
  }

  if (args.references) {
    const ignore = [...resolved.references.ignore, ...args.referenceIgnore];
    const refIssues = checkReferences(absolute, { ignore, repoRoot: cwd }).map(
      (issue) => ({
        ...issue,
        file: relative(cwd, issue.file),
      }),
    );
    console.error(`canon check · references · ${resolved.source}`);
    if (refIssues.length > 0) {
      console.error(formatReferenceIssues(refIssues));
      console.error(
        `\n${refIssues.length} broken reference(s) across ${files.length} file(s)`,
      );
      exitCode = 1;
    } else {
      console.error(`${files.length} file(s) with resolvable references`);
    }
  }

  return exitCode;
}

async function runCanonicalCheck(
  args: CheckArgs,
  files: string[],
  config: ResolvedConfig,
  cwd: string,
): Promise<number> {
  if (args.lockPath && !args.policyPath) {
    throw new Error("--lock requires --policy with the resolved effective policy");
  }
  const lock = args.lockPath
    ? readPolicyLock(resolveCliPath(args.lockPath, cwd))
    : undefined;

  const effectivePolicy = args.policyPath
    ? readEffectivePolicy(resolveCliPath(args.policyPath, cwd))
    : createDefaultEffectivePolicy(args.profile);
  if (
    args.profile !== undefined &&
    args.profile !== effectivePolicy.profile.profileId
  ) {
    throw new Error(
      `--profile ${args.profile} does not match the effective policy profile ${effectivePolicy.profile.profileId}`,
    );
  }

  const engine = lock
    ? lockEngineIdentity(lock, cwd)
    : getWorkspaceEngineIdentity(CANON_PACKAGE_ROOT);
  const result = await checkDocumentation({
    command: "check",
    effectivePolicy,
    engine,
    environment: {
      nodeMajor: Number.parseInt(process.versions.node.split(".", 1)[0] ?? "0"),
      operatingSystem:
        process.platform === "win32" ? "windows" : process.platform,
      packageManagerLock: existsSync(join(cwd, "bun.lock"))
        ? "bun.lock"
        : existsSync(join(cwd, "package-lock.json"))
          ? "package-lock.json"
          : "none",
      verdictRuntime: process.versions.bun ? "bun" : "node",
    },
    files,
    lock,
    markdownlint: config.markdownlint,
    profile: effectivePolicy.profile.profileId,
    ...(args.policyPath
      ? { policySourcePath: relative(cwd, resolveCliPath(args.policyPath, cwd)) }
      : {}),
    referenceIgnore: [
      ...config.references.ignore,
      ...args.referenceIgnore,
    ],
    references: args.references,
    ...(config.config && config.configPath
      ? {
          repositoryConfig: {
            content: config.config,
            inputId: relative(cwd, config.configPath).replaceAll("\\", "/"),
          },
        }
      : {}),
    repository: {
      revision: repositoryRevision(cwd),
    },
    repositoryRoot: cwd,
    runId: process.env.GITHUB_RUN_ID ?? "local",
    scope: { kind: "paths", paths: files },
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    renderCanonicalResult(result);
  }
  if (result.classification === "fail") {
    return 1;
  }
  return result.classification === "pass-review-required" ? 3 : 0;
}

function repositoryRevision(cwd: string): string {
  let revision = process.env.GITHUB_SHA;
  if (!revision) {
    try {
      revision = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch (error) {
      throw new Error("Cannot determine repository revision for canonical result", {
        cause: error,
      });
    }
  }
  if (!/^[a-f0-9]{40,64}$/.test(revision)) {
    throw new Error("Repository revision must be a lowercase Git object ID");
  }
  return revision;
}

function createDefaultEffectivePolicy(
  profileId: string | undefined,
): CanonEffectivePolicy {
  const requestedProfile = profileId ?? "local";
  const defaultProfile = CANON_EXISTING_BEHAVIOR.profiles.find(
    (profile) => profile.profileId === "static",
  );
  if (!defaultProfile) {
    throw new Error("The published Crux policy has no static profile");
  }
  const profile = requestedProfile === "local"
    ? { ...defaultProfile, ci: false, profileId: "local" }
    : CANON_EXISTING_BEHAVIOR.profiles.find(
        (candidate) => candidate.profileId === requestedProfile,
      );
  if (!profile) {
    throw new Error(`Unknown Crux profile: ${requestedProfile}`);
  }
  const partial = { policy: CANON_EXISTING_BEHAVIOR, profile };
  return {
    ...partial,
    effectivePolicyHash: hashEffectivePolicy(partial),
  };
}

function readEffectivePolicy(path: string): CanonEffectivePolicy {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(readFileSync(path, "utf8"), errors, {
    allowTrailingComma: true,
  });
  if (errors.length > 0 || !isEffectivePolicy(parsed)) {
    throw new Error(`Invalid effective policy JSONC: ${path}`);
  }
  return parsed;
}

function readPolicyLock(path: string): PolicyLock {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isPolicyLock(parsed)) {
    throw new Error(`Invalid Crux policy lock JSON: ${path}`);
  }
  return parsed;
}

function lockEngineIdentity(
  lock: PolicyLock,
  cwd: string,
): EngineResult["engine"] {
  const manifest = getManifest();
  return {
    integrity: installedCanonIntegrity(cwd, lock, manifest.package.version),
    manifestHash: manifest.manifestHash,
    name: "canon",
    package: CANON_PACKAGE_NAME,
    version: manifest.package.version,
  };
}

function installedCanonIntegrity(
  cwd: string,
  lock: PolicyLock,
  version: string,
): string {
  if (lock.components.canon.package.registryUrl !== CANON_REGISTRY_URL) {
    throw new Error(
      `Canon lock registry must be ${CANON_REGISTRY_URL}`,
    );
  }
  if (
    resolve(CANON_RUNTIME_ENTRY) !==
    resolve(CANON_PACKAGE_ROOT, "dist/cli/main.js")
  ) {
    throw new Error(
      "Locked standalone checks require Canon's compiled package entry point",
    );
  }

  const lockPath = join(cwd, lock.environment.packageManagerLock);
  if (!existsSync(lockPath)) {
    throw new Error(`Cannot find package-manager lockfile: ${lockPath}`);
  }
  const parseErrors: ParseError[] = [];
  const parsed: unknown = parseJsonc(
    readFileSync(lockPath, "utf8"),
    parseErrors,
    { allowTrailingComma: true },
  );
  if (parseErrors.length > 0 || !isRecord(parsed) || !isRecord(parsed.packages)) {
    throw new Error(`Invalid package-manager lockfile: ${lockPath}`);
  }

  let declaredIntegrity: string | undefined;
  if (lock.environment.packageManagerLock === "bun.lock") {
    const packageEntry = parsed.packages[CANON_PACKAGE_NAME];
    const packageId = `${CANON_PACKAGE_NAME}@${version}`;
    if (
      !Array.isArray(packageEntry) ||
      typeof packageEntry[0] !== "string" ||
      (packageEntry[0] !== packageId &&
        !packageEntry[0].startsWith(`${packageId}(`)) ||
      typeof packageEntry[3] !== "string" ||
      !SHA512_SRI_PATTERN.test(packageEntry[3])
    ) {
      throw new Error(
        `Canon ${version} package integrity is missing from bun.lock`,
      );
    }
    declaredIntegrity = packageEntry[3];
  } else {
    const packageEntries = Object.entries(parsed.packages).filter(
      ([path]) =>
        path === `node_modules/${CANON_PACKAGE_NAME}` ||
        path.endsWith(`/node_modules/${CANON_PACKAGE_NAME}`),
    );
    if (packageEntries.length !== 1) {
      throw new Error("Canon must resolve to one package-lock entry");
    }
    const entry = packageEntries[0]?.[1];
    if (
      !isRecord(entry) ||
      entry.version !== version ||
      typeof entry.integrity !== "string" ||
      !SHA512_SRI_PATTERN.test(entry.integrity) ||
      typeof entry.resolved !== "string" ||
      new URL(entry.resolved).origin !==
        new URL(CANON_REGISTRY_URL).origin
    ) {
      throw new Error("Canon package-lock entry does not match the public npm package");
    }
    declaredIntegrity = entry.integrity;
  }

  const runtimeIntegrity = packedRuntimeIntegrity(version);
  if (runtimeIntegrity !== declaredIntegrity) {
    throw new Error(
      "Executing Canon package contents do not match package-manager lock integrity",
    );
  }
  if (runtimeIntegrity !== lock.components.canon.package.integrity) {
    throw new Error("Executing Canon package integrity does not match the Crux lock");
  }
  return runtimeIntegrity;
}

function packedRuntimeIntegrity(version: string): string {
  const packageJsonPath = join(CANON_PACKAGE_ROOT, "package.json");
  const packageJson: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  if (
    !isRecord(packageJson) ||
    packageJson.name !== CANON_PACKAGE_NAME ||
    packageJson.version !== version ||
    !isRecord(packageJson.publishConfig) ||
    packageJson.publishConfig.registry !== CANON_REGISTRY_URL
  ) {
    throw new Error("Executing Canon package metadata does not match its public identity");
  }

  const destination = mkdtempSync(join(tmpdir(), "canon-runtime-integrity-"));
  try {
    let output: string;
    try {
      output = execFileSync(
        "npm",
        [
          "pack",
          "--ignore-scripts",
          "--json",
          "--pack-destination",
          destination,
        ],
        {
          cwd: CANON_PACKAGE_ROOT,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      throw new Error("Cannot verify Canon package contents with npm pack", {
        cause: error,
      });
    }
    const packed: unknown = JSON.parse(output);
    if (
      !Array.isArray(packed) ||
      packed.length !== 1 ||
      !isRecord(packed[0]) ||
      typeof packed[0].integrity !== "string" ||
      !SHA512_SRI_PATTERN.test(packed[0].integrity)
    ) {
      throw new Error("npm pack did not return one valid Canon package SRI");
    }
    return packed[0].integrity;
  } finally {
    rmSync(destination, { force: true, recursive: true });
  }
}

function isEffectivePolicy(value: unknown): value is CanonEffectivePolicy {
  if (!isRecord(value) || !isRecord(value.policy) || !isRecord(value.profile)) {
    return false;
  }
  const perFindingBytes = isRecord(value.profile.evidenceLimits)
    ? value.profile.evidenceLimits.perFindingBytes
    : undefined;
  return (
    typeof value.effectivePolicyHash === "string" &&
    /^[a-f0-9]{64}$/.test(value.effectivePolicyHash) &&
    Array.isArray(value.policy.rules) &&
    Array.isArray(value.policy.profiles) &&
    typeof value.profile.profileId === "string" &&
    typeof value.profile.ci === "boolean" &&
    typeof perFindingBytes === "number" &&
    Number.isSafeInteger(perFindingBytes) &&
    perFindingBytes > 0
  );
}

function isPolicyLock(value: unknown): value is PolicyLock {
  if (
    !isRecord(value) ||
    !isRecord(value.components) ||
    !isRecord(value.environment) ||
    !isRecord(value.schemaMajors) ||
    !isRecord(value.repository) ||
    !isRecord(value.policyPackage) ||
    !Array.isArray(value.components.tools)
  ) {
    return false;
  }
  const componentRecords = [
    value.components.crux,
    value.components.canon,
    value.components.crucible,
    value.components.conform,
    ...value.components.tools,
  ];
  return (
    typeof value.bundleId === "string" &&
    typeof value.effectivePolicyHash === "string" &&
    componentRecords.every(
      (component) =>
        isRecord(component) &&
        isRecord(component.package) &&
        typeof component.package.name === "string" &&
        typeof component.package.version === "string" &&
        typeof component.package.registryUrl === "string" &&
        typeof component.package.integrity === "string",
    ) &&
    typeof value.policyPackage.name === "string" &&
    typeof value.policyPackage.version === "string" &&
    typeof value.policyPackage.registryUrl === "string" &&
    typeof value.policyPackage.integrity === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveCliPath(path: string, cwd: string): string {
  return isAbsolute(path) ? path : join(cwd, path);
}

function renderCanonicalResult(result: EngineResult): void {
  console.error(
    `canon check · ${result.classification} · ${result.completionState} · ${result.profile}`,
  );
  for (const finding of result.findings) {
    const line =
      finding.location.line === undefined ? "" : `:${finding.location.line}`;
    console.error(
      `${finding.location.path}${line} ${finding.ruleId} ${finding.state} ${finding.evidence.summary}`,
    );
  }
}

const FIX_USAGE = "usage: canon fix [globs...] [--config <path>] [--no-llms]";

/** Parsed arguments for `canon fix`. */
export type FixArgs = {
  configPath: string | undefined;
  globs: string[];
  /** Whether to also regenerate the `llms.txt` index (default true). */
  llms: boolean;
};

/**
 * Parse the arguments to `canon fix`. Positional args are globs (defaulting to
 * `**\/*.md`); `--config`/`-c` selects a config file; `--no-llms` skips the
 * `llms.txt` regeneration that otherwise runs after the markdown autofix. Throws
 * on unknown flags or a missing option value.
 */
export function parseFixArgs(argv: string[]): FixArgs {
  const globs: string[] = [];
  let configPath: string | undefined;
  let isLlms = true;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--config" || arg === "-c") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a path`);
      }
      configPath = next;
      index += 1;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else if (arg === "--no-llms") {
      isLlms = false;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      globs.push(arg);
    }
  }
  return {
    configPath,
    globs: globs.length > 0 ? globs : [...DEFAULT_GLOBS],
    llms: isLlms,
  };
}

/**
 * Run `canon fix`; returns a process exit code. Autofixes fixable markdown
 * rules in place, then (unless `--no-llms`) regenerates `llms.txt` so the tree
 * self-heals in one command. Reports any unfixable residue but does not fail on
 * it — `fix` is authoring-time and `check` stays the failing gate, so CI never
 * runs `fix`. Returns 2 only on an argument or config error.
 */
export async function runFix(argv: string[], cwd: string): Promise<number> {
  let args: FixArgs;
  try {
    args = parseFixArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(FIX_USAGE);
    return 2;
  }

  let resolved;
  try {
    resolved = await resolveConfig({ configPath: args.configPath, cwd });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }

  const files = expandGlobs(args.globs, cwd);
  const contents: Record<string, string> = {};
  for (const file of files) {
    contents[file] = readFileSync(join(cwd, file), "utf8");
  }

  const fixes = await fixContents(contents, resolved.markdownlint);
  console.error(`canon fix · markdown · ${resolved.source}`);

  const changed = fixes.filter((fix) => fix.changed);
  for (const fix of changed) {
    writeFileSync(join(cwd, fix.file), fix.content);
  }
  if (changed.length > 0) {
    console.error(`fixed ${changed.length} file(s):`);
    for (const fix of changed) {
      console.error(`  ${fix.file}`);
    }
  } else {
    console.error(`${files.length} file(s) already conformant`);
  }

  const residue = fixes.flatMap((fix) => fix.residue);
  if (residue.length > 0) {
    console.error(
      `\n${residue.length} issue(s) fix cannot resolve — run \`canon check\` and fix by hand:`,
    );
    console.error(formatIssues(residue));
  }

  if (args.llms && resolved.llms) {
    const content = generateLlms(files, resolved.llms, (file) =>
      readFileSync(join(cwd, file), "utf8"),
    );
    const outPath = join(cwd, resolved.llms.output);
    const outLabel = relative(cwd, outPath);
    const current = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    if (current === content) {
      console.error(`canon fix · llms · ${outLabel} already up to date`);
    } else {
      writeFileSync(outPath, content);
      console.error(
        `canon fix · llms · wrote ${outLabel} (${content.length} bytes)`,
      );
    }
  }

  return 0;
}

const LLMS_USAGE = "usage: canon llms [globs...] [--config <path>] [--check]";

/** Parsed arguments for `canon llms`. */
export type LlmsArgs = {
  /** Verify the on-disk index matches, rather than writing it. */
  check: boolean;
  configPath: string | undefined;
  globs: string[];
};

/**
 * Parse the arguments to `canon llms`. Positional args are globs (defaulting
 * to `**\/*.md`); `--config`/`-c` selects a config file; `--check` verifies the
 * committed index instead of writing it. Throws on unknown flags or a missing
 * `--config` value.
 */
export function parseLlmsArgs(argv: string[]): LlmsArgs {
  const globs: string[] = [];
  let configPath: string | undefined;
  let isCheck = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--config" || arg === "-c") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a path`);
      }
      configPath = next;
      index += 1;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else if (arg === "--check") {
      isCheck = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      globs.push(arg);
    }
  }
  return {
    check: isCheck,
    configPath,
    globs: globs.length > 0 ? globs : [...DEFAULT_GLOBS],
  };
}

/** Run `canon llms`; returns a process exit code. */
export async function runLlms(argv: string[], cwd: string): Promise<number> {
  let args: LlmsArgs;
  try {
    args = parseLlmsArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(LLMS_USAGE);
    return 2;
  }

  let resolved;
  try {
    resolved = await resolveConfig({ configPath: args.configPath, cwd });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }

  if (!resolved.llms) {
    console.error(`canon llms · no \`llms\` config found · ${resolved.source}`);
    console.error(
      "Add an `llms` block to your canon config to generate a doc index.",
    );
    return 2;
  }

  const files = expandGlobs(args.globs, cwd);
  const content = generateLlms(files, resolved.llms, (file) =>
    readFileSync(join(cwd, file), "utf8"),
  );
  const outPath = join(cwd, resolved.llms.output);
  const outLabel = relative(cwd, outPath);

  if (args.check) {
    const current = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    if (current !== content) {
      console.error(
        `canon llms · ${outLabel} is out of date · run \`canon llms\` to regenerate`,
      );
      return 1;
    }
    console.error(`canon llms · ${outLabel} is up to date`);
    return 0;
  }

  writeFileSync(outPath, content);
  console.error(`canon llms · wrote ${outLabel} (${content.length} bytes)`);
  return 0;
}

const ADD_DECISION_USAGE =
  'usage: canon add-decision "<title>" [--body <text>] [--actor <handle>] [--supersedes <id>]';

/** Parsed arguments for `canon add-decision`. */
export type AddDecisionArgs = {
  actor: string;
  body: string;
  supersedes: string | undefined;
  title: string;
};

/**
 * Parse `canon add-decision`. The single positional is the title; `--body`/`-b`
 * gives the Markdown body, `--actor`/`-a` the author handle (defaulting to
 * `$CANON_ACTOR` or `unknown`), and `--supersedes`/`-s` a prior decision id.
 * Throws on unknown flags, a missing option value, or a missing/duplicate title.
 */
export function parseAddDecisionArgs(argv: string[]): AddDecisionArgs {
  let title: string | undefined;
  let body = "";
  let actor = process.env.CANON_ACTOR ?? "unknown";
  let supersedes: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--body" || arg === "-b") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a value`);
      }
      body = next;
      index += 1;
    } else if (arg === "--actor" || arg === "-a") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a value`);
      }
      actor = next;
      index += 1;
    } else if (arg === "--supersedes" || arg === "-s") {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${arg} requires a value`);
      }
      supersedes = next;
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else if (title === undefined) {
      title = arg;
    } else {
      throw new Error("only one title may be given (quote it)");
    }
  }
  if (title === undefined || title.trim() === "") {
    throw new Error("a decision title is required");
  }
  return { actor, body, supersedes, title };
}

/**
 * Run `canon add-decision`: capture a decision into the `intake/` staging area.
 * This deliberately assigns **no** ID — sequencing happens later in the single
 * drain — so concurrent captures never conflict. Returns a process exit code.
 */
export function runAddDecision(argv: string[], cwd: string): number {
  let args: AddDecisionArgs;
  try {
    args = parseAddDecisionArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(ADD_DECISION_USAGE);
    return 2;
  }
  const intake = createIntake({
    actor: args.actor,
    body: args.body,
    title: args.title,
    type: "decision",
    ...(args.supersedes ? { supersedes: args.supersedes } : {}),
  });
  const path = writeIntake(cwd, intake);
  console.error(`canon add-decision · staged ${path}`);
  console.error("An ID is assigned when `canon drain` runs on merge to main.");
  return 0;
}

/**
 * Run `canon drain`: the single-writer step. Fold every staged intake into the
 * log, assigning sequence and display IDs, then consume the staged files. Safe
 * to re-run — already-committed intakes are skipped, not duplicated. Returns a
 * process exit code.
 */
export function runDrain(_argv: string[], cwd: string): number {
  const existing = readLog(cwd);
  const staged = readIntake(cwd);
  const result = drain(
    existing,
    staged.map((entry) => entry.request),
  );

  for (const event of result.added) {
    writeEvent(cwd, event);
  }
  // Consume every processed staging file: newly committed ones and duplicates
  // whose content already lives in the log.
  for (const entry of staged) {
    removeIntake(cwd, entry.file);
  }

  console.error(`canon drain · ${result.added.length} committed, ${result.skipped.length} skipped`);
  for (const event of result.added) {
    console.error(`  + ${event.display} · ${event.title}`);
  }
  return 0;
}

const BUILD_USAGE = "usage: canon build [--check]";

/** Parsed arguments for `canon build`. */
export type BuildArgs = {
  /** Verify committed artifacts match the projection instead of writing them. */
  check: boolean;
};

/** Parse `canon build`. `--check` verifies the projection instead of writing it. */
export function parseBuildArgs(argv: string[]): BuildArgs {
  let check = false;
  for (const arg of argv) {
    if (arg === "--check") {
      check = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { check };
}

/**
 * Run `canon build`: project the log into decision docs and `graph.json`. With
 * `--check` it regenerates in memory and diffs against the committed files,
 * failing (exit 1) on any drift — the gate that keeps generated docs from being
 * hand-edited into a second source of truth. Otherwise it writes them. Returns a
 * process exit code.
 */
export function runBuild(argv: string[], cwd: string): number {
  let args: BuildArgs;
  try {
    args = parseBuildArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(BUILD_USAGE);
    return 2;
  }

  const files: RenderedFile[] = renderProjection(project(readLog(cwd)));

  if (args.check) {
    const drifted: string[] = [];
    for (const file of files) {
      const path = join(cwd, file.path);
      const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
      if (current !== file.content) {
        drifted.push(file.path);
      }
    }
    if (drifted.length > 0) {
      console.error(
        `canon build · ${drifted.length} generated file(s) out of date · run \`canon build\`:`,
      );
      for (const path of drifted) {
        console.error(`  ${path}`);
      }
      return 1;
    }
    console.error(`canon build · ${files.length} generated file(s) up to date`);
    return 0;
  }

  for (const file of files) {
    const path = join(cwd, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content);
  }
  console.error(`canon build · wrote ${files.length} file(s)`);
  return 0;
}

async function main(): Promise<number> {
  const [subcommand, ...rest] = process.argv.slice(2);
  if (subcommand === "check") {
    return runCheck(rest, process.cwd());
  }
  if (subcommand === "fix") {
    return runFix(rest, process.cwd());
  }
  if (subcommand === "llms") {
    return runLlms(rest, process.cwd());
  }
  if (subcommand === "add-decision") {
    return runAddDecision(rest, process.cwd());
  }
  if (subcommand === "drain") {
    return runDrain(rest, process.cwd());
  }
  if (subcommand === "build") {
    return runBuild(rest, process.cwd());
  }
  for (const usage of [
    USAGE,
    FIX_USAGE,
    LLMS_USAGE,
    ADD_DECISION_USAGE,
    BUILD_USAGE,
  ]) {
    console.error(usage);
  }
  return 2;
}

// Only run when executed directly (e.g. `bun src/cli/main.ts`), not when
// imported by tests. `import.meta.main` is a Bun/Node entrypoint signal.
if ((import.meta as { main?: boolean }).main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
