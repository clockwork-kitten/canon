import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import pkg from "../package.json" with { type: "json" };

const candidate = `${pkg.name}@${pkg.version}`;
const published = process.argv.includes("--public");
const expectedIntegrity = process.env.CANON_EXPECTED_INTEGRITY;
if (published) {
  assert.ok(
    expectedIntegrity,
    "Set CANON_EXPECTED_INTEGRITY to the candidate SRI",
  );
}
const root = mkdtempSync(join(tmpdir(), "canon-packed-consumer-"));
const registry = `--registry=${pkg.publishConfig.registry}`;

function run(cwd: string, command: string, ...args: string[]): string {
  return execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
}

function pack() {
  if (!published) run(process.cwd(), "bun", "run", "build:package");
  const output = run(
    process.cwd(),
    "npm",
    "pack",
    ...(published ? [candidate, registry] : []),
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    root,
  );
  const [packed] = JSON.parse(output) as {
    id: string;
    filename: string;
    integrity: string;
    files: { path: string }[];
  }[];
  assert.equal(packed?.id, candidate);
  assert.match(packed.integrity, /^sha512-/);
  for (const { path } of packed.files) {
    assert.match(
      path,
      /^(?:LICENSE|README\.md|package\.json|dist\/.+(?:\.js|\.d\.ts))$/,
    );
  }
  if (published) {
    assert.equal(
      packed.integrity,
      expectedIntegrity,
      "Public tarball must match the release candidate SRI",
    );
    const provenance = run(
      root,
      "npm",
      "view",
      candidate,
      "dist.attestations.provenance.predicateType",
      registry,
    );
    assert.match(provenance, /^https:\/\/slsa\.dev\/provenance\//);
  }
  process.stdout.write(`${packed.id} ${packed.integrity}\n`);
  return packed;
}

function testConsumer(manager: "npm" | "bun", packed: ReturnType<typeof pack>) {
  const cwd = join(root, manager);
  mkdirSync(cwd);
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        [pkg.name]: published ? pkg.version : `file:../${packed.filename}`,
      },
    }),
  );
  const lock = manager === "npm" ? "package-lock.json" : "bun.lock";
  run(
    cwd,
    manager,
    "install",
    manager === "npm" ? "--package-lock-only" : "--lockfile-only",
    "--ignore-scripts",
    registry,
  );
  const before = readFileSync(join(cwd, lock));
  if (manager === "npm") {
    run(cwd, "npm", "ci", "--ignore-scripts", "--no-audit", registry);
    if (published) {
      process.stdout.write(
        `${run(cwd, "npm", "audit", "signatures", registry)}\n`,
      );
    }
  } else {
    run(
      cwd,
      "bun",
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--backend=copyfile",
      registry,
    );
  }
  assert.deepEqual(readFileSync(join(cwd, lock)), before);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `import { getManifest, type CanonManifest } from "${pkg.name}";
const manifest: CanonManifest = getManifest();
// @ts-expect-error the declaration must not degrade to any
manifest.missingProperty;
`,
  );
  run(
    cwd,
    join(process.cwd(), "node_modules/.bin/tsc"),
    "--noEmit",
    "--strict",
    "--module",
    "NodeNext",
    "--target",
    "ES2022",
    "consumer.mts",
  );
  const bin = join(cwd, "node_modules/.bin/canon");
  writeFileSync(join(cwd, "README.md"), "# Packed consumer\n");
  const result = JSON.parse(
    execFileSync(bin, ["check", "--profile", "local", "--json"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GITHUB_SHA: "a".repeat(40) },
    }),
  );
  assert.equal(result.classification, "pass");
  assert.equal(result.environment.verdictRuntime, "node");
  assert.equal(result.environment.packageManagerLock, lock);
  function expectUnsupported(command: string, ...args: string[]) {
    const rejected = spawnSync(command, args, { cwd, encoding: "utf8" });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Unsupported Canon runtime/);
  }
  expectUnsupported("bun", bin, "check");
  for (const override of [
    'Object.defineProperty(process, "platform", {value:"win32"})',
    'Object.defineProperty(process.versions, "node", {value:"22.0.0"})',
  ]) {
    expectUnsupported(
      "node",
      "--input-type=module",
      "-e",
      `${override}; await import("${pkg.name}")`,
    );
  }
  copyFileSync(
    "test/packaging/locked-consumer.mjs",
    join(cwd, "locked-consumer.mjs"),
  );
  const parity = run(
    cwd,
    "node",
    "locked-consumer.mjs",
    bin,
    lock,
    packed.integrity,
    published ? "public" : "packed",
  );
  process.stdout.write(`${parity}\n`);
}

try {
  const packed = pack();
  testConsumer("npm", packed);
  testConsumer("bun", packed);
} finally {
  rmSync(root, { force: true, recursive: true });
}
