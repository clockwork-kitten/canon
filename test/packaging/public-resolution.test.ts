import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import pkg from "../../package.json";

const client = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  execFileSync: vi.fn(),
  elapsed: 0,
}));
vi.mock("node:child_process", () => client);
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    client.elapsed += ms;
  },
}));

const candidate = `${pkg.name}@${pkg.version}`;
const target = pkg.publishConfig.registry + candidate;
const integrity = `sha512-${createHash("sha512").update("archive").digest("base64")}`;
const manifest = {
  name: pkg.name,
  version: pkg.version,
  "dist.integrity": integrity,
  "dist.tarball": `${pkg.publishConfig.registry}${pkg.name}/-/canon-${pkg.version}.tgz`,
};
const packed = JSON.stringify([{ id: candidate, integrity, files: [] }]);
const trace: [string, number, number][] = [];
const publish = vi.fn(() => {
  vi.stubEnv("CANON_PUBLISHED_TARGET", target);
  vi.stubEnv("CANON_EXPECTED_INTEGRITY", integrity);
});
const success = (data: unknown) => ({
  status: 0,
  stdout: JSON.stringify(data),
  stderr: "",
});
const missing = (id = candidate, code = "ETARGET") => ({
  status: 1,
  stdout: JSON.stringify({
    error: {
      code,
      summary: `No matching version found for ${id}.`,
      detail:
        "In most cases you or one of your dependencies are requesting a package version that doesn't exist.",
    },
  }),
  stderr: "",
});
const bunMissing = {
  status: 1,
  stdout: "bun install v1.3.14 (0d9b296a)\n",
  stderr: `Resolving dependencies\nResolved, downloaded and extracted [2]\nerror: No version matching "${pkg.version}" found for specifier "${pkg.name}" (but package exists)\nerror: ${candidate} failed to resolve\n`,
};

function proof(...responses: ReturnType<typeof missing>[]) {
  client.spawnSync.mockImplementation((manager, args, options) => {
    if (args[0] === "publish") return publish();
    if (args[0] === "pack") {
      trace.push(["pack", client.elapsed, options.timeout]);
      expect(args).toContain("--offline");
      return { status: 0, stdout: packed, stderr: "" };
    }
    if (manager === "node" || args[1] === "check")
      return { status: 1, stderr: "Unsupported Canon runtime" };
    if (manager === "curl") {
      trace.push(["tarball", client.elapsed, options.timeout]);
      writeFileSync(join(options.cwd, "candidate.tgz"), "archive");
      return { status: 0, stdout: "200", stderr: "" };
    }
    const phase =
      args[0] === "install"
        ? manager
        : args[2] === "name"
          ? "manifest"
          : "view";
    trace.push([phase, client.elapsed, options.timeout]);
    expect(args).toContain(`--registry=${pkg.publishConfig.registry}`);
    expect(args).toContain("--ignore-scripts");
    if (manager === "npm") expect(args).toContain("--fetch-retries=0");
    const response = responses.shift();
    if (
      response &&
      (response.status || phase === "manifest" || phase === "view")
    )
      return response;
    if (phase === "manifest") return success(manifest);
    if (phase === "view") return success("https://slsa.dev/provenance/v1");
    writeFileSync(
      join(options.cwd, phase === "npm" ? "package-lock.json" : "bun.lock"),
      "{}",
    );
    return success({});
  });
  return import("../../scripts/test-packed.ts");
}

describe("public consumer after a simulated publication", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    trace.length = 0;
    client.elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => client.elapsed);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    process.argv.push("--public");
    publish();
    client.execFileSync.mockImplementation((command, args) => {
      if (args[0] === "publish") return publish();
      if (args[0] === "check")
        return JSON.stringify({
          classification: "pass",
          environment: {
            verdictRuntime: "node",
            packageManagerLock: command.includes("/npm/")
              ? "package-lock.json"
              : "bun.lock",
          },
        });
      return "";
    });
  });
  afterEach(() => {
    process.argv.pop();
    vi.unstubAllEnvs();
    expect(publish).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("resolves once per phase and finishes both consumers", async () => {
    await proof();
    expect(trace).toEqual([
      ["manifest", 0, 180000],
      ["tarball", 6000, 174000],
      ["pack", 12000, 168000],
      ["view", 18000, 162000],
      ["npm", 24000, 156000],
      ["bun", 30000, 150000],
    ]);
    expect(
      client.execFileSync.mock.calls.filter(
        ([, args]) => args[0] === "locked-consumer.mjs",
      ),
    ).toHaveLength(2);
  });

  it("retries the actual failing read even after successful metadata", async () => {
    await proof(
      missing(),
      success(manifest),
      success("https://slsa.dev/provenance/v1"),
      missing(),
      success({}),
      bunMissing,
    );
    expect(trace.map(([phase]) => phase)).toEqual([
      "manifest",
      "manifest",
      "tarball",
      "pack",
      "view",
      "npm",
      "npm",
      "bun",
      "bun",
    ]);
  });

  it.each(["ci", "audit", "check"])(
    "does not replay after a failed %s",
    async (step) => {
      client.execFileSync.mockImplementation((_command, args) => {
        if (args[0] === step) throw new Error(`${step} failed`);
        return "";
      });
      await expect(proof()).rejects.toThrow(`${step} failed`);
      expect(trace).toHaveLength(6);
      expect(
        client.execFileSync.mock.calls.filter(([, args]) => args[0] === step),
      ).toHaveLength(1);
    },
  );

  it("stops at invalid provenance before lock resolution", async () => {
    await expect(proof(success(manifest), success("invalid"))).rejects.toThrow(
      /slsa/,
    );
    expect(trace).toHaveLength(4);
  });

  it("stops before a zero-time request", async () => {
    await expect(proof(...Array(32).fill(missing()))).rejects.toThrow(
      /attempt=30 elapsed=174000ms: budget exhausted/,
    );
    expect(trace).toHaveLength(30);
    expect(client.execFileSync).not.toHaveBeenCalled();
  });

  it("counts slow requests and rejects late success", async () => {
    client.spawnSync
      .mockImplementationOnce(() => {
        client.elapsed += 179000;
        return missing();
      })
      .mockImplementationOnce((_manager, _args, options) => {
        expect(options.timeout).toBe(1000);
        client.elapsed += 1000;
        return success([]);
      });
    await expect(proof()).rejects.toThrow(/elapsed=180000ms: budget exhausted/);
    expect(client.spawnSync).toHaveBeenCalledTimes(2);
  });

  it.each([
    undefined,
    target + "0",
    target.replace("canon", "crux"),
    target.replace("npmjs", "other"),
  ])("rejects an unconfirmed target %s before resolution", async (value) => {
    vi.stubEnv("CANON_PUBLISHED_TARGET", value);
    await expect(proof()).rejects.toThrow(/Unconfirmed/);
    expect(client.spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    missing(candidate + "0"),
    missing("other@1.2.3"),
    missing(candidate, "E401"),
    missing(candidate, "EINTEGRITY"),
    missing(candidate, "E404"),
    { ...missing(), stderr: "credential-placeholder" },
    { ...missing(), stdout: "ETARGET" },
    success({ ...manifest, name: "other" }),
    success({ ...manifest, "dist.tarball": "https://other.invalid/" }),
    success({ ...manifest, "dist.integrity": "sha512-wrong" }),
  ])(
    "refuses fatal or ambiguous result %# without replay",
    async (response) => {
      await expect(proof(response)).rejects.toThrow();
      expect(client.spawnSync).toHaveBeenCalledTimes(1);
      expect(process.stdout.write).not.toHaveBeenCalledWith(
        expect.stringContaining("credential-placeholder"),
      );
    },
  );
});
