import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

type PackageJson = {
  dependencies: Record<string, string>;
};

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(
  readFileSync(join(packageRoot, "package.json"), "utf8"),
) as PackageJson;
const tempRoot = mkdtempSync(join(tmpdir(), "canon-packed-consumer-"));
let tarball: string;
const consumerRoot = join(tempRoot, "consumer");
const installedPackage = join(
  consumerRoot,
  "node_modules",
  "@clockwork-kitten",
  "canon",
);

try {
  execFileSync("bun", ["run", "build:package"], { cwd: packageRoot });
  const packedOutput = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--json", "--pack-destination", tempRoot],
    { cwd: packageRoot, encoding: "utf8" },
  );
  const packedPackages: unknown = JSON.parse(packedOutput);
  const packageMetadata = Array.isArray(packedPackages)
    ? packedPackages[0] as unknown
    : undefined;
  if (
    !Array.isArray(packedPackages) ||
    packedPackages.length !== 1 ||
    !isRecord(packageMetadata) ||
    typeof packageMetadata.filename !== "string" ||
    typeof packageMetadata.integrity !== "string"
  ) {
    throw new Error("npm did not return one packed Canon tarball and SRI");
  }
  tarball = join(tempRoot, packageMetadata.filename);
  const canonIntegrity = packageMetadata.integrity;
  mkdirSync(installedPackage, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    tarball,
    "-C",
    installedPackage,
    "--strip-components=1",
  ]);
  const packageEntry = JSON.parse(
    readFileSync(join(installedPackage, "package.json"), "utf8"),
  ) as {
    bin: { canon: string };
    exports: { ".": { import: string; types: string } };
  };
  if (
    !existsSync(join(installedPackage, packageEntry.bin.canon)) ||
    !existsSync(join(installedPackage, packageEntry.exports["."].import)) ||
    !existsSync(join(installedPackage, packageEntry.exports["."].types))
  ) {
    throw new Error("Packed Canon entry points are missing");
  }
  writeFileSync(
    join(consumerRoot, "consumer.mts"),
    'import { getManifest } from "@clockwork-kitten/canon";\ngetManifest();\n',
  );

  for (const dependency of Object.keys(packageJson.dependencies)) {
    const source = join(packageRoot, "node_modules", dependency);
    if (!existsSync(source)) {
      throw new Error(`Packed test dependency is not installed: ${dependency}`);
    }
    const target = join(consumerRoot, "node_modules", dependency);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target, "dir");
  }

  writeFileSync(join(consumerRoot, "README.md"), "# Packed consumer\n");
  writeFileSync(
    join(consumerRoot, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@clockwork-kitten/crux": "0.1.0-alpha.2" },
    }),
  );
  const binDirectory = join(consumerRoot, "node_modules", ".bin");
  mkdirSync(binDirectory, { recursive: true });
  const binLink = join(binDirectory, "canon");
  symlinkSync(relative(binDirectory, join(installedPackage, packageEntry.bin.canon)), binLink);
  execFileSync(
    join(packageRoot, "node_modules", ".bin", "tsc"),
    [
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--target",
      "ES2022",
      "consumer.mts",
    ],
    { cwd: consumerRoot },
  );

  const nodeBinaries =
    process.env.CANON_NODE_MATRIX?.split(
      process.platform === "win32" ? ";" : ":",
    ).filter((binary) => binary.length > 0) ??
    [execFileSync("which", ["node"], { encoding: "utf8" }).trim()];
  for (const nodeBinary of nodeBinaries) {
    const importOutput = execFileSync(
      nodeBinary,
      [
        "--input-type=module",
        "-e",
        'import { getManifest } from "@clockwork-kitten/canon"; process.stdout.write(getManifest().engine)',
      ],
      { cwd: consumerRoot, encoding: "utf8" },
    );
    if (importOutput !== "canon") {
      throw new Error(`Packed Canon import failed under ${nodeBinary}`);
    }

    const output = execFileSync(
      nodeBinary,
      [binLink, "check", "--profile", "local", "--json"],
      {
        cwd: consumerRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          CANON_PACKED_INTEGRITY: canonIntegrity,
          GITHUB_SHA: "a".repeat(40),
        },
      },
    );
    const result = JSON.parse(output) as { classification: string };
    if (result.classification !== "pass") {
      throw new Error(
        `Packed Canon CLI failed under ${nodeBinary}: ${result.classification}`,
      );
    }
    process.stdout.write(`packed Canon import and CLI passed under ${nodeBinary}\n`);
    const parity = execFileSync(
      nodeBinary,
      [
        join(packageRoot, "test", "packaging", "locked-consumer.mjs"),
        binLink,
      ],
      {
        cwd: consumerRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          CANON_PACKED_INTEGRITY: canonIntegrity,
          GITHUB_SHA: "a".repeat(40),
        },
      },
    );
    process.stdout.write(parity);
  }
} finally {
  rmSync(tempRoot, { force: true, recursive: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
