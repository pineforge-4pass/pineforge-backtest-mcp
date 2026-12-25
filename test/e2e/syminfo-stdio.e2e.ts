/**
 * stdio E2E for backtest_pine and its instrument: a real MCP client spawns the server and
 * runs a frozen BTCUSDT 4h feed (EMA 20/50 crossover, 100% of equity, 0.1% commission)
 * through the real engine image. Without an instrument the engine cuts an order down to
 * six significant digits; with one it floors it to the lot size. Every row is compared with
 * the ones recorded on the same feed (test/fixtures/syminfo), and one whole report with
 * the one the release image prints when it is run by itself.
 *
 *   PF_E2E_SYMINFO_CSV   optional local path to the same frozen feed (2188 bars; sha256 checked),
 *                        default test/fixtures/syminfo/btcusdt-4h-2188.csv
 *   PF_E2E_SYMINFO_PINE  the Pine file, default test/fixtures/syminfo/btc-ema-crossover.pine
 *   PF_E2E_SERVER        JSON argv of the server, default ["node","dist/index.js"] (the Docker runner,
 *                        on this machine's docker daemon)
 *   PF_E2E_DOCKER_IMAGE  instead: run the Glama image (the in-process runner) with `docker run -i
 *                        --network host --user <uid>:<gid> -v $PF_E2E_MOUNT:/work`; then also set
 *                        PF_E2E_MOUNT (a host dir holding the feed and the workdir),
 *                        PF_E2E_PATH_MAP="$PF_E2E_MOUNT=/work" and PF_E2E_STUB_PORT
 *   PF_E2E_PATH_MAP      "<host prefix>=<server prefix>" for paths in tool args (Docker image)
 *   PF_E2E_STUB_PORT     port of the local Binance stub (default: any free one)
 *   PF_E2E_WORKDIR       where fetch_binance_ohlcv writes (default test/.tmp-e2e-syminfo-<time>)
 *
 * The stub serves the recorded exchangeInfo (test/fixtures/binance) and the feed's own
 * klines, so the box needs no Binance. The server is started with the stub's URLs and
 * PINEFORGE_MAX_INLINE_BYTES raised (the report is ~265 KB).
 *
 * Run: node --import tsx --test test/e2e/syminfo-stdio.e2e.ts
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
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

const here = (rel: string) => new URL(rel, import.meta.url);
const EXPECTED = JSON.parse(readFileSync(here("../fixtures/syminfo/btcusdt-4h-ema-trades.json"), "utf8")) as {
  pine_sha256: string; csv_sha256: string; bars: number; gridless: Row[]; gridded: Row[];
};
const INVENTORY = JSON.parse(readFileSync(here("../fixtures/release/runtime-inventory.json"), "utf8")) as {
  syminfo_feed_sha256: string; syminfo_bars: number;
};
// A listing newer than the embedded TradingView lot-size table: Binance has it, the table does not. Binance's own
// step (0.01) is not TradingView's usual 0.001, so which one the engine was given shows in `qty_step`.
const NEWCOIN = {
  symbol: "NEWCOINUSDT", status: "TRADING", baseAsset: "NEWCOIN", quoteAsset: "USDT",
  filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }, { filterType: "LOT_SIZE", stepSize: "0.01" }],
};
// A spot symbol the table lists under not_on_tv (TradingView does not list it): only Binance's lot step exists for it.
const NOT_ON_TV = {
  symbol: "AIXBTUSDC", status: "TRADING", baseAsset: "AIXBT", quoteAsset: "USDC",
  filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }, { filterType: "LOT_SIZE", stepSize: "0.0001" }],
};
const SPOT_INFO = (() => {
  const info = JSON.parse(readFileSync(here("../fixtures/binance/spot-exchangeinfo.json"), "utf8"));
  info.symbols.push(NEWCOIN, NOT_ON_TV);
  return JSON.stringify(info);
})();
const FAPI_INFO = readFileSync(here("../fixtures/binance/fapi-exchangeinfo.json"), "utf8");

const CSV_PATH = process.env.PF_E2E_SYMINFO_CSV ?? new URL("../fixtures/syminfo/btcusdt-4h-2188.csv", import.meta.url).pathname;
const PINE_PATH = process.env.PF_E2E_SYMINFO_PINE ?? new URL("../fixtures/syminfo/btc-ema-crossover.pine", import.meta.url).pathname;
const map = pathMapper();
const WORKDIR = resolve(process.env.PF_E2E_WORKDIR ?? join(process.cwd(), "test", `.tmp-e2e-syminfo-${Date.now()}`));

// The 11 fields compared row by row against the engine harness's own run.
const FIELDS = ["entry_time", "exit_time", "entry_price", "exit_price", "qty", "pnl", "commission",
  "entry_bar_index", "exit_bar_index", "open_at_end", "entry_incarnation"] as const;
type Row = Record<(typeof FIELDS)[number], number | boolean>;
const rowsOf = (trades: Array<Record<string, unknown>>): Row[] =>
  trades.map((t) => Object.fromEntries(FIELDS.map((f) => [f, t[f]])) as Row);

// What the engine keeps a record of; the tick and the point value it applies without one.
const RECORDED = { qty_step: 0.00001, mincontract: 0.00001, type: "crypto", currency: "USDT", basecurrency: "BTC" };
const INSTRUMENT = { ...RECORDED, mintick: 0.01, pointvalue: 1 };
const onGrid = (qty: number, step: number) => Math.abs(qty / step - Math.round(qty / step)) < 1e-6;
// The provenance warnings and the market note, written out (the contract's text).
const EXCHANGE_WARNING = (label: string) =>
  `lot size for ${label} is the exchange's lot step, not a TradingView reading: order quantities may differ from TradingView's`;
const DEFAULT_WARNING = (label: string, value: string) =>
  `lot size for ${label} is TradingView's usual default (${value}), not a reading for this symbol (a listing newer than the readings): ` +
  "order quantities may differ from TradingView's";
const NO_MARKET_WARNING = (symbol: string) =>
  `market not given: spot assumed for ${symbol} (pass market "usdt_perp" for a USD-M perpetual)`;
const WARNING_START =
  "instrument grid unavailable for ";
const WARNING_BODY =
  "order quantity is not floored to a lot size but cut down to six significant digits, so trades can differ from TradingView's";

let pine: string;
let feed: string;
let stub: Server;
let stubUrl: string;
const stubHits: string[] = [];
let client: Client;

function klinesOf(csv: string, start: number, end: number, limit: number): unknown[] {
  const out: unknown[] = [];
  for (const line of csv.trim().split("\n").slice(1)) {
    const [t, o, h, l, c, v] = line.split(",") as [string, string, string, string, string, string];
    const ts = Number(t);
    if (ts < start || ts > end) continue;
    out.push([ts, o, h, l, c, v, ts + 14_399_999, "0", 0, "0", "0", "0"]);
    if (out.length >= limit) break;
  }
  return out;
}

before(async () => {
  feed = readFileSync(CSV_PATH, "utf8");
  pine = readFileSync(PINE_PATH, "utf8");
  const csvSha256 = createHash("sha256").update(feed).digest("hex");
  assert.equal(csvSha256, INVENTORY.syminfo_feed_sha256, "wrong frozen BTCUSDT 4h fixture bytes (including PF_E2E_SYMINFO_CSV overrides)");
  assert.equal(feed.trimEnd().split("\n").length - 1, INVENTORY.syminfo_bars, "wrong frozen BTCUSDT bar count");
  assert.equal(EXPECTED.csv_sha256, csvSha256,
    "Stale expected trades: btcusdt-4h-ema-trades.json csv_sha256 differs from the frozen fixture. " +
    "Run the Regenerate syminfo expected trades workflow (regenerate-syminfo-trades.yml) on this ref, " +
    "review its artifact, and commit the regenerated JSON. The E2E cannot pass until those engine-produced rows are reviewed.");
  assert.equal(createHash("sha256").update(pine).digest("hex"), EXPECTED.pine_sha256, "not the Pine the expected rows were recorded on");
  mkdirSync(WORKDIR, { recursive: true });

  stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    stubHits.push(url.pathname);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/v3/exchangeInfo") res.end(SPOT_INFO);
    else if (url.pathname === "/fapi/v1/exchangeInfo") res.end(FAPI_INFO);
    else if (url.pathname === "/api/v3/klines") {
      const q = url.searchParams;
      res.end(JSON.stringify(klinesOf(feed, Number(q.get("startTime") ?? 0), Number(q.get("endTime") ?? Infinity), Number(q.get("limit") ?? 1000))));
    } else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise<void>((ok) => stub.listen(Number(process.env.PF_E2E_STUB_PORT ?? 0), "127.0.0.1", ok));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

  client = await startServer({
    PINEFORGE_BINANCE_SPOT_URL: stubUrl,
    PINEFORGE_BINANCE_FAPI_URL: stubUrl,
    PINEFORGE_MAX_INLINE_BYTES: "50000000",
  });
});

after(async () => {
  await client?.close();
  await new Promise<void>((ok) => (stub ? stub.close(() => ok()) : ok()));
  rmSync(WORKDIR, { recursive: true, force: true });
});

async function tool(name: string, args: Record<string, unknown>, c: Client = client) {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const text = ((r.content ?? []) as Array<{ type: string; text?: string }>).map((x) => x.text ?? "").join("\n");
  assert.notEqual(r.isError, true, `${name} failed: ${text.slice(0, 600)}`);
  return JSON.parse(text) as Record<string, any>;
}

const backtest = (extra: Record<string, unknown> = {}, path = CSV_PATH!) =>
  tool("backtest_pine", { source: pine, ohlcv_csv_path: map(path), ...extra });

/** The engine's record names the lot size, and every trade is a whole number of lots. */
function flooredTo(r: Record<string, any>, step: number): void {
  assert.deepEqual([r.applied_runtime.syminfo.qty_step, r.applied_runtime.syminfo.mincontract], [step, step]);
  assert.deepEqual(r.fingerprint.provenance.runtime.syminfo, r.applied_runtime.syminfo);
  assert.ok(r.trades.length > 0, "the run did not trade");
  assert.ok(r.trades.every((t: { qty: number }) => t.qty >= step && onGrid(t.qty, step)), "a trade is not a multiple of the lot size");
}

test("no instrument given: the run is the image's own, without a lot size, and the result says so", async () => {
  const r = await backtest();
  const rows = rowsOf(r.trades);
  assert.deepEqual(rows, EXPECTED.gridless);
  assert.ok(rows.some((x) => !onGrid(x.qty as number, INSTRUMENT.qty_step)), "every size happens to be a multiple of the lot size");
  // nothing to hand over: the image's own report (no applied_runtime.syminfo), and the plain statement
  assert.deepEqual(r.instrument, { schema: "pineforge-instrument/v1", resolved: false, reason: "no symbol, syminfo or sidecar was given" });
  assert.equal("syminfo" in r.applied_runtime, false, JSON.stringify(r.applied_runtime));
  assert.equal("syminfo" in r.fingerprint.provenance.runtime, false);
  assert.ok(Array.isArray(r.warnings) && r.warnings.length === 2, `warnings: ${JSON.stringify(r.warnings)}`);
  assert.ok(r.warnings[0].startsWith(WARNING_START), r.warnings[0]);
  assert.ok(r.warnings[0].includes(`(no symbol, syminfo or sidecar was given): ${WARNING_BODY}`), r.warnings[0]);
  assert.equal(r.warnings[1], "no instrument was applied: the engine ran with its defaults (no lot size, tick 0.01, point value 1)");
});

test("syminfo given: every order is floored to the lot size, and the result shows what was handed over and what was applied", async () => {
  const r = await backtest({ syminfo: INSTRUMENT });
  const rows = rowsOf(r.trades);
  assert.deepEqual(rows, EXPECTED.gridded);
  assert.ok(rows.length > 0 && rows.every((x) => (x.qty as number) >= INSTRUMENT.qty_step && onGrid(x.qty as number, INSTRUMENT.qty_step)));
  assert.equal(r.warnings, undefined);
  assert.deepEqual(r.instrument, { schema: "pineforge-instrument/v1", resolved: true, ...INSTRUMENT, source: { kind: "user" } });
  // the engine's own record, in the report and in the fingerprint
  assert.deepEqual(r.applied_runtime.syminfo, RECORDED);
  assert.deepEqual(r.fingerprint.provenance.runtime.syminfo, RECORDED);
});

function release(args: string[]): string {
  const lock = JSON.parse(readFileSync(here("../../release-lock.json"), "utf8"));
  return execFileSync("docker", ["run", "--rm", "--network=none", ...args, `${lock.image.repository}@${lock.image.digest}`],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

test("the report is the release image's own: run by itself on the same script, prices and settings, it prints the same one", async () => {
  const settings = { inputs: { "Fast Length": 8, "Slow Length": 30 }, overrides: { initial_capital: 50000, commission_value: 0.04 } };
  const asText = (values: Record<string, number>) => JSON.stringify(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])));
  const { warnings, instrument, _meta, ...served } = await backtest({ syminfo: INSTRUMENT, ...settings });
  assert.equal(warnings, undefined);
  const input = (name: string, text: string) => {
    const path = join(WORKDIR, name);
    writeFileSync(path, text);
    chmodSync(path, 0o644);
    return ["-v", `${path}:/in/${name}:ro`];
  };
  const cpp = release(["-e", "PINEFORGE_TRANSPILE_ONLY=1", ...input("strategy.pine", pine)]);
  const alone = JSON.parse(release([
    ...input("strategy.cpp", cpp), "-e", `PINEFORGE_STRATEGY_CPP_SHA256=${createHash("sha256").update(cpp).digest("hex")}`,
    ...input("ohlcv.csv", feed), ...input("syminfo.json", JSON.stringify(INSTRUMENT)), "-e", "PINEFORGE_SYMINFO=/in/syminfo.json",
    "-e", `PINEFORGE_INPUTS=${asText(settings.inputs)}`, "-e", `PINEFORGE_OVERRIDES=${asText(settings.overrides)}`,
  ]));
  assert.ok(alone.trades.length > 0);
  // Two values belong to the one run: how long it took, and where its price file lay.
  for (const report of [served, alone]) { delete report.elapsed_seconds; delete report.input.ohlcv; }
  assert.deepEqual(served, alone);
});

test("a run the engine stops tells the engine's own reason, not only that it failed", async () => {
  const failing = async (extra: Record<string, unknown>) => {
    const r = await client.callTool({ name: "backtest_pine", arguments: { source: pine, ohlcv_csv_path: map(CSV_PATH!), ...extra } }, undefined, { timeout: 600_000 });
    assert.equal(r.isError, true);
    return (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
  };
  const [own, timeframe] = await Promise.all([
    failing({ source: '//@version=6\nstrategy("Stops itself")\nif bar_index == 50\n    runtime.error("the script stops here on purpose")\n' }),
    failing({ runtime: { input_tf: "240", script_tf: "60" } }),
  ]);
  assert.match(own, /exit(?:ed)? 4\)?: the script stops here on purpose \(strategy_runtime_error\)/);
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

test("symbol: the instrument resolved from Binance's exchangeInfo gives the same rows", async () => {
  stubHits.length = 0;
  const r = await backtest({ symbol: "BTCUSDT", market: "spot" });
  assert.deepEqual(rowsOf(r.trades), EXPECTED.gridded);
  assert.deepEqual(stubHits, ["/api/v3/exchangeInfo"]);
  assert.deepEqual(r.instrument, {
    schema: "pineforge-instrument/v1", resolved: true, ...INSTRUMENT,
    source: { kind: "tradingview", market: "spot", symbol: "BTCUSDT", via: "symbol" },
  });
  assert.deepEqual(r.applied_runtime.syminfo, RECORDED);
  assert.equal(r.warnings, undefined);
});

test("fetch_binance_ohlcv records the instrument; backtest_pine uses it with no symbol", async () => {
  const out = join(WORKDIR, "btcusdt-4h.csv");
  const fetched = await tool("fetch_binance_ohlcv", {
    symbol: "BTCUSDT", interval: "4h", limit: EXPECTED.bars,
    start_time: 1759536000000, end_time: 1791028800000, output_path: map(out),
  });
  assert.equal(fetched.bars, EXPECTED.bars);
  assert.equal(fetched.instrument.resolved, true);
  assert.equal(fetched.instrument.qty_step, 0.00001);
  assert.equal(fetched.instrument.source.kind, "tradingview");
  assert.ok(String(fetched.instrument_path).endsWith("btcusdt-4h.csv.instrument.json"));
  assert.equal(fetched.warnings, undefined);
  assert.equal(readFileSync(out, "utf8"), feed, "the fetched CSV is the frozen feed");

  stubHits.length = 0;
  const r = await backtest({}, out);
  assert.deepEqual(rowsOf(r.trades), EXPECTED.gridded);
  assert.deepEqual(stubHits, [], "the sidecar was enough: nothing was looked up");
  assert.deepEqual(r.instrument.source, { kind: "tradingview", market: "spot", symbol: "BTCUSDT", via: "sidecar" });
  assert.equal(r.warnings, undefined);
});

test("the syminfo argument refuses a ticker", async () => {
  const refused = await client.callTool({
    name: "backtest_pine",
    arguments: { source: pine, ohlcv_csv_path: map(CSV_PATH!), syminfo: { ...INSTRUMENT, ticker: "BTCUSDT" } },
  });
  assert.equal(refused.isError, true);
});

test("TradingView's lot size beats Binance's on the real engine: USD-M BTCUSDT is 0.000001 here, 0.001 on Binance", async () => {
  const r = await backtest({ symbol: "BTCUSDT", market: "usdt_perp" });
  assert.deepEqual([r.instrument.resolved, r.instrument.mintick], [true, 0.1]);
  assert.deepEqual(r.instrument.source, { kind: "tradingview", market: "usdt_perp", symbol: "BTCUSDT", via: "symbol" });
  assert.equal(r.warnings, undefined);
  flooredTo(r, 0.000001);
});

test("a listing newer than the table gets TradingView's usual 0.001 on the real engine (not Binance's 0.01), and the result says so", async () => {
  const r = await backtest({ symbol: "NEWCOINUSDT", market: "spot" });
  assert.deepEqual([r.instrument.resolved, r.instrument.mintick, r.instrument.source.kind], [true, 0.01, "default"]);
  assert.deepEqual(r.warnings, [DEFAULT_WARNING("Binance spot NEWCOINUSDT", "0.001")]);
  flooredTo(r, 0.001);
});

test("a symbol TradingView does not list gets Binance's lot step on the real engine, kind exchange, and the exchange warning", async () => {
  const r = await backtest({ symbol: "AIXBTUSDC", market: "spot" });
  assert.deepEqual([r.instrument.resolved, r.instrument.mintick, r.instrument.source.kind], [true, 0.01, "exchange"]);
  assert.equal(r.applied_runtime.syminfo.currency, "USDC");
  assert.deepEqual(r.warnings, [EXCHANGE_WARNING("Binance spot AIXBTUSDC")]);
  flooredTo(r, 0.0001);
});

test("symbol without market: spot is assumed, and the result says so; the rows are the spot ones", async () => {
  const r = await backtest({ symbol: "BTCUSDT" });
  assert.deepEqual(rowsOf(r.trades), EXPECTED.gridded);
  assert.deepEqual(r.instrument.source, { kind: "tradingview", market: "spot", symbol: "BTCUSDT", via: "symbol" });
  assert.deepEqual(r.warnings, [NO_MARKET_WARNING("BTCUSDT")]);
});

test("a report too large to return inline still carries the instrument and the warning", async () => {
  const small = await startServer({
    PINEFORGE_BINANCE_SPOT_URL: stubUrl, PINEFORGE_BINANCE_FAPI_URL: stubUrl, PINEFORGE_MAX_INLINE_BYTES: "20000",
  });
  try {
    const r = await tool("backtest_pine", {
      source: pine, ohlcv_csv_path: map(CSV_PATH!), report_path: map(join(WORKDIR, "offloaded.json")),
    }, small);
    assert.equal(r.truncated, true);
    assert.equal(r.instrument.resolved, false);
    assert.equal("syminfo" in r.applied_runtime, false);
    assert.equal(r.warnings.length, 2);
    assert.match(r.warnings[1], /^no instrument was applied/);
    assert.equal(r.total_trades, EXPECTED.gridless.length);
  } finally {
    await small.close();
  }
});
