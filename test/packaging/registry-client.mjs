import { mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import pkg from "../../package.json" with { type: "json" };

const [registry, root, integrity, ...phases] = process.argv.slice(2);
const realSpawn = spawnSync;
const now = performance.now.bind(performance);
let offset = 0;
Object.defineProperty(performance, "now", { value: () => now() + offset });

// Redirect only the registry; exercise the real Bun spawnSync and manager flags.
mock.module("node:child_process", () => ({
  spawnSync(command, args, options) {
    if (phases.includes("hang-pack") && args[0] === "pack") {
      writeFileSync(
        join(options.cwd, "stall.cjs"),
        "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);",
      );
      options.env = { ...process.env, NODE_OPTIONS: "--require=./stall.cjs" };
    }
    const started = now();
    const result = realSpawn(
      command,
      args.map((arg) => arg.replace(pkg.publishConfig.registry, registry)),
      options,
    );
    // Keep real time for the stale-view retry and for the hung child.
    if (result.status === 0) offset += 6000;
    if (command === "curl" && phases.includes("hang-pack"))
      offset = start + 178000 - now();
    console.info(
      JSON.stringify({
        command,
        operation: args[0],
        started,
        duration: now() - started,
        timeout: options.timeout,
        signal: result.signal,
        code: result.error?.code,
        status: result.status,
        diagnostic:
          result.status === 1 ? result.stdout || result.stderr : undefined,
      }),
    );
    return result;
  },
}));

const { publicResolution, publicPack } =
  await import("../../scripts/public-resolution.ts");
const start = now();
const resolve = publicResolution(
  `${pkg.publishConfig.registry}${pkg.name}@${pkg.version}`,
);
for (const phase of phases) {
  const cwd = join(root, phase);
  mkdirSync(cwd);
  if (phase === "pack" || phase === "hang-pack") {
    await publicPack(resolve, cwd, integrity);
    continue;
  }
  if (phase === "npm" || phase === "bun" || phase === "hang") {
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        private: true,
        dependencies: { [pkg.name]: pkg.version },
      }),
    );
  }
  if (phase === "hang") offset = start + 178000 - now();
  await resolve(phase === "hang" ? "bun" : phase, cwd);
}
