// What a person needs beside the numbers: that no costs are in them, that a setting changed nothing, where the report lies or why it could
// not be written, and a script that runs although an editor has put a byte-order mark in front of it.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import type { BacktestCall, EngineRunner, ParityCall } from "../src/engine.js";

const COIN = { type: "crypto", qty_step: 1, mintick: 0.01 };
const LIST = "Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD\n1,Exit long,2026-01-02 00:30,close,102,1,2\n1,Entry long,2026-01-02 00:15,open,100,1,2\n";
const NO_COSTS = "The profit is before commission: none was paid in this run. To count one, pass for example `\"overrides\": {\"commission_type\": \"percent\", \"commission_value\": 0.1}`, " +
  "0.1 percent of each order; `slippage` counts in price steps.";

let dir: string, client: Client;
const scripts: string[] = []; // what the converter and the grading core got
let paid: number | undefined, count = 3, open = 1, long = false, profit = (_: BacktestCall): number => 12.5;
const runner = {
  mode: "docker",
  transpile: async (source: string) => { scripts.push(source); return "// cpp"; },
  async backtest(call: BacktestCall) {
    const summary = { total_trades: count, net_pnl: profit(call) };
    return {
      engine: "pineforge", applied_inputs: call.inputs ?? {}, applied_overrides: {}, applied_runtime: { syminfo: { mincontract: 1, qty_step: 1, type: "crypto" } }, elapsed_seconds: 0.1, summary,
      ...(paid === undefined ? {} : { metrics: { all: { commission_paid: paid, net_profit_pct: summary.net_pnl / Number(call.overrides?.initial_capital ?? 100) } } }), trades: long ? Array.from({ length: 9000 }, (_, n) => ({ n, qty: 1, note: "x".repeat(20) })) : Array.from({ length: count + open }, (_, n) => ({ n: n + 1, qty: 1 })),
    };
  },
  async parity(call: ParityCall) {
    scripts.push(String(call.request.pine));
    return { ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 1, unmatched_tradingview: 0, unmatched_pineforge: 0, mismatches: [], warnings: [] };
  },
} as unknown as EngineRunner;

before(async () => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-answers-"));
  writeFileSync(join(dir, "bars.csv"), "timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n1764567000000,1,2,0.5,1.5,10\n");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(runner, { imageTools: false }).connect(b);
  client = new Client({ name: "answers-test", version: "0.0.0" });
  await client.connect(a);
});
after(async () => {
  await client.close();
  chmodSync(join(dir, "locked"), 0o755);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { scripts.length = 0; paid = 0; count = 3; open = 0; long = false; profit = () => 12.5; });

async function ask(name: string, more: object = {}) {
  const own = name === "check_tradingview_parity"
    ? { pine: "//@version=6", tradingview_trades: LIST, symbol: "BYBIT:XYZ", timeframe: "15", range_start: "2020-01-01", chart_timezone: "UTC" }
    : { source: "//@version=6", ...(name === "backtest_pine_grid" ? { inputs: { stop: [2, 3, 4] } } : {}) };
  const r = await client.callTool({ name, arguments: { ...own, ohlcv_csv_path: join(dir, "bars.csv"), syminfo: COIN, ...more } });
  const text = (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
  assert.equal(r.isError === true, false, text);
  return (r.structuredContent ?? JSON.parse(text)) as Record<string, any>;
}
const said = async (name: string, more: object = {}) => ((await ask(name, more)).warnings ?? []) as string[];

test("a run that paid no commission says that its profit is before costs", async () => {
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    paid = 0;
    assert.deepEqual(await said(name), [NO_COSTS, ...(name === "backtest_pine_grid" ? ["The same result for: stop 2; stop 3; stop 4. Between these the setting changed nothing."] : [])], name);
    for (const [cost, trades] of [[4.2, 3], [0, 0], [undefined, 3]] as const) {
      paid = cost; count = trades;
      assert.ok(!(await said(name)).includes(NO_COSTS), `${name}: ${cost} paid in ${trades} trades`);
    }
    count = 3;
  }
});

test("a sweep says which of its combinations gave the very same result", async () => {
  paid = 1;
  profit = ({ inputs }) => (inputs?.stop === "2" ? 366.76 : 361.24);
  assert.deepEqual(await said("backtest_pine_grid"), ["The same result for: stop 3; stop 4. Between these the setting changed nothing."]);
  profit = ({ inputs, overrides }) => Number(inputs?.stop) + Number(overrides?.pyramiding);
  assert.deepEqual(await said("backtest_pine_grid", { overrides: { pyramiding: [0, 1] } }),
    ["The same result for: stop 3 with pyramiding 1; stop 4 with pyramiding 0.", "The same result for: stop 2 with pyramiding 1; stop 3 with pyramiding 0."]);
  // Two inputs that vary: a comma between the settings of a combination, a semicolon between the combinations.
  profit = ({ inputs }) => Number(inputs?.every);
  assert.deepEqual(await said("backtest_pine_grid", { inputs: { every: [8, 9], unused: [1, 2] } }), ["The same result for: every 9, unused 1; every 9, unused 2.", "The same result for: every 8, unused 1; every 8, unused 2."]);
  profit = ({ inputs }) => Number(inputs?.stop);
  assert.deepEqual(await said("backtest_pine_grid"), []);
  // The same money of another capital is another result.
  profit = () => 5;
  assert.deepEqual(await said("backtest_pine_grid", { inputs: { stop: [2] }, overrides: { initial_capital: [100, 1000] } }), []);
  // The best ones first, and never more than five groups without a word.
  profit = ({ inputs }) => Math.floor(Number(inputs?.stop) / 2);
  const many = await said("backtest_pine_grid", { inputs: { stop: Array.from({ length: 14 }, (_, i) => i) } });
  assert.deepEqual([many.length, many[0], many.at(-1)], [6, "The same result for: stop 12; stop 13. Between these the setting changed nothing.", "2 more groups of combinations gave the same result among themselves."]);
  // No trades at all are no result to compare.
  count = 0; profit = () => 0;
  assert.deepEqual(await said("backtest_pine_grid"), []);
});

test("no trades at all, and prices below the price step that the run used: the answer names the step as the reason to look at first", async () => {
  writeFileSync(join(dir, "cheap.csv"), "timestamp,open,high,low,close,volume\n1764566100000,0.0000121,0.0000124,0.0000119,0.0000122,10\n1764567000000,0.0000122,0.0000125,0.0000121,0.0000123,10\n");
  const NO_TRADES = "This run has no trades, and the price step can be the reason: it was 0.01, and far lower prices count as 0. The step to state stands below.";
  const cheap = { ohlcv_csv_path: join(dir, "cheap.csv"), syminfo: { type: "crypto", qty_step: 1 } };
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    count = 0; profit = () => 0;
    const [first, second] = await said(name, cheap);
    assert.equal(first, NO_TRADES, name);
    assert.match(second!, /\(far lower prices fill at 0\): pass `syminfo\.mintick`.*"mintick":1e-7/);
    assert.ok(!(await said(name, { ...cheap, syminfo: { ...cheap.syminfo, mintick: 0.0000001 } })).includes(NO_TRADES), `${name}, the step is stated`);
    assert.ok(!(await said(name)).includes(NO_TRADES), `${name}, prices above the step`);
    open = 1;
    assert.ok(!(await said(name, cheap)).includes(NO_TRADES), `${name}, with a trade that is still open`);
    [count, open] = [3, 0];
    assert.ok(!(await said(name, cheap)).includes(NO_TRADES), `${name}, with trades`);
  }
  // Prices in a finer step than the run's that don't come near 0 are no reason.
  writeFileSync(join(dir, "fine.csv"), "timestamp,open,high,low,close,volume\n1764566100000,2.5001,2.5012,2.4998,2.5003,10\n1764567000000,2.5003,2.5011,2.4997,2.5002,10\n");
  count = 0;
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    const warnings = await said(name, { ...cheap, ohlcv_csv_path: join(dir, "fine.csv") });
    assert.ok(!warnings.includes(NO_TRADES) && warnings.some((w) => w.includes("multiples of 0.0001")), `${name}: ${warnings}`);
  }
});

test("a report that can't be written costs nobody the summary", async () => {
  mkdirSync(join(dir, "locked"));
  chmodSync(join(dir, "locked"), 0o555);
  long = true; paid = 1;
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    const place = join(dir, "locked", `${name}.json`), { warnings, report_path, ...data } = await ask(name, { report_path: place, include_trades: true });
    assert.equal(existsSync(place), false);
    assert.equal(report_path, null, name);
    assert.ok(warnings.includes(`The full report could not be written to ${place}: this server may not write there (EACCES). Name another file in \`report_path\`.`), JSON.stringify(warnings));
    assert.equal((name === "backtest_pine" ? data : data.best).summary.net_pnl, 12.5);
  }
  // A folder in place of a file, and a folder that isn't there and isn't needed.
  const folder = await ask("backtest_pine", { report_path: dir });
  assert.match(folder.warnings[0], /^The full report could not be written to .*: EISDIR/);
  assert.equal(folder.summary.net_pnl, 12.5);
  long = false;
  await ask("backtest_pine", { report_path: join(dir, "not", "needed", "r.json") });
  assert.equal(existsSync(join(dir, "not")), false);
});

test("a script with a byte-order mark in front of it runs as the same script without one", async () => {
  await ask("backtest_pine", { source: "\uFEFF//@version=6" });
  await ask("backtest_pine_grid", { source: "\uFEFF//@version=6" });
  await ask("check_tradingview_parity", { pine: "\uFEFF//@version=6" });
  await client.callTool({ name: "transpile_pine", arguments: { source: "\uFEFF//@version=6" } });
  assert.deepEqual(scripts, ["//@version=6", "//@version=6", "//@version=6", "//@version=6"]);
});
