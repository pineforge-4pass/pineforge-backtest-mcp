import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../.github/workflows/release-pr.yml", import.meta.url), "utf8"));
const steps: { name?: string; if?: string }[] = workflow.jobs.reconcile.steps;

function condition(name: string) {
  const matches = steps.filter((step) => step.name === name);
  assert.equal(matches.length, 1, name);
  const guard = matches[0].if;
  assert.ok(guard, `missing condition: ${name}`);
  return guard.split(" && ");
}

const mint = condition("Mint a separate hub-only signal token");
const signal = condition("Wake the hub after successful artifact upload");

// Both steps exclude only scheduled runs.
function canRun(terms: string[], event: string, advance: string, receipt: string, hub: string) {
  // Without a status function, Actions implicitly requires success().
  if (advance === "failure" && !terms.includes("always()")) return false;
  return terms.every((term) => {
    if (term === "always()") return true;
    if (term === "steps.receipt.outcome == 'success'") return receipt === "success";
    if (term === "steps.hub.outcome == 'success'") return hub === "success";
    assert.equal(term, "github.event_name != 'schedule'");
    return event !== "schedule";
  });
}

for (const [event, reports] of [
  ["schedule", false], ["workflow_run", true], ["push", true], ["workflow_dispatch", true],
] as const) {
  for (const advance of ["success", "failure"]) {
    test(`release status on ${event} after advance ${advance}`, () => {
      assert.ok(event in workflow.on, `missing trigger: ${event}`);
      for (const receipt of ["success", "failure", "skipped"]) {
        // Supply hub success independently so a skipped mint cannot mask a missing signal guard.
        for (const hub of ["success", "failure", "skipped"]) {
          assert.deepEqual({
            mint: canRun(mint, event, advance, receipt, hub),
            signal: canRun(signal, event, advance, receipt, hub),
          }, {
            mint: reports && receipt === "success",
            signal: reports && receipt === "success" && hub === "success",
          }, `receipt=${receipt}, hub=${hub}`);
        }
      }
    });
  }
}
