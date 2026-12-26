// The instrument through the public MCP interface: a real Client on an in-memory
// transport to the server createServer() builds, a runner that records its calls,
// and a stubbed Binance (hand-made exchangeInfo answers and three klines).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import type { BacktestCall, EngineRunner } from "../src/engine.js";
import { INSTRUMENT_SCHEMA, sidecarPath } from "../src/instrument.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/binance/${name}`, import.meta.url), "utf8"));
const SPOT_INFO = fixture("spot-exchangeinfo.json");
const FAPI_INFO = fixture("fapi-exchangeinfo.json");
/** The caller's lot size, here a made one: with it a Binance symbol is whole. */
const LOT = { qty_step: 0.00002 };
const NO_LOT = "TradingView's lot size for this symbol was not given";
const LOT_HINT = "Pass the lot size as `syminfo.qty_step` (a script on the symbol's chart on TradingView reads it as " +
  "`syminfo.mincontract`).";
const NO_LOT_WARNING = (label: string) =>
  `instrument grid unavailable for ${label} (${NO_LOT}): order quantity is not floored ` +
  `to a lot size but cut down to six significant digits, so trades can differ from TradingView's. ${LOT_HINT}`;
const NO_MARKET_WARNING = (symbol: string) =>
  `market not given: spot assumed for ${symbol} (pass market "usdt_perp" for a USD-M perpetual)`;
const KLINES = [1000, 2000, 3000].map((t) => [t, "1", "2", "0.5", "1.5", "10", t + 999, "1", 1, "1", "1", "0"]);
const PINE = '//@version=6\nstrategy("x")\n';
const HEADER = "timestamp,open,high,low,close,volume";

let dir: string;
let client: Client;
const calls: BacktestCall[] = [];
const handed: unknown[] = []; // the instrument file of each call, read while the run lasts
let bigReport = false;
let engineRecords: "all" | "nothing" | "lot only" = "all"; // what the engine writes into applied_runtime.syminfo
let tradeQuantities: Array<{ qty: number; open_at_end?: boolean }> | undefined; // the engine's trades, when a case sets them
let engineOwnWarnings: unknown; // a top-level `warnings` in the engine's own report, when a case sets one
const realFetch = globalThis.fetch;
const realNow = Date.now;
let hits: string[] = [];
let signals: Array<AbortSignal | null | undefined> = [];
let binanceDown = false;
let shift = 0;

/** The engine's record of a file, as release 2.0.0 writes it: no tick and no point value, and no record when nothing is left. */
function recorded({ mintick, pointvalue, ...rest }: Record<string, unknown>) {
  return Object.keys(rest).length ? rest : undefined;
}

// The engine's report: what it applied of the instrument is in applied_runtime.syminfo.
const runner = {
  mode: "local",
  transpile: async () => "// cpp",
  async backtest(call: BacktestCall) {
    calls.push(call);
    const file = call.syminfoPath ? JSON.parse(readFileSync(call.syminfoPath, "utf8")) : undefined;
    if (file) handed.push(file);
    const record = !file || engineRecords === "nothing" ? undefined
      : engineRecords === "lot only" ? { qty_step: file.qty_step, mincontract: file.mincontract } : recorded(file);
    return {
      engine: "pineforge",
      applied_inputs: {}, applied_overrides: {},
      applied_runtime: { input_tf: "", ...(record ? { syminfo: record } : {}) },
      ...(engineOwnWarnings !== undefined ? { warnings: engineOwnWarnings } : {}),
      elapsed_seconds: 0.1,
      summary: { total_trades: 1, net_pnl: 1 },
      trades: tradeQuantities ?? (bigReport ? Array.from({ length: 4000 }, (_, i) => ({ n: i, side: "long", entry_price: 1, exit_price: 2 })) : [{ n: 1 }]),
    };
  },
  engineInfo: async () => ({ mode: "local", baked_in: true, version: null }),
  checkImage: async () => ({ mode: "local", baked_in: true, version: null }),
  pullImage: async (image: string) => ({ image, pulled: false, output: "" }),
} as unknown as EngineRunner;

before(async () => {
  assert.notEqual(process.env.PINEFORGE_ALLOW_ANYWHERE, "1", "these cases need the cwd scope");
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-syminfo-"));
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    hits.push(url);
    signals.push(init?.signal);
    if (url.includes("/exchangeInfo")) {
      if (binanceDown) return new Response("Service unavailable from a restricted location", { status: 451 });
      return new Response(JSON.stringify(url.includes("fapi") ? FAPI_INFO : SPOT_INFO));
    }
    if (url.includes("/klines")) return new Response(JSON.stringify(KLINES));
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(runner, { imageTools: false }).connect(b);
  client = new Client({ name: "syminfo-test", version: "0.0.0" });
  await client.connect(a);
});

after(async () => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  calls.length = 0;
  handed.length = 0;
  hits = [];
  signals = [];
  binanceDown = false;
  bigReport = false;
  engineRecords = "all";
  tradeQuantities = undefined;
  engineOwnWarnings = undefined;
  // exchangeInfo is cached for 5 minutes in process: step past it so each case starts cold
  shift += 6 * 60_000;
  Date.now = () => realNow() + shift;
});

let n = 0;
/** Three bars, their prices in steps of 0.01, which is also what the engine takes by itself. */
function bars(row = "1.01,2,0.5,1.5,10"): string {
  const path = join(dir, `bars-${++n}.csv`);
  writeFileSync(path, `${HEADER}\n1000,${row}\n2000,${row}\n3000,${row}\n`);
  return path;
}

async function call(name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  const text = ((r.content ?? []) as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
  let data: Record<string, any> | undefined;
  try { data = JSON.parse(text); } catch { /* an error message */ }
  return { isError: r.isError === true, text, data: data as Record<string, any> };
}

const backtest = (args: Record<string, unknown>) => call("backtest_pine", { source: PINE, ohlcv_csv_path: bars(), ...args });

// ─── the tool schemas ─────────────────────────────────────────────────────

test("backtest_pine and backtest_pine_grid take symbol, market and a strict syminfo", async () => {
  const { tools } = await client.listTools();
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    const props = (tools.find((t) => t.name === name)!.inputSchema as any).properties;
    assert.deepEqual(props.market.enum, ["spot", "usdt_perp"], name);
    assert.equal(props.symbol.type, "string", name);
    assert.deepEqual(Object.keys(props.syminfo.properties).sort(),
      ["basecurrency", "currency", "mincontract", "mintick", "pointvalue", "qty_step", "type"], name);
    assert.equal(props.syminfo.additionalProperties, false, name);
    assert.match(props.symbol.description, /The lot size is yours to give, as `syminfo\.qty_step`/);
    assert.match(props.symbol.description, /exchangeInfo/);
    assert.match(props.syminfo.description, /ticker, tickerid, timezone and session are not applied/);
  }
  const fetchTool = tools.find((t) => t.name === "fetch_binance_ohlcv")!;
  assert.match(fetchTool.description!, /\.instrument\.json/);
});

test("bad syminfo values are refused with the reason, not silently dropped", async () => {
  for (const syminfo of [{ qty_step: -1 }, { qty_step: 0 }, { mintick: 1e13 }, { type: "cré" }, { timezone: "UTC" },
    { ticker: "BTCUSDT" }, { tickerid: "BINANCE:BTCUSDT" }]) {
    const r = await backtest({ syminfo });
    assert.equal(r.isError, true, JSON.stringify(syminfo));
  }
  assert.equal(calls.length, 0);
});

// ─── backtest_pine ────────────────────────────────────────────────────────

test("symbol and the caller's lot size reach the runner; tick and currencies from exchangeInfo", async () => {
  const r = await backtest({ symbol: "btcusdt", market: "spot", syminfo: LOT });
  assert.equal(r.isError, false, r.text);
  assert.equal(calls.length, 1);
  const values = {
    qty_step: 0.00002, mincontract: 0.00002, mintick: 0.01, pointvalue: 1, type: "crypto", currency: "USDT", basecurrency: "BTC",
  };
  assert.deepEqual(handed, [values], "the engine is handed the values and nothing else: every text and number becomes a fact of the market");
  assert.deepEqual(r.data.instrument, {
    schema: INSTRUMENT_SCHEMA, resolved: true, ...values,
    source: { kind: "user", base: { kind: "exchange", market: "spot", symbol: "BTCUSDT", via: "symbol" }, overridden: ["qty_step", "mincontract"] },
  }, "beside the report: what was handed over and where it is from");
  assert.equal(r.data.instrument_text, "BTCUSDT spot: lot size 0.00002 (your syminfo), price step 0.01 (from Binance's public list), point value 1.");
  assert.deepEqual(r.data.applied_runtime.syminfo, recorded(values), "the engine's own record goes through as it is");
  assert.equal(r.data.warnings, undefined);
  assert.equal(existsSync(calls[0]!.syminfoPath!), false, "the file is gone with the request");
  assert.equal(hits.filter((u) => u.includes("/exchangeInfo")).length, 1);
});

test("a symbol alone, spot or USD-M: its tick size from that market's exchangeInfo, no lot size (not Binance's step), and the result says so", async () => {
  for (const [market, mintick, address] of [["spot", 0.01, "/api/v3/exchangeInfo"], ["usdt_perp", 0.1, "/fapi/v1/exchangeInfo"]] as const) {
    const r = await backtest({ symbol: "BTCUSDT", market });
    assert.equal(r.isError, false, r.text);
    assert.ok(hits.at(-1)!.includes(address), hits.at(-1));
    const inst = r.data.instrument;
    assert.deepEqual([inst.resolved, inst.qty_step, inst.mincontract, inst.mintick, inst.source.kind], [false, undefined, undefined, mintick, "exchange"]);
    assert.deepEqual(r.data.warnings, [NO_LOT_WARNING(`Binance ${market} BTCUSDT`)]);
    assert.deepEqual(handed.at(-1), { mintick, pointvalue: 1, type: "crypto", currency: "USDT", basecurrency: "BTC" }, "the engine is told what is known");
  }
});

// ─── `symbol` without `market` ────────────────────────────────────────────

test("symbol without market and no sidecar: spot is assumed and the result says so, for backtest_pine and backtest_pine_grid", async () => {
  const r = await backtest({ symbol: "BTCUSDT", syminfo: LOT });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.instrument.source.base.market, "spot");
  assert.deepEqual(r.data.warnings, [NO_MARKET_WARNING("BTCUSDT")]);
  const grid = await call("backtest_pine_grid", { source: PINE, ohlcv_csv_path: bars(), symbol: "BTCUSDT", syminfo: LOT, overrides: { commission_value: [0.04, 0.1] } });
  assert.equal(grid.isError, false, grid.text);
  assert.deepEqual(grid.data.warnings, [NO_MARKET_WARNING("BTCUSDT")]);
  // given, it is not an assumption
  assert.equal((await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT })).data.warnings, undefined);
  assert.equal((await backtest({ symbol: "BTCUSDT", market: "usdt_perp", syminfo: LOT })).data.warnings, undefined);
});

// ─── the engine's own warnings never replace ours ─────────────────────────

test("a report that has its own top-level warnings: ours first, then the engine's strings (bounded), never instead of ours", async () => {
  const ours = NO_LOT_WARNING("Binance spot BTCUSDT");
  engineOwnWarnings = ["engine says one", 7, null, "", { text: "not a string" }, "engine says two"];
  const r = await backtest({ symbol: "BTCUSDT", market: "spot" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.data.warnings, [ours, "engine says one", "engine says two"]);
  assert.equal(Object.keys(r.data)[0], "warnings");
  assert.equal(r.data.engine, "pineforge", "the rest of the report is as it was");
  // a repeat of one of ours is not said twice; a very long one is cut; at most 20 of the engine's are kept
  engineOwnWarnings = [ours, "x".repeat(5000), ...Array.from({ length: 40 }, (_, i) => `engine ${i}`)];
  const many = await backtest({ symbol: "BTCUSDT", market: "spot" });
  assert.equal(many.data.warnings[0], ours);
  assert.equal(many.data.warnings.filter((w: string) => w === ours).length, 1);
  assert.equal(many.data.warnings[1].length, 1000);
  assert.equal(many.data.warnings.length, 1 + 19, "ours, then the first 20 of the engine's (one of which was ours again)");
  assert.equal(many.data.warnings.at(-1), "engine 17");
  // not a list: ignored, ours stand
  engineOwnWarnings = "just a string";
  const text = await backtest({ symbol: "BTCUSDT", market: "spot" });
  assert.deepEqual(text.data.warnings, [ours]);
  // with nothing of ours to say, theirs are still reported
  engineOwnWarnings = ["only the engine's"];
  const alone = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.deepEqual(alone.data.warnings, ["only the engine's"]);
});

test("a report too large to return inline keeps ours and the engine's warnings in its summary", async () => {
  bigReport = true;
  engineOwnWarnings = ["engine says one"];
  const r = await backtest({ symbol: "BTCUSDT", market: "spot", report_path: join(dir, "big-report-warnings.json") });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.truncated, true);
  assert.deepEqual(r.data.warnings, [NO_LOT_WARNING("Binance spot BTCUSDT"), "engine says one"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "big-report-warnings.json"), "utf8")).warnings, r.data.warnings);
});

test("every request to Binance has a timeout, so a stalled mirror cannot stall a backtest", async () => {
  const r = await backtest({ symbol: "BTCUSDT", market: "spot" });
  assert.equal(r.isError, false, r.text);
  assert.equal(signals.length, 1);
  assert.ok(signals[0] instanceof AbortSignal, "fetch got no abort signal");
});

test("syminfo alone: the user's values, no Binance call, resolved", async () => {
  const r = await backtest({ syminfo: { qty_step: 0.001, mintick: 0.5, pointvalue: 50, type: "futures" } });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(hits, []);
  const inst = r.data.instrument;
  assert.deepEqual([inst.resolved, inst.qty_step, inst.mincontract, inst.mintick, inst.pointvalue, inst.type],
    [true, 0.001, 0.001, 0.5, 50, "futures"]);
  assert.deepEqual(inst.source, { kind: "user" });
  assert.equal(r.data.warnings, undefined);
});

test("syminfo wins over symbol", async () => {
  const r = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: { mintick: 0.5 } });
  assert.equal(r.isError, false, r.text);
  const inst = r.data.instrument;
  assert.deepEqual([inst.mintick, inst.currency, inst.source!.kind, inst.source!.overridden], [0.5, "USDT", "user", ["mintick"]]);
});

test("nothing given and no sidecar: nothing is passed to the runner (the run is the image's own), and the result says so", async () => {
  const r = await backtest({});
  assert.equal(r.isError, false, r.text);
  assert.equal(calls[0]!.syminfoPath, undefined, "an instrument with nothing to apply is not passed on");
  assert.equal("syminfo" in r.data.applied_runtime, false);
  assert.deepEqual(r.data.instrument, { schema: INSTRUMENT_SCHEMA, resolved: false, reason: "no symbol, syminfo or sidecar was given" });
  assert.equal(r.data.warnings.length, 2);
  assert.match(r.data.warnings[0], /^instrument grid unavailable for bars-\d+\.csv \(no symbol, syminfo or sidecar was given\): order quantity is not floored to a lot size but cut down to six significant digits, so trades can differ from TradingView's/);
  assert.equal(r.data.warnings[1], "no instrument was applied: the engine ran with its defaults (no lot size, tick 0.01, point value 1)");
  assert.equal(Object.keys(r.data)[0], "warnings");
  assert.deepEqual(hits, []);
});

test("Binance unreachable: still runs, unresolved, the reason and a warning; the caller's lot size is applied, and the missing tick is said", async () => {
  binanceDown = true;
  const r = await backtest({ symbol: "BTCUSDT", market: "spot" });
  assert.equal(r.isError, false, r.text);
  assert.equal(calls[0]!.syminfoPath, undefined);
  assert.match(r.data.warnings[0], /^instrument grid unavailable for Binance spot BTCUSDT \(Binance spot exchangeInfo unavailable: Binance 451/);
  assert.match(r.data.warnings[1], /^no instrument was applied: the engine ran with its defaults/);
  const given = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT, ohlcv_csv_path: bars("1.0005,2,0.5,1.5,10") });
  assert.deepEqual([given.data.instrument.resolved, given.data.instrument.qty_step, given.data.instrument.mintick], [true, 0.00002, undefined]);
  assert.deepEqual(handed, [{ qty_step: 0.00002, mincontract: 0.00002 }], "the step of the file's prices is told, not applied");
  assert.equal(given.data.warnings.length, 1);
  assert.match(given.data.warnings[0], /^the instrument has no mintick \(Binance spot exchangeInfo unavailable: Binance 451.*\), so the engine's default tick of 0\.01 applies .* The prices in the file are multiples of 0\.0005; if that is the symbol's price step: `"syminfo": \{"qty_step":0\.00002,"mintick":0\.0005\}`$/);
});

test("a symbol Binance does not list: still runs, unresolved", async () => {
  const r = await backtest({ symbol: "NOPEUSDT", market: "spot" });
  assert.equal(r.isError, false, r.text);
  assert.equal(calls[0]!.syminfoPath, undefined);
  assert.match(r.data.warnings[0], /\(NOPEUSDT is not in Binance spot exchangeInfo\)/);
  assert.equal(r.data.warnings.length, 2);
});

test("a report too large to return inline still states the instrument and the warnings", async () => {
  bigReport = true;
  const r = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT, report_path: join(dir, "big-report.json") });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.truncated, true);
  assert.equal(r.data.applied_runtime.syminfo.qty_step, 0.00002);
  assert.deepEqual([r.data.instrument.resolved, r.data.instrument.mintick, r.data.instrument.source.kind], [true, 0.01, "user"]);
  const whole = JSON.parse(readFileSync(join(dir, "big-report.json"), "utf8"));
  assert.deepEqual([whole.instrument, whole.applied_runtime], [r.data.instrument, r.data.applied_runtime]);
  bigReport = true;
  const none = await backtest({ report_path: join(dir, "big-report-none.json") });
  assert.equal(none.data.truncated, true);
  assert.equal(none.data.instrument.resolved, false);
  assert.equal(none.data.warnings.length, 2, "the unresolved warning and the plain statement that nothing was applied");
  assert.match(none.data.warnings[1], /^no instrument was applied/);
});

test("an engine image that does not report or apply the instrument is named in the result", async () => {
  engineRecords = "nothing"; // it doesn't read the file at all
  const missing = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.equal(missing.isError, false, missing.text);
  assert.deepEqual(missing.data.warnings, [
    "the engine's report does not show qty_step, mincontract, type, currency, basecurrency of the instrument as applied " +
    "(applied_runtime.syminfo): its image may be too old to take them, so the lot size was probably not applied",
  ]);
  engineRecords = "lot only"; // releases before 2.0.0 read the lot size, the tick and the point value from it
  const part = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.deepEqual(part.data.warnings, [
    "the engine's report does not show type, currency, basecurrency of the instrument as applied " +
    "(applied_runtime.syminfo): its image may be too old to take them",
  ]);
});

test("a tick and a point value alone: the engine keeps no record of them, and the result does not claim they were left out", async () => {
  const r = await backtest({ syminfo: { mintick: 0.5, pointvalue: 2 } });
  assert.deepEqual(handed, [{ mintick: 0.5, pointvalue: 2 }]);
  assert.equal("syminfo" in r.data.applied_runtime, false);
  assert.equal(r.data.warnings.length, 1);
  assert.match(r.data.warnings[0], /^instrument grid unavailable/);
});

const FLOORED = [0.08166, 0.08032, 0.5, 0.00002].map((qty) => ({ qty }));

test("the engine says the lot size is applied and its trades are multiples of it: nothing to add", async () => {
  tradeQuantities = FLOORED;
  const r = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.equal(r.data.warnings, undefined);
});

test("quantities that are not multiples of the reported lot size: the older-engine warning, counts exact", async () => {
  tradeQuantities = [...FLOORED, { qty: 2.5981822415754863e-8 }, { qty: 0.0816684 }];
  const r = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.deepEqual(r.data.warnings, [
    "the engine reported the lot size applied, but 2 of 6 trade quantities are not multiples of it (an older engine ignores it)",
  ]);
  // the report itself is not edited
  assert.equal(r.data.trades.length, 6);
  assert.equal(r.data.trades[4].qty, 2.5981822415754863e-8);
});

test("a lone range-end mark that is not a multiple is not counted; with others it is", async () => {
  tradeQuantities = [...FLOORED, { qty: 0.123456789, open_at_end: true }];
  const lone = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.equal(lone.data.warnings, undefined);
  tradeQuantities = [...FLOORED, { qty: 0.123456789, open_at_end: true }, { qty: 1e-8 }];
  const both = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.match(both.data.warnings[0], /but 2 of 6 trade quantities are not multiples of it/);
});

test("the quantity check tolerates float rounding (1e-6 of a step) and the grid reports it once", async () => {
  tradeQuantities = [{ qty: 0.08166000000000001 }, { qty: 0.0816600000001 }, { qty: 0.3 }];
  const r = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.equal(r.data.warnings, undefined, "0.08166 + 1e-13 is within 1e-6 of one 0.00002 step");
  tradeQuantities = [{ qty: 1e-8 }, { qty: 0.5 }];
  const grid = await call("backtest_pine_grid", { source: PINE, ohlcv_csv_path: bars(), symbol: "BTCUSDT", market: "spot", syminfo: LOT, overrides: { commission_value: [0.04, 0.1, 0.2] } });
  assert.equal(grid.data.warnings.length, 1);
  assert.match(grid.data.warnings[0], /1 of 2 trade quantities/);
});

test("without a lot step in what the engine reports, quantities are not judged", async () => {
  tradeQuantities = [{ qty: 1e-8 }];
  const r = await backtest({ syminfo: { mintick: 0.5 } }); // unresolved: no lot size asked for, none applied
  assert.equal(r.data.warnings.some((w: string) => /not multiples/.test(w)), false);
});

test("the grid names an engine that did not apply the instrument once, not once per combination", async () => {
  engineRecords = "nothing";
  const r = await call("backtest_pine_grid", {
    source: PINE, ohlcv_csv_path: bars(), symbol: "BTCUSDT", market: "spot", syminfo: LOT, overrides: { commission_value: [0.04, 0.1, 0.2] },
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(calls.length, 3);
  assert.equal(r.data.warnings.length, 1);
});

// ─── fetch_binance_ohlcv and its sidecar ──────────────────────────────────

const fetchArgs = (out: string, extra: Record<string, unknown> = {}) =>
  ({ symbol: "BTCUSDT", interval: "4h", limit: 3, start_time: 1000, end_time: 3000, output_path: out, ...extra });

test("fetch_binance_ohlcv records the instrument next to the CSV and says so, and that the lot size isn't in it", async () => {
  const out = join(dir, "btc-4h.csv");
  const r = await call("fetch_binance_ohlcv", fetchArgs(out));
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.bars, 3);
  assert.equal(r.data.instrument_path, `${out}.instrument.json`);
  assert.deepEqual(r.data.warnings, [`no lot size recorded for Binance spot BTCUSDT (${NO_LOT}). ${LOT_HINT}`]);
  const inst = r.data.instrument;
  assert.deepEqual([inst.resolved, inst.qty_step, inst.mintick, inst.currency], [false, undefined, 0.01, "USDT"]);
  assert.equal("tickerid" in inst, false);
  assert.equal(inst.source.kind, "exchange");
  assert.match(inst.source.fetched_at, /^\d{4}-\d\d-\d\dT/);
  const onDisk = JSON.parse(readFileSync(sidecarPath(out), "utf8"));
  assert.match(onDisk.csv.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(onDisk, { ...inst, csv: { interval: "4h", first_open_time: 1000, last_open_time: 3000, bars: 3, sha256: onDisk.csv.sha256 } });
});

test("backtest_pine finds the sidecar of a fetched CSV: no symbol, no lookup; the lot size is all that the caller adds", async () => {
  const out = join(dir, "eth-4h.csv");
  await call("fetch_binance_ohlcv", fetchArgs(out, { symbol: "ETHUSDT" }));
  hits = [];
  const r = await call("backtest_pine", { source: PINE, ohlcv_csv_path: out });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(hits, []);
  const inst = r.data.instrument;
  assert.deepEqual([inst.resolved, inst.mintick, inst.currency], [false, 0.01, "USDT"]);
  const source = { kind: "exchange", market: "spot", symbol: "ETHUSDT", via: "sidecar" };
  assert.deepEqual(inst.source, source, "without the fetch time, which would change the fingerprint of an identical run");
  assert.deepEqual(r.data.warnings, [NO_LOT_WARNING("Binance spot ETHUSDT")]);
  const given = await call("backtest_pine", { source: PINE, ohlcv_csv_path: out, syminfo: { qty_step: 0.0003 } });
  assert.deepEqual([given.data.instrument.qty_step, given.data.instrument.mintick, given.data.instrument.source.base, given.data.warnings], [0.0003, 0.01, source, undefined]);
  assert.deepEqual(hits, []);
});

test("a sidecar the CSV no longer matches is ignored, and says why", async () => {
  const out = join(dir, "stale-4h.csv");
  await call("fetch_binance_ohlcv", fetchArgs(out));
  writeFileSync(out, `${HEADER}\n5000,1,2,0.5,1.5,10\n6000,1,2,0.5,1.5,10\n`);
  const r = await call("backtest_pine", { source: PINE, ohlcv_csv_path: out });
  assert.equal(r.isError, false, r.text);
  assert.equal(calls[0]!.syminfoPath, undefined);
  assert.match(r.data.warnings[0], /\(sidecar ignored: stale-4h\.csv\.instrument\.json was written for bars 1000\.\.3000 and the CSV now holds 5000\.\.6000\)/);
});

test("symbol without market keeps the market the CSV was fetched for; a market that disagrees is warned about", async () => {
  const out = join(dir, "eth-perp-4h.csv");
  await call("fetch_binance_ohlcv", fetchArgs(out, { symbol: "DOGEUSDT", market: "usdt_perp" }));
  shift += 6 * 60_000; // exchangeInfo is cached for 5 minutes: look it up again
  hits = [];
  const same = await call("backtest_pine", { source: PINE, ohlcv_csv_path: out, symbol: "DOGEUSDT", syminfo: LOT });
  assert.equal(same.isError, false, same.text);
  assert.ok(hits.some((u) => u.includes("/fapi/v1/exchangeInfo")), "the perpetual's exchangeInfo, not spot's");
  assert.equal(same.data.instrument.source.base.market, "usdt_perp");
  assert.equal(same.data.warnings, undefined);
  const other = await call("backtest_pine", { source: PINE, ohlcv_csv_path: out, symbol: "DOGEUSDT", market: "spot", syminfo: LOT });
  assert.equal(other.data.instrument.source.base.market, "spot");
  assert.deepEqual(other.data.warnings, [
    "the CSV was fetched for usdt_perp (its sidecar says so), but market spot was given: the instrument is DOGEUSDT on spot",
  ]);
});

test("usdt_perp fetch records the USD-M instrument", async () => {
  const out = join(dir, "btc-perp.csv");
  const r = await call("fetch_binance_ohlcv", fetchArgs(out, { market: "usdt_perp" }));
  assert.equal(r.isError, false, r.text);
  assert.deepEqual([r.data.instrument.qty_step, r.data.instrument.mintick, r.data.instrument.source.market], [undefined, 0.1, "usdt_perp"]);
});

test("exchangeInfo down: the CSV is still written, no instrument, a warning, and a stale sidecar is removed", async () => {
  const out = join(dir, "down-4h.csv");
  await call("fetch_binance_ohlcv", fetchArgs(out));
  assert.equal(existsSync(sidecarPath(out)), true);
  binanceDown = true;
  shift += 6 * 60_000; // the earlier success is cached; step past it
  const r = await call("fetch_binance_ohlcv", fetchArgs(out, { symbol: "ETHUSDT" }));
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.bars, 3);
  assert.equal(r.data.instrument.resolved, false);
  assert.equal(r.data.instrument_path, null);
  assert.match(r.data.warnings[0], /no instrument recorded next to the CSV \(Binance 451/);
  assert.equal(existsSync(out), true);
  assert.equal(existsSync(sidecarPath(out)), false, "a sidecar of the previous symbol must not describe the new CSV");
});

// ─── backtest_pine_grid ───────────────────────────────────────────────────

test("backtest_pine_grid applies one instrument to every combination and shows it", async () => {
  const r = await call("backtest_pine_grid", {
    source: PINE, ohlcv_csv_path: bars(), symbol: "BTCUSDT", market: "spot", syminfo: LOT,
    overrides: { commission_value: [0.04, 0.1] },
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls.map((c) => c.syminfoPath)).size, 1, "one file for the whole sweep");
  assert.deepEqual(handed.map((h: any) => h.qty_step), [0.00002, 0.00002]);
  assert.equal(r.data.instrument.resolved, true);
  assert.equal(r.data.instrument.source.base.symbol, "BTCUSDT");
  assert.equal(r.data.warnings, undefined);
});

test("backtest_pine_grid warns when the grid is unknown", async () => {
  const r = await call("backtest_pine_grid", {
    source: PINE, ohlcv_csv_path: bars(), overrides: { commission_value: [0.04] },
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.instrument.resolved, false);
  assert.equal(calls[0]!.syminfoPath, undefined);
  assert.equal(r.data.warnings.length, 2);
  assert.match(r.data.warnings[1], /^no instrument was applied/);
});
