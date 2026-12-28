/**
 * stdio E2E for a market's trading hours: a real MCP client spawns the server and runs made hourly bars of markets that close
 * through the real engine image. The script trades on each bar on which the daily close becomes another one, so every fill
 * tells on which bar a day's value came. On TradingView a day is over with its last bar, so the fill belongs to the first bar
 * of the day behind it: that list is worked out here from the bars alone, and check_tradingview_parity grades against it, too.
 *
 *   PF_E2E_SERVER     JSON argv of the server, default ["node","dist/index.js"] (the Docker runner)
 *   PF_E2E_PATH_MAP   "<host prefix>=<server prefix>" for paths in tool args (Docker image)
 *   PF_E2E_WORKDIR    where the bars lie (default test/.tmp-e2e-hours-<time>)
 *
 * Run: node --import tsx --test test/e2e/trading-hours.e2e.ts
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { tzOffsetMs, wallToUtcMs } from "../../src/parity/index.js";
import { NO_HOURS } from "../hours-words.js";
import { TOOL, callOnce, connect, pathMapper } from "./client.js";

const map = pathMapper();
const WORKDIR = resolve(process.env.PF_E2E_WORKDIR ?? join(process.cwd(), "test", `.tmp-e2e-hours-${Date.now()}`));

const PINE = `//@version=6
strategy("Each day's close", default_qty_type=strategy.fixed, default_qty_value=1, initial_capital=100000)
daily = request.security(syminfo.tickerid, "D", close)
if not na(daily[1]) and daily != daily[1]
    if strategy.position_size == 0
        strategy.entry("L", strategy.long)
    else
        strategy.close("L")
`;

interface Market {
  syminfo: Record<string, unknown> & { timezone: string; session: string };
  /** The hour and minute of a day's first bar, on that date or on the evening before it. */
  opens: [number, number];
  /** That evening is the one of the calendar day before, or of the last day on which the market was open. */
  evening?: "yesterday" | "last";
  /** The length of a bar, 60 where it isn't given. */
  minutes?: number;
  /** The length of a day's first bar, where it is another one. */
  begins?: number;
  bars: number;
  closed?: number[];
  /** Days that end early, with their bars. */
  short?: Record<number, number>;
}

const US_SHARE: Market = {
  syminfo: { qty_step: 1, mintick: 0.01, pointvalue: 1, type: "stock", currency: "USD", timezone: "America/New_York", session: "0930-1600" },
  opens: [9, 30], bars: 7, closed: [20251127, 20251225], short: { 20251128: 4, 20251224: 4 },
};
const TAIPEI_SHARE: Market = {
  syminfo: { qty_step: 1, mintick: 0.01, pointvalue: 1, type: "stock", currency: "TWD", timezone: "Asia/Taipei", session: "0900-1330" },
  opens: [9, 0], bars: 5, closed: [20251006, 20251010, 20251024, 20251225],
};
const INDEX_FUTURE: Market = {
  syminfo: { qty_step: 1, mintick: 0.01, pointvalue: 5, type: "futures", currency: "USD", timezone: "America/Chicago", session: "1700-1600" },
  opens: [17, 0], evening: "yesterday", bars: 23,
};
/** Its night belongs to the next trading day, over a weekend and over a day off. */
const TAIPEI_FUTURE: Market = {
  syminfo: { qty_step: 1, mintick: 0.01, pointvalue: 1, type: "futures", currency: "TWD", timezone: "Asia/Taipei", session: "1500-0500,0845-1345:23456" },
  opens: [15, 0], evening: "last", bars: 19, closed: TAIPEI_SHARE.closed,
};
/** The US share with its early and its late trade. */
const EARLY_AND_LATE: Market = {
  syminfo: { ...US_SHARE.syminfo, session: "0400-2000", session_kind: "extended", regular_hours: "0930-1600" },
  opens: [4, 0], minutes: 30, bars: 32, closed: US_SHARE.closed,
};
const NAMED_DAYS = { session_holidays: US_SHARE.closed!, session_corrections: Object.keys(US_SHARE.short!).map((date) => [Number(date), "0930-1300"]) };

/** The bars of a market from 1 October to 30 December 2025, and the openings at which its days' values have to show. */
function made(name: string, { syminfo, opens: [hour, minute], evening, minutes = 60, begins = minutes, bars, closed = [], short = {} }: Market) {
  const days: number[][] = [], dates = new Map<number, string>();
  let last = Date.UTC(2025, 8, 30);
  for (let day = Date.UTC(2025, 9, 1); day <= Date.UTC(2025, 11, 30); day += 86_400_000) {
    const date = new Date(day), number = Number(date.toISOString().slice(0, 10).replaceAll("-", ""));
    if (date.getUTCDay() % 6 === 0 || closed.includes(number)) continue;
    const eve = new Date(evening === "last" ? last : day - (evening ? 86_400_000 : 0));
    const first = wallToUtcMs(eve.getUTCFullYear(), eve.getUTCMonth() + 1, eve.getUTCDate(), hour, minute, syminfo.timezone);
    last = day;
    dates.set(first, date.toISOString().slice(0, 10));
    days.push(Array.from({ length: short[number] ?? bars }, (_, i) => first + (i && begins + (i - 1) * minutes) * 60_000));
  }
  if (days.length % 2) days.pop(); // an even number of fills leaves nothing open at the end
  const price = (i: number) => (100 + 7 * Math.sin(i / 11) + i * 0.7).toFixed(2); // rises with every bar, so no two days close alike
  const opened = days.flat(), at = new Map(opened.map((ms, i) => [ms, price(i)]));
  const rows = opened.map((ms, i) => {
    const [open, close] = [price(i), price(i + 1)], [low, high] = [open, close].map(Number).sort((a, b) => a - b) as [number, number];
    return `${ms},${open},${(high + 0.2).toFixed(2)},${(low - 0.2).toFixed(2)},${close},1000`;
  });
  const path = join(WORKDIR, `${name}.csv`);
  writeFileSync(path, `timestamp,open,high,low,close,volume\n${rows.join("\n")}\n`);
  chmodSync(path, 0o644);
  // The first day has no value before it, so the first fill is on the third day's first bar.
  return {
    path, days, first: opened[0]!, last: opened.at(-1)!, fills: days.slice(2).map((d) => d[0]!), price: (ms: number) => at.get(ms)!,
    /** The date of the trading day that opens then. */
    date: (ms: number) => dates.get(ms)!,
  };
}
type Made = ReturnType<typeof made>;

let client: Client;
let share: Made;
before(async () => {
  mkdirSync(WORKDIR, { recursive: true });
  share = made("us-share", US_SHARE);
  client = await connect({ env: { PINEFORGE_MAX_INLINE_BYTES: "50000000" } });
});
after(async () => {
  await client?.close();
  rmSync(WORKDIR, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: { source: PINE, ...args } }, undefined, { timeout: 600_000 });
  return { isError: r.isError === true, text: (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n") };
}
/** One run. These scripts pay no commission, so its last warning says that the profit is before costs; `warnings` are the others, if there are any. */
async function backtest(bars: { path: string }, syminfo: object, source = PINE) {
  const r = await call("backtest_pine", { source, ohlcv_csv_path: map(bars.path), syminfo });
  assert.equal(r.isError, false, r.text.slice(0, 600));
  const answer = JSON.parse(r.text) as Record<string, any>;
  assert.match(answer.warnings.pop(), /^The profit is before commission: /);
  return { ...answer, warnings: answer.warnings.length ? answer.warnings : undefined } as Record<string, any>;
}
/** When the closed trades were filled, in order. */
const filled = (trades: Array<{ entry_time: number; exit_time: number }>) => trades.flatMap((t) => [t.entry_time, t.exit_time]).sort((a, b) => a - b);
const { timezone: _zone, session: _hours, ...UNSAID } = US_SHARE.syminfo;

/** The trades that TradingView would list for these fills. */
function listOf(fills: number[], price: Made["price"]): string[] {
  const time = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  return fills.flatMap((entry, i) => {
    const exit = fills[i + 1];
    if (i % 2 || exit === undefined) return [];
    const [bought, sold] = [price(entry), price(exit)], row = (kind: string, ms: number, at: string) =>
      [i / 2 + 1, kind, time(ms), "L", at, 1, (Number(sold) - Number(bought)).toFixed(2)].join(",");
    return [row("Exit long", exit, sold), row("Entry long", entry, bought)];
  });
}
const check = (syminfo: object, bars = share, { pine = PINE, fills = bars.fills, timeframe = "60" } = {}) => callOnce(client, {
  pine, tradingview_trades: `Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD\n${listOf(fills, bars.price).join("\n")}\n`,
  symbol: "NASDAQ:XYZ", timeframe, chart_timezone: "UTC", ohlcv_csv_path: map(bars.path),
  range_start: new Date(bars.first).toISOString(), range_end: new Date(bars.last).toISOString(), syminfo,
});
const sweep = (syminfo: object) =>
  call("backtest_pine_grid", { ohlcv_csv_path: map(share.path), syminfo, overrides: { commission_value: [0, 1] }, include_trades: true });

test("a US share by the hour: with its hours every day's value comes with the day's last bar; without them a bar later, and the result says so", async () => {
  const r = await backtest(share, US_SHARE.syminfo);
  assert.deepEqual(filled(r.trades), share.fills);
  assert.equal(r.warnings, undefined);
  assert.match(r.instrument_text, /, trading hours 0930-1600 in America\/New_York \(your syminfo\)\.$/);

  const unsaid = await backtest(share, UNSAID);
  assert.deepEqual(unsaid.warnings, [NO_HOURS]);
  assert.equal(filled(unsaid.trades).filter((ms) => share.fills.includes(ms)).length, 0, "not one value is there in time");

  const { results, warnings } = JSON.parse((await sweep(US_SHARE.syminfo)).text);
  assert.deepEqual([results.map((one: any) => filled(one.trades)), warnings], [[share.fills, share.fills], undefined]);
});

/** The same bars in a file with a column `time`, each opening written in this way; `line` changes a whole line. */
function rewritten(bars: Made, name: string, opening: (ms: number) => string, line = (text: string) => text): Made {
  const [, ...rows] = readFileSync(bars.path, "utf8").trim().split("\n"), path = join(WORKDIR, `${name}.csv`);
  writeFileSync(path, ["time,open,high,low,close,Volume", ...rows.map((row) => line(row.replace(/^\d+/, (ms) => opening(Number(ms)))))].join("\n") + "\n");
  chmodSync(path, 0o644);
  return { ...bars, path };
}
/** An opening as the clocks of the zone show it, to the minute. */
const shown = (zone: string) => (ms: number) => new Date(ms + tzOffsetMs(ms, zone)).toISOString().slice(0, 16);

test("the same share as TradingView exports it, a time with its offset in the column time: the same trades; of a file that it can't read the engine says why", async () => {
  const withOffset = (ms: number) => `${shown("America/New_York")(ms)}:00-0${-tzOffsetMs(ms, "America/New_York") / 3_600_000}:00`;
  assert.equal(withOffset(share.first), "2025-10-01T09:30:00-04:00");
  const r = await backtest(rewritten(share, "exported", withOffset), US_SHARE.syminfo);
  assert.deepEqual([filled(r.trades), r.warnings], [share.fills, undefined]);

  const semicolons = rewritten(share, "semicolons", withOffset, (row) => row.replaceAll(",", ";"));
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    const wrong = await call(name, { ohlcv_csv_path: map(semicolons.path), syminfo: US_SHARE.syminfo, ...(name === "backtest_pine_grid" ? { overrides: { commission_value: [0, 1] } } : {}) });
    assert.equal(wrong.isError, true, name);
    assert.ok(wrong.text.includes(map(semicolons.path)) && !wrong.text.includes("/in/ohlcv.csv"), `${name}: ${wrong.text.slice(0, 600)}`);
    assert.ok(!wrong.text.includes("2025-10-01T09:30"), `${name} repeats the file: ${wrong.text.slice(0, 600)}`);
  }
});

test("milliseconds, times without an offset and days alone in the column time: with the market named they are the same moments, in a run and in a check", async () => {
  const [days, nights] = [made("taipei-days", { ...TAIPEI_SHARE, minutes: 1440, bars: 1 }), made("taipei-nights", { ...TAIPEI_FUTURE, minutes: 1440, bars: 1 })];
  for (const [bars, name, opening, { syminfo }, timeframe, said] of [
    [share, "milliseconds", String, US_SHARE, "60", undefined],
    [share, "no-offset", (ms: number) => shown("America/New_York")(ms).replace("T", " "), US_SHARE, "60", /^The times in your price file have no offset, so they count by the market's own clock, America\/New_York\. If the file follows/],
    [days, "days-alone", days.date, TAIPEI_SHARE, "1D", /^The days in your price file have no time, so each counts from the opening of the market: 2025-10-01 from 09:00 in Asia\/Taipei\.$/],
    [nights, "nights-alone", nights.date, TAIPEI_FUTURE, "1D", /^The days in your price file have no time, so each counts as a trading day from the opening of the market: 2025-10-01 from 2025-09-30 15:00 in Asia\/Taipei\. If your file/],
  ] as const) {
    const file = rewritten(bars, name, opening), r = await backtest(file, syminfo);
    assert.deepEqual(filled(r.trades), bars.fills, name);
    const { data, text } = await check(syminfo, file, { timeframe });
    assert.deepEqual([data?.tier, data?.matched, data?.unmatched_tradingview, data?.unmatched_pineforge], ["excellent", bars.fills.length / 2, 0, 0], `${name}: ${text.slice(0, 900)}`);
    for (const warnings of [r.warnings ?? [], data!.warnings as string[]]) {
      if (said) assert.match(warnings.join("\n"), said, name); else assert.deepEqual(warnings, [], name);
    }
  }
});

test("days off and days with other hours go with them, and the engine's own record shows them", async () => {
  const r = await backtest(share, { ...US_SHARE.syminfo, ...NAMED_DAYS });
  assert.deepEqual(filled(r.trades), share.fills);
  assert.deepEqual(r.applied_runtime.syminfo.session_holidays, NAMED_DAYS.session_holidays);
  assert.deepEqual(r.applied_runtime.syminfo.session_corrections, NAMED_DAYS.session_corrections);
  assert.equal(r.warnings, undefined);
  // The days are used, and not only shown: called a day off, a day has no value of its own.
  const other = await backtest(share, { ...US_SHARE.syminfo, ...NAMED_DAYS, session_holidays: [20251105, ...NAMED_DAYS.session_holidays] });
  assert.notDeepEqual(filled(other.trades), share.fills);
});

test("a share by the clock of Asia/Taipei, and an index future whose day begins on the evening before", async () => {
  for (const [name, market] of [["taipei-share", TAIPEI_SHARE], ["index-future", INDEX_FUTURE]] as const) {
    const bars = made(name, market);
    const r = await backtest(bars, market.syminfo);
    assert.deepEqual(filled(r.trades), bars.fills, name);
    assert.equal(r.warnings, undefined, name);
  }
});

test("bars with early and late trade: with the kind of their hours and the regular ones a script knows the opening and the close, in a run and in a check", async () => {
  const bars = made("early-and-late", EARLY_AND_LATE);
  const pine = `//@version=6
strategy("In with the opening, out behind the close", default_qty_type=strategy.fixed, default_qty_value=1, initial_capital=100000)
if session.ismarket and not session.ismarket[1]
    strategy.entry("L", strategy.long)
if session.ispostmarket and not session.ispostmarket[1]
    strategy.close("L")
`;
  // The bars of 09:30 and 16:00 give the signals, so the fills are at 10:00 and at 16:30.
  const fills = bars.days.flatMap((day) => [day[12]!, day[25]!]);
  const r = await backtest(bars, EARLY_AND_LATE.syminfo, pine);
  assert.deepEqual([filled(r.trades), r.warnings], [fills, undefined]);
  const graded = await check(EARLY_AND_LATE.syminfo, bars, { pine, fills, timeframe: "30" });
  assert.deepEqual([graded.data?.tier, graded.data?.matched, graded.data?.warnings], ["excellent", fills.length / 2, []], graded.text.slice(0, 900));
  // Whoever names the regular hours alone gets the engine's note, which names both fields.
  assert.match((await backtest(bars, US_SHARE.syminfo, pine)).warnings.join("\n"), /^The engine's note bars_outside_named_hours: .*session_kind/);
});

test(`${TOOL}: a US share is graded with its hours, with and without named days; without its hours it misses trades, and the result says why; its last bar lasts an hour, also where the days begin with half of one`, async () => {
  for (const syminfo of [US_SHARE.syminfo, { ...US_SHARE.syminfo, ...NAMED_DAYS }]) {
    const { data, text } = await check(syminfo);
    assert.deepEqual([data?.tier, data?.matched, data?.unmatched_tradingview, data?.unmatched_pineforge], ["excellent", share.fills.length / 2, 0, 0], text.slice(0, 900));
    assert.deepEqual(data!.warnings, []);
  }
  const { data, text } = await check(UNSAID);
  assert.equal(data?.ok, true, text.slice(0, 900));
  assert.notEqual(data!.tier, "excellent");
  assert.ok((data!.warnings as string[]).includes(NO_HOURS), text.slice(0, 900));

  // Bars at 9:30, 10:00, 11:00 up to 15:00, and one trade more in TradingView's list, half an hour or an hour behind the last opening: inside the last bar, or behind the prices.
  const halves = made("half-an-hour-first", { ...US_SHARE, begins: 30 }), behind = "Entered after PineForge's last bar.";
  for (const [minutes, hint, said] of [[30, null, 0], [60, behind, 1]] as const) {
    const entry = halves.last + minutes * 60_000, last = entry + 86_400_000, price = (ms: number) => halves.price(Math.min(ms, halves.last));
    const more = await check(US_SHARE.syminfo, { ...halves, last, price }, { fills: [...halves.fills, entry, last] });
    assert.deepEqual([more.data?.matched, (more.data?.mismatches as any[])?.map((m) => [m.kind, m.hint]), (more.data?.warnings as string[])?.filter((w) => w.includes("can't match")).length],
      [halves.fills.length / 2, [["unmatched_tradingview", hint]], said], `${minutes}: ${more.text.slice(0, 1200)}`);
  }
});

/** What an answer says of the hours that it was given: its refusal, or the warnings of a run that went on. */
const said = ({ isError, text }: { isError: boolean; text: string }): string => isError ? text : (JSON.parse(text).warnings ?? []).join("\n");

test("hours of another zone than the bars': the run goes on, and each tool says so", async () => {
  const chicago = { ...US_SHARE.syminfo, timezone: "America/Chicago" };
  const [one, many, graded] = [await call("backtest_pine", { ohlcv_csv_path: map(share.path), syminfo: chicago }), await sweep(chicago), await check(chicago)];
  for (const text of [said(one), said(many), ((graded.data?.warnings ?? []) as string[]).join("\n")]) {
    assert.equal(text.match(/^The engine's note bars_outside_named_hours: /gm)?.length, 1, text);
  }
});

test("hours, a time zone or a day that the engine can't read: it stops, or it goes on without them, and the answer names the value", async () => {
  for (const [wrong, name] of [
    [{ session: "regular" }, "session"], [{ timezone: "America/New_Yorkk" }, "timezone"],
    [{ session_holidays: [20251399] }, "session_holidays"], [{ session_corrections: [[20251128, "half a day"]] }, "session_corrections"],
  ] as const) {
    const text = said(await call("backtest_pine", { ohlcv_csv_path: map(share.path), syminfo: { ...US_SHARE.syminfo, ...wrong } }));
    assert.ok(text.includes(name), `${JSON.stringify(wrong)}: ${text}`);
  }
});
