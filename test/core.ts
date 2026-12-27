import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** What the grading core itself (parity/pf_parity.py, here `pf`) makes of an expression over the input `x`; one line of JSON. */
export function core(expression: string, input: unknown): any {
  const py = ["import json, os, sys", "os.environ.pop('PINEFORGE_PREFIX', None)", "sys.path.insert(0, 'parity')", "import pf_parity as pf",
    "def said(call, *args):", "    try: return call(*args)", "    except pf.UserError as e: return f'{e.kind}: {e.message}'",
    "x = json.load(sys.stdin)", `print(json.dumps(${expression}))`].join("\n");
  const r = spawnSync("python3", ["-c", py], { cwd: root, input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
