/**
 * stdio E2E, negative cases and export formats for check_tradingview_parity, on a made market
 * (test/fixtures/made.ts): the list that is checked is the server's own backtest of the made script,
 * written as TradingView exports a list, so an unchanged one is excellent and each change shows.
 * Run the server with a short PINEFORGE_PARITY_TIMEOUT_MS (e.g. 60000) for the infinite-loop case.
 *
 *   PF_E2E_SERVER, PF_E2E_PATH_MAP: as parity-stdio.e2e.ts
 *
 * Run: node --import tsx --test test/e2e/parity-negative.e2e.ts
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { FIRST_MS, MADE_PINE, listOfTrades, madeBars, type ReportTrade } from "../fixtures/made.js";
import { buildXlsx, tradesSheetFromCsv, zip } from "../fixtures/parity/xlsx.js";
import { parseCsv, toCsv } from "../../src/parity/csv.js";
import { binanceStub, type BinanceStub } from "./binance-stub.js";
import { callOnce, callParity, connect, pathMapper, type CallOutcome } from "./client.js";

const BARS = madeBars();
const LOT = { qty_step: 0.0001 }; // a made one
const map = pathMapper();
let binance: BinanceStub;
let client: Client;
let dir: string;
let trades: ReportTrade[];

before(async () => {
  // The default server is cwd-scoped (bars outside its cwd are refused), so the bars lie under the cwd,
  // not in the OS temp directory.
  const scratch = join(process.cwd(), ".release-ci", "e2e-tmp");
  mkdirSync(scratch, { recursive: true });
  dir = mkdtempSync(join(scratch, "e2e-parity-"));
  writeFileSync(join(dir, "made-4h.csv"), BARS);
  binance = await binanceStub(BARS);
  client = await connect({ env: { ...binance.env, PINEFORGE_MAX_INLINE_BYTES: "50000000" } });
  const run = await client.callTool({ name: "backtest_pine", arguments: {
    source: MADE_PINE, ohlcv_csv_path: map(join(dir, "made-4h.csv")), symbol: "BTCUSDT", market: "spot", syminfo: LOT,
  } }, undefined, { timeout: 600_000 });
  const text = (run.content as Array<{ text?: string }>)[0]?.text ?? "";
  assert.notEqual(run.isError, true, text.slice(0, 600));
  ({ trades } = JSON.parse(text) as { trades: ReportTrade[] });
  assert.ok(trades.length >= 5, `${trades.length} trades are too few for these cases`);
});

after(async () => {
  await client?.close();
  await binance?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A check of the made strategy against its own list; `list` changes the list. */
const args = (list = listOfTrades(trades)): Record<string, unknown> => ({
  pine: MADE_PINE, tradingview_trades: list, symbol: "BINANCE:BTCUSDT", timeframe: "240", chart_timezone: "UTC",
  range_start: new Date(FIRST_MS).toISOString(), ohlcv_csv_path: map(join(dir, "made-4h.csv")), syminfo: LOT,
});

/** What everybody may read of a run: how it ended. */
function report(name: string, out: CallOutcome): void {
  const d = out.data ?? {};
  console.log(`--- ${name}: isError=${out.isError} ok=${d.ok} tier=${d.tier ?? "-"} error=${d.error ?? "-"}`);
}

/** The list with the cells of its rows changed; `column` is found by the start of its name. */
function edited(change: (row: string[], column: (name: string) => number) => void): string {
  const [head = [], ...rows] = parseCsv(listOfTrades(trades));
  for (const row of rows) change(row, (name) => head.findIndex((c) => c.startsWith(name)));
  return toCsv([head, ...rows]);
}

async function stillServes(): Promise<void> {
  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === "check_tradingview_parity"), "server stopped answering");
}

test("baseline: the engine's own trades are excellent; without a lot size the tool asks first and nothing runs", async () => {
  const out = await callParity(client, args());
  report("baseline", out);
  assert.deepEqual([out.data?.tier, out.data?.matched], ["excellent", trades.length], out.formatted);
  const asked = await callOnce(client, { ...args(), syminfo: undefined });
  report("no lot size", asked);
  const listed = { mintick: 0.01, pointvalue: 1, type: "crypto", currency: "USDT", basecurrency: "BTC" }; // Binance's public list
  assert.deepEqual([asked.data?.error, asked.data?.syminfo], ["facts_needed", { ...listed, ...LOT }], asked.formatted);
});

test("TradingView's exit price moved 1% in every third trade lowers the tier and lists those trades", async () => {
  const out = await callParity(client, args(edited((row, column) => {
    if (Number(row[0]) % 3 === 0 && row[1]!.startsWith("Exit")) row[column("Price")] = (Number(row[column("Price")]) * 1.01).toFixed(2);
  })));
  report("every third exit +1%", out);
  assert.equal(out.data?.ok, true);
  assert.notEqual(out.data?.tier, "excellent");
  const mm = out.data?.mismatches as Array<Record<string, any>>;
  assert.ok(mm.some((m) => m.kind === "deviating_pair" && m.tradingview?.trade === 3), "trade 3 not listed");
});

test("a dropped trade shows as unmatched", async () => {
  const out = await callParity(client, args(listOfTrades(trades.filter((_, i) => i !== 1))));
  report("dropped trade 2", out);
  assert.equal(out.data?.ok, true);
  assert.equal(out.data?.unmatched_pineforge, 1);
  const entered = new Date(trades[1]!.entry_time).toISOString().slice(0, 16).replace("T", " ");
  const mm = out.data?.mismatches as Array<Record<string, any>>;
  assert.ok(mm.some((m) => m.kind === "unmatched_pineforge" && String(m.pineforge?.entry_time).startsWith(entered)), JSON.stringify(mm));
});

/** The list has its times in UTC; read in another zone, each lies off by as many hours. */
async function offBy(zone: string): Promise<CallOutcome> {
  const out = await callParity(client, { ...args(), chart_timezone: zone });
  report(`the chart timezone given as ${zone}`, out);
  assert.equal(out.data?.ok, true);
  const tz = out.data?.timezone as Record<string, any>;
  assert.ok(tz?.better || tz?.note, "no timezone finding");
  assert.match(out.text, /Timezone:/);
  return out;
}

test("a chart timezone 8 h off is reported, not absorbed", async () => {
  assert.notEqual((await offBy("Asia/Taipei")).data?.tier, "excellent");
});

test("a chart timezone 1 h off is reported, not absorbed", async () => {
  await offBy("Africa/Lagos");
});

test("a malformed trade list gets a plain error", async () => {
  const out = await callParity(client, args("Trade number,Type,When,Price USDT\n1,Entry long,yesterday,10\n"));
  report("malformed CSV", out);
  assert.equal(out.isError, true);
  assert.equal(out.data?.error, "bad_trades_csv");
  assert.match(String(out.data?.message), /missing 'Date and time'/);
  await stillServes();
});

test("a symbol with no bars source asks for bars", async () => {
  const out = await callParity(client, { ...args(), ohlcv_csv_path: undefined, symbol: "NASDAQ:AAPL" });
  report("NASDAQ:AAPL without bars", out);
  assert.equal(out.isError, true);
  assert.equal(out.data?.error, "no_bars");
  assert.match(String(out.data?.message), /NASDAQ:AAPL has no bars source.*ohlcv_csv/);
  await stillServes();
});

test("an input named like a grader key is refused", async () => {
  const out = await callParity(client, { ...args(), inputs: { expected_tier: "excellent" } });
  report("input expected_tier", out);
  assert.equal(out.isError, true);
  assert.equal(out.data?.error, "reserved_input_name");
  await stillServes();
});

test("an infinite loop is stopped with a timeout error", async () => {
  const pine = [
    "//@version=6",
    'strategy("loop forever", overlay = true)',
    "var int n = 0",
    "while true",
    "    n += 1",
    "if n > 0",
    '    strategy.entry("L", strategy.long)',
  ].join("\n");
  const t0 = Date.now();
  const out = await callParity(client, { ...args(), pine });
  report(`infinite loop (${Math.round((Date.now() - t0) / 1000)} s)`, out);
  assert.equal(out.isError, true);
  assert.equal(out.data?.error, "timeout");
  await stillServes();
});

test("a huge allocation fails with a plain error", async () => {
  const pine = [
    "//@version=6",
    'strategy("allocate", overlay = true)',
    "var a = array.new_float(1000000000000, 0.0)",
    "if array.size(a) > 0",
    '    strategy.entry("L", strategy.long)',
  ].join("\n");
  const out = await callParity(client, { ...args(), pine });
  report("huge allocation", out);
  assert.equal(out.isError, true);
  assert.ok(["backtest", "compile", "transpile", "timeout"].includes(String(out.data?.error)), String(out.data?.error));
  await stillServes();
});

test("the XLSX report grades exactly like the CSV it came from", async () => {
  const fromCsv = await callParity(client, args());
  const fromXlsx = await callParity(client, args(buildXlsx([tradesSheetFromCsv(listOfTrades(trades))]).toString("base64")));
  report("xlsx", fromXlsx);
  // Equal but for the export block and the XLSX's own note that it has no Properties sheet.
  const pick = (o: CallOutcome) => {
    const d = { ...(o.data ?? {}) };
    delete d.export;
    d.warnings = (d.warnings as string[]).filter((w) => !w.includes('no "Properties" sheet'));
    return d;
  };
  assert.equal(fromXlsx.data?.ok, true);
  assert.deepEqual(pick(fromXlsx), pick(fromCsv));
});

function sansSource(o: CallOutcome): Record<string, unknown> {
  const d = { ...(o.data ?? {}) };
  delete d.bars_source;
  delete d.export;
  return d;
}

test("bars in TradingView's chart-export format grade like the engine CSV", async () => {
  const fromEngine = await callParity(client, args());
  const path = join(dir, "tv-chart-export.csv");
  writeFileSync(path, ["time,open,high,low,close,Volume", ...BARS.trim().split("\n").slice(1).map((line) => {
    const [t, ...rest] = line.split(",");
    return [Number(t) / 1000, ...rest].join(",");
  })].join("\n") + "\n");
  const fromTv = await callParity(client, { ...args(), ohlcv_csv_path: map(path) });
  report("TradingView chart-export bars", fromTv);
  assert.equal(fromTv.data?.ok, true);
  assert.match(String(fromTv.data?.bars_source), /TradingView chart export, converted/);
  assert.deepEqual(sansSource(fromTv), sansSource(fromEngine));
});

test("without bars, BINANCE:BTCUSDT is fetched from Binance's public API, and grades the same", async () => {
  binance.hits.length = 0;
  const out = await callParity(client, { ...args(), ohlcv_csv_path: undefined });
  report("bars fetched from Binance", out);
  assert.match(String(out.data?.bars_source), /^Binance spot BTCUSDT 4h klines/, out.text.slice(0, 300));
  assert.ok(binance.hits.includes("/api/v3/klines"));
  assert.deepEqual([out.data?.tier, out.data?.matched], ["excellent", trades.length]);
});

test("no trade lines up: minimal, with the trade counts the grader measured", async () => {
  const out = await callParity(client, args(edited((row, column) => {
    row[column("Price")] = (Number(row[column("Price")]) + 1000).toFixed(2);
  })));
  report("prices +1000 (nothing lines up)", out);
  assert.equal(out.data?.tier, "minimal");
  const checks = out.data?.checks as Array<Record<string, any>>;
  assert.deepEqual([checks[0]!.tradingview, checks[0]!.pineforge], [trades.length, trades.length]);
  assert.ok(checks.slice(1).every((c) => c.value === null), JSON.stringify(checks));
  assert.ok(out.formatted.includes(`| trade count | TradingView ${trades.length}, PineForge ${trades.length} Δ ${2 * trades.length} (200.00%) |`), out.formatted);
});

test("a non-finite P&L is refused before any run, as a plain error", async () => {
  const out = await callParity(client, args(edited((row, column) => {
    if (row[0] === "1") row[column("Net PnL")] = "NaN";
  })));
  report("NaN P&L", out);
  assert.equal(out.data?.error, "bad_trades_csv");
  assert.match(String(out.data?.message), /is not a finite number/);
  await stillServes();
});

/** An XLSX report whose "List of trades" sheet is `sheet`. */
const workbook = (sheet: string) => zip([
  { name: "xl/workbook.xml", data: Buffer.from('<workbook><sheets><sheet name="List of trades" r:id="rId1"/></sheets></workbook>') },
  { name: "xl/_rels/workbook.xml.rels", data: Buffer.from('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
  { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheet) },
]).toString("base64");

test("a sparse-coordinate XLSX gets a typed error over stdio and the server keeps serving", async () => {
  const out = await callParity(client, args(workbook(
    '<worksheet><sheetData><row r="1"><c r="ZZZZZ1" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>')));
  report("XLSX cell ZZZZZ1", out);
  assert.equal(out.data?.error, "bad_trades_csv");
  await stillServes();
});

test("a cwd-scoped server refuses bars paths that leave its cwd ('..', symlink)", async () => {
  const bars = join(dir, "made-4h.csv");
  const cwd = mkdtempSync(join(tmpdir(), "e2e-parity-scope-"));
  symlinkSync(bars, join(cwd, "link.csv"));
  const argv = (JSON.parse(process.env.PF_E2E_SERVER ?? '["node","dist/index.js"]') as string[])
    .map((x) => (x === "dist/index.js" ? resolve("dist/index.js") : x));
  const scoped = await connect({ env: { ...binance.env, PINEFORGE_ALLOW_ANYWHERE: "0" }, cwd, argv });
  try {
    for (const p of [`${cwd}/${"../".repeat(cwd.split("/").length)}${bars.slice(1)}`, join(cwd, "link.csv")]) {
      const out = await callParity(scoped, { ...args(), ohlcv_csv_path: p });
      report("scoped server, a path that leaves its cwd", out);
      assert.equal(out.data?.error, "no_bars");
      assert.match(String(out.data?.message), /outside cwd/);
      const fine = await callParity(scoped, { ...args(), ohlcv_csv_path: undefined,
        ohlcv_csv: "timestamp,open,high,low,close,volume\n1743379200000,1,1,1,1,1\n",
        magnifier_ohlcv_csv_path: p });
      assert.equal(fine.data?.error, "no_bars");
      assert.match(String(fine.data?.message), /outside cwd/);
    }
    // A dangling link: its target does not exist, so a write through it would land outside cwd.
    symlinkSync(join(tmpdir(), `e2e-parity-missing-${Date.now()}.csv`), join(cwd, "dangle.csv"));
    const dangling = await callParity(scoped, { ...args(), ohlcv_csv_path: join(cwd, "dangle.csv") });
    report("scoped server, dangling symlink", dangling);
    assert.equal(dangling.data?.error, "no_bars");
    assert.match(String(dangling.data?.message), /symbolic link whose target does not exist/);
  } finally {
    await scoped.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("320,000 unclosed <row> tags: a plain error at once over stdio, and the server keeps serving", async () => {
  const list = workbook("<worksheet><sheetData>" + "<row>".repeat(320_000));
  const t0 = Date.now();
  const out = await callParity(client, args(list));
  const ms = Date.now() - t0;
  report(`XLSX with 320,000 unclosed rows (${ms} ms)`, out);
  assert.equal(out.data?.error, "bad_trades_csv");
  assert.match(String(out.data?.message), /<row> tag that is never closed/);
  assert.ok(ms < 5_000, `${ms} ms`);
  await stillServes();
});

test("after all of that the server still grades", async () => {
  const out = await callParity(client, args());
  assert.equal(out.data?.tier, "excellent");
});
