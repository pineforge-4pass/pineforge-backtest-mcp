// No tool writes over a file that the server hasn't made. The report of a run, the prices of a download and the note beside them go into a
// free name next to it, and the answer says so and names the file that was written.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LocalRunner, type EngineRunner } from "../src/engine.js";
import { faultWarnings } from "../src/known-faults.js";
import { createServer } from "../src/server.js";

const SCRIPT = "//@version=6\nstrategy(\"mine\")\n", BARS = "timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n1764567000000,1,2,0.5,1.5,10\n";
const SYMBOLS = { symbols: [{ symbol: "BTCUSDT", status: "TRADING", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01000000" }] }] };
const NO_REPORT = (taken: string, given: string) => `${taken} is not a report that this server wrote, so it was left as it is. The report is in ${given}.`;
const NO_PRICES = (taken: string, given: string) => `${taken} is not a file of prices as this server wrote it, so it was left as it is. The prices are in ${given}.`;

let dir: string, client: Client, long = true, net = 1;
const loaded: string[] = [], realFetch = globalThis.fetch, realNow = Date.now;
let klines = [1000, 2000, 3000], broken = 0, listDown = false;

const runner = {
  mode: "docker",
  transpile: async () => "// cpp",
  backtest: async () => ({
    engine: "pineforge", applied_runtime: { syminfo: { mincontract: 1, qty_step: 1, type: "crypto" } }, summary: { total_trades: 1, net_pnl: net },
    metrics: { all: { commission_paid: 1 } }, trades: Array.from({ length: long ? 9000 : 1 }, (_, n) => ({ n, note: "x".repeat(20) })),
  }),
} as unknown as EngineRunner;

async function connect(engine: EngineRunner): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair(), made = new Client({ name: "own-files-test", version: "0.0.0" });
  await createServer(engine, { imageTools: false }).connect(b);
  await made.connect(a);
  return made;
}

before(async () => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-own-files-"));
  writeFileSync(join(dir, "prices.csv"), BARS);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    loaded.push(url.pathname);
    if (url.pathname.endsWith("/exchangeInfo")) return listDown ? new Response("down", { status: 503 }) : new Response(JSON.stringify(SYMBOLS));
    const [from, to, limit] = ["startTime", "endTime", "limit"].map((name) => Number(url.searchParams.get(name)));
    if (broken > 0 && from! > klines[0]!) { broken--; return new Response("try later", { status: 503 }); }
    return new Response(JSON.stringify(klines.filter((t) => t >= from! && t <= to!).slice(0, limit).map((t) => [t, "1", "2", "0.5", "1.5", "10", t + 999, "1", 1, "1", "1", "0"])));
  }) as typeof fetch;
  client = await connect(runner);
});
after(async () => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { long = true; net = 1; klines = [1000, 2000, 3000]; broken = 0; listDown = false; loaded.length = 0; });

async function call(name: string, args: object, by = client) {
  const r = await by.callTool({ name, arguments: args as Record<string, unknown> }), text = (r.content as Array<{ text?: string }>)[0]!.text!;
  return { failed: r.isError === true, text, data: (r.isError ? {} : JSON.parse(text)) as Record<string, any> };
}
const at = (name: string) => join(dir, name), read = (name: string) => readFileSync(at(name), "utf8");
const run = async (name: string, report_path?: string, source = SCRIPT) => {
  const { failed, text, data } = await call(name, {
    source, ohlcv_csv_path: at("prices.csv"), syminfo: { type: "crypto", qty_step: 1, mintick: 0.01 }, ...(report_path === undefined ? {} : { report_path }),
    ...(name === "backtest_pine_grid" ? { inputs: { stop: [2] }, include_trades: true } : {}),
  });
  assert.equal(failed, false, text);
  return data;
};
const load = (output_path: string, more: object = {}) => call("fetch_binance_ohlcv", { symbol: "BTCUSDT", interval: "1s", start_time: 1000, end_time: 3000, output_path, ...more });

test("a report never goes over a script, a price file or notes of the user's", async () => {
  const mine: Array<[string, string, string]> = [["strategy.pine", SCRIPT, "strategy.pine.report.json"], ["bars.csv", BARS, "bars.csv.report.json"], ["notes.json", '{"mine": true}', "notes-2.json"],
    ["empty.json", "", "empty-2.json"], ["no-ending", "x", "no-ending.report.json"], ["Upper.JSON", "[]", "Upper-2.json"]];
  for (const [name, content] of mine) writeFileSync(at(name), content);
  for (const tool of ["backtest_pine", "backtest_pine_grid"]) {
    for (const [name, content, given] of mine) {
      for (const profit of [5, 7]) { // the second time the file of the first is the server's own
        net = profit;
        const data = await run(tool, at(name));
        assert.equal(read(name), content, `${tool}: ${name}`);
        assert.deepEqual([data.report_path, data.warnings], [at(given), [NO_REPORT(name, given)]], tool);
        const report = JSON.parse(read(given));
        assert.deepEqual([Object.keys(report)[0], report.made_by, (report.summary ?? report.best.summary).net_pnl], ["made_by", "pineforge-backtest-mcp", profit]);
      }
    }
  }
  writeFileSync(at("strategy.pine.report.json"), "mine now");
  assert.equal((await run("backtest_pine", at("strategy.pine"))).report_path, at("strategy.pine.report-2.json"));
  assert.equal(read("strategy.pine.report.json"), "mine now");
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".part")), []);
});

test("a fault of the release in the script stands in front of the sentence on the file", async () => {
  const source = `${SCRIPT}var float total = 0.0\ntotal += close\nsum() => total\nx = request.security(syminfo.tickerid, "60", sum())\n`;
  writeFileSync(at("fault.pine"), source);
  for (const tool of ["backtest_pine", "backtest_pine_grid"]) {
    // Another converter has no such fault: then the sentence on the file is the first again.
    assert.deepEqual((await run(tool, at("fault.pine"), source)).warnings, [...faultWarnings(source), NO_REPORT("fault.pine", "fault.pine.report.json")], tool);
    assert.deepEqual((await run(tool, "../elsewhere.json", source)).warnings.slice(0, -1), faultWarnings(source), tool);
  }
});

test("its own report the server writes anew, one of an earlier version too, and says nothing of it", async () => {
  for (const profit of [5, 7]) {
    net = profit;
    const data = await run("backtest_pine", at("run.json"));
    assert.deepEqual([data.report_path, data.warnings, JSON.parse(read("run.json")).summary.net_pnl], [at("run.json"), undefined, profit]);
  }
  const { made_by, ...earlier } = JSON.parse(read("run.json"));
  writeFileSync(at("earlier.json"), JSON.stringify({ warnings: ["w".repeat(1000)], ...earlier }, null, 2));
  assert.equal((await run("backtest_pine", at("earlier.json"))).report_path, at("earlier.json"));
  assert.equal(JSON.parse(read("earlier.json")).made_by, made_by);
  // The same through a link of the user's: the link stays, and so does a file elsewhere that it leads to.
  writeFileSync(at("target.json"), "[1]");
  symlinkSync(at("target.json"), at("link.json"));
  assert.equal((await run("backtest_pine", at("link.json"))).report_path, at("target-2.json"));
  assert.deepEqual([read("target.json"), read("link.json")], ["[1]", "[1]"]);
});

test("a report without a name goes into a folder for all of them, and never over an earlier one; one that names a folder goes into that", async () => {
  Date.now = () => Date.parse("2026-01-02T03:04:05Z");
  const RealDate = Date, fixed = class extends RealDate { constructor(...a: [] | [number]) { super(...(a.length ? a : [RealDate.parse("2026-01-02T03:04:05Z")] as [number])); } };
  globalThis.Date = fixed as DateConstructor;
  try {
    const own = await Promise.all([run("backtest_pine"), run("backtest_pine"), run("backtest_pine_grid")]);
    const folder = join(process.cwd(), "pineforge-reports");
    assert.deepEqual(own.map((d) => d.report_path).sort(), ["backtest-20260102-030405-2.json", "backtest-20260102-030405.json", "grid-20260102-030405.json"].map((name) => join(folder, name)));
    for (const { report_path, warnings } of own) { assert.ok(existsSync(report_path)); assert.equal(warnings, undefined); rmSync(report_path); }
    mkdirSync(at("runs"));
    for (const given of ["backtest-20260102-030405.json", "backtest-20260102-030405-2.json"]) assert.equal((await run("backtest_pine", at("runs"))).report_path, at(join("runs", given)));
  } finally {
    globalThis.Date = RealDate;
    Date.now = realNow;
    try { rmdirSync("pineforge-reports"); } catch { /* another test file is at work there */ }
  }
});

test("a report that fits into the answer needs no file; one that can't be written, or lies outside, costs nobody the summary", async () => {
  long = false;
  writeFileSync(at("short.pine"), SCRIPT);
  const before = readdirSync(dir).length, data = await run("backtest_pine", at("short.pine"));
  assert.deepEqual([data.report_path, data.warnings, read("short.pine"), readdirSync(dir).length], [undefined, undefined, SCRIPT, before]);
  long = true;
  const outside = await run("backtest_pine", "../elsewhere.json");
  assert.deepEqual([outside.report_path, outside.summary.net_pnl], [null, 1]);
  assert.match(outside.warnings[0], /^The full report could not be written: report path '\.\.\/elsewhere\.json' is outside cwd .*Name another file in `report_path`\.$/);
  mkdirSync(at("locked"));
  chmodSync(at("locked"), 0o555);
  const locked = await run("backtest_pine_grid", at("locked/r.json"));
  assert.deepEqual([locked.report_path, locked.best.summary.net_pnl, locked.warnings], [null, 1,
    [`The full report could not be written to ${at("locked/r.json")}: this server may not write there (EACCES). Name another file in \`report_path\`.`]]);
  assert.deepEqual(readdirSync(at("locked")), []);
});

test("the long lists that go straight into the file go by the same rule", async () => {
  // An engine whose run has half a million trades: more than a list may be long that passes through the server.
  mkdirSync(at("prefix/bin"), { recursive: true });
  writeFileSync(at("prefix/bin/entrypoint.sh"), `if [ -n "$PINEFORGE_TRANSPILE_ONLY" ]; then echo "// cpp"; exit 0; fi
awk 'BEGIN { printf "{\\"engine\\":\\"pineforge\\",\\"summary\\":{\\"total_trades\\":500000,\\"net_pnl\\":3},\\"trades\\":["; for (i = 0; i < 500000; i++) printf "%s{\\"n\\":%d,\\"note\\":\\"${"y".repeat(50)}\\"}", i ? "," : "", i; print "]}" }'\n`);
  const own = await connect(new LocalRunner(at("prefix")));
  try {
    writeFileSync(at("long.pine"), SCRIPT);
    const args = { source: SCRIPT, ohlcv_csv_path: at("prices.csv"), syminfo: { type: "crypto", qty_step: 1, mintick: 0.01 }, report_path: at("long.pine") };
    for (let i = 0; i < 2; i++) {
      const { failed, text, data } = await call("backtest_pine", args, own);
      assert.equal(failed, false, text);
      assert.equal(read("long.pine"), SCRIPT);
      assert.equal(basename(data.report_path_in_container), "long.pine.report.json");
      assert.equal(data.warnings[0], NO_REPORT("long.pine", "long.pine.report.json"));
      assert.equal(data.total_trades, 500000);
      assert.match(read("long.pine.report.json").slice(0, 60), /^\{"made_by":"pineforge-backtest-mcp","instrument":/);
      assert.equal(JSON.parse(read("long.pine.report.json")).trades.length, 500000);
    }
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".part") || /long\.pine\.report-/.test(name)), []);
  } finally {
    await own.close();
  }
});

test("prices never go over a file of the user's, and over the server's own only as long as nobody has changed it", async () => {
  writeFileSync(at("typed.csv"), BARS);
  writeFileSync(at("dip.pine"), SCRIPT);
  for (const [name, content, given] of [["typed.csv", BARS, "typed-2.csv"], ["dip.pine", SCRIPT, "dip.pine.csv"]] as const) {
    for (let i = 0; i < 2; i++) {
      const { failed, text, data } = await load(at(name));
      assert.equal(failed, false, text);
      assert.equal(read(name), content);
      assert.deepEqual([data.output_path, data.instrument_path, data.warnings[0]], [at(given), at(`${given}.instrument.json`), NO_PRICES(name, given)]);
      assert.equal(read(given), "timestamp,open,high,low,close,volume\n1000,1,2,0.5,1.5,10\n2000,1,2,0.5,1.5,10\n3000,1,2,0.5,1.5,10\n");
      assert.equal(data.bytes, statSync(at(given)).size);
    }
  }
  // Written by the server: anew under the same name, until somebody has changed it.
  assert.equal((await load(at("day.csv"))).data.output_path, at("day.csv"));
  klines = [1000, 2000];
  const anew = (await load(at("day.csv"))).data;
  assert.deepEqual([anew.output_path, anew.bars, anew.warnings.length], [at("day.csv"), 2, 1]);
  const changed = `${read("day.csv")}3000,9,9,9,9,9\n`;
  writeFileSync(at("day.csv"), changed);
  assert.equal((await load(at("day.csv"))).data.output_path, at("day-2.csv"));
  assert.equal(read("day.csv"), changed);
  // The note beside the prices has a name of its own that the user can have taken.
  writeFileSync(at("free.csv.instrument.json"), '{"mine": true}');
  assert.equal((await load(at("free.csv"))).data.output_path, at("free-2.csv"));
  assert.deepEqual([existsSync(at("free.csv")), read("free.csv.instrument.json")], [false, '{"mine": true}']);
  // A folder: the prices go into it.
  mkdirSync(at("market"));
  assert.equal((await load(at("market"))).data.output_path, at("market/BTCUSDT-1s.csv"));
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".part")), []);
});

test("where nothing can be written nothing is loaded; a load that fails leaves no file behind and nothing of an earlier one is lost", async () => {
  mkdirSync(at("shut"));
  chmodSync(at("shut"), 0o555);
  const shut = await load(at("shut/p.csv"));
  assert.equal(shut.failed, true);
  assert.equal(shut.text, `The prices can't be written to ${at("shut/p.csv")}: this server may not write there. Nothing was loaded. Name another file in \`output_path\`.`);
  assert.deepEqual(loaded, []);
  await load(at("kept.csv"));
  const before = [read("kept.csv"), read("kept.csv.instrument.json")];
  klines = [];
  assert.match((await load(at("kept.csv"))).text, /Binance returned 0 bars/);
  assert.deepEqual([read("kept.csv"), read("kept.csv.instrument.json")], before);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".part")), []);
});

test("a range that is stated whole is loaded whole, in pages, over an answer that fails; a limit that cuts it is said", async () => {
  klines = Array.from({ length: 2500 }, (_, i) => 1000 * (i + 1));
  broken = 1;
  const whole = (await load(at("whole.csv"), { end_time: 2_500_000 })).data;
  assert.deepEqual([whole.bars, whole.pages, whole.first_open_time, whole.last_open_time, whole.warnings.length], [2500, 3, 1000, 2_500_000, 1]);
  assert.deepEqual(read("whole.csv").trim().split("\n").slice(1).map((line) => Number(line.split(",")[0])), klines);
  assert.equal(loaded.filter((path) => path.endsWith("/klines")).length, 4);
  const cut = (await load(at("cut.csv"), { end_time: 2_500_000, limit: 1200 })).data;
  assert.equal(cut.bars, 1200);
  assert.equal(cut.warnings[0], "`limit` ended the load at 1200 bars, before the end that you named: the last bar opens at 1970-01-01T00:20:00.000Z. Without `limit` the whole range from `start_time` to `end_time` is loaded.");
  // What Binance says of the first request is told at once.
  broken = 100;
  loaded.length = 0;
  const failed = await load(at("none.csv"), { start_time: 2000 });
  assert.deepEqual([failed.failed, loaded.length], [true, 1], failed.text);
});
