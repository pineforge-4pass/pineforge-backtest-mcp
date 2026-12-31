// A price file in a form that the engine reads goes to it as it came: the engine reads the names, the times and the numbers, and says in its
// own words what is wrong with a file. The server looks at the step in which the prices move, by the names of the columns, and puts the
// user's own path where the engine names the file by the place where it found it. (Other forms: spreadsheet.test.ts, price-times.test.ts.)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { DockerRunner, LocalRunner, type BacktestCall, type EngineRunner } from "../src/engine.js";
import { settleInstrument } from "../src/instrument.js";

const MODES = ["docker", "local"] as const;
type Mode = (typeof MODES)[number];
/** One bar in the forms in which people have it, and files that are none: whatever it is, the engine's to judge. */
const FILES = {
  "the engine's own": "timestamp,open,high,low,close,volume\n1735828200000,188.47,189.3,188.32,189.26,1541000\n",
  "TradingView's export, with an offset": "time,open,high,low,close,Volume\n2025-01-02T09:30:00-05:00,188.47,189.3,188.32,189.26,1541000\n",
  "TradingView's export, in seconds": "time,open,high,low,close,Volume\r\n1735828200,188.47,189.3,188.32,189.26,1541000\r\n",
  "a mark in front, all in quotation marks": '\uFEFF"time","open","high","low","close"\n"1735828200","188.47","189.3","188.32","189.26"\n',
  "another order": "volume,close,low,high,open,time\n1541000,189.26,188.32,189.3,188.47,1735828200\n",
  "no first line": "1735828200,188.47,189.3,188.32,189.26,1541000\n",
  "nothing in it": "",
};
const SWEEP = { overrides: { commission_value: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6] } };

let dir: string;
const clients: Client[] = [], path = process.env.PATH;
before(() => { dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-price-")); });
after(async () => {
  process.env.PATH = path;
  for (const client of clients) await client.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
function file(text: string): string {
  const at = join(dir, `prices-${++n}.csv`);
  writeFileSync(at, text);
  return at;
}
/** What the server with this runner answers to a call on a price file. */
async function serverWith(runner: EngineRunner) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(runner, { imageTools: false }).connect(b);
  const client = new Client({ name: "price-file-test", version: "0.0.0" });
  await client.connect(a);
  clients.push(client);
  return async (name: string, ohlcv_csv_path: string, extra: object = {}) => {
    const r = await client.callTool({ name, arguments: { source: '//@version=6\nstrategy("x")\n', ohlcv_csv_path, syminfo: { qty_step: 1, mintick: 0.01, type: "crypto" }, ...extra } });
    return { isError: r.isError === true, text: (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n") };
  };
}

test("backtest_pine and backtest_pine_grid hand the price file to the engine as it came, whatever its first line says", async () => {
  for (const mode of MODES) {
    const got: Array<{ path: string; text: string }> = [];
    const ask = await serverWith({
      mode,
      transpile: async () => "// cpp",
      async backtest(call: BacktestCall) {
        got.push({ path: call.csvPath, text: readFileSync(call.csvPath, "utf8") });
        return { engine: "pineforge", applied_runtime: { syminfo: { qty_step: 1, mincontract: 1, type: "crypto" } }, summary: { net_pnl: 1 }, trades: [{ n: 1, qty: 1 }] };
      },
    } as unknown as EngineRunner);
    for (const [form, text] of Object.entries(FILES)) {
      const at = file(text);
      for (const [name, extra, runs] of [["backtest_pine", {}, 1], ["backtest_pine_grid", SWEEP, 6]] as const) {
        got.length = 0;
        const r = await ask(name, at, extra);
        assert.equal(r.isError, false, `${mode} ${name} ${form}: ${r.text}`);
        assert.deepEqual(got.map((one) => one.text), Array(runs).fill(text), `${mode} ${name} ${form}`);
        // In a container the engine reads a copy, never the user's own path.
        assert.equal(got.every((one) => (one.path === at) === (mode === "local")), true, `${mode} ${name} ${form}: ${got[0]!.path}`);
      }
      assert.equal(readFileSync(at, "utf8"), text, "the user's file is never written");
    }
  }
});

test("the step in which the prices move is found by the names of the columns", async () => {
  const step = async (text: string) => (await settleInstrument({ user: {}, label: "mine", pricesPath: file(text) })).fileStep;
  assert.equal(await step("time,open,high,low,close,Volume\n2025-01-02T09:30:00-05:00,10.25,10.5,10,10.25,7\n"), 0.25);
  assert.equal(await step('volume,close,low,high,open,symbol,time\n7,10.25,10,"10.5",10.25,"A, B",2025-12-01T00:00:00Z\n\n'), 0.25, "neither the volume nor the date is a price");
  assert.equal(await step('symbol,time,open,high,low,close\n"A, B",1735828200,10.25,10.5,10,10.25\n'), 0.25, "a comma within quotation marks parts no cells");
  assert.equal(await step("\uFEFFtime,Open,High,Low,close,Close\n1,10.25,10.5,10,10.5,3.001\n"), 0.25, "a line of the script called Close is no price of the bar");
  for (const none of [FILES["no first line"], ""]) assert.equal(await step(none), undefined);
});

// ─── what the engine says of a file ───────────────────────────────────────

/** An engine of a few lines, behind the real runner: it transpiles, notes each run in `log`, and refuses it with these words. */
function engineSaying(mode: Mode, error: string, code: string): { runner: EngineRunner; runs: () => number } {
  const at = mkdtempSync(join(dir, "engine-")), log = join(at, "runs");
  mkdirSync(join(at, "bin"));
  writeFileSync(log, "");
  const program = join(at, "bin", mode === "docker" ? "docker" : "entrypoint.sh");
  writeFileSync(program, `#!/usr/bin/env bash
if [[ "$*" == *PINEFORGE_TRANSPILE_ONLY=1* || "$PINEFORGE_TRANSPILE_ONLY" == 1 ]]; then echo "// cpp"; exit 0; fi
if [[ "$*" == *transpile_full* ]]; then echo '[]'; exit 0; fi # asked for the converter's warnings
echo run >> '${log}'
file="\${PINEFORGE_IN_DIR:-/in}/ohlcv.csv"
echo "[pineforge] reading $file" >&2
echo '{"engine":"pineforge","error":"${error}","code":"${code}","args":{}}' | sed "s|FILE|$file|"
exit 4
`);
  chmodSync(program, 0o755);
  if (mode === "docker") process.env.PATH = `${join(at, "bin")}:${path}`;
  return { runner: mode === "docker" ? new DockerRunner("img:1") : new LocalRunner(at), runs: () => readFileSync(log, "utf8").split("\n").length - 1 };
}

test("what the engine says of the file names it by the user's own path, and a sweep ends with it", async () => {
  for (const mode of MODES) for (const [name, extra] of [["backtest_pine", {}], ["backtest_pine_grid", SWEEP], ["backtest_pine_grid", { ...SWEEP, concurrency: 2 }]] as const) {
    const { runner, runs } = engineSaying(mode, "--ohlcv: FILE line 2: not a number", "chart_bars_unreadable");
    const at = file(FILES["no first line"]), r = await (await serverWith(runner))(name, at, extra);
    // Its reason alone: how its process ended, and what it said on the way there, reads like a crash.
    assert.deepEqual([r.isError, r.text], [true, `The engine ended the run: --ohlcv: ${at} line 2: not a number (chart_bars_unreadable)`], `${mode} ${name}`);
    // No other combination can read it either, so none is begun behind the refusal.
    assert.ok(runs() <= ("concurrency" in extra ? 2 : 1), `${mode} ${name}: ${runs()} runs`);
  }
});

test("any other failure of one combination stays that combination's own", async () => {
  for (const mode of MODES) {
    const { runner, runs } = engineSaying(mode, "the script stops here on purpose", "run_script_error");
    const r = await (await serverWith(runner))("backtest_pine_grid", file(FILES["the engine's own"]), SWEEP);
    assert.equal(r.isError, false, r.text);
    const { failed, results } = JSON.parse(r.text);
    assert.deepEqual([failed, runs()], [6, 6]);
    assert.match(results[0].error, /^The engine ended the run: the script stops here on purpose \(run_script_error\)$/);
  }
});
