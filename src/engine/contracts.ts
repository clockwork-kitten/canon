import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join, matchesGlob, relative, resolve, sep } from "node:path";
import { visit } from "unist-util-visit";

import type {
  Baseline,
  EngineManifest,
  EngineResult,
  ExceptionLedger,
  ExecutionProfile,
  MigrationDispositionLedger,
  Policy,
  PolicyLock,
  RepositoryPolicy,
} from "@clockwork-kitten/crux/types";
import canonExistingBehavior from "@clockwork-kitten/crux/policy/existing-behavior" with {
  type: "json",
};
import canonLegacyDispositions from "@clockwork-kitten/crux/migration/legacy-disposition" with {
  type: "json",
};
import canonVectors from "@clockwork-kitten/crux/vectors/canon" with {
  type: "json",
};
import canonPackage from "../../package.json" with { type: "json" };

import type { CanonConfig, MarkdownlintConfig } from "../config/types.ts";
import type { CheckReferencesOptions } from "../lint/references.ts";

import { STUDIO_MARKDOWNLINT_BASELINE } from "../config/baseline.ts";
import {
  resolveMarkdownlintConfig,
  resolveReferencesConfig,
} from "../config/resolve.ts";
import { checkReferences } from "../lint/references.ts";
import { lintFiles } from "../lint/markdown.ts";
import { parseMarkdown } from "../lint/parse.ts";

/** Published Crux version Canon consumes. */
export const CRUX_PACKAGE_VERSION = "0.1.0-alpha.2";

/** The npm registry SRI for the exact published Crux package. */
export const CRUX_PACKAGE_INTEGRITY =
  "sha512-lOb+164amhZze/TKLZR5ARPud+RQr0NejfF57CehKnw1m6CuVbNzauJtb6bh7imunwYPTkSaFDQ8p6uCG+HBHQ==";

/** The package record used for unlocked local Canon results. */
export const CRUX_PACKAGE_RECORD = {
  integrity: CRUX_PACKAGE_INTEGRITY,
  name: "@clockwork-kitten/crux",
  registryUrl: "https://registry.npmjs.org/",
  version: CRUX_PACKAGE_VERSION,
} as const;

/** Crux's published policy is the default effective-policy input for local use. */
export const CANON_EXISTING_BEHAVIOR =
  canonExistingBehavior as unknown as Policy;

/** Canon's complete published Crux vector catalog. */
export type CanonVectorCatalog = {
  engine: "canon";
  schemaVersion: string;
  sourceRevision: string;
  vectors: {
    engine: "canon";
    expectedOutcome: "pass" | "fail";
    fixture: {
      content: string;
      description: string;
      fileClass: "documentation";
      path: string;
    };
    kind: "positive" | "negative" | "boundary";
    ruleIds: string[];
    sourceInventoryIds: string[];
    vectorId: string;
  }[];
};
export const CANON_VECTORS = canonVectors as unknown as CanonVectorCatalog;

/** Crux engine manifest with its runtime-computed content hash. */
export type CanonManifest = EngineManifest & { manifestHash: string };

/** The published one-way legacy disposition ledger. */
export const CANON_LEGACY_DISPOSITIONS =
  canonLegacyDispositions as MigrationDispositionLedger;

const RESULT_SCHEMA_VERSION = "1.0.0";
const FINGERPRINT_VERSION = 1;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const CANONICAL_RULE_ID = "crux/docs/markdown-format";
const REFERENCE_RULE_ID = "crux/docs/reference-integrity";
const CANON_ENGINE_NAME = "@clockwork-kitten/canon";
const CRUX_ENGINE_PACKAGE = "@clockwork-kitten/crux";
const CRUX_REGISTRY_URL = "https://registry.npmjs.org/";
const CANON_REGISTRY_URL = "https://registry.npmjs.org/";
const SRI_SHA512_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/;
const SUPPORTED_NODE_MAJORS = [24, 26] as const;
const SUPPORTED_OPERATING_SYSTEMS = ["linux", "darwin"] as const;
const SUPPORTED_PACKAGE_MANAGER_LOCKS = [
  "package-lock.json",
  "bun.lock",
] as const;
const APPLICABLE_RULE_LIFECYCLES = new Set(["warn", "error", "deprecated"]);
const DOCUMENTATION_FILE_PATTERN = /\.md$/i;
const LEGACY_SUPPRESSION_PATTERN =
  /<!--\s*markdownlint-(?:disable|enable|capture|restore|configure)\b/gi;
const SECRET_PATTERN =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|(?:token|secret|password)\s*[:=]\s*[^\s]+)/gi;
const REDACTED = `[REDACTED:${createHash("sha256").update("redacted").digest("hex")}]`;

/** A Canon-owned diagnostic before Crux policy disposition is applied. */
export type CanonDiagnostic = {
  evidenceIdentity: string;
  fixStatus: EngineResult["findings"][number]["fixStatus"];
  integrityFailure?: boolean;
  line?: number;
  column?: number;
  path: string;
  remediation: string;
  ruleId: string;
  structuralAnchor: string;
  summary: string;
};

/** The fully resolved Crux objects supplied explicitly to a Canon run. */
export type CanonEffectivePolicy = {
  baseline?: Baseline;
  effectivePolicyHash: string;
  exceptions?: ExceptionLedger;
  policy: Policy;
  profile: ExecutionProfile;
  repositoryPolicy?: RepositoryPolicy;
};

/** Metadata shared by standalone and integrated Canon invocations. */
export type CanonRunContext = {
  command: EngineResult["command"];
  effectivePolicy: CanonEffectivePolicy;
  engine: EngineResult["engine"];
  environment: EngineResult["environment"];
  lock?: PolicyLock;
  profile: string;
  /** Repository-relative source of the supplied policy and exception records. */
  policySourcePath?: string;
  repository: EngineResult["repository"];
  runId: string;
  scope: EngineResult["scope"];
};

/** Inputs for producing a canonical result from Canon-owned diagnostics. */
export type CanonResultOptions = CanonRunContext & {
  diagnostics: readonly CanonDiagnostic[];
};

/** Inputs for the standalone documentation-check API. */
export type EngineCheckOptions = CanonRunContext & {
  files: readonly string[];
  markdownlint: MarkdownlintConfig;
  references?: boolean;
  referenceIgnore?: CheckReferencesOptions["ignore"];
  repositoryConfig?: {
    content: CanonConfig;
    inputId: string;
  };
  repositoryRoot: string;
};

/**
 * Return the canonical Crux engine manifest for the current Canon release.
 * The manifest integrity remains null until this package is published.
 */
export function getManifest(): CanonManifest {
  const manifest: EngineManifest = {
    capabilities: [
      "canonical-results",
      "markdown-analysis",
      "policy-dispositions",
    ],
    commandClasses: ["static", "fix", "report", "policy-operation"],
    compatibleSchemaMajors: {
      policy: [1],
      profile: [1],
      result: [1],
      rule: [1],
      suppression: [1],
    },
    engine: "canon",
    fixerFileClasses: ["documentation"],
    implementedRuleIds: [],
    package: {
      integrity: null,
      name: CANON_ENGINE_NAME,
      version: canonPackage.version,
    },
    manifestHash: null,
    schemaVersion: "1.0.0",
    supportedResultMinors: { "1": [0] },
    vectorCoverageIds: CANON_VECTORS.vectors.map((vector) => vector.vectorId),
  };
  const manifestHash = hashCanonicalJson({
    ...manifest,
    manifestHash: undefined,
  });
  return {
    ...manifest,
    manifestHash,
  };
}

/**
 * Select only Markdown documentation paths. Code files are never sent to the
 * documentation engine, so source-language comments cannot become findings.
 */
export function selectDocumentationFiles(
  files: readonly string[],
): string[] {
  return files
    .filter((file) => DOCUMENTATION_FILE_PATTERN.test(file))
    .toSorted();
}

/**
 * Hash resolved policy inputs. Derived baseline data is excluded because it
 * references this hash; locked callers compare the result with their lock.
 */
export function hashEffectivePolicy(
  effectivePolicy: Omit<CanonEffectivePolicy, "effectivePolicyHash">,
): string {
  const { baseline: _baseline, ...policyInputs } = effectivePolicy;
  return hashCanonicalJson(policyInputs);
}

/**
 * Create an explicit local-source identity for an unlocked workspace run.
 * Locked runs must instead use the package integrity recorded in the lock.
 */
export function getWorkspaceEngineIdentity(
  repositoryRoot: string,
): EngineResult["engine"] {
  const sourceFiles = globSync("src/**/*.ts", { cwd: repositoryRoot })
    .filter((file) => !file.endsWith(".test.ts"))
    .toSorted();
  const sourceTree = sourceFiles.map((file) => ({
    path: file.replaceAll("\\", "/"),
    sha256: createHash("sha256")
      .update(readFileSync(join(repositoryRoot, file)))
      .digest("hex"),
  }));
  const integrity = createHash("sha512")
    .update(canonicalJson(sourceTree))
    .digest("base64");
  const manifest = getManifest();
  return {
    integrity: `sha512-${integrity}`,
    manifestHash: manifest.manifestHash,
    name: "canon",
    package: CANON_ENGINE_NAME,
    version: manifest.package.version,
  };
}

/**
 * Check documentation files and return a Crux canonical partial result.
 *
 * The caller supplies the parsed lock and the fully resolved effective policy;
 * Canon does not discover Conform or resolve policy implicitly. Standalone and
 * integrated callers use this same function and context shape.
 */
export async function checkDocumentation(
  options: EngineCheckOptions,
): Promise<EngineResult> {
  const files = selectDocumentationFiles(options.files).map(
    normalizeRepositoryPath,
  );
  const absoluteFiles = files.map((file) => resolve(options.repositoryRoot, file));
  const markdownIssues = await lintFiles(absoluteFiles, options.markdownlint);
  const referenceIssues = options.references === false
    ? []
    : checkReferences(absoluteFiles, {
        ignore: options.referenceIgnore,
        repoRoot: options.repositoryRoot,
      });
  const diagnostics: CanonDiagnostic[] = [
    ...lockedCheckConfigurationDiagnostics(options),
    ...findLegacySuppressions(absoluteFiles, options.repositoryRoot),
    ...markdownIssues.map((issue) => ({
      evidenceIdentity: issue.detail
        ? `${issue.rule}:${issue.detail}`
        : issue.rule,
      fixStatus: "not-fixable" as const,
      line: issue.line,
      path: repositoryPath(options.repositoryRoot, issue.file),
      remediation: issue.description,
      ruleId: CANONICAL_RULE_ID,
      structuralAnchor: `markdownlint:${issue.rule}`,
      summary: issue.detail
        ? `${issue.description}: ${issue.detail}`
        : issue.description,
    })),
    ...referenceIssues.map((issue) => ({
      evidenceIdentity: `${issue.kind}:${issue.target}`,
      fixStatus: "not-fixable" as const,
      line: issue.line,
      path: repositoryPath(options.repositoryRoot, issue.file),
      remediation: `Resolve or remove the ${issue.kind} reference.`,
      ruleId: REFERENCE_RULE_ID,
      structuralAnchor: `reference:${issue.kind}:${issue.target}`,
      summary: `Unresolved ${issue.kind} reference: ${issue.target}`,
    })),
  ];

  return createCanonicalResult({
    ...options,
    diagnostics,
    scope: {
      ...options.scope,
      paths: selectPolicyScopePaths([...options.scope.paths, ...options.files]),
    },
  });
}

function selectPolicyScopePaths(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths
        .filter(
          (path) =>
            DOCUMENTATION_FILE_PATTERN.test(path) || path === "llms.txt",
        )
        .map(normalizeRepositoryPath),
    ),
  ].toSorted();
}

function unimplementedRuleDiagnostics(
  options: CanonResultOptions,
  manifest: CanonManifest,
): CanonDiagnostic[] {
  const diagnosedRuleIds = new Set(
    options.diagnostics.map((diagnostic) => diagnostic.ruleId),
  );
  return options.effectivePolicy.policy.rules.flatMap((rule) => {
    if (
      rule.owner !== "canon" ||
      !APPLICABLE_RULE_LIFECYCLES.has(rule.lifecycle) ||
      manifest.implementedRuleIds.includes(rule.ruleId) ||
      diagnosedRuleIds.has(rule.ruleId)
    ) {
      return [];
    }
    const applicablePath = options.scope.paths.find(
      (path) =>
        rule.selectors.include.some((pattern) => matchesGlob(path, pattern)) &&
        !rule.selectors.exclude.some((pattern) => matchesGlob(path, pattern)),
    );
    if (!applicablePath) return [];
    const shape = options.lock?.repository.declaredShape;
    if (
      shape !== undefined &&
      !rule.selectors.repositoryShapes.includes(shape)
    ) {
      return [];
    }
    const disabled = options.effectivePolicy.repositoryPolicy?.severityOverrides
      .some(
        (override) =>
          override.ruleId === rule.ruleId &&
          override.owner === "canon" &&
          override.severity === "disabled",
      );
    if (disabled) return [];

    return [
      {
        evidenceIdentity: `unimplemented:${rule.ruleId}`,
        fixStatus: "not-fixable",
        path: options.policySourcePath ?? applicablePath,
        remediation: rule.remediation,
        ruleId: rule.ruleId,
        structuralAnchor: `unimplemented:${rule.ruleId}`,
        summary: `Applicable ${rule.lifecycle} rule is absent from Canon's implemented manifest.`,
      },
    ];
  });
}

function lockedCheckConfigurationDiagnostics(
  options: EngineCheckOptions,
): CanonDiagnostic[] {
  if (!options.lock) return [];

  const configInput = options.lock.effectivePolicyInputs?.filter(
    (input) => input.kind === "repository-config",
  ) ?? [];
  const repositoryConfig = options.repositoryConfig;
  const expectedMarkdownlint = repositoryConfig
    ? resolveMarkdownlintConfig(repositoryConfig.content)
    : STUDIO_MARKDOWNLINT_BASELINE;
  const expectedIgnore = repositoryConfig
    ? resolveReferencesConfig(repositoryConfig.content).ignore
    : [];
  const normalizedInputId = repositoryConfig
    ? normalizeRepositoryPath(repositoryConfig.inputId)
    : undefined;
  const configInputMatches = repositoryConfig
    ? configInput.some(
        (input) =>
          input.inputId === normalizedInputId &&
          input.contentHash === hashCanonicalJson(repositoryConfig.content),
      )
    : configInput.length === 0;
  const optionsMatch =
    options.references !== false &&
    canonicalJson(options.markdownlint) === canonicalJson(expectedMarkdownlint) &&
    canonicalJson(options.referenceIgnore ?? []) ===
      canonicalJson(expectedIgnore);

  if (configInputMatches && optionsMatch) return [];

  return [
    {
      evidenceIdentity: "locked-check-configuration-mismatch",
      fixStatus: "not-fixable",
      integrityFailure: true,
      path:
        normalizedInputId ??
        options.scope.paths[0] ??
        options.policySourcePath ??
        "canon.config.jsonc",
      remediation:
        "Use the repository configuration recorded in the lock without verdict-changing overrides.",
      ruleId: CANONICAL_RULE_ID,
      structuralAnchor: "locked-check-configuration-mismatch",
      summary:
        "Locked Canon check options do not match the repository configuration recorded in the lock.",
    },
  ];
}

function findLegacySuppressions(
  files: readonly string[],
  repositoryRoot: string,
): CanonDiagnostic[] {
  const diagnostics: CanonDiagnostic[] = [];
  for (const file of files) {
    const tree = parseMarkdown(readFileSync(file, "utf8"));
    visit(tree, "html", (node) => {
      for (const match of node.value.matchAll(LEGACY_SUPPRESSION_PATTERN)) {
        const offset = match.index ?? 0;
        const line =
          (node.position?.start.line ?? 1) +
          node.value.slice(0, offset).split("\n").length - 1;
        diagnostics.push({
          evidenceIdentity: "legacy-markdownlint-suppression",
          fixStatus: "not-fixable",
          integrityFailure: true,
          line,
          path: repositoryPath(repositoryRoot, file),
          remediation: "Remove the legacy suppression and use a reviewed Crux exception.",
          ruleId: CANONICAL_RULE_ID,
          structuralAnchor: "legacy-markdownlint-suppression",
          summary: "Legacy markdownlint suppressions are not supported.",
        });
      }
    });
  }
  return diagnostics;
}

/**
 * Apply Canon-owned dispositions and derive canonical counts/classification.
 * Invalid locks produce a compatibility-failure result rather than a passing
 * result or a success-shaped fallback.
 */
export function createCanonicalResult(
  options: CanonResultOptions,
): EngineResult {
  if (!SHA256_PATTERN.test(options.effectivePolicy.effectivePolicyHash)) {
    throw new TypeError("effectivePolicyHash must be a lowercase SHA-256");
  }
  const manifest = getManifest();
  const {
    effectivePolicyHash: declaredPolicyHash,
    ...resolvedEffectivePolicy
  } = options.effectivePolicy;
  const resolvedPolicyHash = hashEffectivePolicy(resolvedEffectivePolicy);
  const policyHashMatches = resolvedPolicyHash === declaredPolicyHash;
  const profileMatches =
    options.profile === options.effectivePolicy.profile.profileId;
  const lockState = !profileMatches || !policyHashMatches
    ? "compatibility-failure"
    : options.lock
      ? validateLock(options.lock, options)
      : undefined;
  const findings = applyDispositions(
    [
      ...options.diagnostics,
      ...unimplementedRuleDiagnostics(options, manifest),
      ...invalidExceptionDiagnostics(options),
    ],
    options,
  ).toSorted(compareFindings);
  const completionState: EngineResult["completionState"] =
    lockState && lockState !== "complete"
      ? lockState
      : findings.some((finding) => finding.kind === "integrity")
        ? "integrity-failure"
        : lockState ?? "unlocked";
  const policyPackage =
    options.lock?.policyPackage ?? CRUX_PACKAGE_RECORD;
  const counts = countFindings(findings);
  const hasUnfinishedState = completionState !== "complete" &&
    completionState !== "unlocked";
  const classification: EngineResult["classification"] =
    counts.failing > 0 ||
    hasUnfinishedState ||
    (completionState === "unlocked" && options.effectivePolicy.profile.ci)
      ? "fail"
      : counts.reviewRequired > 0
        ? "pass-review-required"
        : "pass";

  return {
    bundleId: options.lock?.bundleId ?? "unlocked",
    classification,
    command: options.command,
    completionState,
    counts,
    effectivePolicyHash: options.effectivePolicy.effectivePolicyHash,
    engine: {
      ...options.engine,
      manifestHash: manifest.manifestHash,
    },
    environment: options.environment,
    findings,
    policyPackage,
    profile: options.profile,
    repository: options.repository,
    runId: options.runId,
    schemaVersion: RESULT_SCHEMA_VERSION,
    scope: {
      ...options.scope,
      paths: options.scope.paths
        .map((path) => redact(normalizeRepositoryPath(path)).value)
        .toSorted(),
    },
    ...(options.lock
      ? {}
      : { extensions: { "canon.engine-integrity-kind": "workspace-source-tree" } }),
  };
}

function invalidExceptionDiagnostics(
  options: CanonRunContext,
): CanonDiagnostic[] {
  const rules = new Map(
    options.effectivePolicy.policy.rules.map((rule) => [rule.ruleId, rule]),
  );
  const invalid = options.effectivePolicy.exceptions?.entries.filter((entry) => {
    if (entry.ruleOwner !== "canon") return false;
    const rule = rules.get(entry.ruleId);
    return !rule || rule.owner !== "canon" || rule.lifecycle === "removed";
  }) ?? [];
  if (invalid.length === 0) return [];
  const sourcePath = options.policySourcePath;
  if (!sourcePath) {
    throw new Error(
      "policySourcePath is required to report invalid Canon exception references",
    );
  }
  return invalid.map((entry) => ({
    evidenceIdentity: redact(entry.exceptionId).value,
    fixStatus: "not-fixable",
    path: normalizeRepositoryPath(sourcePath),
    remediation: "Remove or correct the invalid exception reference.",
    ruleId: entry.ruleId,
    structuralAnchor: `exception:${redact(entry.exceptionId).value}`,
    summary: "Exception references an unknown, removed, or non-Canon rule.",
  }));
}

function compareFindings(
  left: EngineResult["findings"][number],
  right: EngineResult["findings"][number],
): number {
  const findingOrder = (finding: EngineResult["findings"][number]): number =>
    finding.kind === "integrity"
      ? 0
      : finding.kind === "protected-review"
        ? 1
        : 2;
  const severityOrder = {
    error: 0,
    warning: 1,
    info: 2,
  } as const;
  const fixableOrder = (finding: EngineResult["findings"][number]): number =>
    finding.fixStatus === "available" || finding.fixStatus === "applied"
      ? 0
      : 1;
  return (
    findingOrder(left) - findingOrder(right) ||
    severityOrder[left.effectiveSeverity] -
      severityOrder[right.effectiveSeverity] ||
    (left.fingerprint.causedBy ?? "").localeCompare(
      right.fingerprint.causedBy ?? "",
    ) ||
    fixableOrder(left) - fixableOrder(right) ||
    left.location.path.localeCompare(right.location.path) ||
    (left.location.line ?? 0) - (right.location.line ?? 0) ||
    left.ruleId.localeCompare(right.ruleId) ||
    left.fingerprint.value.localeCompare(right.fingerprint.value) ||
    left.fingerprint.occurrenceOrdinal -
      right.fingerprint.occurrenceOrdinal
  );
}

function applyDispositions(
  diagnostics: readonly CanonDiagnostic[],
  options: CanonRunContext,
): EngineResult["findings"] {
  const occurrences = new Map<string, number>();
  const rules = new Map(
    options.effectivePolicy.policy.rules.map((rule) => [rule.ruleId, rule]),
  );
  const manifest = getManifest();

  return diagnostics.map((diagnostic) => {
    const rawPath = normalizeRepositoryPath(diagnostic.path);
    const pathRedaction = redact(rawPath);
    const path = pathRedaction.value;
    const identityRedaction = redact(diagnostic.evidenceIdentity);
    const sanitizedIdentity = identityRedaction.value;
    const anchorRedaction = redact(diagnostic.structuralAnchor);
    const structuralAnchor = anchorRedaction.value;
    const remediationRedaction = redact(diagnostic.remediation);
    const occurrenceKey = [
      diagnostic.ruleId,
      path,
      structuralAnchor,
      sanitizedIdentity,
    ].join("\0");
    const occurrenceOrdinal = (occurrences.get(occurrenceKey) ?? 0) + 1;
    occurrences.set(occurrenceKey, occurrenceOrdinal);
    const fingerprint = hashCanonicalJson({
      evidenceIdentity: sanitizedIdentity,
      occurrenceOrdinal,
      path,
      ruleId: diagnostic.ruleId,
      structuralAnchor,
      version: FINGERPRINT_VERSION,
    });
    const evidence = redact(diagnostic.summary);
    const isRedacted =
      evidence.redacted ||
      pathRedaction.redacted ||
      identityRedaction.redacted ||
      anchorRedaction.redacted ||
      remediationRedaction.redacted;
    const maxEvidenceBytes =
      options.effectivePolicy.profile.evidenceLimits.perFindingBytes;
    if (
      !Number.isSafeInteger(maxEvidenceBytes) ||
      maxEvidenceBytes < 1 ||
      maxEvidenceBytes > 4096 ||
      evidence.value.length === 0
    ) {
      throw new TypeError("Finding evidence must fit a positive Crux evidence limit");
    }
    const boundedSummary = truncateUtf8(evidence.value, maxEvidenceBytes);
    const rule = rules.get(diagnostic.ruleId);
    const location: EngineResult["findings"][number]["location"] = {
      path,
      structuralAnchor,
      ...(diagnostic.line === undefined ? {} : { line: diagnostic.line }),
      ...(diagnostic.column === undefined
        ? {}
        : { column: diagnostic.column }),
    };

    if (!rule || rule.owner !== "canon") {
      return makeFinding({
        diagnostic,
        disposition: "not-enforced",
        effectiveSeverity: "error",
        evidence: {
          identity: sanitizedIdentity,
          summary: boundedSummary.value,
          byteLength: Buffer.byteLength(boundedSummary.value),
          truncated: boundedSummary.truncated,
          redactions: isRedacted
            ? [{ category: "token-pattern", placeholder: REDACTED }]
            : [],
        },
        fingerprint,
        kind: "integrity",
        lifecycle: "proposed",
        location,
        occurrenceOrdinal,
        state: "unknown",
      });
    }

    const override = options.effectivePolicy.repositoryPolicy?.severityOverrides
      .find(
        (candidate) =>
          candidate.ruleId === rule.ruleId && candidate.owner === "canon",
      );
    const severity: EngineResult["findings"][number]["effectiveSeverity"] =
      override?.severity === "disabled"
        ? rule.defaultSeverity
        : (override?.severity ?? rule.defaultSeverity);
    const common = {
      diagnostic,
      effectiveSeverity: severity,
      evidence: {
        identity: sanitizedIdentity,
        summary: boundedSummary.value,
        byteLength: Buffer.byteLength(boundedSummary.value),
        truncated: boundedSummary.truncated,
        redactions: isRedacted
          ? [{ category: "token-pattern" as const, placeholder: REDACTED }]
          : [],
      },
      fingerprint,
      lifecycle: rule.lifecycle,
      location,
      occurrenceOrdinal,
    };

    if (diagnostic.integrityFailure) {
      return makeFinding({
        ...common,
        disposition: "not-enforced",
        effectiveSeverity: "error",
        kind: "integrity",
        state: "integrity-failure",
      });
    }
    if (rule.lifecycle === "proposed") {
      return makeFinding({
        ...common,
        disposition: "not-enforced",
        kind: "policy",
        state: "proposed",
      });
    }
    if (rule.lifecycle === "removed") {
      return makeFinding({
        ...common,
        disposition: "not-enforced",
        effectiveSeverity: "error",
        kind: "integrity",
        state: "removed",
      });
    }
    if (override?.severity === "disabled") {
      return makeFinding({
        ...common,
        disposition: "disabled-by-override",
        kind: "policy",
        state: "disabled-by-override",
      });
    }
    if (!manifest.implementedRuleIds.includes(rule.ruleId)) {
      return makeFinding({
        ...common,
        disposition: "not-enforced",
        effectiveSeverity: "error",
        kind: "integrity",
        state: "unimplemented",
      });
    }

    const exception = findException(
      options.effectivePolicy.exceptions,
      rule.ruleId,
      rawPath,
      fingerprint,
    );
    if (exception) {
      return makeFinding({
        ...common,
        disposition: "excepted",
        kind: "policy",
        matchedRecord: { kind: "exception", recordId: exception.exceptionId },
        state: "excepted",
      });
    }

    const baseline = findBaseline(
      options.effectivePolicy.baseline,
      options.effectivePolicy.effectivePolicyHash,
      rule.ruleId,
      rawPath,
      fingerprint,
      occurrenceOrdinal,
    );
    if (baseline) {
      return makeFinding({
        ...common,
        disposition: "baselined",
        kind: "policy",
        matchedRecord: { kind: "baseline", recordId: baseline.baselineId },
        state: "baselined",
      });
    }

    return makeFinding({
      ...common,
      disposition: "active",
      kind: "policy",
      state: "active",
    });
  });
}

function makeFinding(input: {
  diagnostic: CanonDiagnostic;
  disposition: EngineResult["findings"][number]["disposition"];
  effectiveSeverity: EngineResult["findings"][number]["effectiveSeverity"];
  evidence: EngineResult["findings"][number]["evidence"];
  fingerprint: string;
  kind: EngineResult["findings"][number]["kind"];
  lifecycle: EngineResult["findings"][number]["lifecycle"];
  location: EngineResult["findings"][number]["location"];
  matchedRecord?: EngineResult["findings"][number]["matchedRecord"];
  occurrenceOrdinal: number;
  state: EngineResult["findings"][number]["state"];
}): EngineResult["findings"][number] {
  return {
    disposition: input.disposition,
    effectiveSeverity: input.effectiveSeverity,
    evidence: input.evidence,
    fixStatus: input.diagnostic.fixStatus,
    fingerprint: {
      occurrenceOrdinal: input.occurrenceOrdinal,
      value: input.fingerprint,
      version: FINGERPRINT_VERSION,
    },
    kind: input.kind,
    lifecycle: input.lifecycle,
    location: input.location,
    ...(input.matchedRecord ? { matchedRecord: input.matchedRecord } : {}),
    owner: "canon",
    remediation: redact(input.diagnostic.remediation).value,
    ruleId: input.diagnostic.ruleId,
    state: input.state,
  };
}

function findException(
  ledger: ExceptionLedger | undefined,
  ruleId: string,
  path: string,
  fingerprint: string,
): ExceptionLedger["entries"][number] | undefined {
  return ledger?.entries.find((entry) => {
    if (entry.ruleId !== ruleId || entry.ruleOwner !== "canon") {
      return false;
    }
    if (entry.scope.kind === "repository") {
      return true;
    }
    if (entry.scope.kind === "paths") {
      return entry.scope.paths.includes(path);
    }
    return entry.scope.fingerprints.includes(fingerprint);
  });
}

function findBaseline(
  baseline: Baseline | undefined,
  effectivePolicyHash: string,
  ruleId: string,
  path: string,
  fingerprint: string,
  occurrenceOrdinal: number,
): Baseline | undefined {
  if (baseline?.effectivePolicyHash !== effectivePolicyHash) {
    return undefined;
  }
  const matched = baseline.entries.some(
    (entry) =>
      entry.findingState === "active" &&
      entry.record.ruleId === ruleId &&
      entry.record.path === path &&
      entry.record.fingerprint === fingerprint &&
      entry.record.count >= occurrenceOrdinal,
  );
  return matched ? baseline : undefined;
}

function validateLock(
  lock: PolicyLock,
  options: CanonRunContext,
): EngineResult["completionState"] {
  const manifest = getManifest();
  const allComponents = [
    lock.components.crux,
    lock.components.canon,
    lock.components.crucible,
    lock.components.conform,
    ...lock.components.tools,
  ];
  const cruxComponents = allComponents.filter(
    (component) => component.package.name === CRUX_ENGINE_PACKAGE,
  );
  const crux = lock.components.crux;
  const canon = lock.components.canon;
  const samePolicyHash =
    lock.effectivePolicyHash === options.effectivePolicy.effectivePolicyHash;
  const exactCrux =
    cruxComponents.length === 1 &&
    lock.policyPackage.name === CRUX_ENGINE_PACKAGE &&
    lock.policyPackage.version === CRUX_PACKAGE_VERSION &&
    lock.policyPackage.registryUrl === CRUX_REGISTRY_URL &&
    lock.policyPackage.integrity === CRUX_PACKAGE_INTEGRITY &&
    crux.package.name === CRUX_ENGINE_PACKAGE &&
    crux.package.version === CRUX_PACKAGE_VERSION &&
    crux.package.registryUrl === CRUX_REGISTRY_URL &&
    crux.package.integrity === CRUX_PACKAGE_INTEGRITY &&
    crux.componentId === "crux" &&
    crux.role === "policy" &&
    crux.verdictProducing === false;
  const exactCanon =
    canon.package.name === CANON_ENGINE_NAME &&
    canon.package.version === manifest.package.version &&
    canon.package.registryUrl === CANON_REGISTRY_URL &&
    SRI_SHA512_PATTERN.test(canon.package.integrity) &&
    canon.componentId === "canon" &&
    canon.role === "engine" &&
    canon.verdictProducing === true &&
    canon.manifestHash === manifest.manifestHash &&
    options.engine.integrity === canon.package.integrity &&
    options.engine.package === CANON_ENGINE_NAME &&
    options.engine.name === "canon" &&
    options.engine.version === manifest.package.version &&
    options.engine.manifestHash === manifest.manifestHash;
  const sameEnvironment =
    lock.environment.nodeMajor === options.environment.nodeMajor &&
    lock.environment.operatingSystem === options.environment.operatingSystem &&
    lock.environment.packageManagerLock ===
      options.environment.packageManagerLock &&
    lock.environment.verdictRuntime === options.environment.verdictRuntime;
  const supportedEnvironment =
    SUPPORTED_NODE_MAJORS.some(
    (major) => major === options.environment.nodeMajor,
    ) &&
    SUPPORTED_OPERATING_SYSTEMS.some(
    (operatingSystem) =>
      operatingSystem === options.environment.operatingSystem,
    ) &&
    SUPPORTED_PACKAGE_MANAGER_LOCKS.some(
    (packageManagerLock) =>
      packageManagerLock === options.environment.packageManagerLock,
    ) &&
    options.environment.verdictRuntime === "node";

  if (!supportedEnvironment || !sameEnvironment) {
    return "unsupported";
  }
  if (
    !samePolicyHash ||
    !exactCrux ||
    !exactCanon ||
    lock.schemaMajors.lock !== 1 ||
    lock.schemaMajors.policy !== 1 ||
    lock.schemaMajors.result !== 1 ||
    lock.repository.profile !== options.profile ||
    options.effectivePolicy.profile.profileId !== options.profile
  ) {
    return "compatibility-failure";
  }
  return "complete";
}

function countFindings(
  findings: EngineResult["findings"],
): EngineResult["counts"] {
  const failingStates = new Set([
    "unknown",
    "unimplemented",
    "incomplete",
    "unlocked",
    "unsupported",
    "engine-failure",
    "integrity-failure",
    "compatibility-failure",
    "removed",
  ]);
  const failing = findings.filter(
    (finding) =>
      failingStates.has(finding.state) ||
      (finding.state === "active" &&
        finding.effectiveSeverity === "error"),
  ).length;
  return {
    error: findings.filter(
      (finding) => finding.effectiveSeverity === "error",
    ).length,
    failing,
    info: findings.filter((finding) => finding.effectiveSeverity === "info")
      .length,
    reviewRequired: findings.filter(
      (finding) => finding.kind === "protected-review",
    ).length,
    total: findings.length,
    warning: findings.filter(
      (finding) => finding.effectiveSeverity === "warning",
    ).length,
  };
}

function repositoryPath(root: string, file: string): string {
  const path = relative(resolve(root), resolve(file)).split(sep).join("/");
  return normalizeRepositoryPath(path);
}

function normalizeRepositoryPath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized
      .split("/")
      .some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`Finding path must be repository-relative: ${path}`);
  }
  return normalized;
}

function redact(value: string): { redacted: boolean; value: string } {
  let redacted = false;
  const sanitized = value.replace(SECRET_PATTERN, () => {
    redacted = true;
    return REDACTED;
  });
  return { redacted, value: sanitized };
}

function truncateUtf8(
  value: string,
  maxBytes: number,
): { truncated: boolean; value: string } {
  const bytes = Buffer.from(value);
  if (bytes.byteLength <= maxBytes) {
    return { truncated: false, value };
  }
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    truncated: true,
    value: end === 0 ? "?" : bytes.subarray(0, end).toString("utf8"),
  };
}

function hashCanonicalJson(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      throw new TypeError("Canonical JSON cannot encode this value");
    }
    return encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .toSorted()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
    );
  return `{${members.join(",")}}`;
}
