/** Real-engine magnifier regressions over MCP stdio; Binance is a stand-in (binance-stub.ts). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binanceStub } from "./binance-stub.js";
import { callParity, connect } from "./client.js";

const start = Date.UTC(2026, 8, 1);
const header = "timestamp,open,high,low,close,volume\n";
const chartFrom = (start: number) => header + Array.from({ length: 3 }, (_, i) =>
  `${start + i * 900_000},100,${i === 2 ? 120 : 101},99,100,15\n`).join("");
const fineFrom = (start: number) => Array.from({ length: 45 }, (_, i) =>
  `${start + i * 60_000},100,${i === 36 ? 120 : 101},99,100,1\n`);
const chart = chartFrom(start);
const fineRows = fineFrom(start);
const pine = `//@version=6
strategy("tail", use_bar_magnifier=((true)), initial_capital=10000, default_qty_type=strategy.fixed, default_qty_value=1)
if bar_index == 0
    strategy.entry("L", strategy.long)
strategy.exit("X", "L", limit=110)
`;
const args = {
  pine,
  tradingview_trades: "Trade #,Type,Date and time,Signal,Price USDT,Size (qty),Net P&L USDT\n" +
    "1,Exit long,2026-09-01 00:30,X,110,1,10\n1,Entry long,2026-09-01 00:15,L,100,1,10\n",
  timeframe: "15", chart_timezone: "UTC", range_start: new Date(start).toISOString(),
  range_end: new Date(start + 1_800_000).toISOString(), ohlcv_csv: chart, syminfo: { qty_step: 1, mintick: 1 },
};
const harnessLog = (data: Record<string, unknown> | undefined) =>
  ((data?.window as { harness_log?: string[] } | undefined)?.harness_log ?? []).join("\n");

test("the magnifier reads the final chart bar's tail; user feeds and missing-feed warning", async () => {
  const client = await connect();
  const dir = mkdtempSync(join(tmpdir(), "CHECK-OWN-local-fix2-magnifier-"));
  try {
    const full = await callParity(client, { ...args, magnifier_ohlcv_csv: header + fineRows.join("") });
    console.log(`full 45-minute feed: ${full.data?.tier}; ${harnessLog(full.data)}`);
    assert.equal(full.data?.tier, "excellent", full.text);
    assert.match(harnessLog(full.data), /magnifier: declared:/);
    assert.doesNotMatch(full.formatted, /ran without one/);

    const path = join(dir, "fine.csv");
    writeFileSync(path, header + fineRows.slice(0, 31).join(""));
    const cut = await callParity(client, { ...args, magnifier_ohlcv_csv_path: path });
    console.log(`truncated 31-minute feed: ${cut.data?.tier}`);
    assert.equal(cut.data?.tier, "moderate", cut.text);
    assert.match(harnessLog(cut.data), /magnifier: declared:/);
    // The run closes the trade where the minutes end, so it has its partner with another exit, and the pair says why.
    assert.deepEqual((cut.data?.mismatches as any[]).map((m) => [m.kind, m.hint]), [["deviating_pair", "Your minute bars end at 2026-09-01 00:30, in a bar of this trade."]], cut.formatted);

    const tvFine = "time,open,high,low,close,Volume\n" + fineRows.map((row) => {
      const [ms, ...rest] = row.trim().split(",");
      return [Number(ms) / 1000, ...rest].join(",") + "\n";
    }).join("");
    writeFileSync(path, tvFine);
    const converted = await callParity(client, { ...args, magnifier_ohlcv_csv_path: path });
    assert.equal(converted.data?.tier, "excellent", converted.text);
    assert.deepEqual(converted.data?.metrics, full.data?.metrics);

    const missing = await callParity(client, args);
    assert.equal(missing.data?.ok, true, missing.text);
    assert.match(harnessLog(missing.data), /magnifier: declared-not-run:/);
    assert.match(missing.formatted, /declares the bar magnifier but ran without one.*fills inside bars may differ from TradingView's/);
    console.log(`missing feed: warning shown; ${harnessLog(missing.data)}`);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("minute bars that end before the chart's: the grade goes as far as they do, and never speaks for the rest", async () => {
  const bars = 9, high = (bar: number) => (bar === 2 || bar === 7 ? 120 : 101), last = new Date(start + (bars - 1) * 900_000).toISOString();
  const minutes = (until: number) => header + Array.from({ length: until * 15 }, (_, i) => `${start + i * 60_000},100,${i % 15 === 6 ? high(Math.floor(i / 15)) : 101},99,100,1\n`).join("");
  const twice = { ...args, range_end: undefined, pine: pine.replace("if bar_index == 0", "if bar_index == 0 or bar_index == 5"),
    ohlcv_csv: header + Array.from({ length: bars }, (_, i) => `${start + i * 900_000},100,${high(i)},99,100,15\n`).join("") };
  const client = await connect();
  try {
    for (const [until, range_end, tier, said, warned] of [
      [bars, undefined, "excellent", / Not compared: the one that the strategy makes after it\.$/, /^The strategy makes one more trade /],
      [bars, last, "moderate", / Compared: every trade from 2026-09-01 00:00 to 2026-09-01 02:00; your list has 1\.$/, /^The strategy makes one more trade /],
      [3, undefined, "excellent", / The strategy makes no other trade on these bars, which end on 2026-09-01 00:30\.$/, /^Your minute bars end at 2026-09-01 00:44, /],
      [3, last, "excellent", / Compared: every trade from 2026-09-01 00:00 to 2026-09-01 00:30; your list has 1\.$/, /^Your minute bars end at 2026-09-01 00:44, /],
    ] as const) {
      const out = await callParity(client, { ...twice, range_end, magnifier_ohlcv_csv: minutes(until) });
      console.log(`minute bars for ${until} of ${bars}, range end ${range_end ?? "not given"}: ${out.data?.tier}`);
      assert.equal(out.data?.tier, tier, out.formatted);
      assert.match(String(out.data?.tier_meaning), said);
      assert.equal((out.data?.warnings as string[]).filter((w) => warned.test(w)).length, 1, out.formatted);
    }
  } finally {
    await client.close();
  }
});

/** Nine quarter hours with the two trades of a list in them, and the minutes of the bars in `kept`, moved by so many days. */
const NINE = Array.from({ length: 9 }, (_, i) => i), high = (bar: number) => (bar === 2 || bar === 7 ? 120 : 101), at = (bar: number) => new Date(start + bar * 900_000).toISOString().slice(0, 16).replace("T", " ");
const minutesOf = (kept: number[], days = 0) => header + kept.flatMap((bar) => Array.from({ length: 15 }, (_, i) => `${start + days * 86_400_000 + (bar * 15 + i) * 60_000},100,${i === 6 ? high(bar) : 101},99,100,1\n`)).join("");
const twoTrades = { ...args, syminfo: { ...args.syminfo, type: "crypto" }, range_end: new Date(start + 8 * 900_000).toISOString(), pine: pine.replace("if bar_index == 0", "if bar_index == 0 or bar_index == 5"),
  ohlcv_csv: header + NINE.map((i) => `${start + i * 900_000},100,${high(i)},99,100,15\n`).join(""),
  tradingview_trades: "Trade #,Type,Date and time,Signal,Price USDT,Size (qty),Net P&L USDT\n" + [[1, 2], [6, 7]].map(([entry, exit], i) => `${i + 1},Exit long,${at(exit!)},X,110,1,10\n${i + 1},Entry long,${at(entry!)},L,100,1,10\n`).join("") };

test("minute bars that leave out bars of the chart: the result says how many and where", async () => {
  const client = await connect();
  try {
    const whole = await callParity(client, { ...twoTrades, magnifier_ohlcv_csv: minutesOf(NINE) });
    assert.deepEqual([whole.data?.tier, whole.data?.warnings], ["excellent", []], whole.formatted);
    const gap = await callParity(client, { ...twoTrades, magnifier_ohlcv_csv: minutesOf(NINE.filter((bar) => bar < 3 || bar > 5)) });
    console.log(`minute bars without three bars in the middle: ${gap.data?.tier}`);
    assert.notEqual(gap.data?.tier, "excellent", gap.formatted);
    assert.deepEqual((gap.data?.warnings as string[]).filter((w) => w.startsWith("Your minute bars")), ["Your minute bars leave out 3 bars of your chart between 2026-09-01 00:45 and 2026-09-01 01:15. " +
      "With the bar magnifier a run leaves them out, too, so trades from there on can differ. Pass minute bars without a gap to compare all of it."], gap.formatted);
  } finally {
    await client.close();
  }
});

test("minute bars that end before a trade leaves, while the prices go on: the pair asks for minute bars, not for prices", async () => {
  const client = await connect();
  try {
    const cut = await callParity(client, { ...twoTrades, magnifier_ohlcv_csv: minutesOf(NINE.slice(0, 7)) });
    console.log(`minute bars that end before the second trade leaves: ${cut.data?.tier}`);
    assert.deepEqual((cut.data?.mismatches as any[]).map((m) => [m.kind, m.tradingview.trade, m.hint]), [["deviating_pair", 2, "TradingView's exit is after PineForge's last bar. Give minute bars up to there."]], cut.formatted);
  } finally {
    await client.close();
  }
});

test("minute bars of another month, or a file without a row: the refusal names the minute bars, not the chart's", async () => {
  const client = await connect();
  try {
    for (const [days, from, to] of [[30, "2026-10-01 00:00", "2026-10-01 02:14"], [-31, "2026-08-01 00:00", "2026-08-01 02:14"]] as const) {
      const other = await callParity(client, { ...twoTrades, magnifier_ohlcv_csv: minutesOf(NINE, days) });
      console.log(`minute bars of another month: ${other.data?.error}`);
      assert.deepEqual([other.data?.error, other.data?.message], ["no_bars", `None of your minute bars lies in a bar of your chart: they go from ${from} to ${to}, and your chart from 2026-09-01 00:00 to 2026-09-01 02:00. ` +
        "Pass minute bars from your first bar up to the end of your last bar."]);
    }
    const none = await callParity(client, { ...twoTrades, magnifier_ohlcv_csv: header });
    console.log(`minute bars without a row: ${none.data?.error}: ${none.data?.message}`);
    assert.deepEqual([none.data?.error, none.data?.message], ["no_bars", "Your file of minute bars has no rows. Pass minute bars from your first bar up to the end of your last bar."]);
  } finally {
    await client.close();
  }
});

test("a chart of days whose minute bars end early: the run goes on by the bars' own prices, so every trade counts, and the result says where fills are less sure", async () => {
  const day = 86_400_000, bars = 9, high = (bar: number) => (bar === 2 || bar === 7 ? 120 : 101), date = (bar: number) => new Date(start + bar * day).toISOString().slice(0, 16).replace("T", " ");
  const minutes = (count: number) => header + Array.from({ length: count }, (_, i) => `${start + i * 60_000},100,${i % 1440 === 600 ? high(Math.floor(i / 1440)) : 101},99,100,1\n`).join("");
  const list = (count: number) => "Trade #,Type,Date and time,Signal,Price USDT,Size (qty),Net P&L USDT\n" + [[1, 2], [6, 7]].slice(0, count).map(([entry, exit], i) =>
    `${i + 1},Exit long,${date(exit!)},X,110,1,10\n${i + 1},Entry long,${date(entry!)},L,100,1,10\n`).join("");
  const days = { ...args, pine: pine.replace("if bar_index == 0", "if bar_index == 0 or bar_index == 5"), timeframe: "1D", magnifier_ohlcv_csv: minutes(3 * 1440),
    ohlcv_csv: header + Array.from({ length: bars }, (_, i) => `${start + i * day},100,${high(i)},99,100,1440\n`).join("") };
  const client = await connect(), last = new Date(start + (bars - 1) * day).toISOString();
  try {
    for (const [count, range_end, counts, said] of [
      [2, last, ["excellent", 2, 0, 0], ` Compared: every trade from ${date(0)} to ${date(8)}; your list has 2.`],
      [1, last, ["moderate", 1, 0, 1], ` Compared: every trade from ${date(0)} to ${date(8)}; your list has 1.`],
      [1, undefined, ["excellent", 1, 0, 0], " Not compared: the one that the strategy makes after it."],
    ] as const) {
      const out = await callParity(client, { ...days, tradingview_trades: list(count), range_end });
      assert.deepEqual([out.data?.tier, out.data?.matched, out.data?.unmatched_tradingview, out.data?.unmatched_pineforge], counts, out.formatted);
      assert.ok(String(out.data?.tier_meaning).endsWith(said), String(out.data?.tier_meaning));
      assert.equal((out.data?.warnings as string[]).filter((w) => w === `Your minute bars end at ${new Date(start + 3 * day - 60_000).toISOString().slice(0, 16).replace("T", " ")}. The bars of your chart that have none were ` +
        "filled by their own high and low, so fills inside them can differ from TradingView's.").length, 1, out.formatted);
      assert.doesNotMatch(out.formatted, /after PineForge's last bar/);
    }
    // The minutes stop in the middle of the last day, and the second trade leaves behind them: the run has it still open, and the pair says why.
    const inside = await callParity(client, { ...days, tradingview_trades: list(2), range_end: new Date(start + 7 * day).toISOString(), ohlcv_csv: days.ohlcv_csv.split("\n").slice(0, 9).join("\n") + "\n", magnifier_ohlcv_csv: minutes(7 * 1440 + 300) });
    assert.deepEqual((inside.data?.mismatches as any[]).map((m) => [m.kind, m.tradingview.trade, m.hint]), [["deviating_pair", 2, `Your minute bars end at ${date(7).slice(0, 10)} 04:59, in a bar of this trade.`]], inside.formatted);
  } finally {
    await client.close();
  }
});

test("a script that declares the magnifier has its chart and 1-minute bars fetched from Binance, however it declares it", async () => {
  const day = Date.UTC(2025, 2, 31);
  const binance = await binanceStub({ "15m": chartFrom(day), "1m": header + fineFrom(day).join("") });
  const request = { ...args, ohlcv_csv: undefined, symbol: "BINANCE:ETHUSDT.P", range_start: "2025-03-31T00:00:00Z", range_end: "2025-03-31T00:30:00Z",
    tradingview_trades: args.tradingview_trades.replaceAll("2026-09-01", "2025-03-31") };
  const variants: Array<[string, string]> = [
    ["ordinary title", pine],
    // codegen 1.0.1 accepts it and still reads it as declaring the magnifier.
    ["multiline triple-quoted title", pine.replace('"tail"', '"""the\ntail"""')],
    // Set through a constant: the text does not show it, the compiled strategy says it.
    ["a constant that is true", pine.replace("strategy(", "fine = true\nstrategy(").replace("((true))", "fine")],
  ];
  assert.ok(variants[2]![1].includes('fine = true\nstrategy("tail", use_bar_magnifier=fine,'));
  const client = await connect({ env: binance.env });
  try {
    const tiers: unknown[] = [];
    for (const [label, pine] of variants) {
      const out = await callParity(client, { ...request, pine });
      assert.equal(out.data?.ok, true, out.text);
      assert.match(harnessLog(out.data), /magnifier: declared:.*input_tf=1.*magnifier on/, label);
      assert.match(String(out.data?.bars_source), /Binance.*15m/);
      assert.match(String(out.data?.magnifier_bars_source), /Binance.*1m/, label);
      assert.doesNotMatch(out.formatted, /ran without one|Your minute bars/);
      const alone = await callParity(client, { ...request, pine, range_end: undefined }); // the server's own padding is nobody's price file
      assert.equal(alone.data?.tier, "excellent", alone.formatted);
      assert.doesNotMatch(alone.formatted, /Your minute bars/);
      tiers.push([out.data?.tier, out.data?.matched]);
      console.log(`FETCHED (${label}): tier ${out.data?.tier}, matched ${out.data?.matched}; ` +
        `${out.data?.bars_source}; magnifier ${out.data?.magnifier_bars_source}; ${harnessLog(out.data)}`);
    }
    assert.deepEqual(tiers, [["excellent", 1], ["excellent", 1], ["excellent", 1]]);
  } finally {
    await client.close();
    await binance.close();
  }
});
