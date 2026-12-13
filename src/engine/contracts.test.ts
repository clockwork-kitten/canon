import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Baseline,
  EngineResult,
  ExceptionLedger,
  Policy,
  PolicyLock,
  RepositoryPolicy,
} from "@clockwork-kitten/crux/types";
import bundleSchema from "@clockwork-kitten/crux/schemas/bundle" with { type: "json" };
import engineManifestSchema from "@clockwork-kitten/crux/schemas/engine-manifest" with { type: "json" };
import engineResultSchema from "@clockwork-kitten/crux/schemas/engine-result" with { type: "json" };
import ruleSchema from "@clockwork-kitten/crux/schemas/rule" with { type: "json" };
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import canonPackage from "../../package.json" with { type: "json" };
import { describe, expect, it, vi } from "vitest";

import { runCheck } from "../cli/main.ts";
import { resolveConfig } from "../config/resolve.ts";
import {
  CANON_EXISTING_BEHAVIOR,
  CANON_VECTORS,
  CRUX_PACKAGE_INTEGRITY,
  CRUX_PACKAGE_VERSION,
  checkDocumentation,
  createCanonicalResult,
  getManifest,
  getWorkspaceEngineIdentity,
  hashEffectivePolicy,
  selectDocumentationFiles,
  type CanonDiagnostic,
  type CanonEffectivePolicy,
} from "./contracts.ts";

const HASH = "a".repeat(64);
const SRI = `sha512-${Buffer.from(HASH).toString("base64")}`;
const CANON_REGISTRY_URL = "https://npm.pkg.github.com/";
const manifest = getManifest();
const engine: EngineResult["engine"] = {
  integrity: SRI,
  manifestHash: manifest.manifestHash,
  name: "canon",
  package: "@clockwork-kitten/canon",
  version: "0.1.0",
};
const environment = {
  nodeMajor: 24,
  operatingSystem: "darwin",
  packageManagerLock: "bun.lock",
  verdictRuntime: "node",
} as const;

function makeEffectivePolicy(
  policy = CANON_EXISTING_BEHAVIOR,
): CanonEffectivePolicy {
  const profile = policy.profiles.find(
    (candidate) => candidate.profileId === "static",
  );
  if (!profile) {
    throw new Error("Crux static profile is missing");
  }
  const resolvedPolicy = { policy, profile };
  return {
    ...resolvedPolicy,
    effectivePolicyHash: hashEffectivePolicy(resolvedPolicy),
  };
}

function packageRecord<Name extends string>(
  name: Name,
  version: string,
  integrity = SRI,
) {
  return {
    integrity,
    name,
    registryUrl:
      name === "@clockwork-kitten/canon"
        ? CANON_REGISTRY_URL
        : "https://registry.npmjs.org/",
    version,
  };
}

function makeLock(
  effectivePolicyHash = makeEffectivePolicy().effectivePolicyHash,
): PolicyLock {
  return {
    bundleId: "canon-test",
    capabilities: [],
    components: {
      canon: {
        capabilities: [],
        componentId: "canon",
        manifestHash: manifest.manifestHash,
        package: packageRecord("@clockwork-kitten/canon", "0.1.0"),
        role: "engine",
        verdictProducing: true,
      },
      conform: {
        capabilities: [],
        componentId: "conform",
        manifestHash: HASH,
        package: packageRecord("@clockwork-kitten/conform", "0.1.0"),
        role: "orchestrator",
        verdictProducing: true,
      },
      crucible: {
        capabilities: [],
        componentId: "crucible",
        manifestHash: HASH,
        package: packageRecord("@clockwork-kitten/crucible", "0.1.0"),
        role: "engine",
        verdictProducing: true,
      },
      crux: {
        capabilities: [],
        componentId: "crux",
        manifestHash: null,
        package: packageRecord(
          "@clockwork-kitten/crux",
          "0.1.0-alpha.2",
          CRUX_PACKAGE_INTEGRITY,
        ),
        role: "policy",
        verdictProducing: false,
      },
      tools: [],
    },
    effectivePolicyHash,
    effectivePolicyInputs: [],
    environment: { ...environment },
    policyPackage: packageRecord(
      "@clockwork-kitten/crux",
      "0.1.0-alpha.2",
      CRUX_PACKAGE_INTEGRITY,
    ),
    repository: {
      declaredShape: "typescript-package",
      profile: "static",
    },
    schemaMajors: {
      lock: 1,
      policy: 1,
      result: 1,
    },
    schemaVersion: "1.0.0",
  };
}

function makeDiagnostic(ruleId: string): CanonDiagnostic {
  return {
    evidenceIdentity: "MD041/first-line-heading",
    fixStatus: "not-fixable",
    line: 1,
    path: "README.md",
    remediation: "Add a top-level heading.",
    ruleId,
    structuralAnchor: "markdownlint:MD041/first-line-heading",
    summary: "First line should be a top-level heading.",
  };
}

function makeOptions(
  effectivePolicy: CanonEffectivePolicy | undefined = undefined,
  lock?: PolicyLock,
  diagnostics: CanonDiagnostic[] = [],
) {
  const resolvedPolicy = effectivePolicy ?? makeEffectivePolicy();
  const resolvedLock = arguments.length < 2
    ? makeLock(resolvedPolicy.effectivePolicyHash)
    : lock;
  return {
    command: "check" as const,
    diagnostics,
    effectivePolicy: resolvedPolicy,
    engine,
    environment,
    lock: resolvedLock,
    profile: resolvedPolicy.profile.profileId,
    repository: { revision: "a".repeat(40) },
    runId: "run-1",
    scope: { kind: "repository" as const, paths: [] },
  };
}

function resultValidator() {
  const validator = new Ajv2020({ strict: false });
  addFormats(validator);
  validator.addSchema(ruleSchema);
  validator.addSchema(bundleSchema);
  return validator.compile(engineResultSchema);
}

describe("Crux Canon contracts", () => {
  it("distinguishes an omitted lock from an explicitly unlocked call", () => {
    expect(makeOptions().lock).toEqual(makeLock());
    expect(makeOptions(undefined, undefined).lock).toBeUndefined();
  });

  it("emits redacted canonical findings conforming to the published result schema", () => {
    const validate = resultValidator();
    const result = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), makeLock(), [
        {
          ...makeDiagnostic("crux/docs/markdown-format"),
          summary: "Found token=example-secret",
        },
      ]),
    );
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
  });

  it("emits an unlocked CLI result conforming to the published result schema", async () => {
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    try {
      expect(
        await runCheck(
          ["README.md", "--profile", "local", "--json"],
          process.cwd(),
        ),
      ).toBe(0);
      const result = JSON.parse(
        stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ) as EngineResult;
      const validate = resultValidator();
      expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
    } finally {
      stdout.mockRestore();
    }
  });

  it("publishes the pinned Crux identity and every Canon vector", () => {
    const validator = new Ajv2020({ strict: false });
    addFormats(validator);
    validator.addSchema(ruleSchema);
    const validate = validator.compile(engineManifestSchema);
    expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
    expect(canonPackage.dependencies["@clockwork-kitten/crux"]).toBe(
      CRUX_PACKAGE_VERSION,
    );
    expect(readFileSync(join(process.cwd(), "bun.lock"), "utf8")).toContain(
      CRUX_PACKAGE_INTEGRITY,
    );
    expect(CANON_VECTORS.sourceRevision).toBe(
      "7717e5baacb514ae6085e4c3bef026a371df7d08",
    );
    expect(manifest.package).toEqual({
      integrity: null,
      name: "@clockwork-kitten/canon",
      version: "0.1.0",
    });
    expect(manifest.implementedRuleIds).toEqual([]);
    expect(manifest.vectorCoverageIds).toEqual(
      CANON_VECTORS.vectors.map((vector) => vector.vectorId),
    );
    expect(manifest.vectorCoverageIds).toHaveLength(7);
  });

  it("hashes effective-policy objects independently of object key order", () => {
    const effectivePolicy = makeEffectivePolicy();
    expect(
      hashEffectivePolicy({
        policy: effectivePolicy.policy,
        profile: effectivePolicy.profile,
      }),
    ).toBe(
      hashEffectivePolicy({
        profile: effectivePolicy.profile,
        policy: effectivePolicy.policy,
      }),
    );
  });

  it.each([false, true])(
    "rejects altered policy content when locked=%s",
    (locked) => {
      const effectivePolicy = makeEffectivePolicy();
      const policyHash = hashEffectivePolicy({
        policy: effectivePolicy.policy,
        profile: effectivePolicy.profile,
      });
      const tamperedPolicy = {
        ...effectivePolicy,
        effectivePolicyHash: policyHash,
        policy: { ...effectivePolicy.policy, policyVersion: "tampered" },
      };
      const result = createCanonicalResult(
        makeOptions(tamperedPolicy, locked ? makeLock(policyHash) : undefined),
      );

      expect(result.completionState).toBe("compatibility-failure");
      expect(result.classification).toBe("fail");
    },
  );

  it("excludes the derived baseline from the effective-policy hash", () => {
    const effectivePolicy = makeEffectivePolicy();
    const baseline: Baseline = {
      schemaVersion: "1.0.0",
      baselineId: "test-baseline",
      bundleId: "canon-test",
      effectivePolicyHash: effectivePolicy.effectivePolicyHash,
      repositoryRevision: "a".repeat(40),
      fingerprintVersion: "1",
      entries: [],
      migrations: [],
    };
    expect(
      hashEffectivePolicy({
        policy: effectivePolicy.policy,
        profile: effectivePolicy.profile,
        baseline,
      }),
    ).toBe(effectivePolicy.effectivePolicyHash);
    const result = createCanonicalResult(
      makeOptions({ ...effectivePolicy, baseline }),
    );
    expect(result.completionState).toBe("complete");
  });

  it.each(["unknown", "removed"] as const)(
    "fails integrity for %s Canon exception rule references",
    (state) => {
      const base = makeEffectivePolicy();
      const [existingRule] = base.policy.rules;
      if (!existingRule) throw new Error("Crux policy has no rules");
      const ruleId =
        state === "unknown" ? "crux/docs/unknown" : existingRule.ruleId;
      const policy: Policy =
        state === "removed"
          ? {
              ...base.policy,
              rules: [
                {
                  ...existingRule,
                  lifecycle: "removed",
                  defaultSeverity: "info",
                  topInvariant: false,
                  deprecated: { version: "0.1.0", date: "2026-01-01" },
                  removed: { version: "0.2.0", date: "2026-02-01" },
                },
              ],
            }
          : base.policy;
      const exceptions: ExceptionLedger = {
        schemaVersion: "1.0.0",
        ledgerId: "test-ledger",
        entries: [
          {
            exceptionId: "invalid-exception",
            ruleId,
            ruleOwner: "canon",
            rationale: "test",
            scope: { kind: "repository" },
            owner: "test",
            createdBy: "test",
            createdOn: "2026-01-01",
            reference: "test",
          },
        ],
      };
      const input = { policy, profile: base.profile, exceptions };
      const effectivePolicy = {
        ...input,
        effectivePolicyHash: hashEffectivePolicy(input),
      };
      const result = createCanonicalResult({
        ...makeOptions(effectivePolicy),
        policySourcePath: "policy.json",
      });
      expect(result.classification).toBe("fail");
      expect(result.completionState).toBe("integrity-failure");
      expect(result.findings).toContainEqual(
        expect.objectContaining({ kind: "integrity", ruleId, state }),
      );
      const validate = resultValidator();
      expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
      expect(() => createCanonicalResult(makeOptions(effectivePolicy))).toThrow(
        /policySourcePath/,
      );
    },
  );

  it("identifies an unlocked source tree without claiming a published package SRI", () => {
    const workspaceIdentity = getWorkspaceEngineIdentity(process.cwd());
    expect(workspaceIdentity).toMatchObject({
      manifestHash: manifest.manifestHash,
      name: "canon",
      package: "@clockwork-kitten/canon",
      version: "0.1.0",
    });
    expect(workspaceIdentity.integrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
  });

  it("marks proposed rules not-enforced in Canon-owned dispositions", () => {
    const ruleId = "crux/docs/markdown-format";
    const result = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), makeLock(), [makeDiagnostic(ruleId)]),
    );

    expect(result.findings[0]).toMatchObject({
      disposition: "not-enforced",
      lifecycle: "proposed",
      ruleId,
      state: "proposed",
    });
    expect(result.classification).toBe("pass");
  });

  it("marks applicable rules absent from the Canon manifest unimplemented", () => {
    const [existingRule] = CANON_EXISTING_BEHAVIOR.rules;
    if (!existingRule) {
      throw new Error("Crux policy has no rules");
    }
    const activeRule: Policy["rules"][number] = {
      ...existingRule,
      defaultSeverity: "error",
      lifecycle: "error",
    };
    const policy: Policy = {
      ...CANON_EXISTING_BEHAVIOR,
      rules: [activeRule],
    };
    const effectivePolicy = makeEffectivePolicy(policy);
    const result = createCanonicalResult(
      makeOptions(
        effectivePolicy,
        makeLock(effectivePolicy.effectivePolicyHash),
        [makeDiagnostic(activeRule.ruleId)],
      ),
    );

    expect(result.findings[0]).toMatchObject({
      disposition: "not-enforced",
      lifecycle: "error",
      state: "unimplemented",
    });
    expect(result.classification).toBe("fail");
  });

  it("cannot complete a clean repository with an active unimplemented llms rule", async () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-unimplemented-"));
    try {
      writeFileSync(join(directory, "README.md"), "# Valid\n");
      const llmsRule = CANON_EXISTING_BEHAVIOR.rules.find(
        (rule) => rule.ruleId === "crux/docs/llms-index",
      );
      if (!llmsRule) {
        throw new Error("Crux policy has no Canon llms rule");
      }
      const policy: Policy = {
        ...CANON_EXISTING_BEHAVIOR,
        rules: [
          {
            ...llmsRule,
            defaultSeverity: "error",
            lifecycle: "error",
          },
        ],
      };
      const effectivePolicy = makeEffectivePolicy(policy);
      const config = await resolveConfig({ cwd: directory });
      const result = await checkDocumentation({
        ...makeOptions(
          effectivePolicy,
          makeLock(effectivePolicy.effectivePolicyHash),
        ),
        files: ["README.md"],
        markdownlint: config.markdownlint,
        references: true,
        referenceIgnore: config.references.ignore,
        repositoryRoot: directory,
      });

      expect(result.findings).toContainEqual(
        expect.objectContaining({
          ruleId: "crux/docs/llms-index",
          state: "unimplemented",
        }),
      );
      expect(result.completionState).toBe("integrity-failure");
      expect(result.classification).toBe("fail");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("applies explicit disabled overrides without changing rule ownership", () => {
    const ruleId = "crux/docs/markdown-format";
    const [existingRule] = CANON_EXISTING_BEHAVIOR.rules;
    if (!existingRule) {
      throw new Error("Crux policy has no rules");
    }
    const activeRule: Policy["rules"][number] = {
      ...existingRule,
      defaultSeverity: "error",
      lifecycle: "error",
    };
    const policy: Policy = {
      ...CANON_EXISTING_BEHAVIOR,
      rules: [activeRule],
    };
    const effectivePolicy = makeEffectivePolicy(policy);
    const repositoryPolicy: RepositoryPolicy = {
      profileId: "static",
      repositoryShape: "typescript-package",
      schemaVersion: "1.0.0",
      severityOverrides: [
        {
          owner: "canon",
          rationale: "Disable for a reviewed test.",
          reference: "test-1",
          ruleId,
          severity: "disabled",
        },
      ],
    };
    effectivePolicy.repositoryPolicy = repositoryPolicy;
    effectivePolicy.effectivePolicyHash = hashEffectivePolicy({
      policy: effectivePolicy.policy,
      profile: effectivePolicy.profile,
      repositoryPolicy,
    });
    const result = createCanonicalResult(
      makeOptions(
        effectivePolicy,
        makeLock(effectivePolicy.effectivePolicyHash),
        [makeDiagnostic(ruleId)],
      ),
    );

    expect(result.findings[0]).toMatchObject({
      disposition: "disabled-by-override",
      state: "disabled-by-override",
    });
    expect(result.classification).toBe("pass");
  });

  it("requires a lock for CI and permits explicit local unlocked use", () => {
    const effectivePolicy = makeEffectivePolicy();
    const options = makeOptions(
      effectivePolicy,
      makeLock(),
      [makeDiagnostic("crux/docs/markdown-format")],
    );
    const unlockedCi = createCanonicalResult({
      ...options,
      effectivePolicy: {
        ...effectivePolicy,
        profile: { ...effectivePolicy.profile, ci: true },
      },
      lock: undefined,
    });
    const localEffectivePolicy = {
      ...effectivePolicy,
      profile: {
        ...effectivePolicy.profile,
        ci: false,
        profileId: "local",
      },
    };
    localEffectivePolicy.effectivePolicyHash = hashEffectivePolicy({
      policy: localEffectivePolicy.policy,
      profile: localEffectivePolicy.profile,
    });
    const unlockedLocalWithCurrentHash = createCanonicalResult({
      ...options,
      effectivePolicy: localEffectivePolicy,
      profile: "local",
      lock: undefined,
    });

    expect(unlockedCi).toMatchObject({
      classification: "fail",
      completionState: "unlocked",
    });
    expect(unlockedLocalWithCurrentHash).toMatchObject({
      classification: "pass",
      completionState: "unlocked",
    });
  });

  it("produces the same locked findings and classification through CLI and API", async () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-locked-parity-"));
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    vi.stubEnv("GITHUB_SHA", "a".repeat(40));
    try {
      writeFileSync(join(directory, "README.md"), "Missing heading\n");
      writeFileSync(
        join(directory, "bun.lock"),
        JSON.stringify({
          packages: {
            "@clockwork-kitten/canon": [
              "@clockwork-kitten/canon@0.1.0",
              "",
              {},
              SRI,
            ],
          },
        }),
      );
      const effectivePolicy = makeEffectivePolicy();
      const lock = makeLock(effectivePolicy.effectivePolicyHash);
      const nodeMajor = Number.parseInt(
        process.versions.node.split(".")[0] ?? "",
        10,
      );
      if (nodeMajor === 24 || nodeMajor === 26) {
        lock.environment.nodeMajor = nodeMajor;
      }
      if (process.platform === "linux" || process.platform === "darwin") {
        lock.environment.operatingSystem = process.platform;
      }
      writeFileSync(join(directory, "lock.json"), JSON.stringify(lock));
      writeFileSync(
        join(directory, "policy.json"),
        JSON.stringify(effectivePolicy),
      );
      const exitCode = await runCheck(
        [
          "--lock",
          "lock.json",
          "--policy",
          "policy.json",
          "--profile",
          "static",
          "--json",
        ],
        directory,
      );
      const standalone = JSON.parse(
        stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ) as EngineResult;
      const config = await resolveConfig({ cwd: directory });
      const integrated = await checkDocumentation({
        command: standalone.command,
        effectivePolicy,
        engine: standalone.engine,
        environment: standalone.environment,
        files: ["README.md"],
        lock,
        markdownlint: config.markdownlint,
        profile: standalone.profile,
        referenceIgnore: config.references.ignore,
        repository: standalone.repository,
        repositoryRoot: directory,
        runId: standalone.runId,
        scope: standalone.scope,
      });

      expect(standalone.findings).not.toHaveLength(0);
      expect(standalone.findings).toEqual(integrated.findings);
      expect(standalone.classification).toBe(integrated.classification);
      expect(standalone.completionState).toBe(integrated.completionState);
      expect(exitCode).toBe(standalone.classification === "fail" ? 1 : 0);

      stdout.mockClear();
      const overriddenExitCode = await runCheck(
        [
          "--lock",
          "lock.json",
          "--policy",
          "policy.json",
          "--profile",
          "static",
          "--no-references",
          "--json",
        ],
        directory,
      );
      const overriddenStandalone = JSON.parse(
        stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ) as EngineResult;
      const overriddenIntegrated = await checkDocumentation({
        command: overriddenStandalone.command,
        effectivePolicy,
        engine: overriddenStandalone.engine,
        environment: overriddenStandalone.environment,
        files: ["README.md"],
        lock,
        markdownlint: config.markdownlint,
        references: false,
        profile: overriddenStandalone.profile,
        referenceIgnore: config.references.ignore,
        repository: overriddenStandalone.repository,
        repositoryRoot: directory,
        runId: overriddenStandalone.runId,
        scope: overriddenStandalone.scope,
      });

      expect(overriddenExitCode).toBe(1);
      expect(overriddenStandalone.findings).toEqual(
        overriddenIntegrated.findings,
      );
      expect(overriddenStandalone).toMatchObject({
        classification: "fail",
        completionState: "integrity-failure",
      });
      writeFileSync(
        join(directory, "bun.lock"),
        JSON.stringify({ packages: {} }),
      );
      const errors = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      try {
        expect(
          await runCheck(
            [
              "--lock",
              "lock.json",
              "--policy",
              "policy.json",
              "--profile",
              "static",
              "--json",
            ],
            directory,
          ),
        ).toBe(2);
        expect(errors).toHaveBeenCalledWith(
          expect.stringContaining(
            "Cannot verify installed Canon package integrity from bun.lock",
          ),
        );
      } finally {
        errors.mockRestore();
      }
      if (
        (nodeMajor === 24 || nodeMajor === 26) &&
        (process.platform === "linux" || process.platform === "darwin") &&
        !process.versions.bun
      ) {
        expect(standalone.completionState).toBe("complete");
      }
    } finally {
      stdout.mockRestore();
      vi.unstubAllEnvs();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("fails locked checks whose result-changing options are outside the lock", async () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-locked-options-"));
    try {
      writeFileSync(join(directory, "README.md"), "plain text\n");
      const result = await checkDocumentation({
        ...makeOptions(),
        files: ["README.md"],
        markdownlint: { MD041: false },
        references: false,
        repositoryRoot: directory,
      });

      expect(result.classification).toBe("fail");
      expect(result.completionState).toBe("integrity-failure");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("binds locked Canon configuration to its normalized lock input", async () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-locked-config-"));
    try {
      writeFileSync(join(directory, "README.md"), "# Valid\n");
      writeFileSync(
        join(directory, "canon.config.jsonc"),
        '{"references":{"ignore":[]}}',
      );
      const lock = makeLock();
      lock.effectivePolicyInputs.push({
        contentHash: createHash("sha256")
          .update('{"references":{"ignore":[]}}')
          .digest("hex"),
        inputId: "canon.config.jsonc",
        kind: "repository-config",
      });
      const resolved = await resolveConfig({ cwd: directory, stable: true });
      const repositoryConfig = resolved.config;
      if (!repositoryConfig) {
        throw new Error("Canon config was not resolved");
      }
      const options = {
        ...makeOptions(undefined, lock),
        files: ["README.md"],
        markdownlint: resolved.markdownlint,
        references: true,
        referenceIgnore: resolved.references.ignore,
        repositoryConfig: {
          content: repositoryConfig,
          inputId: "canon.config.jsonc",
        },
        repositoryRoot: directory,
      };

      const valid = await checkDocumentation(options);
      lock.effectivePolicyInputs[0]!.contentHash = "b".repeat(64);
      const tampered = await checkDocumentation(options);

      expect(valid.completionState).toBe("complete");
      expect(tampered.completionState).toBe("integrity-failure");
      expect(tampered.classification).toBe("fail");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("fails when the selected profile differs from the effective policy", () => {
    const result = createCanonicalResult({
      ...makeOptions(),
      profile: "full",
    });

    expect(result).toMatchObject({
      classification: "fail",
      completionState: "compatibility-failure",
    });
  });

  it("rejects duplicate Crux instances and mismatched effective-policy hashes", () => {
    const lock = makeLock();
    lock.components.tools.push({
      capabilities: [],
      componentId: "duplicate-crux",
      manifestHash: null,
      package: packageRecord(
        "@clockwork-kitten/crux",
        "0.1.0-alpha.2",
        CRUX_PACKAGE_INTEGRITY,
      ),
      role: "tool",
      verdictProducing: false,
    });
    const duplicate = createCanonicalResult(makeOptions(undefined, lock));
    const hashMismatch = createCanonicalResult({
      ...makeOptions(),
      effectivePolicy: {
        ...makeEffectivePolicy(),
        effectivePolicyHash: "b".repeat(64),
      },
    });

    expect(duplicate.completionState).toBe("compatibility-failure");
    expect(hashMismatch.completionState).toBe("compatibility-failure");
  });

  it("marks unsupported lock environments and wrong Canon manifests non-passing", () => {
    const environmentMismatch = makeLock();
    environmentMismatch.environment.nodeMajor = 26;
    const unsupported = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), environmentMismatch),
    );
    const bunVerdict = createCanonicalResult({
      ...makeOptions(),
      environment: { ...environment, verdictRuntime: "bun" },
    });
    const manifestMismatch = makeLock();
    manifestMismatch.components.canon.manifestHash = "b".repeat(64);
    const packageVersionMismatch = makeLock();
    packageVersionMismatch.components.canon.package.version = "0.2.0";
    const packageRegistryMismatch = makeLock();
    packageRegistryMismatch.components.canon.package.registryUrl =
      "https://registry.npmjs.org/";
    const invalidPackageIntegrity = makeLock();
    invalidPackageIntegrity.components.canon.package.integrity = "not-sri";
    const incompatible = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), manifestMismatch),
    );
    const packageVersionIncompatible = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), packageVersionMismatch),
    );
    const packageRegistryIncompatible = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), packageRegistryMismatch),
    );
    const invalidIntegrityIncompatible = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), invalidPackageIntegrity),
    );
    const wrongEngineVersion = createCanonicalResult({
      ...makeOptions(),
      engine: { ...engine, version: "0.2.0" },
    });

    expect(unsupported).toMatchObject({
      classification: "fail",
      completionState: "unsupported",
    });
    expect(bunVerdict).toMatchObject({
      classification: "fail",
      completionState: "unsupported",
    });
    expect(incompatible).toMatchObject({
      classification: "fail",
      completionState: "compatibility-failure",
    });
    expect(packageVersionIncompatible.completionState).toBe(
      "compatibility-failure",
    );
    expect(packageRegistryIncompatible.completionState).toBe(
      "compatibility-failure",
    );
    expect(invalidIntegrityIncompatible.completionState).toBe(
      "compatibility-failure",
    );
    expect(wrongEngineVersion.completionState).toBe("compatibility-failure");
  });

  it("redacts token evidence and rejects non-repository paths", () => {
    const ruleId = "crux/docs/markdown-format";
    const diagnostic = makeDiagnostic(ruleId);
    const result = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), makeLock(), [
        {
          ...diagnostic,
          evidenceIdentity: "ghp_abcdefghijklmnopqrstuvwxyz",
          structuralAnchor: "reference:ghp_abcdefghijklmnopqrstuvwxyz",
          remediation: "Remove token=example-secret",
          path: "docs/ghp_abcdefghijklmnopqrstuvwxyz.md",
          summary: "Found token=example-secret",
        },
      ]),
    );

    expect(JSON.stringify(result)).not.toContain("example-secret");
    expect(JSON.stringify(result)).not.toContain(
      "ghp_abcdefghijklmnopqrstuvwxyz",
    );
    expect(result.findings[0]?.evidence.redactions).toContainEqual({
      category: "token-pattern",
      placeholder: expect.stringMatching(/^\[REDACTED:[a-f0-9]{64}\]$/),
    });
    const validate = resultValidator();
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
    expect(() =>
      createCanonicalResult(
        makeOptions(makeEffectivePolicy(), makeLock(), [
          { ...diagnostic, path: "../outside.md" },
        ]),
      ),
    ).toThrow(/repository-relative/);
    expect(() =>
      createCanonicalResult(
        makeOptions(makeEffectivePolicy(), makeLock(), [
          { ...diagnostic, path: "C:\\outside.md" },
        ]),
      ),
    ).toThrow(/repository-relative/);
  });

  it("bounds UTF-8 evidence and sorts findings by repository path", () => {
    const effectivePolicy = makeEffectivePolicy();
    effectivePolicy.profile = {
      ...effectivePolicy.profile,
      evidenceLimits: {
        ...effectivePolicy.profile.evidenceLimits,
        perFindingBytes: 2,
      },
    };
    effectivePolicy.effectivePolicyHash = hashEffectivePolicy({
      policy: effectivePolicy.policy,
      profile: effectivePolicy.profile,
    });
    const first = makeDiagnostic("crux/docs/markdown-format");
    const result = createCanonicalResult(
      makeOptions(
        effectivePolicy,
        makeLock(effectivePolicy.effectivePolicyHash),
        [
          { ...first, path: "z.md", summary: "z" },
          { ...first, path: "a.md", summary: "éabc" },
        ],
      ),
    );

    expect(result.findings.map((finding) => finding.location.path)).toEqual([
      "a.md",
      "z.md",
    ]);
    expect(result.findings[0]?.evidence).toMatchObject({
      byteLength: 2,
      summary: "é",
      truncated: true,
    });

    effectivePolicy.profile.evidenceLimits.perFindingBytes = 1;
    effectivePolicy.effectivePolicyHash = hashEffectivePolicy({
      policy: effectivePolicy.policy,
      profile: effectivePolicy.profile,
    });
    const splitCharacter = createCanonicalResult(
      makeOptions(
        effectivePolicy,
        makeLock(effectivePolicy.effectivePolicyHash),
        [{ ...first, summary: "éabc" }],
      ),
    );
    expect(splitCharacter.findings[0]?.evidence).toMatchObject({
      byteLength: 1,
      summary: "?",
      truncated: true,
    });
    const validate = resultValidator();
    expect(
      validate(splitCharacter),
      JSON.stringify(validate.errors),
    ).toBe(true);
  });

  it("excludes source-code comment files from documentation scanning", () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-contract-"));
    writeFileSync(join(directory, "README.md"), "# Valid\n");
    writeFileSync(join(directory, "source.ts"), "// no heading\n");
    expect(
      selectDocumentationFiles(["README.md", "source.ts", "src/comments.md"]),
    ).toEqual(["README.md", "src/comments.md"]);
    rmSync(directory, { force: true, recursive: true });
  });

  it("does not parse or lint source-language comment files", async () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-source-comment-"));
    try {
      mkdirSync(join(directory, "src"));
      writeFileSync(join(directory, "src", "comment.ts"), "// no heading\n");
      const effectivePolicy = makeEffectivePolicy();
      effectivePolicy.profile = {
        ...effectivePolicy.profile,
        ci: false,
        profileId: "local",
      };
      effectivePolicy.effectivePolicyHash = hashEffectivePolicy({
        policy: effectivePolicy.policy,
        profile: effectivePolicy.profile,
      });
      const result = await checkDocumentation({
        ...makeOptions(effectivePolicy),
        lock: undefined,
        files: ["src/comment.ts"],
        markdownlint: { default: true },
        references: true,
        repositoryRoot: directory,
      });

      expect(result.findings).toEqual([]);
      expect(result.completionState).toBe("unlocked");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("rejects out-of-repository documentation before reading it", async () => {
    await expect(
      checkDocumentation({
        ...makeOptions(),
        files: ["../outside.md"],
        markdownlint: { default: true },
        repositoryRoot: process.cwd(),
      }),
    ).rejects.toThrow(/repository-relative/);
  });

  it("fails legacy Markdown suppressions without treating fenced examples as directives", async () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-suppressions-"));
    try {
      const effectivePolicy = makeEffectivePolicy();
      writeFileSync(
        join(directory, "README.md"),
        "# Heading\n\n<!-- markdownlint-disable MD041 -->\n",
      );
      writeFileSync(
        join(directory, "example.md"),
        "# Example\n\n```markdown\n<!-- markdownlint-disable MD041 -->\n```\n",
      );
      const result = await checkDocumentation({
        ...makeOptions(effectivePolicy),
        files: ["README.md", "example.md"],
        markdownlint: { default: true },
        references: false,
        repositoryRoot: directory,
      });

      expect(result.classification).toBe("fail");
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          kind: "integrity",
          state: "integrity-failure",
          location: expect.objectContaining({ path: "README.md" }),
        }),
      );
      expect(
        result.findings.some(
          (finding) =>
            finding.kind === "integrity" &&
            finding.location.path === "example.md",
        ),
      ).toBe(false);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("maps broken Markdown references to the Canon reference rule", async () => {
    const directory = mkdtempSync(join(tmpdir(), "canon-reference-api-"));
    try {
      writeFileSync(
        join(directory, "README.md"),
        "# Valid\n\n[Missing](missing.md)\n",
      );
      const effectivePolicy = makeEffectivePolicy();
      effectivePolicy.profile = {
        ...effectivePolicy.profile,
        ci: false,
        profileId: "local",
      };
      effectivePolicy.effectivePolicyHash = hashEffectivePolicy({
        policy: effectivePolicy.policy,
        profile: effectivePolicy.profile,
      });
      const options = {
        ...makeOptions(effectivePolicy),
        lock: undefined,
        files: ["README.md"],
        markdownlint: { default: true },
        repositoryRoot: directory,
      };
      const withReferences = await checkDocumentation(options);
      const withoutReferences = await checkDocumentation({
        ...options,
        references: false,
      });

      expect(withReferences.findings).toHaveLength(1);
      expect(withReferences.findings[0]).toMatchObject({
        ruleId: "crux/docs/reference-integrity",
        state: "proposed",
      });
      expect(withoutReferences.findings).toEqual([]);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});
