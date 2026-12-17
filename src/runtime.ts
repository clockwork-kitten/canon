import process from "node:process";

export const SUPPORTED_NODE_MAJORS = [24, 26] as const;
export const SUPPORTED_OPERATING_SYSTEMS = ["linux", "darwin"] as const;

// Source tooling runs under Bun; only the compiled package is for adopters.
if (
  import.meta.url.endsWith(".js") &&
  (process.versions.bun ||
    !SUPPORTED_NODE_MAJORS.some(
      (major) => major === Number.parseInt(process.versions.node, 10),
    ) ||
    !SUPPORTED_OPERATING_SYSTEMS.some((os) => os === process.platform))
) {
  throw new Error(
    "Unsupported Canon runtime: use Node.js 24 or 26 on Linux or macOS",
  );
}
