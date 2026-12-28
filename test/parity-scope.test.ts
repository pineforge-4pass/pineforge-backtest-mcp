// How far a grade goes. "Excellent" for a list of three trades in January says nothing of the strategy's year, so the grade says what it has
// compared and how many trades it has not. With the range's end every trade in the range counts, also those before the first and after the
// last one of TradingView's list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { core } from "./core.js";

const at = (text: string) => Date.parse(`${text}:00Z`);
const row = (n: number, entry: boolean, text: string) => [n, entry, at(text)];
const ROWS = [row(2, false, "2025-01-23 15:30"), row(2, true, "2025-01-15 14:30"), row(1, false, "2025-01-10 15:30"), row(1, true, "2025-01-08 14:30")];
const LISTED = ["2025-01-08 14:30", "2025-01-15 14:30"], EARLY = ["2025-01-03 15:30", "2025-01-06 14:30"], LATE = ["2025-01-16 14:30", "2025-02-03 14:30", "2025-12-01 14:30"];
const BARS = { first_ms: at("2025-01-02 14:30"), last_ms: at("2025-12-31 20:30"), interval_ms: 3_600_000, count: 1746 };

/** What the result says of a list; `front`: the moment that the user has named. */
function compared(ours: string[] | null, { rows = ROWS, whole = false, front, ...more }: { rows?: unknown[][]; whole?: boolean; front?: number; bars?: object; left_out?: number; fetched?: boolean } = {}) {
  const entered = rows.filter(([, entry]) => entry).map(([, , ms]) => ms as number);
  const stretch = whole ? { from: front ?? BARS.first_ms, to: BARS.last_ms } : { from: Math.max(front ?? 0, Math.min(...entered)), to: Math.max(...entered) };
  const [facts, said, warnings] = core("pf.compared(x['rows'], x['ours'], x['bars'], x['stretch'], zone_name='America/New_York', **x['how'])",
    { rows, bars: more.bars ?? BARS, stretch, ours: ours && ours.map(at), how: { whole, named: front !== undefined, left_out: more.left_out ?? 0, fetched: more.fetched ?? false } });
  return { facts, said, warnings };
}
const LIST = "Compared: the 2 trades of your list, from 2025-01-08 09:30 to 2025-01-23 10:30.";
const PASS_END = "Pass the last bar of your test on TradingView as `range_end`: then every trade up to there counts.";
const TOO_EARLY = "PineForge's run entered at 2025-01-03 15:30 UTC, before TradingView's first entry at 2025-01-08 14:30 UTC: TradingView's backtest probably began later than the range start. " +
  "Set the range start to its first bar; earlier trades change the position sizes.";

test("trades of ours outside of the list: the grade says how many it has not compared, and asks for the range's end", () => {
  const { facts, said, warnings } = compared([...EARLY, ...LISTED, ...LATE]);
  assert.deepEqual(facts, {
    from: "2025-01-08 09:30", to: "2025-01-23 10:30", timezone: "America/New_York", whole_range: false, trades: 2, trades_before: 2, trades_after: 3, last_bar: "2025-12-31 15:30",
  });
  assert.equal(said, `${LIST} Not compared: the 2 that the strategy makes before them and the 3 that the strategy makes after them.`);
  assert.deepEqual(warnings, [TOO_EARLY, `The strategy makes 3 more trades after the last entry in your list (2025-01-15 09:30), and they were compared with nothing. ${PASS_END}`]);
  const one = compared([...LISTED.slice(0, 1), LATE[1]!], { rows: ROWS.slice(2) });
  assert.equal(one.said, "Compared: the one trade of your list, from 2025-01-08 09:30 to 2025-01-10 10:30. Not compared: the one that the strategy makes after it.");
  assert.deepEqual(one.warnings, [`The strategy makes one more trade after the last entry in your list (2025-01-08 09:30), and it was compared with nothing. ${PASS_END}`]);
});

test("no trade of ours outside of the list: nothing is missing, and nobody is warned", () => {
  const { said, warnings, facts } = compared(LISTED);
  assert.deepEqual([warnings, facts.trades_before, facts.trades_after], [[], 0, 0]);
  assert.equal(said, `${LIST} The strategy makes no other trade on these bars, which end on 2025-12-31 15:30.`);
  // One bar before the list is before it: the grader pairs entries of the same minute alone.
  const early = compared(["2025-01-08 13:30", ...LISTED]);
  assert.deepEqual([early.said, early.facts.trades_before, early.warnings.length], [`${LIST} Not compared: the one that the strategy makes before them.`, 1, 1]);
});

test("prices that this server fetched as far as the list goes: nobody knows what comes after it, so the grade asks for the range's end", () => {
  const after = `What the strategy does after the last entry in your list (2025-01-15 09:30) was compared with nothing. ${PASS_END}`;
  const { said, warnings, facts } = compared(LISTED, { fetched: true });
  assert.deepEqual([said, warnings, facts.trades_after], [`${LIST} Not compared: what the strategy does after them, for the prices that were fetched end there.`, [after], null]);
  const early = compared([...EARLY, ...LISTED], { fetched: true });
  assert.deepEqual([early.said, early.warnings], [`${LIST} Not compared: the 2 that the strategy makes before them and what it does after them, for the prices that were fetched end there.`, [TOO_EARLY, after]]);
  assert.match(compared(null, { fetched: true }).said, / Not compared: what else the strategy does on these bars, which end on 2025-12-31 15:30\.$/);
});

test("where nobody could count the trades of ours, the grade says that there is more", () => {
  const { said, warnings, facts } = compared(null);
  assert.deepEqual([facts.trades_before, facts.trades_after], [null, null]);
  assert.equal(said, `${LIST} Not compared: what else the strategy does on these bars, which end on 2025-12-31 15:30.`);
  assert.deepEqual(warnings, [`What the strategy does after the last entry in your list (2025-01-15 09:30) was compared with nothing. ${PASS_END}`]);
});

test("with the range's end the grade covers the whole range, and trades of ours outside of the list have their likely reasons", () => {
  const { said, warnings, facts } = compared([...EARLY, ...LISTED, ...LATE], { whole: true });
  assert.deepEqual([facts.whole_range, facts.from, facts.to], [true, "2025-01-02 09:30", "2025-12-31 15:30"]);
  assert.equal(said, "Compared: every trade from 2025-01-02 09:30 to 2025-12-31 15:30; your list has 2.");
  assert.deepEqual(warnings, [TOO_EARLY, "The strategy makes 3 more trades after the last entry in your list (2025-01-15 09:30). If your test on TradingView ended before the range end, pass its last bar as `range_end`."]);
  assert.deepEqual(compared(LISTED, { whole: true }).warnings, []);
});

const later = (by: number) => ROWS.map(([n, ...rest]) => [Number(n) + by, ...rest]);
const MAY_BE_CUT = "Your list begins with trade 4, so its older trades may be missing.";

test("a list that may have lost its older trades keeps its grade, and gets a note with the value that settles it", () => {
  const cut = (numbers: number[]) => core("pf.may_be_cut(x)", numbers);
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  assert.deepEqual([cut([2, 1]), cut([3, 1]), cut(upTo(8_999)), cut(upTo(9_002))], [null, null, null, null]);
  assert.equal(cut([5, 5, 4, 4]), "begins with trade 4");
  assert.equal(cut(upTo(9_000)), "has 9,000 trades, as many as TradingView's chart page keeps");
  assert.equal(cut(upTo(9_001)), "has 9,001 trades, as many as TradingView's chart page keeps");

  const whole = compared([...EARLY, ...LISTED], { rows: later(3), whole: true });
  assert.equal(whole.said, "Compared: every trade from 2025-01-02 09:30 to 2025-12-31 15:30; your list has 2.");
  assert.deepEqual(whole.warnings, [`${MAY_BE_CUT} The 2 trades that the strategy makes before the first entry in your list (2025-01-08 09:30) count as trades that only PineForge has. ` +
    'If the list was cut, compare from that entry on: `"compare_from": "2025-01-08T14:30:00Z"`.']);
  assert.match(compared([EARLY[0]!, ...LISTED], { rows: later(3), whole: true }).warnings[0], / The one trade that the strategy makes before .* counts as a trade that only PineForge has\. /);
  // Without the range's end nothing outside of the list counts, so there is nothing to settle.
  assert.deepEqual(compared([...EARLY, ...LISTED, ...LATE], { rows: later(3) }).warnings, [
    `${MAY_BE_CUT} The 2 trades that the strategy makes before the first entry in your list (2025-01-08 09:30) were compared with nothing.`,
    `The strategy makes 3 more trades after the last entry in your list (2025-01-15 09:30), and they were compared with nothing. ${PASS_END}`]);
  for (const range of [true, false]) assert.deepEqual(compared(LISTED, { rows: later(3), whole: range }).warnings, []);
});

test("with the first entry named every trade from there on counts, and nobody is told again that the list may be cut", () => {
  for (const rows of [ROWS, later(3)]) {
    const { said, warnings, facts } = compared([...EARLY, ...LISTED], { rows, whole: true, front: at(LISTED[0]!) });
    assert.deepEqual([facts.whole_range, facts.from, facts.to, facts.trades_before], [true, "2025-01-08 09:30", "2025-12-31 15:30", 2]);
    assert.equal(said, "Compared: every trade from 2025-01-08 09:30 to 2025-12-31 15:30; your list has 2. Not compared: the 2 that the strategy makes before that.");
    assert.deepEqual(warnings, []);
  }
  // A trade of ours between the named moment and the list's first entry counts as one that only we have.
  const { said, facts } = compared([...EARLY, ...LISTED], { rows: later(3), whole: true, front: at("2025-01-04 00:00") });
  assert.deepEqual([facts.from, facts.trades_before], ["2025-01-03 19:00", 2]);
  assert.match(said, / Not compared: the one that the strategy makes before that\.$/);
  // A moment within the list leaves out the trades before it on both sides.
  const late = ROWS.slice(0, 2), front = at(LISTED[1]!);
  assert.equal(compared([...EARLY, ...LISTED], { rows: late, whole: true, front, left_out: 1 }).said,
    "Compared: every trade from 2025-01-15 09:30 to 2025-12-31 15:30; your list has 1. Not compared: the 3 that the strategy makes before that and the first one of your list.");
  assert.equal(compared([...EARLY, ...LISTED], { rows: late, front, left_out: 1 }).said,
    "Compared: the one trade of your list, from 2025-01-15 09:30 to 2025-01-23 10:30. Not compared: the 3 that the strategy makes before it and the first one of your list.");
});

test("a list that was cut between two trades of one entry: the note names the next entry, for the first one is there in part", () => {
  const advice = (ours: string[]) => / If the list was cut.*$/.exec(compared(ours, { rows: later(3), whole: true }).warnings[0])![0];
  assert.equal(advice([...EARLY, ...LISTED]), ' If the list was cut, compare from that entry on: `"compare_from": "2025-01-08T14:30:00Z"`.');
  assert.equal(advice([...EARLY, LISTED[0]!, ...LISTED]), ' If the list was cut in the middle of that trade, compare from the next entry on: `"compare_from": "2025-01-15T14:30:00Z"`.');
});

test("the stretch that is graded: a stated range whole, whatever the list's numbers say, or the list from its first entry to its last; from the named moment on, if there is one", () => {
  const range = (rows: unknown[], end: string | null, front: string | null = null) =>
    core("pf.graded_range(x['rows'], x['start'], x['end'], x['front'], 'America/New_York')", { rows, start: BARS.first_ms, end: end && at(end), front: front && at(front) });
  const END = "2025-12-31 20:30", whole = { from: BARS.first_ms, to: at(END) }, list = { from: at(LISTED[0]!), to: at(LISTED[1]!) };
  assert.deepEqual(range(ROWS, null), [null, list, []]);
  for (const rows of [ROWS, later(3)]) assert.deepEqual(range(rows, END), [at(END), whole, []]);
  assert.deepEqual(range(ROWS, "2025-01-23 05:00"), [at("2025-01-23 15:30"), { from: BARS.first_ms, to: at("2025-01-23 15:30") },
    ["Your list goes on after the range end that you gave (2025-01-23 00:00), until 2025-01-23 10:30; so the comparison does, too."]]);
  for (const front of [LISTED[0]!, "2025-01-10 14:30"]) {
    assert.deepEqual(range(later(3), END, front), [at(END), { from: at(front), to: at(END) }, []]);
    assert.deepEqual(range(later(3), null, front), [null, { from: at(front), to: at(LISTED[1]!) }, []]);
  }
  assert.deepEqual(range(ROWS, null, "2025-01-03 14:30"), [null, list, []]);
  assert.equal(core("said(pf.graded_range, x, 1, None, 1736965801000, 'UTC')", ROWS), "bad_range: compare_from (2025-01-15 18:30) leaves no trade of your list, whose last entry is at 2025-01-15 14:30.");
});

test("trades are taken out of a list by their number, both rows of each, and nothing else changes", () => {
  const list = 'Trade #,Type,Date and time,Signal\n2,Exit long,2025-01-23 15:30,"a, b"\n2,Entry long,2025-01-15 14:30,L\n1,Exit long,2025-01-10 15:30,\n1,Entry long,2025-01-08 14:30,L\n';
  const kept = (numbers: number[], text = list) => core("pf.without_trades(x['text'], set(x['numbers']))", { text, numbers });
  assert.equal(kept([1]), list.split("\n").filter((row) => !row.startsWith("1,")).join("\n"));
  assert.equal(kept([2], `\uFEFF${list.replace("Trade #", "Trade number")}`), list.replace("Trade #", "Trade number").split("\n").filter((row) => !row.startsWith("2,")).join("\n"));
  assert.equal(kept([]), list);
});

test("the grader's own hints name this tool's arguments, never a file that its user doesn't have", () => {
  const hints = (said: string[] | null) => core("pf.grader_hints(type('Result', (), {} if x is None else {'range_hints': x}))", said);
  assert.deepEqual(hints(null), []);
  assert.deepEqual(hints(['No trade of ours begins at the same minute. Is "UTC", the "tv_trades_csv_tz" of inputs.json, the time zone of the chart\'s clock?',
    'If the list was cut, add "tv_trades_cut_start_ms": 1736346600000 to inputs.json.', "ours goes on: cut the price file behind that bar"]),
  ['No trade of ours begins at the same minute. Is "UTC", the `chart_timezone` that you gave, the time zone of the chart\'s clock?', "ours goes on: cut the price file behind that bar"]);
});

const START = at("2026-09-01 00:00"), MIN = 60_000;
/** Price files of made minutes, for the time of one test. */
function withFiles(run: (file: (name: string, opens: number[]) => string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pf-minutes-"));
  try {
    run((name, opens) => { const path = join(dir, name); writeFileSync(path, ["timestamp,open,high,low,close,volume", ...opens.map((ms) => `${ms},1,1,1,1,1`)].join("\n") + "\n"); return path; });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const upTo = (n: number, from = 0) => Array.from({ length: n - from }, (_, i) => from + i);
/** The rows of a list with one trade for each pair of moments, in minutes behind the start. */
const trades = (...pairs: Array<[number, number]>) => pairs.flatMap(([entry, exit], i) => [[i + 1, true, START + entry * MIN], [i + 1, false, START + exit * MIN]]);

/** What stands beside a trade that has no partner; the last bar begins half an hour behind the start. */
const hint = (entry: number, exit: number, edges = {}, side = "tradingview") => core("pf.hint_unmatched(__import__('types').SimpleNamespace(**x['trade'], open_mark=False), x['side'], x['edges'], None, None)",
  { trade: { entry_time: (START + entry * MIN) / 1000, exit_time: (START + exit * MIN) / 1000 }, side, edges: { first_ms: 0, last_ms: START + 30 * MIN, interval_ms: 15 * MIN, ...edges } });

test("minute bars on a chart below a day: the run begins and ends with them, so the grade goes as far, and the result says what can't match", () => withFiles((file) => {
  const chart = file("chart.csv", upTo(9).map((bar) => START + bar * 15 * MIN));
  const seen = (minutes: number[], rows: unknown[] = trades([15, 30]), end: number | null = null) =>
    core("pf.seen_with_minutes(x['rows'], pf.read_bars(x['chart'], x['start'], x['end'], '15'), x['chart'], x['fine'], x['start'], '15', 'UTC')", { rows, chart, fine: file("fine.csv", minutes.map((m) => START + m * MIN)), start: START, end });
  const bars = (first: number, last: number, count: number) => ({ first_ms: START + first * 15 * MIN, last_ms: START + last * 15 * MIN, count, interval_ms: 15 * MIN });
  assert.deepEqual(seen(upTo(135)), [bars(0, 8, 9), []]);
  assert.deepEqual(seen(upTo(121)), [{ ...bars(0, 8, 9), minutes_end: "2026-09-01 02:00" }, []]);
  const ENDS = "Your minute bars end at 2026-09-01 00:44, and your last bar begins at 2026-09-01 02:00. With the bar magnifier a run goes as far as the minute bars, so", MORE = " Pass minute bars up to the end of your last bar to compare all of it.";
  assert.deepEqual(seen(upTo(45)), [{ ...bars(0, 2, 3), lacks: "minute bars" }, [`${ENDS} nothing after them was compared.${MORE}`]]);
  assert.deepEqual(seen(upTo(40))[0], { ...bars(0, 2, 3), lacks: "minute bars", minutes_end: "2026-09-01 00:39" }, "they can end in the middle of a bar here, too");
  assert.deepEqual(seen(upTo(45), trades([15, 30], [75, 105]))[1], [`${ENDS} the last trade of your list, which begins after them, can't match.${MORE}`]);
  assert.deepEqual(seen(upTo(45), trades([15, 30], [30, 60], [45, 60], [75, 105]))[1], [`${ENDS} the last 2 trades of your list, which begin after them, can't match.${MORE}`]);
  assert.deepEqual(seen(upTo(45), trades([15, 30], [30, 60]))[1], [`${ENDS} nothing after them was compared.${MORE}`], "one that begins with them has its partner");
  const BEGIN = "Your minute bars begin at 2026-09-01 00:37, and your first bar at 2026-09-01 00:00. With the bar magnifier a run begins with the minute bars, so", BEFORE = " Pass minute bars from your first bar on to compare all of it.";
  assert.deepEqual(seen(upTo(135, 37), trades([45, 60])), [bars(2, 8, 7), [`${BEGIN} nothing before them was compared.${BEFORE}`]]);
  assert.deepEqual(seen(upTo(135, 37))[1], [`${BEGIN} the first trade of your list, which begins before them, can't match.${BEFORE}`]);
  assert.deepEqual(seen(upTo(45), trades([15, 30]), START + 30 * MIN), [bars(0, 2, 3), []], "the minutes go as far as the range");
  assert.deepEqual(seen(upTo(31), trades([15, 30]), START + 30 * MIN), [{ ...bars(0, 2, 3), minutes_end: "2026-09-01 00:30" }, []]);
  // Minutes that end inside the last bar are no reason for a warning, for a market's last bar of the day can be a short one; a trade there that finds no match is told of them.
  const IN_IT = "Your minute bars end at 2026-09-01 00:30, in a bar of this trade.", minutes_end = "2026-09-01 00:30";
  assert.deepEqual([hint(15, 30, { minutes_end }), hint(30, 30, { minutes_end }), hint(0, 15, { minutes_end }), hint(15, 30, { minutes_end }, "pineforge"), hint(15, 30)], [IN_IT, IN_IT, null, null, null]);
}));

test("minute bars that leave out bars of the chart: the run has no such bars, and the result says how many and where", () => withFiles((file) => {
  const chart = file("chart.csv", upTo(9).map((bar) => START + bar * 15 * MIN));
  const seen = (minutes: number[], from = chart) => core("pf.seen_with_minutes(x['rows'], pf.read_bars(x['chart'], x['start'], None, '15'), x['chart'], x['fine'], x['start'], '15', 'UTC')",
    { rows: trades([15, 30]), chart: from, fine: file("fine.csv", minutes.map((m) => START + m * MIN)), start: START });
  const bars = (count: number) => ({ first_ms: START, last_ms: START + 120 * MIN, count, interval_ms: 15 * MIN });
  // An order for a bar that isn't there is filled in the next one that is, and what comes behind it can change, too. Nobody can tell which trades: so "can differ".
  const them = " With the bar magnifier a run leaves them out, too, so trades from there on can differ. Pass minute bars without a gap to compare all of it.";
  assert.deepEqual(seen([...upTo(45), ...upTo(135, 90)]), [bars(6), [`Your minute bars leave out 3 bars of your chart between 2026-09-01 00:45 and 2026-09-01 01:15.${them}`]]);
  assert.deepEqual(seen([...upTo(30), ...upTo(60, 45), ...upTo(135, 75)]), [bars(7), [`Your minute bars leave out 2 bars of your chart between 2026-09-01 00:30 and 2026-09-01 01:00.${them}`]]);
  assert.deepEqual(seen([...upTo(30), ...upTo(135, 45)]), [bars(8), [`Your minute bars leave out the bar of your chart at 2026-09-01 00:30.${them.replace("them", "it")}`]]);
  // One minute is enough for a bar, and the hours in which a market is closed are no gap. A minute behind a session's last bar isn't in it.
  const session = file("session.csv", [0, 15, 30, 1440, 1455, 1470].map((m) => START + m * MIN));
  assert.deepEqual(seen([...upTo(14), 29, ...upTo(45, 31), 1440, 1461, 1470], session)[1], []);
  assert.match(seen([...upTo(30), ...upTo(60, 45), ...upTo(1485, 1440)], session)[1].join(), /^Your minute bars leave out the bar of your chart at 2026-09-01 00:30\. /);
}));

test("minute bars of another time than the chart's, or none at all: the refusal names them, and both spans", () => withFiles((file) => {
  const chart = file("chart.csv", upTo(9).map((bar) => START + bar * 15 * MIN));
  const seen = (minutes: number[]) => core("said(pf.seen_with_minutes, x['rows'], pf.read_bars(x['chart'], x['start'], None, '15'), x['chart'], x['fine'], x['start'], '15', 'America/New_York')",
    { rows: trades([15, 30]), chart, fine: file("fine.csv", minutes.map((m) => START + m * MIN)), start: START });
  const month = 30 * 1440, said = (from: string, to: string) => `no_bars: None of your minute bars lies in a bar of your chart: they go from ${from} to ${to}, and your chart from 2026-08-31 20:00 to 2026-08-31 22:00. ` +
    "Pass minute bars from your first bar up to the end of your last bar.";
  assert.equal(seen(upTo(month + 600, month)), said("2026-09-30 20:00", "2026-10-01 05:59"));
  assert.equal(seen(upTo(-month + 600, -month)), said("2026-08-01 20:00", "2026-08-02 05:59"));
  assert.equal(seen([]), "no_bars: Your file of minute bars has no rows. Pass minute bars from your first bar up to the end of your last bar.");
}));

test("minute bars on a chart of days or longer: the run goes on without them, by each bar's own high and low, and the result says so", () => withFiles((file) => {
  const day = 1440, chart = file("days.csv", upTo(9).map((n) => START + n * day * MIN));
  const seen = (minutes: number[], timeframe = "1D") => {
    const [bars, words] = core("pf.seen_with_minutes(x['rows'], pf.read_bars(x['chart'], x['start'], None, x['timeframe']), x['chart'], x['fine'], x['start'], x['timeframe'], 'UTC')",
      { rows: trades([day, 2 * day]), chart, fine: file("fine.csv", minutes.map((m) => START + m * MIN)), start: START, timeframe });
    assert.deepEqual([bars.first_ms, bars.last_ms, bars.count], [START, START + 8 * day * MIN, 9]);
    return { words, minutes_end: bars.minutes_end };
  };
  const said = (minutes: number[], timeframe?: string) => seen(minutes, timeframe).words;
  const OWN = " The bars of your chart that have none were filled by their own high and low, so fills inside them can differ from TradingView's.";
  for (const timeframe of ["1D", "D", "1440"]) assert.deepEqual(said(upTo(3 * day), timeframe), [`Your minute bars end at 2026-09-03 23:59.${OWN}`]);
  assert.deepEqual(said(upTo(7 * day, 2 * day)), [`Your minute bars begin at 2026-09-03 00:00 and end at 2026-09-07 23:59.${OWN}`]);
  assert.deepEqual([said(upTo(9 * day)), said(upTo(9 * day - 30, 5))], [[], []]);
  // Where they stop inside the last bar, a trade in it is told of them. Behind an earlier end the bars follow their own prices.
  assert.deepEqual([upTo(9 * day), upTo(9 * day - 30), upTo(8 * day + 600), upTo(3 * day), upTo(3 * day + 600)].map((minutes) => seen(minutes).minutes_end), [undefined, "2026-09-09 23:29", "2026-09-09 09:59", undefined, undefined]);
  // A gap in the middle, alone and beside the ends.
  assert.deepEqual(said([...upTo(3 * day), ...upTo(9 * day, 5 * day)]), [`Your minute bars leave out 2 bars of your chart between 2026-09-04 00:00 and 2026-09-05 00:00.${OWN}`]);
  assert.deepEqual(said([...upTo(4 * day, 2 * day), ...upTo(7 * day, 5 * day)]), [`Your minute bars begin at 2026-09-03 00:00, end at 2026-09-07 23:59 and leave out the bar of your chart at 2026-09-05 00:00.${OWN}`]);
}));

test("a list that begins before the prices or goes on after them: the result says which trades can't match", () => withFiles((file) => {
  const said = (first: number, last: number, interval_ms: number | null = 15 * MIN) => core("pf.outside_the_prices(x['rows'], x['bars'], 'UTC')",
    { rows: trades([15, 30], [45, 60], [90, 120]), bars: { first_ms: START + first * MIN, last_ms: START + last * MIN, interval_ms } });
  assert.deepEqual([said(0, 120), said(15, 120), said(0, 110)], [[], [], []], "an exit inside the last bar is in the prices");
  assert.deepEqual([said(0, 105), said(0, 90)], [[], []], "a trade that begins inside the prices has its partner, wherever its other row stands: an exit, or the mark of one that is still open");
  assert.deepEqual(said(0, 80), [], "an entry inside the last bar is in the prices, too: some files have the full hour where the list has the half");
  assert.deepEqual(said(30, 75), ["The prices begin at 2026-09-01 00:30, so the first trade of your list, which begins before them, can't match. Give prices from the beginning of your test on TradingView.",
    "The prices end at 2026-09-01 01:15, so the last trade of your list, which begins after them, can't match. Give prices up to the end of your test on TradingView."]);
  assert.match(said(0, 30, null)[0]!, /^The prices end at 2026-09-01 00:30, so the last 2 trades of your list, which begin after them, can't match\. /);
  // And each of them for itself.
  const first_ms = START + 15 * MIN, near = "Entered within three bars of the range start: more history before the range may be needed.";
  assert.deepEqual([hint(0, 15, { first_ms }), hint(15, 30, { first_ms }), hint(45, 60), hint(40, 60)], ["Entered before PineForge's first bar.", near, "Entered after PineForge's last bar.", null]);
}));

test("how long the last bar is says its timeframe, not the file, where a night, closed days, a short bar or another clock can lie between any two: a trade begins inside it or behind it", () => withFiles((file) => {
  const day = 1440, hours = [570, 600, 660, 720, 780, 840, 900], days = (...n: number[]) => n.map((one) => one * day);
  const kinds: Array<[string, string, number[], number]> = [
    ["hours of a share whose day begins with half of one", "60", [...hours, ...hours.map((m) => m + day)], 60],
    ["hours of a share, the first two with a weekend between them", "60", [900, ...hours.map((m) => m + 3 * day)], 60],
    ["days of a coin from midnight in New York, one of them 23 hours long", "1D", [0, day, 2 * day - 60, 3 * day - 60], day],
    ["days of a share from a Friday on", "1D", days(0, 3, 4, 5), day],
    ["bars of three days of a share", "3D", days(0, 3, 8, 11, 16, 21), 3 * day],
    ["weeks", "W", days(0, 7, 14), 7 * day],
    ["months, of which the shortest has 28 days", "1M", days(0, 30, 61, 91), 28 * day],
    ["minutes in which somebody traded", "1", [0, 3, 5], 1],
    ["one bar alone", "240", [0], 240],
  ];
  const counted = kinds.map(([name, timeframe, opens, length]) => {
    const last = opens.at(-1)!, path = file("prices.csv", opens.map((m) => START + m * MIN));
    return [name, ...core("pf.beyond(x['rows'], pf.read_bars(x['path'], None, None, x['timeframe']))", { rows: trades([last + length - 1, last + length], [last + length, last + length + 1]), path, timeframe })];
  });
  assert.deepEqual(counted, kinds.map(([name]) => [name, 0, 1]));
}));
