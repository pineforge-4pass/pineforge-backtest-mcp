// A market's trading hours. What the caller states of them reaches the engine as it was stated, in all three tools that run a
// script; where nobody states them the engine takes a coin's market, and the result says so for anything but a coin. The server
// reads none of it itself: the engine refuses hours that it can't read (test/e2e/trading-hours.e2e.ts has that, and what the hours do).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import type { BacktestCall, EngineRunner, ParityCall } from "../src/engine.js";
import { instrumentFromBinance, writeSidecar } from "../src/instrument.js";
import { core } from "./core.js";
import { NOBODY_SAID, NO_HOURS } from "./hours-words.js";

const TOOLS = ["backtest_pine", "backtest_pine_grid", "check_tradingview_parity"] as const;
const PINE = '//@version=6\nstrategy("x")\n';
/** Three bars, their prices in steps of 0.01. */
const BARS = "timestamp,open,high,low,close,volume\n1743379200000,100.01,102.5,99.98,102.03,1\n1743380100000,102.03,102.5,99.98,102,1\n1743381000000,102,102.5,99.98,102.03,1\n";
const LIST = `Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD
1,Exit long,2025-03-31 00:30,close,102,1,0.25
1,Entry long,2025-03-31 00:15,open,100,1,0.25
`;

const STEPS = { qty_step: 1, mintick: 0.01 };
const HOURS = { timezone: "America/New_York", session: "0930-1600" };
const DAYS = {
  session_holidays: [20251127, 20251225],
  session_corrections: [[20251128, "0930-1300"], [20251224, "0930-1300"]],
};
const SHARE = { ...STEPS, pointvalue: 1, type: "stock", currency: "USD", ...HOURS, ...DAYS };

let dir: string;
let client: Client;
const handed: Record<string, unknown>[] = []; // the instrument file of each run, read while the run lasts
const graded: ParityCall[] = [];
let records: (file: Record<string, unknown>) => Record<string, unknown> = (file) => file;
let notes: unknown; // diagnostics.warnings of the engine's report, when a case sets them
let bigReport = false;

const runner = {
  mode: "local",
  transpile: async () => "// cpp",
  async backtest(call: BacktestCall) {
    const file = call.syminfoPath ? JSON.parse(readFileSync(call.syminfoPath, "utf8")) as Record<string, unknown> : undefined;
    if (file) handed.push(file);
    // The engine's own record: no price step, no point value, no time zone and no hours (docker/README.md of the engine).
    const { mintick, pointvalue, timezone, session, ...record } = file ?? {};
    return {
      engine: "pineforge", applied_inputs: {}, applied_overrides: {}, elapsed_seconds: 0.1,
      summary: { total_trades: 1, net_pnl: 1 - Number(call.overrides?.commission_value ?? 0) },
      applied_runtime: { input_tf: "", ...(file ? { syminfo: records(record) } : {}) },
      ...(notes === undefined ? {} : { diagnostics: { input_bars_processed: 3, warnings: notes } }),
      trades: bigReport ? Array.from({ length: 6000 }, (_, i) => ({ n: i, side: "long", entry_price: 1, exit_price: 2 })) : [{ n: 1, qty: 1 }],
    };
  },
  async parity(call: ParityCall) {
    graded.push(call);
    return { ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 1, unmatched_tradingview: 0, unmatched_pineforge: 0,
      mismatches: [], warnings: [], applied_instrument: call.request.instrument ?? null, ...(notes === undefined ? {} : { engine_warnings: notes }) };
  },
  engineInfo: async () => ({ mode: "local", baked_in: true, version: null }),
} as unknown as EngineRunner;

before(async () => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-hours-"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(runner, { imageTools: false }).connect(b);
  client = new Client({ name: "hours-test", version: "0.0.0" });
  await client.connect(a);
});
after(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  handed.length = graded.length = 0;
  records = (file) => file;
  notes = undefined;
  bigReport = false;
});

let n = 0;
function bars(): string {
  const path = join(dir, `bars-${++n}.csv`);
  writeFileSync(path, BARS);
  return path;
}

/** One call of a tool on bars of the user's own. */
async function ask(name: (typeof TOOLS)[number], syminfo?: unknown, extra: Record<string, unknown> = {}) {
  const path = (extra.ohlcv_csv_path as string | undefined) ?? bars();
  const args = name === "check_tradingview_parity"
    ? { pine: PINE, tradingview_trades: LIST, symbol: "NASDAQ:XYZ", timeframe: "15", range_start: "2025-03-31T00:00:00Z", chart_timezone: "UTC" }
    : { source: PINE, ...(name === "backtest_pine_grid" ? { overrides: { commission_value: [0.04, 0.1] } } : {}) };
  const r = await client.callTool({ name, arguments: { ...args, ohlcv_csv_path: path, ...(syminfo === undefined ? {} : { syminfo }), ...extra } });
  const text = ((r.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
  let data = r.structuredContent as Record<string, any> | undefined;
  if (!data) try { data = JSON.parse(text); } catch { /* an error message */ }
  return { isError: r.isError === true, text, data: data as Record<string, any> };
}

// ─── what the tools take ──────────────────────────────────────────────────

test("the three tools that run a script take the hours and the days, by the names that the engine has for them", async () => {
  const { tools } = await client.listTools();
  for (const name of TOOLS) {
    const { syminfo } = (tools.find((t) => t.name === name)!.inputSchema as any).properties;
    const { timezone, session, session_kind, regular_hours, session_holidays, session_corrections } = syminfo.properties;
    assert.deepEqual([timezone, session, regular_hours, session_holidays, session_corrections].map((field) => field?.type), ["string", "string", "string", "array", "array"], name);
    assert.deepEqual(session_kind?.enum, ["regular", "extended"], name);
    assert.equal(syminfo.additionalProperties, false, name);
  }
});

test("no list in a tool's arguments has a list of forms for its items: some assistants refuse every tool of a server that has one", async () => {
  const { tools } = await client.listTools();
  const walk = (at: string, node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const { type, items, prefixItems } = node as Record<string, unknown>;
    if (type === "array") {
      assert.equal(prefixItems, undefined, at);
      assert.ok(typeof items === "object" && items !== null && !Array.isArray(items), `${at}: items is ${JSON.stringify(items)}`);
    }
    for (const [key, value] of Object.entries(node)) walk(`${at}.${key}`, value);
  };
  for (const tool of tools) walk(tool.name, tool.inputSchema);
});

// ─── what the engine gets ─────────────────────────────────────────────────

test("a run gets the hours and the days as they were stated, and the result shows them", async () => {
  const r = await ask("backtest_pine", SHARE);
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(handed, [{ ...SHARE, mincontract: 1 }]);
  assert.deepEqual(r.data.instrument, { schema: "pineforge-instrument/v1", resolved: true, ...SHARE, mincontract: 1, source: { kind: "user" } });
  assert.equal(r.data.instrument_text, "lot size 1 (your syminfo), price step 0.01 (your syminfo), point value 1, " +
    "trading hours 0930-1600 in America/New_York (your syminfo), 2 days off, 2 days of other hours.");
  assert.equal(r.data.warnings, undefined);
  // the hours alone, without a day named: nothing is added to them
  const plain = await ask("backtest_pine", { ...STEPS, type: "stock", ...HOURS });
  assert.deepEqual(handed.at(-1), { ...STEPS, mincontract: 1, type: "stock", ...HOURS });
  assert.match(plain.data.instrument_text, /, point value 1, trading hours 0930-1600 in America\/New_York \(your syminfo\)\.$/);
  assert.equal(plain.data.warnings, undefined);
  // one of the two alone: the line says whose the other one is
  assert.match((await ask("backtest_pine", { ...STEPS, session: "0930-1600", session_holidays: [20251127] })).data.instrument_text,
    /, trading hours 0930-1600 \(your syminfo\) in UTC \(the engine's default\), 1 day off\.$/);
  assert.match((await ask("backtest_pine", { ...STEPS, timezone: "Asia/Taipei" })).data.instrument_text,
    /, trading hours 24x7 \(the engine's default\) in Asia\/Taipei \(your syminfo\)\.$/);
});

test("every run of a sweep gets them", async () => {
  const r = await ask("backtest_pine_grid", SHARE);
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(handed, [{ ...SHARE, mincontract: 1 }, { ...SHARE, mincontract: 1 }]);
  assert.deepEqual([r.data.instrument.session, r.data.instrument.session_holidays, r.data.warnings], ["0930-1600", DAYS.session_holidays, undefined]);
});

test("the check gets them, and its grading core hands them to the run where the harness looks for them", async () => {
  const r = await ask("check_tradingview_parity", SHARE);
  assert.equal(r.isError, false, r.text);
  const sent = graded[0]!.request.instrument as Record<string, unknown>;
  assert.deepEqual(sent, { schema: "pineforge-instrument/v1", resolved: true, ...SHARE, mincontract: 1, source: { kind: "user" } });
  assert.deepEqual([r.data.applied_instrument, r.data.warnings], [sent, []]);
  assert.match(r.text, /\nInstrument: .*, trading hours 0930-1600 in America\/New_York \(your syminfo\), 2 days off, 2 days of other hours\.\n/);

  const { mincontract, pointvalue, ...named } = { ...SHARE, mincontract: 1 };
  const { runtime_overrides } = core("pf.build_meta(x, 'UTC')", { timeframe: "60", range_start_ms: 1, instrument: sent });
  assert.deepEqual(runtime_overrides, { ...named, pointvalue, syminfo_metadata: { mincontract } });
  // The harness reads the days with the image's own run_json.py. It has to be told where that lies, and only then.
  assert.deepEqual(core("[pf.harness_env({'runtime_overrides': m}) for m in x]", [runtime_overrides, { session: "0930-1600" }, {}]),
    [{ PINEFORGE_PARITY_HARNESS_DIR: "/opt/pineforge/bin" }, {}, {}]);
  assert.deepEqual(core("pf.harness_env({})", null), {});
});

test("bars with early and late trade: the kind of their hours and the regular ones go with them, in every tool", async () => {
  const early = { ...STEPS, type: "stock", timezone: "America/New_York", session: "0400-2000", session_kind: "extended", regular_hours: "0930-1600" };
  for (const name of TOOLS) {
    const r = await ask(name, early);
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.warnings ?? [], [], name);
  }
  assert.deepEqual(handed, Array(3).fill({ ...early, mincontract: 1 }), "a run, and each of a sweep's two");
  const { runtime_overrides } = core("pf.build_meta(x, 'UTC')", { timeframe: "30", range_start_ms: 1, instrument: graded[0]!.request.instrument });
  assert.deepEqual([runtime_overrides.session, runtime_overrides.session_kind, runtime_overrides.regular_hours], ["0400-2000", "extended", "0930-1600"]);
  assert.match((await ask("backtest_pine", early)).data.instrument_text, /, trading hours 0400-2000 in America\/New_York \(your syminfo\), regular hours 0930-1600\.$/);
  // The engine keeps a record of both, so an image that doesn't take them shows it.
  records = ({ session_kind: _kind, regular_hours: _hours, ...record }) => record;
  assert.match((await ask("backtest_pine", early)).data.warnings.join(), /does not show session_kind, regular_hours of the instrument as applied/);
});

// ─── what is refused ──────────────────────────────────────────────────────

test("a name that is not one of them and a value of another form are refused, and nothing runs", async () => {
  for (const wrong of [
    { time_zone: "America/New_York" }, { sessions: "0930-1600" }, { trading_hours: "0930-1600" }, { holidays: [20251127] }, { session_holiday: [20251127] },
    { timezone: "" }, { session: 930 }, { session_kind: "Extended" }, { regular_hours: "" }, { session_holidays: "20251127" }, { session_holidays: ["20251127"] }, { session_holidays: [2025.5] },
    { session_corrections: [20251128] }, { session_corrections: [["20251128", "0930-1300"]] }, { session_corrections: [[20251128]] },
    { session_corrections: [[20251128, 1300]] }, { session_corrections: [[20251128, "0930-1300", "x"]] }, { session_corrections: { 20251128: "0930-1300" } },
  ]) {
    for (const name of TOOLS) {
      const r = await ask(name, { ...STEPS, type: "stock", ...wrong });
      assert.equal(r.isError, true, `${name} ${JSON.stringify(wrong)}`);
    }
  }
  assert.deepEqual([handed.length, graded.length], [0, 0]);
  // whoever writes a pair the wrong way is told the right one
  assert.match((await ask("backtest_pine", { session_corrections: [["0930-1300", 20251128]] })).text, /\[20251128, "0930-1300"\]/);
});

// ─── where nobody states them ─────────────────────────────────────────────

test("a market whose hours nobody states: each tool says what the engine takes instead, once", async () => {
  for (const name of TOOLS) {
    const share = await ask(name, { ...STEPS, type: "stock" });
    assert.equal(share.isError, false, share.text);
    assert.deepEqual(share.data.warnings, [NO_HOURS], name);
    assert.deepEqual((await ask(name, STEPS)).data.warnings, [NOBODY_SAID], name);
  }
});

test("it names what is missing and nothing else", async () => {
  const said = async (syminfo: object) => ((await ask("backtest_pine", { ...STEPS, ...syminfo })).data.warnings ?? []).join("|");
  assert.equal(await said({ type: "stock", timezone: "Asia/Taipei" }), "Nobody named the trading hours of this market, so it counts as one that trades round the clock, in " +
    "Asia/Taipei. If it has trading hours, its days, weeks and months are cut in the wrong place. Name them in `syminfo`, for a US share `\"session\": \"0930-1600\"`.");
  const UTCS = "If they are another zone's, its days, weeks and months are cut in the wrong place, and `hour` or `dayofweek` is UTC's. Name it in `syminfo`, for a US share ";
  assert.equal(await said({ type: "futures", session: "1700-1600" }), "Nobody named the time zone of this market, so its hours 1700-1600 count in UTC. " +
    UTCS + "`\"timezone\": \"America/New_York\"`.");
  assert.equal(await said({ session: "0930-1600" }), "Nobody named the time zone of this market, so its hours 0930-1600 count in UTC. " +
    UTCS + "`\"type\": \"stock\", \"timezone\": \"America/New_York\"`; for a coin `\"type\": \"crypto\"` is enough.");
  // Hours without a type: the engine takes a coin, and a day that ends early shows its value a bar late.
  assert.equal(await said(HOURS), "Nobody named the type of this market, so it counts as a coin's. If it isn't one, a day that ends early gives its values a bar late. " +
    "Name it in `syminfo`, for a US share `\"type\": \"stock\"`; for a coin `\"type\": \"crypto\"` is enough.");
});

test("a coin's market never closes: nothing is said of it, whoever says that it is one", async () => {
  for (const name of TOOLS) assert.deepEqual((await ask(name, { ...STEPS, type: "crypto" })).data.warnings ?? [], [], name);
  // hours around the clock are said, too
  assert.equal((await ask("backtest_pine", { ...STEPS, session: "24x7" })).data.warnings, undefined);
  // what fetch_binance_ohlcv wrote beside the file: its own sentence, and none on hours
  const path = bars();
  await writeSidecar(path, instrumentFromBinance({ symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }] }, "spot"),
    { interval: "15m", first_open_time: 1743379200000, last_open_time: 1743381000000, bars: 3 });
  const fetched = await ask("backtest_pine", STEPS, { ohlcv_csv_path: path });
  assert.equal(fetched.data.warnings.length, 1);
  assert.match(fetched.data.warnings[0], /^The file .* beside your CSV has point value 1, type crypto/);
  // a Binance symbol that nobody can look up is a coin all the same
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response("no", { status: 451 })) as typeof fetch;
  try {
    const { warnings } = (await ask("backtest_pine", STEPS, { symbol: "BTCUSDT", market: "spot" })).data;
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^Binance's public list can't be read/);
  } finally {
    globalThis.fetch = real;
  }
});

test("nothing stated at all, and an answer that is too long to come back whole: the sentence is there", async () => {
  bigReport = true;
  const r = await ask("backtest_pine", undefined, { report_path: join(dir, "long.json") });
  assert.equal(r.data.truncated, true);
  assert.ok(r.data.warnings.includes(NOBODY_SAID), JSON.stringify(r.data.warnings));
});

test("the check that asks for the lot size asks for the hours in the same breath", async () => {
  const asked = await ask("check_tradingview_parity");
  assert.equal(asked.data.error, "facts_needed");
  assert.ok(asked.data.message.endsWith(` Nothing has run. ${NOBODY_SAID}`), asked.data.message);
  assert.deepEqual(asked.data.syminfo, { ...STEPS }, "nobody knows the hours, so the line to pass on has none");
  assert.equal(graded.length, 0);
  const coin = await ask("check_tradingview_parity", { type: "crypto" });
  assert.ok(coin.data.message.endsWith(" Nothing has run."), coin.data.message);
});

// ─── what the engine notes of a run ───────────────────────────────────────

const NOT_TAKEN = { code: "value_not_taken", args: { given: "9:30-16:00", hint: "The setting 'session' was not taken: '9:30-16:00' can't be read as hours.", name: "session", taken: "24x7" } };
const OUTSIDE = { code: "bars_outside_named_hours", args: { hint: "some of the chart's bars open outside these hours", session: "0930-1600" } };
const LATE = { code: "request_ended_next_day", args: { days: 2, first_day: "2025-11-28", requested_tf: "D" } };
/** Said in our own words already: the lot size, and the facts that nobody states. */
const OURS = [{ code: "symbol_facts_by_default", args: { facts: { session: "24x7" }, hint: "h" } }, { code: "quantity_step_missing", args: { default_qty_type: "cash" } }];
const TOLD = [
  "The engine's note value_not_taken: The setting 'session' was not taken: '9:30-16:00' can't be read as hours. (given: 9:30-16:00, name: session, taken: 24x7)",
  "The engine's note bars_outside_named_hours: some of the chart's bars open outside these hours (session: 0930-1600)",
  "The engine's note request_ended_next_day: days: 2, first_day: 2025-11-28, requested_tf: D",
  "The engine's note last_bar_open",
];

test("what the engine notes of a run stands in the warnings of every answer: whole, cut short, a sweep's and a check's", async () => {
  notes = [NOT_TAKEN, ...OURS, OUTSIDE, LATE, { code: "last_bar_open", args: {} }];
  for (const name of TOOLS) {
    const { data } = await ask(name, SHARE);
    assert.deepEqual([data.warnings, "engine_warnings" in data], [TOLD, false], name);
  }
  bigReport = true;
  const long = await ask("backtest_pine", SHARE, { report_path: join(dir, "long-notes.json") });
  assert.deepEqual([long.data.truncated, long.data.warnings], [true, TOLD]);
});

test("notes that are none, or too many, or too long, do no harm", async () => {
  for (const none of [undefined, null, "x", {}, [], [null, 7, "x", {}, { code: 7, args: {} }, { code: "no_args" }]]) {
    notes = none;
    for (const name of TOOLS) assert.deepEqual((await ask(name, SHARE)).data.warnings ?? [], [], `${name} ${JSON.stringify(none)}`);
  }
  notes = [...Array.from({ length: 40 }, (_, i) => ({ code: `n${i}`, args: { hint: "x".repeat(5000) } }))];
  for (const name of TOOLS) {
    const { warnings } = (await ask(name, SHARE)).data;
    assert.deepEqual([warnings.length, Math.max(...warnings.map((w: string) => w.length))], [20, 1000], name);
  }
});

test("the grading core reads the engine's notes out of the harness's print", () => {
  const print = (last: string) => `strategy: 30 trades, bars=442\nengine.loop: 0.1s\n${last}\n`;
  assert.deepEqual(core("[pf.engine_warnings(p) for p in x]", [
    print(`diagnostics.warnings: ${JSON.stringify([NOT_TAKEN, OUTSIDE])}`), print("diagnostics.warnings: [{\"code\""), print("nothing noted"), "",
  ]), [[NOT_TAKEN, OUTSIDE], [], [], []]);
});

// ─── an image that doesn't take them ──────────────────────────────────────

test("an image whose report shows no named day is named: it may be too old to take them", async () => {
  records = ({ session_holidays, session_corrections, ...rest }) => rest;
  const r = await ask("backtest_pine", SHARE);
  assert.deepEqual(r.data.warnings, ["the engine's report does not show session_holidays, session_corrections of the instrument as applied " +
    "(applied_runtime.syminfo): its image may be too old to take them"]);
  // a list with no day in it sets nothing, so nothing of it can be shown
  assert.equal((await ask("backtest_pine", { ...SHARE, session_holidays: [], session_corrections: [] })).data.warnings, undefined);
});
