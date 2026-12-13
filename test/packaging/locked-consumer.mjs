import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

import {
  CANON_EXISTING_BEHAVIOR,
  CRUX_PACKAGE_INTEGRITY,
  checkDocumentation,
  getManifest,
  hashEffectivePolicy,
  resolveConfig,
} from "@clockwork-kitten/canon";

const cliPath = process.argv[2];
const manifest = getManifest();
const profile = CANON_EXISTING_BEHAVIOR.profiles.find(
  (candidate) => candidate.profileId === "static",
);
assert.ok(profile, "Crux static profile is available");
const policyInputs = {
  policy: CANON_EXISTING_BEHAVIOR,
  profile,
};
const effectivePolicy = {
  ...policyInputs,
  effectivePolicyHash: hashEffectivePolicy(policyInputs),
};
const testIntegrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
const canonIntegrity = process.env.CANON_PACKED_INTEGRITY;
assert.ok(canonIntegrity, "Packed Canon SRI is provided");
const packageRecord = (name, version, integrity = testIntegrity) => ({
  integrity,
  name,
  registryUrl:
    name === "@clockwork-kitten/canon"
      ? "https://npm.pkg.github.com/"
      : "https://registry.npmjs.org/",
  version,
});
const environment = {
  nodeMajor: Number.parseInt(process.versions.node.split(".", 1)[0], 10),
  operatingSystem: process.platform,
  packageManagerLock: "bun.lock",
  verdictRuntime: "node",
};
const lock = {
  bundleId: "canon-packed-test",
  capabilities: [],
  components: {
    canon: {
      capabilities: [],
      componentId: "canon",
      manifestHash: manifest.manifestHash,
      package: packageRecord(
        "@clockwork-kitten/canon",
        manifest.package.version,
        canonIntegrity,
      ),
      role: "engine",
      verdictProducing: true,
    },
    conform: {
      capabilities: [],
      componentId: "conform",
      manifestHash: "a".repeat(64),
      package: packageRecord("@clockwork-kitten/conform", "0.1.0"),
      role: "orchestrator",
      verdictProducing: true,
    },
    crucible: {
      capabilities: [],
      componentId: "crucible",
      manifestHash: "a".repeat(64),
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
  effectivePolicyHash: effectivePolicy.effectivePolicyHash,
  effectivePolicyInputs: [],
  environment,
  policyPackage: packageRecord(
    "@clockwork-kitten/crux",
    "0.1.0-alpha.2",
    CRUX_PACKAGE_INTEGRITY,
  ),
  repository: { declaredShape: "typescript-package", profile: "static" },
  schemaMajors: { lock: 1, policy: 1, result: 1 },
  schemaVersion: "1.0.0",
};

writeFileSync("README.md", "# Packed consumer\n");
writeFileSync("policy.json", JSON.stringify(effectivePolicy));
const config = await resolveConfig({ cwd: process.cwd(), stable: true });

async function runParity(packageManagerLock) {
  lock.environment.packageManagerLock = packageManagerLock;
  if (packageManagerLock === "bun.lock") {
    rmSync("package-lock.json", { force: true });
    writeFileSync(
      "bun.lock",
      JSON.stringify({
        packages: {
          "@clockwork-kitten/canon": [
            `@clockwork-kitten/canon@${manifest.package.version}`,
            "",
            {},
            canonIntegrity,
          ],
        },
      }),
    );
  } else {
    rmSync("bun.lock", { force: true });
    writeFileSync(
      "package-lock.json",
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "packed-consumer" },
          "node_modules/@clockwork-kitten/canon": {
            version: manifest.package.version,
            resolved:
              "https://npm.pkg.github.com/@clockwork-kitten/canon/-/canon.tgz",
            integrity: canonIntegrity,
          },
        },
      }),
    );
  }
  writeFileSync("lock.json", JSON.stringify(lock));

  const standaloneOutput = execFileSync(
    process.execPath,
    [
      cliPath,
      "check",
      "--lock",
      "lock.json",
      "--policy",
      "policy.json",
      "--profile",
      "static",
      "--json",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, GITHUB_SHA: "a".repeat(40) },
    },
  );
  const standalone = JSON.parse(standaloneOutput);
  const integrated = await checkDocumentation({
    command: standalone.command,
    effectivePolicy,
    engine: standalone.engine,
    environment: standalone.environment,
    files: ["README.md"],
    lock,
    markdownlint: config.markdownlint,
    profile: standalone.profile,
    references: true,
    referenceIgnore: config.references.ignore,
    repository: standalone.repository,
    repositoryRoot: process.cwd(),
    runId: standalone.runId,
    scope: standalone.scope,
  });

  assert.deepEqual(
    {
      classification: standalone.classification,
      completionState: standalone.completionState,
      findings: standalone.findings,
    },
    {
      classification: integrated.classification,
      completionState: integrated.completionState,
      findings: integrated.findings,
    },
  );
  assert.equal(standalone.completionState, "complete");
  assert.equal(standalone.classification, "pass");
  process.stdout.write(
    `packed locked ${packageManagerLock} CLI/API parity passed under Node ${environment.nodeMajor}\n`,
  );
}

await runParity("bun.lock");
await runParity("package-lock.json");
