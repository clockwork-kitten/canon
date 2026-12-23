import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import pkg from "../package.json" with { type: "json" };

const registry = "https://registry.npmjs.org/";
const candidate = `${pkg.name}@${pkg.version}`;
const target = registry + candidate;
const budget = 180_000;
const spacing = 6_000;
const maxAttempts = 31;

type Phase = "pack" | "provenance" | "npm" | "bun";

function request(phase: Phase, cwd: string, timeout: number) {
  const commands = {
    pack: ["pack", candidate],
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
            "--fetch-retries=0",
            `--fetch-timeout=${timeout}`,
            "--json",
            "--loglevel=silent",
          ]),
    ],
    { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL" },
  );
}

function failure(phase: Phase, result: ReturnType<typeof request>): string {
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
    error?.code === "ETARGET" &&
    error.summary === `No matching version found for ${candidate}.` &&
    error.detail ===
      "In most cases you or one of your dependencies are requesting a package version that doesn't exist." &&
    Object.keys(report).length === 1 &&
    Object.keys(error).length === 3
  )
    return "exact version absent";
  return ["E401", "E403", "E404", "EINTEGRITY", "ETARGET", "EAUTH"].includes(
    error?.code,
  )
    ? `npm ${error.code}`
    : "npm resolution failed";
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
