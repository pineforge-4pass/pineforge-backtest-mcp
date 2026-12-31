// Three kinds of time in a column `time` that the engine refuses, though they say which moment is meant, the last two together with the
// market that the caller has named: milliseconds, a time without an offset (by the market's clock), and a day alone (from the market's
// opening). The server reads them, for a backtest, a sweep and a check alike, and hands the engine the same moments in its own column.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import type { BacktestCall, EngineRunner, ParityCall } from "../src/engine.js";
import { core } from "./core.js";
import { NOBODY_SAID } from "./hours-words.js";

const TOOLS = ["backtest_pine", "backtest_pine_grid", "check_tradingview_parity"] as const;
const LIST = `Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD
1,Exit long,2026-01-02 00:30,close,102,1,0.25
1,Entry long,2026-01-02 00:15,open,100,1,0.25
`;
const STEPS = { qty_step: 1, mintick: 0.01 };
const NEW_YORK = { type: "stock", timezone: "America/New_York", session: "0930-1600" };
const TAIPEI = { type: "stock", timezone: "Asia/Taipei", session: "0900-1330" };
const COIN = { type: "crypto" };

let dir: string, client: Client;
const got: string[] = []; // the price file of each run, read while the run lasts
const runner = {
  mode: "docker",
  transpile: async () => "// cpp",
  async backtest(call: BacktestCall) {
    got.push(readFileSync(call.csvPath, "utf8"));
    const { mintick: _step, timezone: _zone, session: _hours, ...syminfo } = JSON.parse(readFileSync(call.syminfoPath!, "utf8"));
    return { engine: "pineforge", applied_inputs: {}, applied_overrides: {}, applied_runtime: { syminfo }, elapsed_seconds: 0.1, summary: { net_pnl: 1 }, trades: [{ n: 1, qty: 1 }] };
  },
  async parity(call: ParityCall) {
    got.push(readFileSync(call.barsPath, "utf8"));
    return { ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 1, unmatched_tradingview: 0, unmatched_pineforge: 0, mismatches: [], warnings: [] };
  },
} as unknown as EngineRunner;

before(async () => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-times-"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(runner, { imageTools: false }).connect(b);
  client = new Client({ name: "price-times-test", version: "0.0.0" });
  await client.connect(a);
});
after(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { got.length = 0; });

let n = 0;
async function ask(name: string, text: string, market: object) {
  const path = join(dir, `prices-${++n}.csv`);
  writeFileSync(path, text);
  const own = name === "check_tradingview_parity"
    ? { pine: "x", tradingview_trades: LIST, symbol: "NASDAQ:XYZ", timeframe: "15", range_start: "2020-01-01", chart_timezone: "UTC" }
    : { source: "x", ...(name === "backtest_pine_grid" ? { overrides: { commission_value: [0.1] } } : {}) };
  const r = await client.callTool({ name, arguments: { ...own, ohlcv_csv_path: path, syminfo: { ...STEPS, ...market } } });
  const said = (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
  const data = (r.structuredContent ?? (r.isError ? {} : JSON.parse(said))) as Record<string, any>;
  return { path, isError: r.isError === true, text: (data.message as string | undefined) ?? said, warnings: (data.warnings ?? []) as string[] };
}
const chart = (...times: Array<string | number>) => ["time,open,high,low,close,Volume", ...times.map((time) => `${time},1,2,0.5,1.5,10`)].join("\n") + "\n";
/** The moments that each of the three tools hands to the engine; they have to be the same. */
async function moments(market: object, ...times: Array<string | number>): Promise<{ at: string[]; warnings: string[] }> {
  const all = [];
  for (const name of TOOLS) {
    got.length = 0;
    const r = await ask(name, chart(...times), market);
    assert.equal(r.isError, false, `${name} ${times[0]}: ${r.text}`);
    const [head, ...rows] = got[0]!.trim().split("\n");
    assert.equal(head, "timestamp,open,high,low,close,volume", name);
    assert.ok(rows.every((row) => row.endsWith(",1,2,0.5,1.5,10")), got[0]);
    all.push({ at: rows.map((row) => new Date(Number(row.split(",")[0])).toISOString().slice(0, 16)), warnings: r.warnings });
  }
  assert.deepEqual([all[1], all[2]], [all[0], all[0]]);
  return all[0]!;
}
const at = async (market: object, ...times: Array<string | number>) => (await moments(market, ...times)).at;
/** What each of the tools says to a file that it can't read, without its own name for the row; nothing runs. */
async function refused(market: object, ...times: string[]): Promise<string> {
  const all: string[] = [];
  got.length = 0;
  for (const name of TOOLS) {
    const r = await ask(name, chart(...times), market);
    assert.equal(r.isError, true, `${name} ran on ${times.join(", ")}`);
    const row = name === "check_tradingview_parity" ? /^Bars row (\d+): / : new RegExp(`^${r.path.replaceAll(/[/.]/g, "\\$&")}, line (\\d+): `);
    assert.match(r.text, row, name);
    all.push(r.text.replace(row, "$1: "));
  }
  assert.deepEqual([all[1], all[2], got.length], [all[0], all[0], 0]);
  return all[0]!;
}

test("milliseconds in a column named time are milliseconds", async () => {
  assert.deepEqual(await moments(COIN, 1764566100000, 1764567000000), { at: ["2025-12-01T05:15", "2025-12-01T05:30"], warnings: [] });
});

test("a moment in the engine's own spelling goes to it as it came, in any other one it is written anew", async () => {
  for (const cell of ["1764566100", "2025-12-01T05:15:00Z", "2025-12-01T13:15:00+08:00"]) {
    for (const name of ["backtest_pine", "backtest_pine_grid"]) {
      assert.equal((await ask(name, chart(cell), COIN)).isError, false, cell);
      assert.equal(got.pop(), chart(cell));
    }
  }
  for (const cell of ["2025-12-01 05:15Z", "2025-12-01T05:15Z", "2025-12-01T05:15:00z", "2025-12-01T05:15:00.000Z", "2025-12-01T13:15:00+0800", "2025-12-01 13:15:00+08", "2025/12/01T13:15:00+08:00", "1764566100.0"]) {
    assert.deepEqual(await moments(COIN, cell), { at: ["2025-12-01T05:15"], warnings: [] }, cell);
  }
  // A fraction of a second counts, to the millisecond in which the engine counts.
  for (const [cell, ms] of [["2025-12-01T05:15:00.5Z", 500], ["2025-12-01 05:15:00.062500Z", 62], ["2025-12-01T13:15:59.999+08:00", 59_999]] as const) {
    assert.equal((await ask("backtest_pine", chart(cell), COIN)).isError, false, cell);
    assert.equal(got.pop()!.split("\n")[1]!.split(",")[0], String(1764566100000 + ms), cell);
  }
});

test("AM and PM are read, with the year in front and behind", async () => {
  assert.deepEqual(await at(NEW_YORK, "01/02/2025 09:30 AM", "01/02/2025 12:30 PM", "01/02/2025 3:30:00 pm", "01/13/2025 09:30AM"),
    ["2025-01-02T14:30", "2025-01-02T17:30", "2025-01-02T20:30", "2025-01-13T14:30"]);
  assert.deepEqual(await at({ ...NEW_YORK, session: "24x7" }, "2025-01-02 12:00 AM", "2025-01-02 11:59 p.m.", "2025-01-03 09:30 AM -05:00"), ["2025-01-02T05:00", "2025-01-03T04:59", "2025-01-03T14:30"]);
});

test("a time without an offset counts by the clock of the market that the caller names, and the result says so", async () => {
  const told = (zone: string) => [`The times in your price file have no offset, so they count by the market's own clock, ${zone}. If the file follows another clock, write each time with its offset.`];
  assert.deepEqual(await moments(NEW_YORK, "2025-10-31 09:30", "2025-11-03 09:30"), { at: ["2025-10-31T13:30", "2025-11-03T14:30"], warnings: told("America/New_York") });
  assert.deepEqual(await moments(TAIPEI, "2025-12-01T13:15:00", "2025-12-01T13:30:00.000", "2025/12/01 13:45", "2025-12-01T06:00:00Z", "2025-12-02"),
    { at: ["2025-12-01T05:15", "2025-12-01T05:30", "2025-12-01T05:45", "2025-12-01T06:00", "2025-12-01T16:00"], warnings: told("Asia/Taipei") });
  // A coin's market is open round the clock in UTC, which is what the engine takes for one.
  for (const coin of [COIN, { type: "index", session: "24x7" }]) assert.deepEqual(await moments(coin, "2025-12-01 05:15"), { at: ["2025-12-01T05:15"], warnings: told("UTC") });
  assert.deepEqual(await at({ ...COIN, timezone: "UTC+8" }, "2025-12-01 13:15"), ["2025-12-01T05:15"]);
});

test("summer time: an hour that the clocks show twice comes twice, one that they skip is refused", async () => {
  const night = { ...NEW_YORK, session: "24x7" };
  assert.deepEqual(await at(night, "2025-11-02 00:30", "2025-11-02 01:00", "2025-11-02 01:30", "2025-11-02 01:00", "2025-11-02 01:30", "2025-11-02 02:00"),
    ["2025-11-02T04:30", "2025-11-02T05:00", "2025-11-02T05:30", "2025-11-02T06:00", "2025-11-02T06:30", "2025-11-02T07:00"]);
  assert.match(await refused(night, "2025-03-09 01:30", "2025-03-09 02:30"),
    /^3: the clocks of America\/New_York never show 2025-03-09 02:30: they are put forward in that night\. So this file follows another clock than the market's\. Write each time with its offset, such as 2025-03-09T02:30:00Z if it is UTC\.$/);
});

test("dates with the year behind: the whole file says whether the day or the month comes first", async () => {
  assert.deepEqual(await at(NEW_YORK, "11/28/2025 09:30", "12/01/2025 9:30"), ["2025-11-28T14:30", "2025-12-01T14:30"]);
  assert.deepEqual(await at(NEW_YORK, "01/12/2025 09:30", "15/12/2025 09:30"), ["2025-12-01T14:30", "2025-12-15T14:30"]);
  assert.deepEqual(await at(NEW_YORK, "01.12.2025 09:30", "02.12.2025 09:30"), ["2025-12-01T14:30", "2025-12-02T14:30"]);
  assert.match(await refused(NEW_YORK, "01/12/2025 09:30", "02/12/2025 09:30"), /^2: 01\/12\/2025 can be the 1st of December or the 12th of January, and no date in the file says which\. Write the year first: 2025-12-01 or 2025-01-12\.$/);
});

const ES = { type: "futures", timezone: "America/Chicago", session: "1700-1600" };
const CORN = { type: "futures", timezone: "America/Chicago", session: "1900-0745,0830-1320:23456" };
const TAIEX = { type: "futures", timezone: "Asia/Taipei", session: "1500-0500,0845-1345:23456" };

test("a day alone counts from the opening of the market that the caller names, and the result says so", async () => {
  const told = (first: string) => [`The days in your price file have no time, so each counts from the opening of the market: ${first}.`];
  assert.deepEqual(await moments(NEW_YORK, "2025-10-31", "2025-11-03"), { at: ["2025-10-31T13:30", "2025-11-03T14:30"], warnings: told("2025-10-31 from 09:30 in America/New_York") });
  assert.deepEqual(await moments(TAIPEI, "20251007", "20251008"), { at: ["2025-10-07T01:00", "2025-10-08T01:00"], warnings: told("2025-10-07 from 09:00 in Asia/Taipei") });
  assert.deepEqual(await at(NEW_YORK, "10/31/2025", "11/03/2025"), ["2025-10-31T13:30", "2025-11-03T14:30"]);
  assert.deepEqual(await at({ type: "index", timezone: "Asia/Tokyo", session: "0900-1130,1230-1530:23456" }, "2025-10-07"), ["2025-10-07T00:00"]);
  assert.deepEqual(await at({ ...NEW_YORK, session: "0930-1600:23|1000-1600:456" }, "2025-10-31", "2025-11-03"), ["2025-10-31T14:00", "2025-11-03T14:30"]);
  assert.deepEqual(await at({ ...NEW_YORK, session_corrections: [[20251103, "1000-1300"]] }, "2025-10-31", "2025-11-03"), ["2025-10-31T13:30", "2025-11-03T15:00"]);
  assert.deepEqual(await at({ ...NEW_YORK, session: "0400-2000", session_kind: "extended", regular_hours: "0930-1600" }, "2025-10-31"), ["2025-10-31T13:30"], "a day of a chart has no early trade");
  assert.deepEqual(await at({ type: "forex", timezone: "America/New_York" }, "2025-10-31"), ["2025-10-31T04:00"], "no hours named: open round the clock there");
  for (const session of ["9:30-16:00", "09:30 - 16:00:23456", "0930-1600:23456"]) assert.deepEqual(await at({ ...NEW_YORK, session }, "2025-10-31"), ["2025-10-31T13:30"], session);
  assert.equal(await refused({ ...NEW_YORK, session: "half past nine to four" }, "2025-10-31"),
    '2: a day without a time counts from the opening of the market, and the hours "half past nine to four" can\'t be read. Write them as 0930-1600.');
  assert.deepEqual(await at({ type: "index", timezone: "Africa/Cairo", session: "24x7" }, "2024-04-26"), ["2024-04-25T22:00"], "a midnight that the clocks skip: the day's first moment");
});

/**
 * The hours of our own market files (pineforge.dev/markets) that say more than their parts: behind a part the time of its auction (A) and the same part with its
 * early and late hours (E), parts joined by U or S, other hours from a date on (#). Beside each the same hours written plainly, and when Monday, 5 January 2026 opens
 * and Thursday, 8 January behind a day that the file leaves out.
 */
const SPELT = [
  ["Asia/Hong_Kong", "0930-1200A0900E0920-1211U1300-1600E1300-1611", "0930-1200,1300-1600", "2026-01-05T01:30", "2026-01-08T01:30"],
  ["Asia/Shanghai", "0930-1130E0925-1131S1300-1500E1300-1501", "0930-1130,1300-1500", "2026-01-05T01:30", "2026-01-08T01:30"],
  ["Asia/Tokyo", "0900-1130E0900-1137U1230-1531", "0900-1130,1230-1531", "2026-01-05T00:00", "2026-01-08T00:00"],
  ["Asia/Taipei", "1500-0500,0845-1345E0845-1346:23456", "1500-0500,0845-1345:23456", "2026-01-02T07:00", "2026-01-06T07:00"],
  ["Asia/Taipei", "1725-0500,0845-1345E0845-1346:23456", "1725-0500,0845-1345:23456", "2026-01-02T09:25", "2026-01-06T09:25"],
  ["Asia/Kolkata", "0915-1530#20260803/0915-1515#20261207/0915-1530", "0915-1530", "2026-01-05T03:45", "2026-01-08T03:45"],
] as const;

test("the hours of our own market files open a day as the same hours do without their auction and their early and late windows", async () => {
  const days = ["2026-01-02", "2026-01-05", "2026-01-06", "2026-01-08"];
  for (const [timezone, spelt, plain, monday, behind] of SPELT) {
    const market = { type: "stock", timezone }, read = await moments({ ...market, session: spelt }, ...days);
    assert.deepEqual([read.at[1], read.at[3]], [monday, behind], spelt);
    assert.deepEqual(read, await moments({ ...market, session: plain }, ...days), spelt);
    assert.deepEqual(await at({ ...market, session: "0400-2000", session_kind: "extended", regular_hours: spelt }, ...days), read.at, `${spelt} beside early and late trade`);
  }
});

test("rows that stand at the close of such hours are days as well: at the end of the last part, and not of its late window", async () => {
  for (const [timezone, spelt, , close, opens] of [[...SPELT[0].slice(0, 3), "16:00", "01:30"], [...SPELT[1].slice(0, 3), "15:00", "01:30"]] as string[][]) {
    const { at: opened, warnings } = await moments({ type: "stock", timezone, session: spelt }, `2026-01-02 ${close}`, `2026-01-05 ${close}`, `2026-01-06 ${close}`);
    assert.deepEqual(opened, ["2026-01-02", "2026-01-05", "2026-01-06"].map((day) => `${day}T${opens}`), spelt);
    assert.match(warnings[0]!, /^Every bar in your price file stands at the close of the market, which only marks its day, so each counts from the opening of the market: 2026-01-02 from 09:30 in Asia\//);
  }
});

test("a coin's day, and that of a market which nobody has named, begins at midnight UTC", async () => {
  assert.deepEqual(await moments(COIN, "2025-10-07", "2025-10-08"), { at: ["2025-10-07T00:00", "2025-10-08T00:00"], warnings: [] });
  assert.deepEqual(await moments({}, "2025-10-07"), { at: ["2025-10-07T00:00"], warnings: [NOBODY_SAID] });
});

test("a market with a night: a day alone is the trading day, which opens on the evening before, and the result says so", async () => {
  const told = (first: string, moment: string) => [`The days in your price file have no time, so each counts as a trading day from the opening of the market: ${first}. ` +
    `If your file dates a day by the evening on which it opens, write the moment at which each bar opens, such as ${moment}.`];
  assert.deepEqual(await moments(ES, "2025-10-31", "2025-11-03", "2025-11-04"),
    { at: ["2025-10-30T22:00", "2025-11-02T23:00", "2025-11-03T23:00"], warnings: told("2025-10-31 from 2025-10-30 17:00 in America/Chicago", "2025-10-30T17:00:00-05:00") });
  // In the west the week begins on Sunday evening, in the east with the night of Friday.
  assert.deepEqual(await at(CORN, "2025-10-31", "2025-11-03"), ["2025-10-31T00:00", "2025-11-03T01:00"]);
  assert.deepEqual(await moments(TAIEX, "2025-11-10", "2025-11-11"),
    { at: ["2025-11-07T07:00", "2025-11-10T07:00"], warnings: told("2025-11-10 from 2025-11-07 15:00 in Asia/Taipei", "2025-11-07T15:00:00+08:00") });
  assert.deepEqual(await at({ ...TAIEX, timezone: "Asia/Tokyo", session: "1700-0600,0845-1545" }, "2025-11-10"), ["2025-11-07T08:00"]);
  assert.deepEqual(await at({ ...TAIEX, timezone: "Asia/Shanghai", session: "2100-2300,0900-1500" }, "2025-11-10"), ["2025-11-07T13:00"], "a night that ends before midnight");
  assert.deepEqual(await at({ type: "forex", timezone: "America/New_York", session: "1700-1700" }, "2025-11-03"), ["2025-11-02T22:00"]);
  // TradingView's own long form says by itself how many days before.
  assert.deepEqual(await at({ ...TAIEX, session: "1500F-0500,0845-1345:3456|1500F3-0500F2,0845-1345:2" }, "2025-11-10", "2025-11-11"), ["2025-11-07T07:00", "2025-11-10T07:00"]);
});

test("behind a day off: in the west the evening of the calendar day before trades, in the east that of the last day in the file", async () => {
  assert.deepEqual(await at(CORN, "2026-01-16", "2026-01-20"), ["2026-01-16T01:00", "2026-01-20T01:00"]);
  // Monday, 6 October and Friday, 10 October 2025 were days off of this market.
  assert.deepEqual(await at(TAIEX, "2025-10-03", "2025-10-07", "2025-10-08", "2025-10-09", "2025-10-13"),
    ["2025-10-02T07:00", "2025-10-03T07:00", "2025-10-07T07:00", "2025-10-08T07:00", "2025-10-09T07:00"]);
  assert.deepEqual(await at({ ...TAIEX, timezone: "Asia/Tokyo", session: "1700-0600,0845-1545" }, "2025-12-30", "2026-01-05"), ["2025-12-29T08:00", "2025-12-30T08:00"], "the New Year in Osaka");
  // No day stands before the first one, and none near enough behind the long New Year or in a file of weeks: then it is the weekday before.
  assert.deepEqual(await at(TAIEX, "2025-10-07"), ["2025-10-06T07:00"]);
  assert.deepEqual(await at(TAIEX, "2026-02-11", "2026-02-23"), ["2026-02-10T07:00", "2026-02-20T07:00"]);
  // Named or not: TradingView's bar of Monday, 3 February 2025 opens on Friday, 31 January, a day off.
  const NEW_YEAR = [20250123, 20250124, 20250127, 20250128, 20250129, 20250130, 20250131];
  for (const named of [{}, { session_holidays: NEW_YEAR }]) assert.deepEqual(await at({ ...TAIEX, ...named }, "2025-01-22", "2025-02-03"), ["2025-01-21T07:00", "2025-01-31T07:00"]);
  assert.deepEqual(await at(TAIEX, "2025-11-03", "2025-11-10", "2025-11-17"), ["2025-10-31T07:00", "2025-11-07T07:00", "2025-11-14T07:00"]);
  // Hours that the caller names for one day: without a night, and in TradingView's long form with one two evenings before.
  assert.deepEqual(await at({ ...CORN, session_corrections: [[20251226, "0830-1320"]] }, "2025-12-26"), ["2025-12-26T14:30"]);
  assert.deepEqual(await at({ ...ES, session_corrections: [[20260120, "1700F2-1200F1,1700-1600"]] }, "2026-01-16", "2026-01-20"), ["2026-01-15T23:00", "2026-01-18T23:00"]);
  const { warnings } = await moments({ ...TAIEX, session_corrections: [[20251007, "0845-1345"]] }, "2025-10-07", "2025-10-08");
  assert.match(warnings[0]!, /: 2025-10-08 from 2025-10-07 15:00 in Asia\/Taipei\. If your file dates a day by the evening/, "the example is a day with its night");
});

test("Sundays in a file of days: beside Fridays the days are cut at midnight, without them each is dated by the evening on which it opens", async () => {
  // A program that cuts days at midnight UTC gives the few hours of Sunday evening a row of their own.
  assert.deepEqual(await moments(ES, "2025-10-30", "2025-10-31", "2025-11-02", "2025-11-03"), {
    at: ["2025-10-30T00:00", "2025-10-31T00:00", "2025-11-02T00:00", "2025-11-03T00:00"],
    warnings: ["The days in your price file have no time. There are Sundays and Fridays among them, so they are cut at midnight, and each counts from midnight UTC."],
  });
  assert.deepEqual(await moments(ES, "2025-10-29", "2025-10-30", "2025-11-02", "2025-11-03"), {
    at: ["2025-10-29T22:00", "2025-10-30T22:00", "2025-11-02T23:00", "2025-11-03T23:00"],
    warnings: ["The days in your price file have no time. There are Sundays and no Fridays among them, so each stands for the trading day behind its date: " +
      "2025-10-29 from 2025-10-29 17:00 in America/Chicago."],
  });
  // Shares in Sydney have no night, but in summer they open at 23:00 UTC of the day before, so the signs are the same.
  const SYDNEY = { type: "stock", timezone: "Australia/Sydney", session: "1000-1600" };
  assert.deepEqual(await at(SYDNEY, "2025-10-31", "2025-11-02", "2025-11-03"), ["2025-10-31T00:00", "2025-11-02T00:00", "2025-11-03T00:00"]);
  assert.deepEqual(await at(SYDNEY, "2025-10-30", "2025-11-02", "2025-11-03"), ["2025-10-30T23:00", "2025-11-02T23:00", "2025-11-03T23:00"]);
  // Anywhere else a Sunday says nothing of the other days: a row too many, or the first of a month.
  assert.deepEqual(await at(NEW_YORK, "2025-10-31", "2025-11-02", "2025-11-03"), ["2025-10-31T13:30", "2025-11-02T14:30", "2025-11-03T14:30"]);
  assert.deepEqual(await at(NEW_YORK, "2025-06-01", "2025-07-01", "2025-08-01"), ["2025-06-01T13:30", "2025-07-01T13:30", "2025-08-01T13:30"]);
  // A Sunday that is a trading day, by the hours that the caller names or by the file alone.
  assert.deepEqual(await at({ ...ES, session: "1700-1600:1234567" }, "2025-11-02"), ["2025-11-01T22:00"]);
  assert.deepEqual(await at({ type: "stock", timezone: "Asia/Jerusalem", session: "0959-1725" }, "2025-10-30", "2025-11-02"), ["2025-10-30T07:59", "2025-11-02T07:59"]);
  // The first days of months fall on Sundays and Fridays by chance.
  assert.deepEqual(await at(ES, "2024-12-01", "2025-06-01", "2025-08-01", "2026-02-01", "2026-03-01"), ["2024-12-01T00:00", "2025-06-01T00:00", "2025-08-01T00:00", "2026-02-01T00:00", "2026-03-01T00:00"]);
  // Too few rows to show it, or both signs mixed.
  const DOUBT = /^2: the file has Sundays, on which this market \(1700-1600\) has no trading day, and doesn't show whether it dates a day by the evening on which it opens or cuts it at midnight\. Write the moment at which each bar opens, such as 2025-1\d-\d\dT17:00:00-0[56]:00\.$/;
  assert.match(await refused(ES, "2025-11-02", "2025-11-03"), DOUBT);
  assert.match(await refused(ES, "2025-10-16", "2025-10-17", "2025-10-19", "2025-10-23", "2025-10-26", "2025-10-30", "2025-11-02"), DOUBT);
});

test("without a market a time without an offset is refused, and the message says how it can be read", async () => {
  for (const cell of ["2025-12-01T13:15:00", "2025-12-01 13:15", "12/31/2025 13:15"]) {
    assert.ok((await refused({}, cell)).startsWith(`2: the time "${cell}" has no offset, so it doesn't say which moment is meant. Name the market's time zone in \`syminfo\`, ` +
      "such as `\"timezone\": \"America/New_York\"`, for a coin `\"timezone\": \"UTC\"`, and the times of the file count by its clock. Or write each with its offset: "));
  }
  assert.match(await refused({ timezone: "America/New_Yorkk" }, "2025-12-01 13:15"), /^2: `syminfo\.timezone` "America\/New_Yorkk" is no time zone that is known, so its clock can't be read\. Give its IANA name, such as America\/New_York\.$/);
});

test("a form that nobody here knows is refused by every tool in the same words, in the first row as in a later one", async () => {
  const UNREADABLE = /: the time ".+" can't be read\. Write it as year, month, day, time and offset, such as 2025-12-01T13:15:00\+08:00, or in seconds since 1970\.$/;
  // The last one is a day as Excel counts it.
  for (const cell of ["yesterday", "2025-02-30", "2025-12-01 25:00", "2025-12-01 13:30 PM", "2025-12-01 0:30 AM", "2025-12-01T13:15:00+14:30", "2025-12-01T13:15:00-12:01", "2025-12-01T13:15:00+08:75",
    "13/13/2025", "17645661000000000", "45992.5"]) {
    assert.match(await refused(NEW_YORK, cell), UNREADABLE, cell);
  }
  // Of a date with its year behind too: here the file doesn't say what comes first.
  for (const cell of ["soon", "12/02/2025 09:30"]) assert.match(await refused(NEW_YORK, "2025-12-01 09:30", cell), UNREADABLE);
});

test("a row with more cells than names, or with fewer, is refused: a comma within a number would move every cell behind it", async () => {
  const rows = (...lines: string[]) => ["time,open,high,low,close,Volume", ...lines].join("\n") + "\n";
  for (const [text, why] of [
    [rows("2025-12-01 13:15,1,2,0.5,1.5,1,541,000"), "2: it has 8 cells, and the first line names 6 columns. There is a comma too many, as in 1,234.50, or a column has no name."],
    [rows("2025-12-01 13:15,1,2,0.5,1.5,10", "2025-12-01 13:30,1,2,0.5,1.5"), "3: it has 5 cells, and the first line names 6 columns. The file ends in the middle of a row, or a comma is missing."],
  ] as const) {
    for (const name of TOOLS) {
      const r = await ask(name, text, TAIPEI);
      assert.deepEqual([r.isError, r.text], [true, name === "check_tradingview_parity" ? `Bars row ${why}` : `${r.path}, line ${why}`]);
    }
  }
  assert.equal(got.length, 0);
  // A file in the core's own form goes to it as it came, and the core counts, too.
  const own = (row: string) => { const path = join(dir, `own-${++n}.csv`); writeFileSync(path, `timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n${row}\n`); return path; };
  const [whole, quoted, more, fewer] = core("[said(pf.read_bars, path, None, None, '15') for path in x]",
    ["1764567000000,1,2,0.5,1.5,10", '"1764567000000","1","2","0.5","1.5","10"', "1764567000000,1,2,0.5,1.5,1,541,000", "1764567000000,1,2,0.5,1.5"].map(own));
  assert.deepEqual([whole.count, quoted.count], [2, 2]);
  assert.equal(more, "no_bars: Bars row 3: it has 8 cells, and the first line names 6 columns. There is a comma too many, as in 1,234.50, or a column has no name.");
  assert.equal(fewer, "no_bars: Bars row 3: it has 5 cells, and the first line names 6 columns. The file ends in the middle of a row, or a comma is missing.");
});

test("nothing but the times and the marks in a number changes: other columns go, and a line stays in its place", async () => {
  const text = '\uFEFF"time",symbol,"close","open","high","low","Volume"\n"2025-12-01 13:15:00","A, B","1.5","1","2","0.5","10"\n\n"2025-12-01 13:30:00","A, B","1,500","1","2","0.5",""\n';
  const r = await ask("backtest_pine", text, TAIPEI);
  assert.equal(r.isError, false, r.text);
  assert.equal(got[0], "timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n\n1764567000000,1,2,0.5,1500,\n");
  assert.equal(readFileSync(r.path, "utf8"), text, "the user's file is never written");
  // A blank beside a quotation mark belongs to neither side.
  assert.equal((await ask("backtest_pine", text.replaceAll('",', '" ,').replaceAll(',"', ', "'), TAIPEI)).isError, false);
  assert.equal(got[1], got[0]);
  // The check's grading core gets plain numbers; one that isn't is refused with its row, a volume as well.
  assert.equal((await ask("check_tradingview_parity", text, TAIPEI)).isError, false);
  assert.equal(got[2], got[0]!.replace("\n\n", "\n"));
  assert.match((await ask("check_tradingview_parity", chart("2025-12-01 13:15").replace(",1.5,", ",dear,"), TAIPEI)).text, /^Bars row 2 has a missing or non-numeric price\./);
  assert.match((await ask("check_tradingview_parity", chart("2025-12-01 13:15").replace(",10\n", ",many\n"), TAIPEI)).text, /^Bars row 2 has a volume that is no number\./);
});

test("the first line in other capitals, and `Date` or `Datetime` in place of `time`, as Yahoo has it, are read by every tool", async () => {
  const file = (head: string, ...cells: string[]) => [head, ...cells.map((cell) => `${cell},1,2,0.5,1.5,10`)].join("\n") + "\n";
  const YAHOO = "Date,Open,High,Low,Close,Volume", moment = "2025-12-01T09:30:00-05:00", own = "timestamp,open,high,low,close,volume\n1764599400000,1,2,0.5,1.5,10\n";
  for (const name of TOOLS) {
    for (const text of [file(YAHOO, "2025-12-01"), file(YAHOO.replace("Date", "Datetime"), moment), file(YAHOO.replace("Date", "Time"), moment), file(YAHOO.replace("Date", "Timestamp"), "1764599400000"),
      `Date,Open,High,Low,Close,Adj Close,Volume\n2025-12-01,1,2,0.5,1.5,1.4,10\n`]) {
      got.length = 0;
      const r = await ask(name, text, NEW_YORK);
      assert.equal(r.isError, false, `${name} ${text.split("\n")[0]}: ${r.text}`);
      assert.equal(got[0], own, `${name} ${text.split("\n")[0]}`);
    }
    // `time` goes before a `date` beside it, and what no column says is asked for as ever.
    got.length = 0;
    assert.equal((await ask(name, "date,time,open,high,low,close,volume\nMonday,1764599400,1,2,0.5,1.5,10\n", NEW_YORK)).isError, false);
    assert.match(got[0]!, /1764599400(000)?,1,2,0\.5,1\.5,10/);
  }
});

test("digits without a mark between them: a date with its time, seconds or milliseconds; a time of day or Excel's count of days is refused, never read as 1970", async () => {
  const file = (head: string, ...cells: string[]) => [`${head},Open,High,Low,Close,Volume`, ...cells.map((cell) => `${cell},1,2,0.5,1.5,10`)].join("\n") + "\n";
  const own = "timestamp,open,high,low,close,volume\n1764599400000,1,2,0.5,1.5,10\n";
  for (const name of TOOLS) {
    for (const [head, cell] of [["Datetime", "202512010930"], ["Datetime", "20251201093000"], ["time", "202512010930"], ["Timestamp", "1764599400"], ["Timestamp", "1764599400000"], ["Date", "1764599400"],
      ["Date,Time", "20251201,0930"], ["Date,Time", "2025-12-01,093000"], ["Date,Time", "01.12.2025,9:30 AM"]] as const) {
      got.length = 0;
      const r = await ask(name, file(head, cell), NEW_YORK);
      assert.deepEqual([r.isError, got[0]], [false, own], `${name} ${head} ${cell}: ${r.text.slice(0, 300)}`);
    }
    for (const [head, cell, read] of [["Date,Time", "20251201,930", "930"], ["Date", "45992", "45992"], ["Datetime", "0", "0"], ["Timestamp", "45992", "45992"]] as const) {
      got.length = 0;
      const r = await ask(name, file(head, cell), NEW_YORK);
      assert.deepEqual([r.isError, got.length], [true, 0], `${name} ${head} ${cell}`);
      assert.match(r.text, new RegExp(`: the time "${read}" can't be read\\. Write it as year, month, day, time and offset`), `${name} ${head} ${cell}`);
    }
  }
  // TradingView's own column has the seconds of 1970, too.
  assert.equal((await ask("backtest_pine", chart(86_400, 172_800), COIN)).isError, false);
  assert.equal(got.at(-1), chart(86_400, 172_800));
  assert.equal((await ask("check_tradingview_parity", chart(86_400, 172_800), COIN)).isError, false);
  assert.match(got.at(-1)!, /^timestamp,.*\n86400000,.*\n172800000,/);
});

test("ten digits that are a year, a month, a day and an hour are that hour: as seconds they would lie ahead, and no market has prices of a day to come", async (t) => {
  for (const name of TOOLS) for (const head of ["Datetime", "time", "Timestamp"]) {
    got.length = 0;
    const r = await ask(name, `${head},Open,High,Low,Close,Volume\n2025120109,1,2,0.5,1.5,10\n2025120110,1,2,0.5,1.5,10\n`, NEW_YORK);
    assert.deepEqual([r.isError, got[0]], [false, "timestamp,open,high,low,close,volume\n1764597600000,1,2,0.5,1.5,10\n1764601200000,1,2,0.5,1.5,10\n"], `${name} ${head}: ${r.text.slice(0, 300)}`);
  }
  assert.match(await refused({}, "2025120109"), /^2: the time "2025120109" has no offset, so it doesn't say which moment is meant\. .* 2025-12-01T09:00:00Z if it is UTC, /);
  // In 2030 TradingView's own seconds begin to have that form. By then they lie behind, so they stay seconds.
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2031, 0, 1) });
  got.length = 0;
  assert.equal((await ask("backtest_pine", chart(1_900_011_600, 1_900_015_200), COIN)).isError, false);
  assert.equal((await ask("check_tradingview_parity", chart(1_900_011_600, 1_900_015_200), COIN)).isError, false);
  assert.deepEqual(got, [chart(1_900_011_600, 1_900_015_200), "timestamp,open,high,low,close,volume\n1900011600000,1,2,0.5,1.5,10\n1900015200000,1,2,0.5,1.5,10\n"]);
});

test("ten digits in that form with a day or an hour that no calendar has are refused, in the first row and in a later one", async () => {
  for (const cell of ["2025023109", "2025120124"]) {
    assert.match(await refused(NEW_YORK, cell), new RegExp(`^2: the time "${cell}" can't be read\\.`));
    assert.match(await refused(NEW_YORK, "2025020309", cell), new RegExp(`^3: the time "${cell}" can't be read\\.`));
  }
});
