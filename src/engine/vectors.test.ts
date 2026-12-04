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
    fixtureRoot = mkdtempSync(join(tmpdir(), "canon-crux-vector-"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fixturePath = join(fixtureRoot, vector.fixture.path);
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, vector.fixture.content);

    let passed: boolean;
    if (vector.vectorId.startsWith("markdown-format")) {
      passed =
        (await lintContent(
          { [vector.fixture.path]: vector.fixture.content },
          STUDIO_MARKDOWNLINT_BASELINE,
        )).length === 0;
    } else if (vector.vectorId.startsWith("reference-integrity")) {
      if (vector.vectorId.endsWith("-pass")) {
        writeFileSync(join(fixtureRoot, "docs", "README.md"), "# Readme\n");
      }
      passed =
        checkReferences([fixturePath], { repoRoot: fixtureRoot }).length === 0;
    } else if (vector.vectorId.startsWith("llms-index")) {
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
      if (vector.expectedOutcome === "pass") {
        passed =
          (await runLlms([], fixtureRoot)) === 0 &&
          (await runLlms(["--check"], fixtureRoot)) === 0;
      } else {
        writeFileSync(join(fixtureRoot, "llms.txt"), vector.fixture.content);
        passed = (await runLlms(["--check"], fixtureRoot)) === 0;
      }
    } else {
      passed =
        (await lintContent(
          { [vector.fixture.path]: vector.fixture.content },
          STUDIO_MARKDOWNLINT_BASELINE,
        )).length === 0;
    }

    expect(passed).toBe(vector.expectedOutcome === "pass");
  });
});
