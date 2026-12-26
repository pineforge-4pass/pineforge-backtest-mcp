// check_tradingview_parity and the instrument: the lot size and the price step are the user's to say, by `syminfo` (the
// price step of a Binance ticker is in Binance's own public list). Where one is missing the tool asks before it runs, with
// the steps that the user's list and bars show. What it settles goes to the grading core as request key `instrument`, in
// the shape the core accepts, and is described in the text. Every lot size here is a made one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineRunner, ParityCall } from "../src/engine.js";
import { coreInstrument, parityInstrument, parityToolResult, type ParityDeps, type ParityToolArgs } from "../src/parity-tool.js";
import {
  INSTRUMENT_SCHEMA,
  LOT_HINT,
  instrumentFromBinance,
  layerUserSyminfo,
  resolveInstrument,
  unresolvedInstrument,
  writeSidecar,
  type BinanceSymbolInfo,
  type Instrument,
} from "../src/instrument.js";
import { reportXlsx, SAMPLE_PROPERTIES } from "./fixtures/parity/xlsx.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const PINE = '//@version=6\nstrategy("x")\n';
const SPOT = JSON.parse(read("./fixtures/binance/spot-exchangeinfo.json")).symbols as BinanceSymbolInfo[];
const FAPI = JSON.parse(read("./fixtures/binance/fapi-exchangeinfo.json")).symbols as BinanceSymbolInfo[];
const spot = (symbol: string) => SPOT.find((s) => s.symbol === symbol)!;
const fapi = (symbol: string) => FAPI.find((s) => s.symbol === symbol)!;
const NO_LOT = "TradingView's lot size for this symbol was not given";
const gridWarning = (label: string, why: string) =>
  `instrument grid unavailable for ${label} (${why}): order quantity is not floored ` +
  `to a lot size but cut down to six significant digits, so trades can differ from TradingView's. ${LOT_HINT}`;
const NO_SIZES_WARNING = "The trade list has no size column ('Size (qty)'); sizes are not compared.";
/** Prices that move in 0.01, which is also what the engine takes by itself. */
const BARS = "timestamp,open,high,low,close,volume\n1743379200000,100.01,102.5,99.98,102.03,1\n";
/** Prices that move in 0.0005. */
const FINE = "timestamp,open,high,low,close,volume\n1743379200000,1.2345,1.235,1.234,1.235,1\n";

/** A made list of two trades, sizes to three digits behind the point; `column` names their column. */
const list = (column: string) => `Trade number,Type,Date and time,Signal,Price USDT,${column},Net PnL USDT
1,Exit long,2025-03-31 12:00,close,102,0.125,0.25
1,Entry long,2025-03-31 08:15,open,100,0.125,0.25
2,Exit long,2025-04-01 08:00,close,104,1.5,3
2,Entry long,2025-03-31 16:00,open,102,1.5,3`;
const CSV = list("Size (qty)");
const NO_SIZES = list("Size");

const tmp = mkdtempSync(join(tmpdir(), "pf-parity-instrument-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const barsFile = (text = BARS) => {
  const path = join(tmp, `bars-${++n}.csv`);
  writeFileSync(path, text);
  return path;
};

/** A Binance symbol with TradingView's lot size, as the sidecar of an earlier version has it. */
function recorded(info: BinanceSymbolInfo, market: "spot" | "usdt_perp", lot: number): Instrument {
  const { reason: _none, ...known } = instrumentFromBinance(info, market);
  return { ...known, resolved: true, qty_step: lot, mincontract: lot, source: { ...known.source!, kind: "tradingview" } };
}

// A runner that records the core's request and answers as the core does: it echoes the instrument it was given.
function fakeRunner() {
  const calls: ParityCall[] = [];
  const runner = {
    mode: "local",
    async parity(call: ParityCall) {
      calls.push(call);
      return {
        ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 5, unmatched_tradingview: 0,
        unmatched_pineforge: 0, mismatches: [], warnings: [],
        applied_instrument: (call.request.instrument as unknown) ?? null,
      };
    },
  } as unknown as EngineRunner;
  return { runner, calls, sent: (i = calls.length - 1) => calls[i]!.request.instrument as Record<string, unknown> };
}

const seenLookups: string[] = [];
const lookup = async (market: string, symbol: string) => {
  seenLookups.push(`${market}:${symbol}`);
  return (market === "spot" ? SPOT : FAPI).find((s) => s.symbol === symbol);
};
const down = async () => { throw new Error("Binance 451 for https://api.binance.com/x: blocked"); };
const depsWith = (lookupFn: typeof lookup = lookup): ParityDeps => ({
  resolvePath: (p) => resolve(p),
  fetchBinanceCsv: async () => ({ csv: BARS, bars: 1 }),
  resolveInstrument: (req, csvPath, inputPath) => resolveInstrument(req, csvPath, lookupFn, inputPath),
});

const base = { pine: PINE, tradingview_trades: CSV, timeframe: "15", range_start: "2025-03-31T00:00:00Z", chart_timezone: "Asia/Taipei" };
const LOT = { qty_step: 0.001 };

// ─── the question ─────────────────────────────────────────────────────────

test("a check without a lot size asks before it runs, with the line to pass on; passed on, it runs", async () => {
  const { runner, calls, sent } = fakeRunner();
  const asked = await parityToolResult(runner, { ...base, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile() }, depsWith());
  const message = "This check needs the symbol's lot size and uses only what you say. The sizes in your trade list are multiples of 0.001. " +
    "If that is the symbol's lot size, call again with the same arguments and `\"syminfo\": {\"qty_step\":0.001}`; if not, with the " +
    "right one: a script on the symbol's chart on TradingView reads it as `syminfo.mincontract`. Nothing has run.";
  assert.deepEqual(asked.structuredContent, { ok: false, error: "facts_needed", message, syminfo: LOT });
  assert.equal(asked.isError, true);
  assert.equal(asked.content[0]!.text.split("\n")[0], `The check asks before it runs: ${message}`);
  assert.equal(calls.length, 0, "nothing ran");

  const { syminfo } = asked.structuredContent as { syminfo: typeof LOT };
  const out = await parityToolResult(runner, { ...base, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile(), syminfo }, depsWith());
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual(sent(), {
    schema: INSTRUMENT_SCHEMA, resolved: true,
    qty_step: 0.001, mincontract: 0.001, mintick: 0.01, pointvalue: 1, type: "crypto", currency: "USDT", basecurrency: "BTC",
    source: { kind: "user", venue: "binance_spot", symbol: "BTCUSDT" },
  });
  assert.deepEqual(out.structuredContent.applied_instrument, sent());
  assert.deepEqual(out.structuredContent.warnings, []);
  assert.ok(out.content[0]!.text.includes(
    "\nInstrument: BTCUSDT spot: lot size 0.001 (your syminfo), price step 0.01 (from Binance's public list), point value 1.\n"), out.content[0]!.text);
  assert.deepEqual(JSON.parse(out.content[1]!.text), out.structuredContent);
});

test("another exchange: lot size and price step are both asked for, each with the step that the user's own data show", async () => {
  const { runner, calls, sent } = fakeRunner();
  const asked = await parityToolResult(runner, { ...base, symbol: "BYBIT:XYZUSDT", ohlcv_csv_path: barsFile(FINE) }, depsWith());
  assert.deepEqual(asked.structuredContent.syminfo, { qty_step: 0.001, mintick: 0.0005 });
  assert.match(asked.structuredContent.message as string, new RegExp(
    "^This check needs the symbol's lot size and price step and uses only what you say\\. The sizes in your trade list are multiples of 0\\.001 " +
    "and the prices of your bars are multiples of 0\\.0005\\. .* if not, with the right ones: .* reads them as `syminfo\\.mincontract` and `syminfo\\.mintick`\\."));
  assert.equal(calls.length, 0);
  // what the user has said stays in the line, and only what is missing is asked for
  const second = await parityToolResult(runner, { ...base, symbol: "BYBIT:XYZUSDT", ohlcv_csv_path: barsFile(FINE), syminfo: { qty_step: 1, type: "crypto" } }, depsWith());
  assert.deepEqual(second.structuredContent.syminfo, { qty_step: 1, type: "crypto", mintick: 0.0005 });
  assert.match(second.structuredContent.message as string, /^This check needs the symbol's price step and uses only what you say\. The prices of your bars are multiples of 0\.0005\./);
  // the user's word is what runs, also where it is another step than the one seen
  const out = await parityToolResult(runner, { ...base, symbol: "BYBIT:XYZUSDT", ohlcv_csv_path: barsFile(FINE), syminfo: { qty_step: 0.01, mintick: 0.0001, pointvalue: 1 } }, depsWith());
  assert.deepEqual(sent(), {
    schema: INSTRUMENT_SCHEMA, resolved: true, qty_step: 0.01, mincontract: 0.01, mintick: 0.0001, pointvalue: 1, source: { kind: "user" },
  });
  assert.deepEqual(out.structuredContent.warnings, []);
  assert.match(out.content[0]!.text, /\nInstrument: lot size 0\.01 \(your syminfo\), price step 0\.0001 \(your syminfo\), point value 1\.\n/);
});

test("a price step of 0.01 is what the engine takes by itself, so it alone is no question", async () => {
  const { runner, sent } = fakeRunner();
  const out = await parityToolResult(runner, { ...base, symbol: "NASDAQ:XYZ", ohlcv_csv_path: barsFile(), syminfo: { qty_step: 0.001 } }, depsWith());
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual([sent().qty_step, sent().mintick], [0.001, undefined]);
  assert.deepEqual(out.structuredContent.warnings, []);
  assert.match(out.content[0]!.text, /price step 0\.01 \(the engine's default\)/);
  // with the lot size missing too, the one question names both
  const both = await parityToolResult(runner, { ...base, symbol: "NASDAQ:XYZ", ohlcv_csv_path: barsFile() }, depsWith());
  assert.deepEqual(both.structuredContent.syminfo, { qty_step: 0.001, mintick: 0.01 });
});

test("a list without sizes shows no lot size: the run goes ahead, the core is told it is unresolved, and the result warns", async () => {
  const { runner, sent } = fakeRunner();
  const bare = { ...base, tradingview_trades: NO_SIZES };
  const out = await parityToolResult(runner, { ...bare, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile() }, depsWith());
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual([sent().resolved, sent().reason, sent().qty_step, sent().mincontract, sent().mintick], [false, NO_LOT, undefined, undefined, 0.01]);
  assert.deepEqual(sent().source, { kind: "exchange", venue: "binance_spot", symbol: "BTCUSDT" });
  assert.deepEqual(out.structuredContent.warnings, [gridWarning("Binance spot BTCUSDT", NO_LOT), NO_SIZES_WARNING]);
  assert.ok(out.content[0]!.text.includes(`\nInstrument: BTCUSDT spot: no lot size (${NO_LOT}), so order quantity is not floored to one but ` +
    "cut down to six significant digits; price step 0.01 (from Binance's public list), point value 1.\n"), out.content[0]!.text);
  // a .P ticker is the USD-M market: the label says so
  const perp = await parityToolResult(runner, { ...bare, symbol: "BINANCE:BTCUSDT.P", ohlcv_csv_path: barsFile() }, depsWith());
  assert.deepEqual(perp.structuredContent.warnings, [gridWarning("Binance usdt_perp BTCUSDT", NO_LOT), NO_SIZES_WARNING]);
  // nothing known of the market and nothing to see but the price step
  const other = await parityToolResult(runner, { ...bare, symbol: "BYBIT:BTCUSDT", ohlcv_csv_path: barsFile() }, depsWith());
  assert.deepEqual(sent(), { schema: INSTRUMENT_SCHEMA, resolved: false, reason: "no instrument source for BYBIT" });
  assert.deepEqual(other.structuredContent.warnings, [gridWarning("BYBIT:BTCUSDT", "no instrument source for BYBIT"), NO_SIZES_WARNING]);
  // the caller's own lot size is all it takes
  const given = await parityToolResult(runner, { ...bare, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile(), syminfo: LOT }, depsWith());
  assert.deepEqual(given.structuredContent.warnings, [NO_SIZES_WARNING]);
});

// ─── the symbol ───────────────────────────────────────────────────────────

test("a .P ticker is the USD-M perpetual: its tick size", async () => {
  const { runner, sent } = fakeRunner();
  seenLookups.length = 0;
  const out = await parityToolResult(runner, { ...base, symbol: "binance:btcusdt.p", ohlcv_csv_path: barsFile(), syminfo: LOT }, depsWith());
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual(seenLookups, ["usdt_perp:BTCUSDT"]);
  assert.deepEqual([sent().qty_step, sent().mintick, sent().source], [0.001, 0.1, { kind: "user", venue: "binance_usdt_perp", symbol: "BTCUSDT" }]);
  assert.match(out.content[0]!.text, /Instrument: BTCUSDT USDT-M perpetual: lot size 0\.001 \(your syminfo\), price step 0\.1 \(from Binance's public list\)/);
});

test("fetched bars and the instrument come from the same ticker (one lookup, one fetch)", async () => {
  const { runner, sent } = fakeRunner();
  const fetched: unknown[][] = [];
  seenLookups.length = 0;
  const deps = { ...depsWith(), fetchBinanceCsv: async (...a: unknown[]) => { fetched.push(a); return { csv: BARS, bars: 1 }; } } as ParityDeps;
  const out = await parityToolResult(runner, { ...base, symbol: "BINANCE:ETHUSDT.P", syminfo: LOT }, deps);
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual(fetched.map((f) => f.slice(0, 3)), [["usdt_perp", "ETHUSDT", "15m"]]);
  assert.deepEqual(seenLookups, ["usdt_perp:ETHUSDT"]);
  assert.equal(sent().mintick, 0.01);
});

test("the ticker names the market, so the parity tool never has the backtest's `market not given` warning", async () => {
  const { runner } = fakeRunner();
  for (const symbol of ["BINANCE:BTCUSDT", "BINANCE:BTCUSDT.P", "binance:ethusdt"]) {
    const out = await parityToolResult(runner, { ...base, symbol, ohlcv_csv_path: barsFile(), syminfo: LOT }, depsWith());
    assert.deepEqual(out.structuredContent.warnings, [], symbol);
  }
  // with bars of the user's own and no ticker the instrument is the bars' sidecar or `syminfo`: no market is assumed either
  const own = await parityToolResult(runner, { ...base, ohlcv_csv: BARS, syminfo: { ...LOT, mintick: 0.1 } }, depsWith());
  assert.deepEqual(own.structuredContent.warnings, []);
});

test("Binance unreachable: the price step of the bars is asked for, and the user's word goes without it", async () => {
  const { runner, sent } = fakeRunner();
  const asked = await parityToolResult(runner, { ...base, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile(FINE), syminfo: LOT }, depsWith(down));
  assert.deepEqual([asked.structuredContent.error, asked.structuredContent.syminfo], ["facts_needed", { qty_step: 0.001, mintick: 0.0005 }]);
  await parityToolResult(runner, { ...base, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile(FINE), syminfo: { qty_step: 0.001, mintick: 0.0005 } }, depsWith(down));
  assert.deepEqual(sent(), {
    schema: INSTRUMENT_SCHEMA, resolved: true, qty_step: 0.001, mincontract: 0.001, mintick: 0.0005,
    source: { kind: "user", venue: "binance_spot", symbol: "BTCUSDT" },
  });
  // nothing to see in either file: it runs, and the warning says why the lot size is unknown
  const out = await parityToolResult(runner, { ...base, tradingview_trades: NO_SIZES, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile() }, depsWith(down));
  const warnings = out.structuredContent.warnings as string[];
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /^instrument grid unavailable for Binance spot BTCUSDT \(Binance spot exchangeInfo unavailable: Binance 451 .*: blocked\): /);
});

test("`syminfo` goes over the resolved symbol, Binance's tick size included", async () => {
  const { runner, sent } = fakeRunner();
  const out = await parityToolResult(runner, { ...base, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile(), syminfo: { qty_step: 0.01, mintick: 0.5 } }, depsWith());
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual([sent().qty_step, sent().mincontract, sent().mintick, sent().source], [0.01, 0.01, 0.5, { kind: "user", venue: "binance_spot", symbol: "BTCUSDT" }]);
  assert.match(out.content[0]!.text, /Instrument: BTCUSDT spot: lot size 0\.01 \(your syminfo\), price step 0\.5 \(your syminfo\)/);
});

test("without a ticker, the sidecar next to your own bars file names the instrument", async () => {
  const { runner, sent } = fakeRunner();
  const feed = { interval: "15m", first_open_time: 1743379200000, last_open_time: 1743379200000, bars: 1 };
  const path = barsFile();
  await writeSidecar(path, instrumentFromBinance(spot("ETHUSDT"), "spot"), feed);
  const asked = await parityToolResult(runner, { ...base, ohlcv_csv_path: path }, depsWith());
  assert.deepEqual(asked.structuredContent.syminfo, LOT, "it has the price step, not the lot size");
  const out = await parityToolResult(runner, { ...base, ohlcv_csv_path: path, syminfo: LOT }, depsWith());
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual([sent().resolved, sent().qty_step, sent().mintick, sent().source], [true, 0.001, 0.01, { kind: "user", venue: "binance_spot", symbol: "ETHUSDT" }]);
  assert.deepEqual(out.structuredContent.warnings, []);
  // an earlier version recorded a lot size there: that one
  const earlier = barsFile();
  await writeSidecar(earlier, recorded(spot("ETHUSDT"), "spot", 0.0003), feed);
  await parityToolResult(runner, { ...base, ohlcv_csv_path: earlier }, depsWith());
  assert.deepEqual([sent().qty_step, (sent().source as { kind: string }).kind], [0.0003, "tradingview"]);
  // bars without one, and no sizes in the list: unresolved, and the warning names the file
  const none = await parityToolResult(runner, { ...base, tradingview_trades: NO_SIZES, ohlcv_csv_path: barsFile() }, depsWith());
  assert.equal(sent().resolved, false);
  assert.match((none.structuredContent.warnings as string[])[0]!, /^instrument grid unavailable for bars-\d+\.csv \(no symbol, syminfo or sidecar was given\)/);
  // bars passed as text have no file next to them: the label is the instrument
  const inline = await parityToolResult(runner, { ...base, tradingview_trades: NO_SIZES, ohlcv_csv: BARS }, depsWith());
  assert.match((inline.structuredContent.warnings as string[])[0]!, /^instrument grid unavailable for the instrument \(/);
});

test("without the resolver (older callers of the module) no instrument is passed and nothing is asked or warned", async () => {
  const { runner, calls } = fakeRunner();
  const deps = { resolvePath: (p: string) => resolve(p), fetchBinanceCsv: async () => ({ csv: BARS, bars: 1 }) } as ParityDeps;
  const out = await parityToolResult(runner, { ...base, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile() }, deps);
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.equal("instrument" in calls[0]!.request, false);
  assert.deepEqual(out.structuredContent.warnings, []);
  assert.equal(await parityInstrument({ ...base } as ParityToolArgs, "BINANCE:BTCUSDT", { path: barsFile() }, deps), undefined);
});

test("instrument warnings come before the export's and the core's, and after nothing but the release warning", async () => {
  const runner = {
    mode: "local",
    async parity() {
      return { ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 5, unmatched_tradingview: 0,
        unmatched_pineforge: 0, mismatches: [], warnings: ["the core's own warning"], versions: { engine: "0.9.0", codegen: "0.9.0" } };
    },
  } as unknown as EngineRunner;
  const out = await parityToolResult(runner, { ...base, tradingview_trades: NO_SIZES, symbol: "BINANCE:BTCUSDT", ohlcv_csv_path: barsFile() }, depsWith());
  const [release, ...rest] = out.structuredContent.warnings as string[];
  assert.match(release!, /^This check ran on engine 0\.9\.0/);
  assert.deepEqual(rest, [gridWarning("Binance spot BTCUSDT", NO_LOT), NO_SIZES_WARNING, "the core's own warning"]);
});

// ─── what the XLSX export says of the symbol ──────────────────────────────

/** The made list as TradingView's XLSX report of a future: its Properties state the price step, the point value and the currency. */
const FUTURE = (facts: Record<string, string> = {}) => reportXlsx(CSV, SAMPLE_PROPERTIES.map(([name, value]) => [name!, ({
  "Trading range": "Mar 31, 2025, 08:00 — Apr 1, 2025, 08:00", Symbol: "CME_MINI:MES1!", "Tick size": "0.25", "Point value": "5", Currency: "USD", ...facts,
} as Record<string, string>)[name as string] ?? value ?? ""])).toString("base64");

test("an XLSX export states price step, point value and currency of its symbol: only the lot size is asked for", async () => {
  const { runner, sent } = fakeRunner();
  const call = { pine: PINE, tradingview_trades: FUTURE(), chart_timezone: "Asia/Taipei", ohlcv_csv_path: barsFile() };
  const asked = await parityToolResult(runner, call, depsWith());
  assert.deepEqual([asked.structuredContent.error, asked.structuredContent.syminfo], ["facts_needed", { qty_step: 0.001 }]);
  const out = await parityToolResult(runner, { ...call, syminfo: { qty_step: 1 } }, depsWith());
  assert.equal(out.isError, false, out.content[0]!.text);
  assert.deepEqual(sent(), {
    schema: INSTRUMENT_SCHEMA, resolved: true, qty_step: 1, mincontract: 1, mintick: 0.25, pointvalue: 5, currency: "USD", source: { kind: "user" },
  });
  assert.match(out.content[0]!.text, /\nInstrument: lot size 1 \(your syminfo\), price step 0\.25 \(from your export's Properties\), point value 5\.\n/);
  assert.match(out.content[0]!.text, /From the export's Properties: .*syminfo\.pointvalue, syminfo\.currency, syminfo\.mintick\./);
  // the caller's own word goes before the export's
  const own = await parityToolResult(runner, { ...call, syminfo: { qty_step: 1, mintick: 0.5 } }, depsWith());
  assert.deepEqual([sent().mintick, sent().pointvalue], [0.5, 5]);
  assert.match(own.content[0]!.text, /price step 0\.5 \(your syminfo\)/);
});

test("a price step in the export that is no plain number is not half read: it is asked for, and the result says why", async () => {
  const { runner } = fakeRunner();
  const call = { pine: PINE, chart_timezone: "Asia/Taipei", ohlcv_csv_path: barsFile(FINE), syminfo: { qty_step: 1 } };
  const asked = await parityToolResult(runner, { ...call, tradingview_trades: FUTURE({ "Tick size": "1/32" }) }, depsWith());
  assert.deepEqual([asked.structuredContent.error, asked.structuredContent.syminfo], ["facts_needed", { qty_step: 1, mintick: 0.0005 }]);
  const out = await parityToolResult(runner, { ...call, tradingview_trades: FUTURE({ "Tick size": "1/32" }), syminfo: { qty_step: 1, mintick: 0.03125 } }, depsWith());
  assert.ok((out.structuredContent.warnings as string[]).includes("Could not read the export's \"Tick size\" (1/32); pass `syminfo.mintick` if it matters."), out.content[0]!.text);
});

/** What the real core makes of the input; one line of JSON. */
function core(expression: string, input: unknown) {
  const py = ["import json, sys", "sys.path.insert(0, 'parity')", "import pf_parity as pf", "x = json.load(sys.stdin)",
    `print(json.dumps(${expression}))`].join("\n");
  const r = spawnSync("python3", ["-c", py], { cwd: root, input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

// ─── the shape the core accepts ───────────────────────────────────────────

test("coreInstrument keeps what the core knows: no market/via/base/overridden/fetched_at, a reason of at most 64 characters", () => {
  const tv = recorded(spot("BTCUSDT"), "spot", 0.00002);
  tv.source = { ...tv.source!, via: "sidecar", fetched_at: "2026-10-04T00:00:00.000Z" };
  assert.deepEqual(coreInstrument(tv).source, { kind: "tradingview", venue: "binance_spot", symbol: "BTCUSDT" });
  const layered = layerUserSyminfo(tv, { qty_step: 1, mintick: 0.5 });
  assert.deepEqual(coreInstrument(layered).source, { kind: "user", venue: "binance_spot", symbol: "BTCUSDT" });
  const long = unresolvedInstrument("x".repeat(150));
  assert.equal((coreInstrument(long).reason as string).length, 64);
  assert.deepEqual(Object.keys(coreInstrument(unresolvedInstrument("why"))), ["schema", "resolved", "reason"]);
  const dropped = instrumentFromBinance({ symbol: "XUSDT", filters: [] }, "usdt_perp");
  assert.deepEqual(coreInstrument(dropped).source, { kind: "exchange", venue: "binance_usdt_perp", symbol: "XUSDT", dropped: ["mintick"] });
});

test("the real grading core accepts every instrument the tool can send (check_instrument)", () => {
  const instruments: Instrument[] = [
    recorded(spot("BTCUSDT"), "spot", 0.00002),
    instrumentFromBinance(spot("DOGEUSDT"), "spot"),
    instrumentFromBinance(fapi("BTCUSDT"), "usdt_perp"),
    instrumentFromBinance({ symbol: "XUSDT", filters: [] }, "spot"),
    layerUserSyminfo(instrumentFromBinance(spot("BTCUSDT"), "spot"), { qty_step: 0.5, mintick: 0.5, pointvalue: 2, type: "futures", currency: "EUR", basecurrency: "X" }),
    layerUserSyminfo(undefined, { qty_step: 1 }),
    layerUserSyminfo(undefined, { mintick: 0.1 }),
    unresolvedInstrument("no symbol, syminfo or sidecar was given"),
    unresolvedInstrument("y".repeat(300), { kind: "exchange", market: "spot", symbol: "BTCUSDT", via: "symbol" }),
  ];
  const sent = instruments.map(coreInstrument);
  assert.deepEqual(core("[pf.check_instrument(spec) and pf.instrument_overrides(spec) is not None for spec in x]", sent), sent.map(() => true));
});

test("the real core turns the instrument into runtime_overrides: lot size, tick, point value, type, currencies, mincontract", () => {
  const sent = coreInstrument(layerUserSyminfo(instrumentFromBinance(spot("BTCUSDT"), "spot"), { qty_step: 0.00002 }));
  assert.deepEqual(core("pf.instrument_overrides(x)", sent), {
    qty_step: 0.00002, mintick: 0.01, pointvalue: 1, type: "crypto", currency: "USDT", basecurrency: "BTC",
    syminfo_metadata: { mincontract: 0.00002 },
  });
});
