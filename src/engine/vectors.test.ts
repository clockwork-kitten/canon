import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { STUDIO_MARKDOWNLINT_BASELINE } from "../config/baseline.ts";
import { runLlms } from "../cli/main.ts";
import { checkReferences } from "../lint/references.ts";
import { lintContent } from "../lint/markdown.ts";
import { CANON_VECTORS } from "./contracts.ts";

let fixtureRoot: string;

afterEach(() => {
  if (fixtureRoot) {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
  vi.restoreAllMocks();
});

describe("published Canon vectors", () => {
  it.each(CANON_VECTORS.vectors)("$vectorId", async (vector) => {
    const passed = await evaluateVector(vector);
    expect(passed).toBe(vector.expectedOutcome === "pass");
  });

  it("does not let an inverted llms expectation change its fixture", async () => {
    const vector = CANON_VECTORS.vectors.find(
      (candidate) => candidate.vectorId === "llms-index-fail",
    );
    if (!vector) {
      throw new Error("Published Crux llms failure vector is missing");
    }
    const passed = await evaluateVector({
      ...vector,
      expectedOutcome: "pass",
    });

    expect(passed).toBe(false);
  });
});

async function evaluateVector(
  vector: (typeof CANON_VECTORS.vectors)[number],
): Promise<boolean> {
  fixtureRoot = mkdtempSync(join(tmpdir(), "canon-crux-vector-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const fixturePath = join(fixtureRoot, vector.fixture.path);
  mkdirSync(dirname(fixturePath), { recursive: true });
  writeFileSync(fixturePath, vector.fixture.content);

  if (vector.vectorId.startsWith("markdown-format")) {
    return (
      (await lintContent(
        { [vector.fixture.path]: vector.fixture.content },
        STUDIO_MARKDOWNLINT_BASELINE,
      )).length === 0
    );
  }
  if (vector.vectorId.startsWith("reference-integrity")) {
    if (vector.vectorId.endsWith("-pass")) {
      writeFileSync(join(fixtureRoot, "docs", "README.md"), "# Readme\n");
    }
    return (
      checkReferences([fixturePath], { repoRoot: fixtureRoot }).length === 0
    );
  }
  if (vector.vectorId.startsWith("llms-index")) {
    writeFileSync(
      join(fixtureRoot, "canon.config.jsonc"),
      JSON.stringify({
        llms: {
          project: "Vector fixture",
          sections: [{ prefix: "", title: "Documentation" }],
          summary: "Crux Canon vector.",
        },
      }),
    );
    if (vector.vectorId === "llms-index-pass") {
      return (
        (await runLlms([], fixtureRoot)) === 0 &&
        (await runLlms(["--check"], fixtureRoot)) === 0
      );
    }
    if (vector.vectorId === "llms-index-fail") {
      writeFileSync(join(fixtureRoot, "llms.txt"), vector.fixture.content);
      return (await runLlms(["--check"], fixtureRoot)) === 0;
    }
    throw new Error(`Unknown published llms vector: ${vector.vectorId}`);
  }
  if (vector.vectorId === "documentation-source-boundary") {
    return (
      (await lintContent(
        { [vector.fixture.path]: vector.fixture.content },
        STUDIO_MARKDOWNLINT_BASELINE,
      )).length === 0
    );
  }
  throw new Error(`Unknown published Canon vector: ${vector.vectorId}`);
}
