import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { name, version } from "../../package.json";

type Reply =
  "current" | "stale" | "other" | "unpublished" | "hang" | "corrupt" | number;
const archive = `/${name}/-/canon-${version}.tgz`;

async function exercise(phases: string[], replies: Reply[]) {
  const cwd = mkdtempSync(join(tmpdir(), "canon-registry-"));
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    BUN_CONFIG_HTTP_RETRY_COUNT: "1",
  };
  const requests: string[] = [];
  let integrity: string;
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? "");
    requests.push(`${req.method} ${path}`);
    if (path === archive) {
      if (replies[0] === "corrupt") {
        replies.shift();
        res.end("corrupt");
      } else res.end(readFileSync(join(cwd, "package.tgz")));
      return;
    }
    const reply = replies.shift() ?? 500;
    if (reply === "hang") return;
    res.writeHead(typeof reply === "number" ? reply : 200, {
      "Content-Type": "application/json",
    });
    const visible = reply === "current" ? version : "0.0.1";
    const id = reply === "other" ? "other" : name;
    res.end(
      JSON.stringify({
        _id: id,
        name: id,
        "dist-tags": { latest: visible },
        time:
          reply === "unpublished"
            ? { unpublished: { time: "2026-01-01" } }
            : {},
        versions: {
          [visible]: {
            name: id,
            version: visible,
            dist: {
              tarball:
                (phases[0]?.endsWith("pack") && requests.length === 1
                  ? "https://registry.npmjs.org"
                  : `http://${req.headers.host}`) + archive,
              integrity,
              attestations: {
                provenance: { predicateType: "https://slsa.dev/provenance/v1" },
              },
            },
          },
        },
      }),
    );
  });
  try {
    mkdirSync(join(cwd, "package"));
    writeFileSync(
      join(cwd, "package/package.json"),
      JSON.stringify({ name, version }),
    );
    execFileSync("tar", ["-czf", "package.tgz", "package/package.json"], {
      cwd,
      env,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing registry port");
    const registry = `http://127.0.0.1:${address.port}/`;
    integrity =
      "sha512-" +
      createHash("sha512")
        .update(readFileSync(join(cwd, "package.tgz")))
        .digest("base64");
    const output = await promisify(execFile)(
      "bun",
      [
        resolve("test/packaging/registry-client.mjs"),
        registry,
        cwd,
        integrity,
        ...phases,
      ],
      { cwd, env, timeout: 25000 },
    ).then(
      ({ stdout }) => ({ stdout, failed: false }),
      (error) => {
        if (error.killed || error.code !== 1)
          throw new Error(`${requests}: ${error.stdout}`, { cause: error });
        return { stdout: String(error.stdout) + error.stderr, failed: true };
      },
    );
    const calls = output.stdout
      .split("\n")
      .filter((line) => line.startsWith('{"command":'))
      .map((line) => JSON.parse(line));
    return { ...output, requests, calls };
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

const metadata = `GET /${name}`;
describe("public resolution with real clients and a loopback registry", () => {
  it("recovers a stale npm view after pack without replaying the pack", async () => {
    const result = await exercise(
      ["pack", "provenance", "npm", "bun"],
      ["current", "stale", "current", "current", "current"],
    );
    expect(result.requests, result.stdout).toEqual([
      metadata,
      `GET ${archive}`,
      metadata,
      metadata,
      metadata,
      metadata,
    ]);
    expect(result.stdout).toContain(`No match found for version ${version}`);
    expect(
      result.calls[4].started - result.calls[3].started,
    ).toBeGreaterThanOrEqual(5999);
    expect(result.failed).toBe(false);
  }, 30000);

  it("retries only the stale lock client after provenance succeeds", async () => {
    const result = await exercise(
      ["provenance", "npm", "bun"],
      ["current", "stale", "current", "stale", "current"],
    );
    expect(result.requests, result.stdout).toEqual(Array(5).fill(metadata));
    expect(result.calls.map(({ command }) => command)).toEqual([
      "npm",
      "npm",
      "npm",
      "bun",
      "bun",
    ]);
    expect(result.stdout).toContain("ETARGET");
    expect(result.failed).toBe(false);
  }, 30000);

  it("stops on corrupt bytes even when the next download would succeed", async () => {
    const result = await exercise(
      ["pack", "provenance"],
      ["current", "corrupt", "current"],
    );
    expect(result.requests, result.stdout).toEqual([
      metadata,
      `GET ${archive}`,
    ]);
    expect(result.stdout).toContain("Public tarball integrity mismatch");
    expect(result.failed).toBe(true);
  });

  it.each([404, 401, "unpublished", "other"] as const)(
    "refuses view response %s immediately",
    async (reply) => {
      const result = await exercise(["provenance", "npm"], [reply]);
      expect(result.requests, result.stdout).toEqual([metadata]);
      expect(result.failed).toBe(true);
    },
  );

  it.each(["npm", "bun"])("does not allow hidden %s retries", async (phase) => {
    const result = await exercise([phase], [503]);
    expect(result.requests, result.stdout).toEqual([metadata]);
    expect(result.failed).toBe(true);
  });

  it("kills stalled offline pack with the time left after download", async () => {
    const result = await exercise(
      ["hang-pack", "provenance", "npm"],
      ["current"],
    );
    expect(result.requests, result.stdout).toEqual([
      metadata,
      `GET ${archive}`,
    ]);
    expect(result.calls).toHaveLength(3);
    const hung = result.calls[2];
    expect(hung).toMatchObject({
      command: "npm",
      operation: "pack",
      signal: "SIGKILL",
      code: "ETIMEDOUT",
    });
    expect(hung.timeout).toBeLessThanOrEqual(2050);
    expect(hung.duration).toBeGreaterThanOrEqual(hung.timeout - 50);
    expect(hung.duration).toBeLessThan(hung.timeout + 1500);
    expect(result.failed).toBe(true);
  }, 10000);

  it("kills a hung Bun read within the remaining shared budget", async () => {
    const result = await exercise(
      ["provenance", "hang", "npm"],
      ["current", "hang"],
    );
    expect(result.requests, result.stdout).toEqual([metadata, metadata]);
    const hung = result.calls[1];
    expect(hung).toMatchObject({ signal: "SIGKILL", code: "ETIMEDOUT" });
    expect(hung.timeout).toBeLessThanOrEqual(2050);
    expect(hung.duration).toBeGreaterThanOrEqual(hung.timeout - 50);
    expect(hung.duration).toBeLessThan(hung.timeout + 1500);
    expect(result.failed).toBe(true);
  }, 10000);
});
