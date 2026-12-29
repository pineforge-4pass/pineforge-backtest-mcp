// What check_tradingview_parity says of a grade must be what the grader held against: prices and profits in ticks where
// the instrument is known, as shares where it is not, and the size of each trade. The real grader (parity/vendor) grades
// a made list in TradingView's form against the same list with one thing changed; the driver's answer is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseCsv, toCsv } from "../src/parity/csv.js";
import { formatParityResult } from "../src/parity/format.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const EXIT = 2031.5;
/** Five made trades, one closing bar. */
const TV = toCsv([
  ["Trade number", "Type", "Date and time", "Signal", "Price USDT", "Size (qty)", "Net PnL USDT"],
  ...([["08:15", 2000], ["09:15", 1990], ["10:15", 2010], ["11:15", 2005.5], ["12:15", 1995.25]] as const).flatMap(([time, price], i) => [
    [`${i + 1}`, "Exit long", "2025-04-01 08:00", "close all", `${EXIT}`, "1", `${EXIT - price}`],
    [`${i + 1}`, "Entry long", `2025-03-31 ${time}`, "add", `${price}`, "1", `${EXIT - price}`],
  ]),
]);
const UNITS = { mintick: 0.01, pointvalue: 1, qty_step: 0.001 };
/** Since engine 2.1.0 the grader compares every trade, and that alone decides "excellent". */
const EVERY_TRADE = readFileSync(new URL("../parity/vendor/verify_corpus.py", import.meta.url), "utf8").includes("\ndef compare_every_trade(");

const GRADE = `
import json, sys, tempfile
from datetime import timezone
from pathlib import Path
sys.path.insert(0, "parity")
import pf_parity as pf
case = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as folder:
    jail = Path(folder)
    meta = {"tv_trades_csv_tz": "UTC", "runtime_overrides": case["units"]}
    for name, text in (("tv_trades.csv", case["tv"]), ("engine_trades.csv", case["engine"]), ("inputs.json", json.dumps(meta))):
        (jail / name).write_text(text)
    r = pf.vc.analyze_strategy(jail)
    thresh = pf.vc.parity_for_profile(r.profile)
    money_tick = case["units"]["mintick"] * case["units"]["pointvalue"] if case["units"] else None
    items, counts, _ = pf.build_mismatches(r, pf.replay(jail, meta, timezone.utc), thresh, timezone.utc, case["edges"], None, None, money_tick)
    print(json.dumps({"tier": r.label, "checks": {c["name"]: c for c in pf.build_checks(r, thresh)}, "items": items, "counts": counts}))
`;

/** The grade of the list against itself with `change` made to every row of the other side; `edges`: where the prices of the run begin and end. */
function grade(change: (row: Record<string, number>) => Record<string, number>, units: Record<string, number> = UNITS, edges: object = {}) {
  const rows = parseCsv(TV);
  const at = (name: string) => rows[0]!.indexOf(name);
  const columns = { price: at("Price USDT"), qty: at("Size (qty)"), pnl: at("Net PnL USDT") };
  const engine = rows.map((r, i) => {
    if (i === 0 || r.length < 5) return r;
    const values = change({ price: Number(r[columns.price]), qty: Number(r[columns.qty]), pnl: Number(r[columns.pnl]), entry: r[1]!.startsWith("Entry") ? 1 : 0 });
    const out = [...r];
    for (const [k, c] of Object.entries(columns)) out[c] = String(Number(values[k]!.toFixed(6)));
    return out;
  });
  const r = spawnSync("python3", ["-c", GRADE], { cwd: root, input: JSON.stringify({ tv: TV, engine: toCsv(engine), units, edges }), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as { tier: string; checks: Record<string, any>; items: any[]; counts: Record<string, number> };
}

test("the same list: excellent, each check in the unit it was made in", () => {
  const g = grade((row) => row);
  assert.equal(g.tier, "excellent");
  assert.deepEqual(g.checks["entry price p90"], { name: "entry price p90", value: 0, ticks: 0, excellent: "<= 0.5 ticks", strong: "<= 5 ticks", pass_excellent: true, pass_strong: true });
  assert.deepEqual([g.checks["exit price p90"].strong, g.checks["P&L p90"].strong], ["<= 25 ticks", "<= 50 ticks"]);
  assert.deepEqual(g.checks["position size"], { name: "position size", value: 0, excellent: "0 mismatches", strong: "< 6% of the trades", pass_excellent: true, pass_strong: true });
  assert.deepEqual([g.items, g.counts.deviating_pairs], [[], 0]);
});

test("every size 1% off at the same prices: the size is what fails, in the checks and in each trade's hint", () => {
  const g = grade((row) => ({ ...row, qty: row.qty! * 0.99, pnl: row.pnl! * 0.99 }));
  assert.equal(g.tier, "weak");
  assert.deepEqual([g.checks["entry price p90"].pass_excellent, g.checks["exit price p90"].pass_excellent], [true, true]);
  const { value, pass_excellent, pass_strong } = g.checks["position size"];
  assert.deepEqual([value, pass_excellent, pass_strong], [5, false, false]);
  assert.equal(g.counts.deviating_pairs, 5);
  for (const m of g.items) assert.match(m.hint, /^Position size differs by 1%: check the order size, initial capital, pyramiding settings and the range start\.$/);
});

test("entries one tick off: the check says one tick against half a tick, and the trades are listed", () => {
  const g = grade((row) => ({ ...row, price: row.price! + 0.01 * row.entry! }));
  assert.equal(g.tier, "strong");
  const { ticks, excellent, pass_excellent, pass_strong } = g.checks["entry price p90"];
  assert.ok(Math.abs(ticks - 1) < 1e-9, `${ticks} ticks`);
  assert.deepEqual([excellent, pass_excellent, pass_strong], ["<= 0.5 ticks", false, true]);
  assert.equal(g.counts.deviating_pairs, 5);
});

test("a pair with another exit because the prices or the minute bars end before TradingView's: each hint says so", () => {
  const at = (time: string) => Date.parse(`${time}:00Z`), hints = (edges: object, share = 1) =>
    [...new Set(grade((row) => ({ ...row, qty: row.qty! * share, price: row.entry ? row.price! : EXIT - 20, pnl: row.pnl! - 20 }), UNITS, edges).items.map((m) => m.hint))];
  const minutes = { last_ms: at("2025-04-01 08:00"), minutes_end: "2025-04-01 08:04" }, interval_ms = 900_000;
  for (const last of ["2025-03-31 18:00", "2025-04-01 07:45"]) assert.deepEqual(hints({ last_ms: at(last), interval_ms }), ["TradingView's exit is after PineForge's last bar. Give prices up to there."]);
  assert.deepEqual(hints({ last_ms: at("2025-04-01 07:45"), interval_ms, lacks: "minute bars" }), ["TradingView's exit is after PineForge's last bar. Give minute bars up to there."], "the prices go on there");
  assert.deepEqual(hints({ ...minutes, interval_ms }), ["Your minute bars end at 2025-04-01 08:04, in a bar of this trade."]);
  // Prices that go on up to the exit explain nothing, and neither do minutes that end in a later bar.
  for (const edges of [{}, { last_ms: at("2025-04-01 08:00"), interval_ms }, { last_ms: at("2025-04-01 07:50"), interval_ms }, { ...minutes, last_ms: at("2025-04-01 12:00"), interval_ms }]) assert.deepEqual(hints(edges), [null]);
  assert.match(hints(minutes, 0.99).join(), /^Position size differs by 1%: /, "another size has its own reason");
});

test("without the instrument's units the checks are shares, as the grader judged them", () => {
  const g = grade((row) => ({ ...row, price: row.price! + 0.01 * row.entry! }), {});
  const { ticks, excellent, strong, pass_excellent } = g.checks["entry price p90"];
  assert.deepEqual([ticks, excellent, strong, pass_excellent], [undefined, "< 0.01%", "< 0.1%", true]);
});

test("where the grader compares every trade, a check says how many differ and names the first, in the grader's words", () => {
  const check = (value: string, different: number) =>
    EVERY_TRADE ? { name: "every trade", value, different, of: 5, excellent: "the same trades", pass_excellent: different === 0 } : undefined;
  const same = grade((row) => row);
  assert.deepEqual([same.tier, same.checks["every trade"]],
    ["excellent", check("all 5 trades of TradingView's list are in ours, with the same bars, prices and sizes, and no other", 0)]);
  // One tick is within every other limit where nobody says how large a tick is: this check alone tells why the list isn't excellent.
  const off = grade((row) => ({ ...row, price: row.price! + 0.01 * row.entry! }), {});
  const said = "5 of 5 trades differ. The first: TradingView's trade 1, long, entered 2025-03-31 08:15: entry price 2000, ours 2000.01";
  assert.deepEqual([off.tier, off.checks["every trade"]], [EVERY_TRADE ? "strong" : "excellent", check(said, 5)]);
  const text = formatParityResult({ ok: true, tier: off.tier, checks: Object.values(off.checks) }, { retention: "" });
  assert.equal(text.includes(`| every trade | ${said} | the same trades | - | - | below excellent |`), EVERY_TRADE, text);
});

test("a run that traded before TradingView did says that the range starts too early", () => {
  // The harness's own sentence (parity/vendor/run_strategy.py), under the word it prints it with.
  const py = ["import json, sys", "sys.path[:0] = ['parity', 'parity/vendor']", "import pf_parity as pf, run_strategy as rs",
    "first = 1764547200000  # TradingView's first entry, 2025-12-01 00:00 UTC",
    "said = [rs._tv_early_entry([{'entry_time': first + ms}, {'entry_time': first}], first) for ms in (-900000, 0)]",
    "print(json.dumps([pf.early_start_warnings([f'emit-window: {s}'] if s else ['range-end: none']) for s in said]))"].join("\n");
  const r = spawnSync("python3", ["-c", py], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [
    ["PineForge's run entered at 2025-11-30 23:45 UTC, before TradingView's first entry at 2025-12-01 00:00 UTC: TradingView's backtest " +
      "probably began later than the range start. Set the range start to its first bar; earlier trades change the position sizes."],
    [],
  ]);
});

test("a Pine input may have any name: one that the grader reads for itself never reaches the grader's file, and the strategy gets the inputs of the call alone", () => {
  const names = ["mintick", "point_value", "qty_step", "tv_history_tick_reference", "tv_served_range_ms", "aux_security_finer_input_tf", "ohlcv_csv", "Fast Length"];
  const py = ["import json, sys, tempfile, types", "from pathlib import Path", "sys.path[:0] = ['parity', 'parity/vendor']", "import pf_parity as pf, run_strategy as rs",
    "inputs = {name: 5 for name in json.load(sys.stdin)}", "req = {'inputs': inputs, 'timeframe': '15', 'range_start_ms': 1}",
    "meta = {**pf.build_meta(req, 'utc'), 'ohlcv_csv': '/in/ohlcv.csv'}",
    // The harness as the core starts it: its main() alone is another one here, which shows what a strategy would get.
    "jail = tempfile.mkdtemp()", "(Path(jail) / 'given_inputs.json').write_text(json.dumps(pf.given_inputs(req)))", "got = []",
    "rs.main = lambda: got.append([sys.argv[1:], rs.Strategy.corpus_inputs(None, meta)])", "sys.argv = ['-c', 'parity/vendor/run_strategy.py', jail, '--so-name', 'x.so']",
    "try: exec(pf.RUN, {})", "except SystemExit: pass",
    "print(json.dumps([[name for name in inputs if meta.get(name) == 5], got[0][0][1:], got[0][1]]))"].join("\n");
  const r = spawnSync("python3", ["-c", py], { cwd: root, input: JSON.stringify(names), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [["Fast Length"], ["--so-name", "x.so"], Object.fromEntries(names.map((name) => [name, "5"]))]);
});
