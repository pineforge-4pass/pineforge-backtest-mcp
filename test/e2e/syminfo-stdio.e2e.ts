/**
 * stdio E2E for backtest_pine and its instrument: a real MCP client spawns the server and runs a made
 * year of 4-hour bars (test/fixtures/made.ts: two averages that cross, 100% of equity, 0.1% commission)
 * through the real engine image. Without an instrument the engine cuts an order down to six significant
 * digits; with one it floors it to the lot size. What the server returns is held against the report that
 * the release image prints when it is run by itself on the same script, prices and settings.
 *
 *   PF_E2E_SERVER        JSON argv of the server, default ["node","dist/index.js"] (the Docker runner,
 *                        on this machine's docker daemon)
 *   PF_E2E_DOCKER_IMAGE  instead: run the Glama image (the in-process runner) with `docker run -i
 *                        --network host --user <uid>:<gid> -v $PF_E2E_MOUNT:/work`; then also set
 *                        PF_E2E_MOUNT (a host dir holding the workdir),
 *                        PF_E2E_PATH_MAP="$PF_E2E_MOUNT=/work" and PF_E2E_STUB_PORT
 *   PF_E2E_PATH_MAP      "<host prefix>=<server prefix>" for paths in tool args (Docker image)
 *   PF_E2E_STUB_PORT     port of the local Binance stub (default: any free one)
 *   PF_E2E_WORKDIR       where the bars lie and fetch_binance_ohlcv writes (default test/.tmp-e2e-syminfo-<time>)
 *
 * The stub serves a hand-made exchangeInfo (test/fixtures/binance) and the made bars as klines, so the
 * box needs no Binance; the lot sizes are made ones, too. The server is started with the stub's URLs and PINEFORGE_MAX_INLINE_BYTES raised.
 *
 * Run: node --import tsx --test test/e2e/syminfo-stdio.e2e.ts
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { BARS, FIRST_MS, LAST_MS, MADE_PINE, madeBars } from "../fixtures/made.js";
import { NOBODY_SAID } from "../hours-words.js";
import { binanceStub, type BinanceStub } from "./binance-stub.js";
import { connect, pathMapper } from "./client.js";

/** The server under test, started with `env` (the stub's URLs, the inline limit). */
function startServer(env: Record<string, string>): Promise<Client> {
  const image = process.env.PF_E2E_DOCKER_IMAGE;
  if (!image) return connect({ env });
  const mount = process.env.PF_E2E_MOUNT;
  assert.ok(mount, "PF_E2E_DOCKER_IMAGE needs PF_E2E_MOUNT");
  const flags = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  return connect({
    argv: ["docker", "run", "-i", "--rm", "--network", "host", "--user", `${process.getuid!()}:${process.getgid!()}`,
      "-v", `${mount}:/work`, ...flags, image],
  });
}

const FEED = madeBars();
const map = pathMapper();
const WORKDIR = resolve(process.env.PF_E2E_WORKDIR ?? join(process.cwd(), "test", `.tmp-e2e-syminfo-${Date.now()}`));
const CSV_PATH = join(WORKDIR, "made-4h.csv");

// What the engine keeps a record of; the tick and the point value it applies without one.
const RECORDED = { qty_step: 0.00002, mincontract: 0.00002, type: "crypto", currency: "USDT", basecurrency: "BTC" };
const INSTRUMENT = { ...RECORDED, mintick: 0.01, pointvalue: 1 };
/** The caller's lot size alone. The rest of INSTRUMENT is what Binance's exchangeInfo says of BTCUSDT, here as it is told. */
const LOT = { qty_step: INSTRUMENT.qty_step };
const LISTED = { mintick: 0.01, pointvalue: 1, type: "crypto", currency: "USDT", basecurrency: "BTC" };
const told = (from: string, line: object, mintick = 0.01, step = "") =>
  `${from} has price step ${mintick}, point value 1, type crypto, currency USDT, base currency BTC. You have not stated that, so this run ` +
  `did not use it; for the price step it used 0.01, the engine's own default${step}. If it holds for your bars, pass \`"syminfo": ${JSON.stringify(line)}\`.`;
/** What the answer says to pass on. */
const passedOn = (r: Record<string, any>) => JSON.parse(/pass `"syminfo": (\{.*\})`\.$/.exec(r.warnings.at(-1))![1]!);
const NOT_APPLIED = "no instrument was applied: the engine ran with its defaults (no lot size, tick 0.01, point value 1)";
const onGrid = (qty: number, step: number) => Math.abs(qty / step - Math.round(qty / step)) < 1e-6;
// The reason for no lot size and the notes, written out (the contract's text).
const NO_LOT = "TradingView's lot size for this symbol was not given";
const LOT_HINT = "Pass the lot size as `syminfo.qty_step` (a script on the symbol's chart on TradingView reads it as " +
  "`syminfo.mincontract`).";
const gridWarning = (label: string, why: string) => `instrument grid unavailable for ${label} (${why}): order quantity is not ` +
  `floored to a lot size but cut down to six significant digits, so trades can differ from TradingView's. ${LOT_HINT}`;
const NO_MARKET_WARNING = (symbol: string) =>
  `market not given: spot assumed for ${symbol} (pass market "usdt_perp" for a USD-M perpetual)`;

let binance: BinanceStub;
let client: Client;

function file(name: string, text: string): string {
  const path = join(WORKDIR, name);
  writeFileSync(path, text);
  chmodSync(path, 0o644);
  return path;
}

before(async () => {
  mkdirSync(WORKDIR, { recursive: true });
  file("made-4h.csv", FEED);
  binance = await binanceStub(FEED, Number(process.env.PF_E2E_STUB_PORT ?? 0));
  client = await startServer({ ...binance.env, PINEFORGE_MAX_INLINE_BYTES: "50000000" });
});

after(async () => {
  await client?.close();
  await binance?.close();
  rmSync(WORKDIR, { recursive: true, force: true });
});

async function tool(name: string, args: Record<string, unknown>, c: Client = client) {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const text = ((r.content ?? []) as Array<{ type: string; text?: string }>).map((x) => x.text ?? "").join("\n");
  assert.notEqual(r.isError, true, `${name} failed: ${text.slice(0, 600)}`);
  return JSON.parse(text) as Record<string, any>;
}

const backtest = (extra: Record<string, unknown> = {}, path = CSV_PATH) =>
  tool("backtest_pine", { source: MADE_PINE, ohlcv_csv_path: map(path), ...extra });

// ─── the release image, run by itself ─────────────────────────────────────

const mount = (path: string, name: string) => ["-v", `${path}:/in/${name}:ro`];

function release(args: string[]): string {
  const lock = JSON.parse(readFileSync(new URL("../../release-lock.json", import.meta.url), "utf8"));
  return execFileSync("docker", ["run", "--rm", "--network=none", ...args, `${lock.image.repository}@${lock.image.digest}`],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

let cpp: string | undefined;
/** The report that the image prints for the made script and bars; `env` are its own settings. */
function alone(syminfo?: object, env: Record<string, string> = {}): Record<string, any> {
  cpp ??= release(["-e", "PINEFORGE_TRANSPILE_ONLY=1", ...mount(file("strategy.pine", MADE_PINE), "strategy.pine")]);
  const all = { ...env, PINEFORGE_STRATEGY_CPP_SHA256: createHash("sha256").update(cpp).digest("hex"), ...(syminfo ? { PINEFORGE_SYMINFO: "/in/syminfo.json" } : {}) };
  return JSON.parse(release([
    ...mount(file("strategy.cpp", cpp), "strategy.cpp"), ...mount(CSV_PATH, "ohlcv.csv"),
    ...(syminfo ? mount(file("syminfo.json", JSON.stringify(syminfo)), "syminfo.json") : []),
    ...Object.entries(all).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
  ]));
}

/** A served report without what the server adds to it. */
function engineReport({ warnings, instrument, instrument_text, _meta, ...report }: Record<string, any>): Record<string, any> {
  return report;
}

/** Two values belong to the one run: how long it took, and where its price file lay. */
function assertSameReport(served: Record<string, any>, image: Record<string, any>): void {
  const kept = ({ elapsed_seconds, input: { ohlcv, ...input }, ...report }: Record<string, any>) => ({ ...report, input });
  assert.ok(image.trades.length > 0, "the run did not trade");
  assert.deepEqual(kept(engineReport(served)), kept(image));
}

let GRIDDED: Record<string, any>;

// ─── the plays ────────────────────────────────────────────────────────────

test("no instrument given: the run is the image's own, without a lot size, and the result says so", async () => {
  const r = await backtest();
  assertSameReport(r, alone());
  assert.ok(r.trades.some((t: { qty: number }) => !onGrid(t.qty, INSTRUMENT.qty_step)), "every size happens to be a multiple of the lot size");
  // nothing to hand over: the image's own report (no applied_runtime.syminfo), and the plain statement
  assert.deepEqual(r.instrument, { schema: "pineforge-instrument/v1", resolved: false, reason: NO_LOT });
  assert.equal("syminfo" in r.applied_runtime, false, JSON.stringify(r.applied_runtime));
  assert.equal("syminfo" in r.fingerprint.provenance.runtime, false);
  assert.deepEqual(r.warnings, [NOBODY_SAID, gridWarning("made-4h.csv", NO_LOT), NOT_APPLIED]);
});

test("syminfo given: every order is floored to the lot size, and the result shows what was handed over and what was applied", async () => {
  const r = await backtest({ syminfo: INSTRUMENT });
  GRIDDED = alone(INSTRUMENT);
  assertSameReport(r, GRIDDED);
  assert.ok(r.trades.every((t: { qty: number }) => t.qty >= INSTRUMENT.qty_step && onGrid(t.qty, INSTRUMENT.qty_step)));
  assert.equal(r.warnings, undefined);
  assert.deepEqual(r.instrument, { schema: "pineforge-instrument/v1", resolved: true, ...INSTRUMENT, source: { kind: "user" } });
  assert.equal(r.instrument_text, "lot size 0.00002 (your syminfo), price step 0.01 (your syminfo), point value 1.");
  // the engine's own record, in the report and in the fingerprint
  assert.deepEqual(r.applied_runtime.syminfo, RECORDED);
  assert.deepEqual(r.fingerprint.provenance.runtime.syminfo, RECORDED);
});

test("the report is the release image's own with inputs and strategy settings, too", async () => {
  const settings = { inputs: { "Fast Length": 8, "Slow Length": 30 }, overrides: { initial_capital: 50000, commission_value: 0.04 } };
  const asText = (values: Record<string, number>) => JSON.stringify(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])));
  const r = await backtest({ syminfo: INSTRUMENT, ...settings });
  assert.equal(r.warnings, undefined);
  assertSameReport(r, alone(INSTRUMENT, { PINEFORGE_INPUTS: asText(settings.inputs), PINEFORGE_OVERRIDES: asText(settings.overrides) }));
});

test("a run the engine stops tells the engine's own reason, not only that it failed", async () => {
  const failing = async (extra: Record<string, unknown>) => {
    const r = await client.callTool({ name: "backtest_pine", arguments: { source: MADE_PINE, ohlcv_csv_path: map(CSV_PATH), ...extra } }, undefined, { timeout: 600_000 });
    assert.equal(r.isError, true);
    return (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
  };
  const [own, timeframe] = await Promise.all([
    failing({ source: '//@version=6\nstrategy("Stops itself")\nif bar_index == 50\n    runtime.error("the script stops here on purpose")\n' }),
    failing({ runtime: { input_tf: "240", script_tf: "60" } }),
  ]);
  assert.equal(own, "The engine ended the run: the script stops here on purpose (strategy_runtime_error)");
  assert.match(timeframe, /script timeframe must be coarser than or equal to input timeframe.* \(run_options_rejected\)/);
});

test("a gridless and a gridded run never share a fingerprint", async () => {
  const gridless = await backtest();
  const gridded = await backtest({ syminfo: INSTRUMENT });
  assert.match(gridless.fingerprint.digest, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(gridless.fingerprint.digest, gridded.fingerprint.digest);
  // and the same instrument twice is the same fingerprint (nothing volatile in what is applied)
  const again = await backtest({ syminfo: INSTRUMENT });
  assert.equal(again.fingerprint.digest, gridded.fingerprint.digest);
});

test("symbol: what Binance's exchangeInfo has is told and not used; its line passed on, the run is the one with the whole instrument", async () => {
  binance.hits.length = 0;
  const r = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: LOT });
  assert.deepEqual(r.trades, GRIDDED.trades);
  assert.deepEqual(binance.hits, ["/api/v3/exchangeInfo"]);
  assert.deepEqual(r.instrument, {
    schema: "pineforge-instrument/v1", resolved: true, ...LOT, mincontract: LOT.qty_step, source: { kind: "user", market: "spot", symbol: "BTCUSDT" },
  });
  assert.equal(r.instrument_text, "BTCUSDT spot: lot size 0.00002 (your syminfo), price step 0.01 (the engine's default), point value 1.");
  assert.deepEqual(r.applied_runtime.syminfo, { ...LOT, mincontract: LOT.qty_step }, "the engine got something that nobody has stated");
  assert.deepEqual(r.warnings, [told("Binance's public list (spot BTCUSDT)", { ...LOT, ...LISTED })]);

  binance.hits.length = 0;
  const whole = await backtest({ symbol: "BTCUSDT", market: "spot", syminfo: passedOn(r) });
  assertSameReport(whole, GRIDDED);
  assert.deepEqual([whole.warnings, binance.hits], [undefined, []]);
});

test("fetch_binance_ohlcv records the instrument; backtest_pine tells of it with no symbol, and doesn't use it", async () => {
  const out = join(WORKDIR, "fetched.csv");
  const fetched = await tool("fetch_binance_ohlcv", {
    symbol: "BTCUSDT", interval: "4h", limit: BARS, start_time: FIRST_MS, end_time: LAST_MS, output_path: map(out),
  });
  assert.equal(fetched.bars, BARS);
  assert.deepEqual([fetched.instrument.resolved, fetched.instrument.mintick, fetched.instrument.source.kind], [false, 0.01, "exchange"]);
  assert.ok(String(fetched.instrument_path).endsWith("fetched.csv.instrument.json"));
  assert.deepEqual(fetched.warnings, [
    `Recorded from Binance's public list, for you to state; no run uses it by itself: \`"syminfo": ${JSON.stringify(LISTED)}\`. ` +
    `The lot size isn't in it (${NO_LOT}). ${LOT_HINT}`,
  ]);
  assert.equal(readFileSync(out, "utf8"), FEED, "the fetched CSV is what the exchange served");

  binance.hits.length = 0;
  const r = await backtest({ syminfo: LOT }, out);
  assert.deepEqual(r.trades, GRIDDED.trades);
  assert.deepEqual(binance.hits, [], "the sidecar was enough: nothing was looked up");
  assert.deepEqual([r.instrument.source, r.applied_runtime.syminfo], [{ kind: "user" }, { ...LOT, mincontract: LOT.qty_step }]);
  assert.deepEqual(r.warnings, [told("The file fetched.csv.instrument.json beside your CSV", { ...LOT, ...LISTED })]);
  const whole = await backtest({ syminfo: passedOn(r) }, out);
  assertSameReport(whole, GRIDDED);
  assert.equal(whole.warnings, undefined);
});

test("the syminfo argument refuses a ticker", async () => {
  const refused = await client.callTool({
    name: "backtest_pine",
    arguments: { source: MADE_PINE, ohlcv_csv_path: map(CSV_PATH), syminfo: { ...INSTRUMENT, ticker: "BTCUSDT" } },
  });
  assert.equal(refused.isError, true);
});

test("the caller's lot size and price step on the real engine, USD-M: 0.003 where Binance's answer has another step, 0.1 once it is stated", async () => {
  const steps = (r: Record<string, any>, step: number) => r.trades.every((t: { entry_price: number }) => onGrid(t.entry_price, step));
  const r = await backtest({ symbol: "BTCUSDT", market: "usdt_perp", syminfo: { qty_step: 0.003 } });
  assert.deepEqual([r.instrument.resolved, r.instrument.mintick, r.instrument.source.market], [true, undefined, "usdt_perp"]);
  assert.deepEqual(r.warnings, [told("Binance's public list (usdt_perp BTCUSDT)", { qty_step: 0.003, ...LISTED, mintick: 0.1 }, 0.1,
    ", and rounded every fill to that. The prices in your file are multiples of 0.01")]);
  assert.deepEqual(r.applied_runtime.syminfo, { qty_step: 0.003, mincontract: 0.003 });
  assert.deepEqual(r.fingerprint.provenance.runtime.syminfo, r.applied_runtime.syminfo);
  assert.ok(r.trades.length > 0 && r.trades.every((t: { qty: number }) => onGrid(t.qty, 0.003)), "a trade is not a multiple of the lot size");
  assert.deepEqual([steps(r, 0.01), steps(r, 0.1)], [true, false], "the engine's own step, not Binance's");

  const whole = await backtest({ symbol: "BTCUSDT", market: "usdt_perp", syminfo: passedOn(r) });
  assert.deepEqual([whole.instrument.mintick, whole.warnings, steps(whole, 0.1)], [0.1, undefined, true]);
});

test("a symbol without the caller's lot size runs without one on the real engine, and the result says so", async () => {
  const r = await backtest({ symbol: "BTCUSDT", market: "spot" });
  assert.deepEqual([r.instrument.resolved, r.instrument.qty_step, r.instrument.mintick], [false, undefined, undefined]);
  assert.deepEqual(r.warnings, [gridWarning("Binance spot BTCUSDT", NO_LOT), told("Binance's public list (spot BTCUSDT)", LISTED), NOT_APPLIED]);
  assert.equal("syminfo" in r.applied_runtime, false);
  assert.ok(r.trades.some((t: { qty: number }) => !onGrid(t.qty, INSTRUMENT.qty_step)), "every size happens to be a multiple of the lot size");
});

test("symbol without market: what is told is spot's, and the result says that this is assumed", async () => {
  const r = await backtest({ symbol: "BTCUSDT", syminfo: LOT });
  assert.deepEqual(r.trades, GRIDDED.trades);
  assert.deepEqual(r.instrument.source, { kind: "user", market: "spot", symbol: "BTCUSDT" });
  assert.deepEqual(r.warnings, [NO_MARKET_WARNING("BTCUSDT"), told("Binance's public list (spot BTCUSDT)", { ...LOT, ...LISTED })]);
});

test("a report too large to return inline still carries the instrument and the warning", async () => {
  const small = await startServer({ ...binance.env, PINEFORGE_MAX_INLINE_BYTES: "20000" });
  try {
    const r = await tool("backtest_pine", {
      source: MADE_PINE, ohlcv_csv_path: map(CSV_PATH), report_path: map(join(WORKDIR, "offloaded.json")),
    }, small);
    assert.equal(r.truncated, true);
    assert.equal(r.instrument.resolved, false);
    assert.equal("syminfo" in r.applied_runtime, false);
    assert.equal(r.warnings.length, 3);
    assert.match(r.warnings[2], /^no instrument was applied/);
    assert.equal(r.total_trades, GRIDDED.trades.length, "the same crossings trade with or without a lot size");
  } finally {
    await small.close();
  }
});

test("700,000 bars: the equity curve goes into the file that the call names, and without one the result says that it is left out", async () => {
  const bars = 700_000, price = (i: number) => (100 + 10 * Math.sin(i / 700)).toFixed(2);
  const rows = Array.from({ length: bars }, (_, i) => `${FIRST_MS + i * 60_000},${price(i)},115,85,${price(i + 1)},1`);
  const ask = {
    source: '//@version=6\nstrategy("Long run", default_qty_type=strategy.fixed, default_qty_value=1)\n' +
      'if bar_index % 10000 == 100\n    strategy.entry("L", strategy.long)\nif bar_index % 10000 == 5100\n    strategy.close("L")\n',
    ohlcv_csv_path: map(file("made-1m.csv", `timestamp,open,high,low,close,volume\n${rows.join("\n")}\n`)), syminfo: INSTRUMENT,
  };
  const plain = await tool("backtest_pine", ask);
  assert.deepEqual([plain.summary.bars_processed, plain.trades.length, plain.equity_curve, plain.equity_curve_left_out.count], [bars, 70, undefined, bars]);
  assert.match(plain.warnings[0], /^The equity curve of 700,000 points \(\d+ MB\) is left out; /);

  const path = join(WORKDIR, "long.json");
  const named = await tool("backtest_pine", { ...ask, report_path: map(path) });
  // Nothing of the curve; and what the converter says of the script, which the release image itself doesn't print.
  assert.match(named.warnings.join("\n"), /^The converter's note PF-W1067 on lines 3 and 5: bar_index .*\nThe profit is before commission: .*$/);
  assert.match(named.report_path, /long\.json$/);
  assert.deepEqual([named.summary, named.metrics, named.trades], [plain.summary, plain.metrics, plain.trades]);
  const whole = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual([whole.instrument, whole.summary, whole.trades], [plain.instrument, plain.summary, plain.trades]);
  assert.equal(whole.equity_curve.length, bars);
  assert.deepEqual(Object.keys(whole.equity_curve.at(-1)).sort(), ["equity", "open_profit", "time_ms"]);
});
