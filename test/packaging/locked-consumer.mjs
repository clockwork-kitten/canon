import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

import {
  CANON_EXISTING_BEHAVIOR,
  CRUX_PACKAGE_INTEGRITY,
  checkDocumentation,
  getManifest,
  hashEffectivePolicy,
  resolveConfig,
} from "@clockwork-kitten/canon";

const [cliPath, packageManagerLock, canonIntegrity, source] =
  process.argv.slice(2);
const manifest = getManifest();
const cruxVersion = "0.1.0-alpha.3";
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
assert.ok(canonIntegrity, "Packed Canon SRI is provided");
const packageRecord = (name, version, integrity = testIntegrity) => ({
  integrity,
  name,
  registryUrl: "https://registry.npmjs.org/",
  version,
});
const environment = {
  nodeMajor: Number.parseInt(process.versions.node.split(".", 1)[0], 10),
  operatingSystem: process.platform,
  packageManagerLock,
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
        cruxVersion,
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
    cruxVersion,
    CRUX_PACKAGE_INTEGRITY,
  ),
  repository: { declaredShape: "typescript-package", profile: "static" },
  schemaMajors: { lock: 1, policy: 1, result: 1 },
  schemaVersion: "1.0.0",
};

writeFileSync("policy.json", JSON.stringify(effectivePolicy));
const config = await resolveConfig({ cwd: process.cwd(), stable: true });

// Local tarballs have no registry record. Only simulate that record for the
// pre-publication parity fixture; public checks must use untouched real locks.
function writeRegistryFixture() {
  if (packageManagerLock === "bun.lock") {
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
    writeFileSync(
      "package-lock.json",
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "packed-consumer" },
          "node_modules/@clockwork-kitten/canon": {
            version: manifest.package.version,
            resolved: `https://registry.npmjs.org/@clockwork-kitten/canon/-/canon-${manifest.package.version}.tgz`,
            integrity: canonIntegrity,
          },
        },
      }),
    );
  }
}

async function runParity() {
  if (source === "packed") writeRegistryFixture();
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
    `${source} ${lock.bundleId} ${packageManagerLock} CLI/API pass, complete under Node ${process.version} ${process.platform}\n`,
  );
}

await runParity();

const cliExecutable = join(
  process.cwd(),
  "node_modules",
  "@clockwork-kitten",
  "canon",
  "dist",
  "cli",
  "main.js",
);
const originalExecutable = readFileSync(cliExecutable);
try {
  writeFileSync(
    cliExecutable,
    `${originalExecutable}\n// modified executable\n`,
  );
  const tampered = spawnSync(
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
  assert.equal(tampered.status, 2);
  assert.match(tampered.stderr, /do not match package-manager lock integrity/);
} finally {
  writeFileSync(cliExecutable, originalExecutable);
}
