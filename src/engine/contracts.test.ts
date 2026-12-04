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
  EngineResult,
  Policy,
  PolicyLock,
  RepositoryPolicy,
} from "@clockwork-kitten/crux/types";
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
    registryUrl: "https://registry.npmjs.org/",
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
  effectivePolicy = makeEffectivePolicy(),
  lock: PolicyLock | undefined = makeLock(effectivePolicy.effectivePolicyHash),
  diagnostics: CanonDiagnostic[] = [],
) {
  return {
    command: "check" as const,
    diagnostics,
    effectivePolicy,
    engine,
    environment,
    lock,
    profile: effectivePolicy.profile.profileId,
    repository: { revision: "a".repeat(40) },
    runId: "run-1",
    scope: { kind: "repository" as const, paths: [] },
  };
}

describe("Crux Canon contracts", () => {
  it("publishes the pinned Crux identity and every Canon vector", () => {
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

  it("rejects policy content that no longer matches its declared hash", () => {
    const effectivePolicy = makeEffectivePolicy();
    const policyHash = hashEffectivePolicy({
      policy: effectivePolicy.policy,
      profile: effectivePolicy.profile,
    });
    const lock = makeLock();
    lock.effectivePolicyHash = policyHash;
    const tamperedPolicy = {
      ...effectivePolicy,
      effectivePolicyHash: policyHash,
      policy: { ...effectivePolicy.policy, policyVersion: "tampered" },
    };
    const result = createCanonicalResult(makeOptions(tamperedPolicy, lock));

    expect(result.completionState).toBe("compatibility-failure");
    expect(result.classification).toBe("fail");
  });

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
    try {
      writeFileSync(join(directory, "README.md"), "Missing heading\n");
      writeFileSync(join(directory, "bun.lock"), "");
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
      if (
        (nodeMajor === 24 || nodeMajor === 26) &&
        (process.platform === "linux" || process.platform === "darwin") &&
        !process.versions.bun
      ) {
        expect(standalone.completionState).toBe("complete");
      }
    } finally {
      stdout.mockRestore();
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
    const incompatible = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), manifestMismatch),
    );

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
  });

  it("redacts token evidence and rejects non-repository paths", () => {
    const ruleId = "crux/docs/markdown-format";
    const diagnostic = makeDiagnostic(ruleId);
    const result = createCanonicalResult(
      makeOptions(makeEffectivePolicy(), makeLock(), [
        {
          ...diagnostic,
          evidenceIdentity: "ghp_abcdefghijklmnopqrstuvwxyz",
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
      placeholder: "[REDACTED]",
    });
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
      byteLength: 0,
      summary: "",
      truncated: true,
    });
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
