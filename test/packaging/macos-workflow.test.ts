import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Use Bun's YAML parser so the tests exercise the expanded workflow aliases.
function workflow(name: "ci" | "release") {
  return JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        `console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(".github/workflows/${name}.yml").text())))`,
      ],
      { encoding: "utf8" },
    ),
  );
}

const ci = workflow("ci");
const release = workflow("release");
const mac = ci.jobs["packed-node-macos"];
const linux = ci.jobs["packed-node"];
const caller = release.jobs["verify-public"];
const gate = mac.steps.at(-1);
const outcomes = ["success", "failure", "", "skipped", "cancelled"];

describe("shared macOS package proof", () => {
  it("passes both confirmed publish outputs to the read-only terminal check", () => {
    expect(caller).toEqual({
      needs: "publish",
      uses: "./.github/workflows/ci.yml",
      permissions: { contents: "read" },
      with: {
        "published-integrity": "${{ needs.publish.outputs.integrity }}",
        "published-target": "${{ needs.publish.outputs.target }}",
      },
    });
    expect(release.jobs.publish.outputs).toMatchObject({
      integrity: "${{ steps.pack.outputs.integrity }}",
      target: "${{ steps.publish.outputs.target }}",
    });
    for (const input of Object.keys(caller.with)) {
      expect(ci.on.workflow_call.inputs[input]).toEqual({
        type: "string",
        required: true,
      });
    }
    expect(mac.env).toEqual({
      CANON_EXPECTED_INTEGRITY: "${{ inputs.published-integrity }}",
      CANON_PUBLISHED_TARGET: "${{ inputs.published-target }}",
    });
    expect(linux.steps).toContainEqual(
      expect.objectContaining({
        if: "github.event_name == 'workflow_dispatch'",
        env: mac.env,
        run: "bun run test:package --public",
      }),
    );
    expect(linux.strategy.matrix).toEqual({
      os: ["ubuntu-latest"],
      "node-version": [24, 26],
    });
    expect(mac["runs-on"]).toBe("macos-latest");
    expect(mac.strategy).toBeUndefined();
    expect(mac.if).toBeUndefined();
    expect(mac["continue-on-error"]).toBeUndefined();
    expect(ci.concurrency).toBeUndefined();
    expect(release.concurrency).toBeUndefined();
  });

  it.each(["pull_request", "push", "workflow_dispatch"])(
    "selects the right consumer in isolated installs for %s",
    (event) => {
      const proofs = mac.steps.filter((step: { id?: string }) =>
        step.id?.startsWith("proof"),
      );
      expect(proofs.map((step: { id: string }) => step.id)).toEqual([
        "proof24",
        "proof26",
      ]);
      for (const [index, major] of [24, 26].entries()) {
        const proof = proofs[index];
        const position = mac.steps.indexOf(proof);
        expect(mac.steps[position - 2].with.path).toBe(`node${major}`);
        expect(mac.steps[position - 1].with["node-version"]).toBe(major);
        expect(proof["working-directory"]).toBe(`node${major}`);
        const run = (installed: number) =>
          spawnSync(
            "bash",
            [
              "-eo",
              "pipefail",
              "-c",
              `node() { echo ${installed}; }
               bun() { echo "$BUN_INSTALL_CACHE_DIR $npm_config_cache $*"; }
               ${proof.run}`,
            ],
            {
              encoding: "utf8",
              env: { ...proof.env, GITHUB_EVENT_NAME: event, RUNNER_TEMP: "/tmp" },
            },
          );
        const trace = run(major);
        expect(trace.status).toBe(0);
        const caches = `/tmp/bun-${major} /tmp/npm-${major}`;
        const mode = event === "workflow_dispatch" ? " --public" : "";
        expect(trace.stdout.trim().split("\n")).toEqual([
          `${caches} install --frozen-lockfile`,
          `${caches} run test:package${mode}`,
        ]);
        expect(run(22)).toMatchObject({ status: 1, stdout: "" });
      }
    },
  );

  it("continues independently after 24 fails and requires both outcomes", () => {
    expect(mac.steps[0].id).toBe("bun");
    expect(mac.steps.slice(-4, -1).map((step: { id: string }) => step.id))
      .toEqual(["checkout26", "setup26", "proof26"]);
    expect(mac.steps.slice(-4).map((step: { if: string }) => step.if)).toEqual([
      "${{ !cancelled() && steps.bun.outcome == 'success' }}",
      "${{ !cancelled() && steps.checkout26.outcome == 'success' }}",
      "${{ !cancelled() && steps.setup26.outcome == 'success' }}",
      "${{ !cancelled() }}",
    ]);
    expect(mac.outputs).toEqual({
      node24: "${{ steps.proof24.outcome }}",
      node26: "${{ steps.proof26.outcome }}",
    });
    expect(gate.env).toEqual({
      NODE24: mac.outputs.node24,
      NODE26: mac.outputs.node26,
    });
    expect(gate["continue-on-error"]).toBeUndefined();
  });

  it.each(outcomes)(
    "accepts only two positive proofs (Node 24: '%s')",
    (NODE24) => {
      for (const NODE26 of outcomes) {
        const result = spawnSync("bash", ["-e", "-c", gate.run], {
          env: { NODE24, NODE26, GITHUB_STEP_SUMMARY: "/dev/null" },
        });
        expect(result.status, `${NODE24} / ${NODE26}`).toBe(
          NODE24 === "success" && NODE26 === "success" ? 0 : 1,
        );
      }
    },
  );
});
