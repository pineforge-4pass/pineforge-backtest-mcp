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
import { FIRST_MS, LAST_MS, MADE_PINE, listOfTrades, madeBars, type ReportTrade } from "../fixtures/made.js";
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
  const whole = await callParity(client, { ...args(listOfTrades(trades.filter((_, i) => i !== 1))), ...WHOLE }); // it begins with trade 1, so nothing says that it was cut
  assert.deepEqual([scope(whole).counts.slice(1), scope(whole).warned], [[trades.length - 1, 1], []], whole.formatted);
});

test("a long list whose last trade is another one than ours isn't excellent, with the range's end and without it", async () => {
  const inputs = { "Fast Length": 2, "Slow Length": 3 }; // they cross often: of a hundred trades and more a single one is less than a percent
  const run = await client.callTool({ name: "backtest_pine", arguments: { source: MADE_PINE, ohlcv_csv_path: map(join(dir, "made-4h.csv")), inputs, syminfo: { ...LOT, type: "crypto", mintick: 0.01 } } }, undefined, { timeout: 600_000 });
  const many = (JSON.parse((run.content as Array<{ text?: string }>)[0]!.text!) as { trades: ReportTrade[] }).trades, last = many.at(-1)!;
  assert.ok(many.length > 100, `${many.length} trades are too few for this case`);
  const other = [...many.slice(0, -1), { ...last, entry_time: last.entry_time - 4 * 3_600_000, entry_price: last.entry_price * 1.02 }];
  for (const more of [{}, WHOLE]) {
    const out = await callParity(client, { ...args(listOfTrades(other)), inputs, ...more });
    report(`the last of ${many.length} trades a bar earlier${"range_end" in more ? ", the whole range" : ""}`, out);
    assert.deepEqual([out.data?.matched, out.data?.unmatched_tradingview], [many.length - 1, 1], out.formatted);
    assert.notEqual(out.data?.tier, "excellent", out.formatted);
  }
  const whole = await callParity(client, { ...args(listOfTrades(many)), inputs });
  assert.deepEqual([whole.data?.tier, whole.data?.matched], ["excellent", many.length], whole.formatted);
});

const time = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const WHOLE = { range_end: new Date(LAST_MS).toISOString() };
/** The grade's own words on how far it goes, and the warnings that go with them. */
const scope = ({ data }: CallOutcome) => ({ said: String(data?.tier_meaning).replace(/^.*? (?=Compared: )/, ""), counts: [data?.tier, data?.matched, data?.unmatched_pineforge],
  warned: (data?.warnings as string[]).filter((w) => /^(Your list|The strategy makes|What the strategy does|PineForge's run)/.test(w)) });

test("a list that ends early: the grade says how far it goes, and with the range's end every trade after it counts", async () => {
  const short = args(listOfTrades(trades.slice(0, 3))), rest = trades.length - 3;
  const alone = await callParity(client, short), { said, counts, warned } = scope(alone);
  report("the first three trades", alone);
  assert.deepEqual(counts, ["excellent", 3, 0], alone.formatted);
  assert.equal(said, `Compared: the 3 trades of your list, from ${time(trades[0]!.entry_time)} to ${time(trades[2]!.exit_time)}. Not compared: the ${rest} that the strategy makes after them.`);
  assert.ok(alone.text.split("\n")[0]!.endsWith(said), alone.text.slice(0, 400));
  assert.deepEqual(warned, [`The strategy makes ${rest} more trades after the last entry in your list (${time(trades[2]!.entry_time)}), and they were compared with nothing. ` +
    "Pass the last bar of your test on TradingView as `range_end`: then every trade up to there counts."]);

  const whole = await callParity(client, { ...short, ...WHOLE }), all = scope(whole);
  report("the first three trades of the whole range", whole);
  assert.notEqual(all.counts[0], "excellent", whole.formatted);
  assert.deepEqual(all.counts.slice(1), [3, rest]);
  assert.equal(all.said, `Compared: every trade from ${time(FIRST_MS)} to ${time(LAST_MS)}; your list has 3.`);
  assert.match(all.warned.join(), / If your test on TradingView ended before the range end, pass its last bar as `range_end`\.$/);
});

test("a list that begins late: the same at its front; where TradingView may have cut it, a note has the value that settles it", async () => {
  const late = listOfTrades(trades.slice(3)), numbered = listOfTrades(trades).split("\n").filter((row) => !/^[123],/.test(row)).join("\n");
  const [out, whole, cut] = [await callParity(client, args(late)), await callParity(client, { ...args(late), ...WHOLE }), await callParity(client, { ...args(numbered), ...WHOLE })];
  report("without its first three", out); report("without its first three, the whole range", whole); report("the same, counted from 4", cut);
  const listed = `Compared: the ${trades.length - 3} trades of your list, from ${time(trades[3]!.entry_time)} to ${time(trades.at(-1)!.exit_time)}. Not compared: the 3 that the strategy makes before them.`;
  assert.deepEqual([scope(out).counts, scope(out).said], [["excellent", trades.length - 3, 0], listed], out.formatted);
  assert.match(scope(out).warned.join(), /^PineForge's run entered at .* Set the range start to its first bar/);
  assert.deepEqual(scope(whole).counts.slice(1), [trades.length - 3, 3], whole.formatted);
  assert.notEqual(whole.data?.tier, "excellent");
  assert.match(scope(whole).warned.join(), /^PineForge's run entered at .* Set the range start to its first bar/);
  // That it was cut is a guess: the same grade, with another word on the cause.
  assert.deepEqual([scope(cut).counts, scope(cut).said], [scope(whole).counts, scope(whole).said], cut.formatted);
  const first = new Date(trades[3]!.entry_time).toISOString().replace(".000Z", "Z");
  assert.deepEqual(scope(cut).warned, [`Your list begins with trade 4, so its older trades may be missing. The 3 trades that the strategy makes before the first entry in your list (${time(trades[3]!.entry_time)}) ` +
    `count as trades that only PineForge has. If the list was cut, compare from that entry on: \`"compare_from": "${first}"\`.`]);
  // And as the note says it: the run keeps its earlier trades, and with them the money that sizes the later ones.
  const settled = await callParity(client, { ...args(numbered), ...WHOLE, compare_from: first });
  report("the same, compared from its first entry on", settled);
  assert.deepEqual(scope(settled), { counts: ["excellent", trades.length - 3, 0], warned: [],
    said: `Compared: every trade from ${time(trades[3]!.entry_time)} to ${time(LAST_MS)}; your list has ${trades.length - 3}. Not compared: the 3 that the strategy makes before that.` }, settled.formatted);
  // From a later entry on, the ones before it are left out on both sides.
  const later = await callParity(client, { ...args(numbered), ...WHOLE, compare_from: new Date(trades[5]!.entry_time).toISOString() });
  report("the same, compared from its third entry on", later);
  assert.deepEqual(scope(later), { counts: ["excellent", trades.length - 5, 0], warned: [],
    said: `Compared: every trade from ${time(trades[5]!.entry_time)} to ${time(LAST_MS)}; your list has ${trades.length - 5}. Not compared: the 5 that the strategy makes before that and the first 2 of your list.` }, later.formatted);
});

test("the whole list is excellent, whatever is said of the range's end, and nobody is warned", async () => {
  const until = `these bars, which end on ${time(LAST_MS)}.`, last = trades.at(-1)!.exit_time;
  for (const [name, more, said, warned] of [
    ["no range end", {}, `Compared: the ${trades.length} trades of your list, from ${time(trades[0]!.entry_time)} to ${time(last)}. The strategy makes no other trade on ${until}`, []],
    ["the last bar", WHOLE, `Compared: every trade from ${time(FIRST_MS)} to ${time(LAST_MS)}; your list has ${trades.length}.`, []],
    ["a range end inside the list", { range_end: new Date(trades[4]!.entry_time).toISOString() }, `Compared: every trade from ${time(FIRST_MS)} to ${time(last)}; your list has ${trades.length}.`,
      [`Your list goes on after the range end that you gave (${time(trades[4]!.entry_time)}), until ${time(last)}; so the comparison does, too.`]],
  ] as Array<[string, object, string, string[]]>) {
    const out = await callParity(client, { ...args(), ...more });
    report(`the whole list, ${name}`, out);
    assert.deepEqual(scope(out), { said, warned, counts: ["excellent", trades.length, 0] }, out.formatted);
  }
});

/** The made list up to its fourth trade, and prices that end two bars into that one. */
function endsInTheFourth() {
  const four = trades.slice(0, 4), last = four[3]!, bar = 4 * 3_600_000, end = last.entry_time + 2 * bar, path = join(dir, "short.csv"), [head, ...rows] = BARS.trim().split("\n");
  assert.ok(last.exit_time > end + bar, "the fourth trade is too short for this case");
  writeFileSync(path, [head, ...rows.filter((row) => Number(row.split(",")[0]) <= end)].join("\n") + "\n");
  return { four, last, bar, end, ohlcv_csv_path: map(path) };
}

test("prices that end inside the list's last trade: it has its partner, nobody says that it can't match, and the pair says why its exit is another one", async () => {
  const { four, ohlcv_csv_path } = endsInTheFourth(), cut = await callParity(client, { ...args(listOfTrades(four)), ohlcv_csv_path });
  report("prices that end inside the last trade", cut);
  assert.deepEqual([cut.data?.matched, cut.data?.unmatched_tradingview, (cut.data?.warnings as string[]).filter((w) => /can't match/.test(w)), (cut.data?.mismatches as any[]).map((m) => [m.kind, m.tradingview.trade, m.hint])],
    [4, 0, [], [["deviating_pair", 4, "TradingView's exit is after PineForge's last bar. Give prices up to there."]]], cut.formatted);
});

test("a trade that is still open a bar after the prices end: its second row is no exit, so it matches and nobody says that it can't", async () => {
  const { four, last, bar, end, ohlcv_csv_path } = endsInTheFourth();
  const list = listOfTrades([...four.slice(0, 3), { ...last, exit_time: end + bar }]).replace(/^(4,Exit long,[^,]*),[^,]*/m, "$1,Open");
  assert.match(list, /^4,Exit long,[^,]*,Open,/m);
  const open = await callParity(client, { ...args(list), ohlcv_csv_path });
  report("the last trade still open", open);
  assert.deepEqual([open.data?.tier, open.data?.matched, open.data?.mismatches, (open.data?.warnings as string[]).filter((w) => /can't match/.test(w))], ["excellent", 4, [], []], open.formatted);
});

test("times typed as the chart shows them count by its clock: a list in New York's time without its last two trades isn't excellent, and the answer says how it read each time", async () => {
  const quarter = 900_000, behind = 5 * 3_600_000, first = Date.UTC(2025, 0, 6, 5), last = first + 199 * quarter, path = join(dir, "quarters.csv"), syminfo = { type: "crypto", qty_step: 1, mintick: 0.01 };
  const price = (i: number) => Math.round((100 + 10 * Math.sin(i / 7) + (i % 5) * 0.13) * 100) / 100, clock = (ms: number) => time(ms - behind);
  writeFileSync(path, ["timestamp,open,high,low,close,volume", ...Array.from({ length: 200 }, (_, i) =>
    [first + i * quarter, price(i), Math.max(price(i), price(i + 1)) + 0.5, Math.min(price(i), price(i + 1)) - 0.5, price(i + 1), 100].join(","))].join("\n") + "\n");
  const pine = `//@version=6
strategy("Every fourth", initial_capital=100000, default_qty_type=strategy.fixed, default_qty_value=1)
if bar_index % 4 == 0
    strategy.entry("L", strategy.long)
if bar_index % 4 == 2
    strategy.close("L")
`;
  const run = await client.callTool({ name: "backtest_pine", arguments: { source: pine, ohlcv_csv_path: map(path), syminfo } }, undefined, { timeout: 600_000 });
  const made = (JSON.parse((run.content as Array<{ text?: string }>)[0]!.text!) as { trades: ReportTrade[] }).trades;
  assert.equal(made.length, 50);
  /** Some of them with their times in New York, as a list that TradingView has cut in front of `before` of them. */
  const list = (some: ReportTrade[], before = 0) => listOfTrades(some.map((t) => ({ ...t, entry_time: t.entry_time - behind, exit_time: t.exit_time - behind })))
    .split("\n").map((row, i) => (i === 0 ? row : row.replace(/^\d+/, (n) => String(Number(n) + before)))).join("\n");
  const ask = { pine, timeframe: "15", chart_timezone: "America/New_York", syminfo, range_start: clock(first), ohlcv_csv_path: map(path) };
  const short = { ...ask, tradingview_trades: list(made.slice(0, -2)) };
  const outs = [await callParity(client, { ...short, range_end: new Date(last).toISOString() }), await callParity(client, { ...short, range_end: clock(last) })];
  report("without its last two trades, the range end with its offset", outs[0]!); report("the same, the range end as the chart shows it", outs[1]!);
  assert.deepEqual(outs.map((out) => scope(out).counts), [["strong", 48, 2], ["strong", 48, 2]], outs[1]!.formatted);
  const newest = await callParity(client, { ...ask, tradingview_trades: list(made.slice(25), 25), range_end: clock(last), compare_from: clock(made[25]!.entry_time) });
  report("the newest 25 trades, compared from the first entry as the list writes it", newest);
  assert.deepEqual([scope(newest).counts, scope(newest).warned], [["excellent", 25, 0], []], newest.formatted);
  for (const out of outs) {
    assert.deepEqual(out.data?.times_read, { range_start: "2025-01-06T00:00:00-05:00 (America/New_York)", range_end: "2025-01-08T01:45:00-05:00 (America/New_York)" });
    assert.ok(out.formatted.includes("range_end read as 2025-01-08T01:45:00-05:00 (America/New_York)"), out.formatted);
  }
});

test("a day typed alone as the end is the whole of that day by the chart's clock: its last trade counts, the first of the day behind it doesn't, also on a day on which the clocks change", async () => {
  const quarter = 900_000, syminfo = { type: "crypto", qty_step: 1, mintick: 0.01 }, pine = `//@version=6
strategy("Every fourth", initial_capital=100000, default_qty_type=strategy.fixed, default_qty_value=1)
if bar_index % 4 == 0
    strategy.entry("L", strategy.long)
if bar_index % 4 == 2
    strategy.close("L")
`;
  const price = (i: number) => Math.round((100 + 10 * Math.sin(i / 7) + (i % 5) * 0.13) * 100) / 100;
  // The first moment of the day before, that of the named day, that of the day behind it. New York's has 23 hours.
  for (const [zone, before, day, starts] of [
    ["Asia/Taipei", "2025-01-30", "2025-01-31", [Date.UTC(2025, 0, 29, 16), Date.UTC(2025, 0, 30, 16), Date.UTC(2025, 0, 31, 16)]],
    ["America/New_York", "2025-03-08", "2025-03-09", [Date.UTC(2025, 2, 8, 5), Date.UTC(2025, 2, 9, 5), Date.UTC(2025, 2, 10, 4)]],
  ] as const) {
    const [first, begins, ends] = starts, count = (ends - first) / quarter + 96, path = join(dir, `days-${day}.csv`);
    writeFileSync(path, ["timestamp,open,high,low,close,volume", ...Array.from({ length: count }, (_, i) =>
      [first + i * quarter, price(i), Math.max(price(i), price(i + 1)) + 0.5, Math.min(price(i), price(i + 1)) - 0.5, price(i + 1), 100].join(","))].join("\n") + "\n");
    const run = await client.callTool({ name: "backtest_pine", arguments: { source: pine, ohlcv_csv_path: map(path), syminfo } }, undefined, { timeout: 600_000 });
    const made = (JSON.parse((run.content as Array<{ text?: string }>)[0]!.text!) as { trades: ReportTrade[] }).trades;
    const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "medium" });
    const shown = (ms: number) => Date.parse(`${clock.format(ms).replace(" ", "T")}Z`);
    const list = (some: ReportTrade[]) => listOfTrades(some.map((t) => ({ ...t, entry_time: shown(t.entry_time), exit_time: shown(t.exit_time) })));
    const upTo = (ms: number) => made.filter((t) => t.entry_time < ms), whole = upTo(ends), counted = whole.length;
    assert.ok(made.length > counted && upTo(begins).length < counted - 20, `${made.length} trades, ${counted} up to the end of ${day}`);
    const ask = async (what: string, some: ReportTrade[], range_end: string) => {
      const out = await callParity(client, { pine, timeframe: "15", chart_timezone: zone, syminfo, range_start: before, range_end, ohlcv_csv_path: map(path), tradingview_trades: list(some) });
      report(`${zone}, ${what}`, out);
      return out;
    };
    const right = await ask(`${day} alone, the list goes to its end, the prices go on`, whole, day);
    assert.deepEqual(scope(right).counts, ["excellent", counted, 0], right.formatted);
    assert.ok(right.formatted.includes(`range_end ${day} = the end of that day in ${zone}`), right.formatted);
    const lacks = await ask(`${day} alone, the list lacks the day's last trade`, whole.slice(0, -1), day);
    assert.notEqual(lacks.data?.tier, "excellent", lacks.formatted);
    assert.deepEqual(scope(lacks).counts.slice(1), [counted - 1, 1], lacks.formatted);
    const midnight = await ask(`${day}T00:00, the list ends with the day before`, upTo(begins), `${day}T00:00`);
    assert.deepEqual(scope(midnight).counts, ["excellent", upTo(begins).length, 0], midnight.formatted);
  }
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

test("an input may bear the name of one of the check's own: the strategy gets it, and the check keeps its own", async () => {
  const pine = MADE_PINE.replace('"Fast Length"', '"ohlcv_csv"').replace('"Slow Length"', '"expected_tier"'), inputs = { ohlcv_csv: 5, expected_tier: 12 };
  const run = await client.callTool({ name: "backtest_pine", arguments: { source: pine, ohlcv_csv_path: map(join(dir, "made-4h.csv")), inputs, syminfo: { ...LOT, type: "crypto", mintick: 0.01 } } }, undefined, { timeout: 600_000 });
  const own = (JSON.parse((run.content as Array<{ text?: string }>)[0]!.text!) as { trades: ReportTrade[] }).trades, list = args(listOfTrades(own));
  assert.notEqual(own.length, trades.length);
  const out = await callParity(client, { ...list, pine, inputs }), without = await callParity(client, { ...list, pine });
  report("inputs named ohlcv_csv and expected_tier", out); report("the same list without them", without);
  assert.deepEqual([out.data?.tier, out.data?.matched], ["excellent", own.length], out.formatted);
  assert.notEqual(without.data?.tier, "excellent", without.formatted);
  // One that the script doesn't have would be left out by the harness without a word.
  const unknown = await callParity(client, { ...args(), inputs: { "Fast length": 5 } });
  report("an input that the script doesn't have", unknown);
  assert.deepEqual([unknown.isError, unknown.data?.message], [true, 'The script has no input named "Fast length", so nothing was compared. Its inputs are "Fast Length", "Slow Length".']);
});

test("an infinite loop is stopped by the time limit that somebody has set", async () => {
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
  // Fetched as far as the list goes, the bars can't show what the strategy does after it.
  const short = await callParity(client, { ...args(listOfTrades(trades.slice(0, 3))), ohlcv_csv_path: undefined }), { counts, said, warned } = scope(short);
  report("bars fetched for the first three trades", short);
  assert.deepEqual([counts, (short.data?.compared as Record<string, unknown>).trades_after], [["excellent", 3, 0], null], short.formatted);
  assert.match(said, / Not compared: what the strategy does after them, for the prices that were fetched end there\.$/);
  assert.match(warned.join(), /^What the strategy does after the last entry in your list .* Pass the last bar of your test on TradingView as `range_end`/);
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
  assert.ok(out.formatted.includes(`| trade count | TradingView ${trades.length}, PineForge ${trades.length}, ${2 * trades.length} on one side only (200.00%) |`), out.formatted);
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
