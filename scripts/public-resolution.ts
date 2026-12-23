import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import pkg from "../package.json" with { type: "json" };

const registry = "https://registry.npmjs.org/";
const candidate = `${pkg.name}@${pkg.version}`;
const target = registry + candidate;
const tarball = `${registry}${pkg.name}/-/canon-${pkg.version}.tgz`;
const budget = 180_000;
const spacing = 6_000;
const maxAttempts = 31;

type Phase = "manifest" | "tarball" | "pack" | "provenance" | "npm" | "bun";

function request(phase: Phase, cwd: string, timeout: number) {
  if (phase === "pack") {
    return spawnSync(
      "npm",
      ["pack", "./candidate.tgz", "--offline", "--ignore-scripts", "--json"],
      { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL" },
    );
  }
  if (phase === "tarball") {
    // Remote npm pack retries corrupt downloads inside pacote, even with fetch-retries=0.
    return spawnSync(
      "curl",
      [
        "--disable",
        "--silent",
        "--fail",
        "--retry",
        "0",
        "--output",
        "candidate.tgz",
        "--write-out",
        "%{http_code}",
        tarball,
      ],
      { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL" },
    );
  }
  const commands = {
    manifest: [
      "view",
      candidate,
      "name",
      "version",
      "dist.tarball",
      "dist.integrity",
    ],
    provenance: [
      "view",
      candidate,
      "dist.attestations.provenance.predicateType",
    ],
    npm: ["install", "--package-lock-only", "--no-audit", "--no-fund"],
    bun: ["install", "--lockfile-only", "--no-cache", "--no-progress"],
  };
  const bun = phase === "bun";
  return spawnSync(
    bun ? "bun" : "npm",
    [
      ...commands[phase],
      `--registry=${registry}`,
      "--ignore-scripts",
      ...(bun
        ? []
        : [
            `--@clockwork-kitten:registry=${registry}`,
            "--prefer-online",
            "--no-update-notifier",
            "--fetch-retries=0",
            `--fetch-timeout=${timeout}`,
            "--json",
            "--loglevel=silent",
          ]),
    ],
    {
      cwd,
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      env: bun
        ? { ...process.env, BUN_CONFIG_HTTP_RETRY_COUNT: "0" }
        : process.env,
    },
  );
}

function failure(phase: Phase, result: ReturnType<typeof request>): string {
  if (phase === "pack") return "offline pack failed";
  if (phase === "tarball") return "tarball download failed";
  if (result.error || result.signal || result.status !== 1)
    return result.error &&
      "code" in result.error &&
      result.error.code === "ETIMEDOUT"
      ? "timeout"
      : "client failure";
  if (phase === "bun") {
    if (!/^bun install v[\d.]+ \([a-f0-9]+\)$/.test(result.stdout.trim()))
      return "ambiguous Bun failure";
    const errors = result.stderr
      .trim()
      .split("\n")
      .filter(
        (line) =>
          !/^(Resolving dependencies|Resolved, downloaded and extracted \[\d+\])$/.test(
            line,
          ),
      );
    return errors.length === 2 &&
      errors[0] ===
        `error: No version matching "${pkg.version}" found for specifier "${pkg.name}" (but package exists)` &&
      errors[1] === `error: ${candidate} failed to resolve`
      ? "exact version absent"
      : "Bun resolution failed";
  }
  if (result.stderr.trim()) return "ambiguous npm failure";
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    return "invalid npm diagnostic";
  }
  const error = report?.error;
  if (
    !error ||
    Object.keys(report).length !== 1 ||
    Object.keys(error).length !== 3
  )
    return "ambiguous npm failure";
  // npm view synthesizes this E404 after reading a packument without the version.
  // A registry HTTP 404, unpublish or permission failure has a different summary.
  if (
    (phase === "manifest" || phase === "provenance") &&
    error.code === "E404" &&
    error.summary === `No match found for version ${pkg.version}` &&
    typeof error.detail === "string" &&
    [
      `'${candidate}' is not in this registry.`,
      `The requested resource '${candidate}' could not be found or you do not have permission to access it.`,
    ].some(
      (message) =>
        error.detail.trim() ===
        `${message}\n\nNote that you can also install from a\ntarball, folder, http url, or git url.`,
    )
  )
    return "exact version absent";
  if (
    error.code === "ETARGET" &&
    error.summary === `No matching version found for ${candidate}.` &&
    error.detail ===
      "In most cases you or one of your dependencies are requesting a package version that doesn't exist."
  )
    return "exact version absent";
  return ["E401", "E403", "E404", "EINTEGRITY", "ETARGET", "EAUTH"].includes(
    error.code,
  )
    ? `npm ${error.code}`
    : "npm resolution failed";
}

export async function publicPack(
  resolve: ReturnType<typeof publicResolution>,
  cwd: string,
  expectedIntegrity: string,
): Promise<string> {
  const manifest = JSON.parse(await resolve("manifest", cwd));
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.ok(
    manifest["dist.tarball"] === tarball,
    "Unexpected public tarball URL",
  );
  assert.equal(manifest["dist.integrity"], expectedIntegrity);
  assert.equal(
    await resolve("tarball", cwd),
    "200",
    "Expected a direct tarball response",
  );
  const digest = createHash("sha512")
    .update(readFileSync(join(cwd, "candidate.tgz")))
    .digest("base64");
  assert.equal(
    `sha512-${digest}`,
    expectedIntegrity,
    "Public tarball integrity mismatch",
  );
  return resolve("pack", cwd);
}

export function publicResolution(publishedTarget: string | undefined) {
  assert.equal(pkg.publishConfig.registry, registry);
  assert.equal(pkg.name, "@clockwork-kitten/canon");
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-alpha\.\d+)?$/);
  if (publishedTarget !== target)
    throw new Error("Unconfirmed public package target");

  const now = () => performance.now();
  const start = now();
  const deadline = start + budget;
  let attempts = 0;
  let next = start;
  return async (phase: Phase, cwd: string): Promise<string> => {
    const context = () =>
      `${target} ${phase} attempt=${attempts} elapsed=${Math.floor(now() - start)}ms`;
    let last = "resolution deadline";
    while (attempts < maxAttempts && next < deadline) {
      while (now() < next) await sleep(Math.ceil(next - now()));
      const started = now();
      const remaining = Math.floor(deadline - started);
      if (remaining <= 0) break;
      attempts++;
      next = started + spacing;
      const result = request(phase, cwd, remaining);
      process.stdout.write(
        `${context()} start=${Math.floor(started - start)}ms\n`,
      );
      if (now() >= deadline) {
        last = "resolution timeout";
        break;
      }
      if (!result.error && result.status === 0) return result.stdout.trim();
      last = failure(phase, result);
      if (last !== "exact version absent")
        throw new Error(`${context()}: ${last}`);
    }
    throw new Error(`${context()}: budget exhausted (${last})`);
  };
}
