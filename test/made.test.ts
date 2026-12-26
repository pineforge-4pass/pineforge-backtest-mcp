// The made market of the plays on the real engine (test/fixtures/made.ts) is what it says: the same bytes everywhere, whole
// bars in steps of 0.01, and a list of trades that the parity tool reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BARS, FIRST_MS, LAST_MS, listOfTrades, madeBars } from "./fixtures/made.js";
import { exportSpan, lotOfList, parseCsv, priceStep } from "../src/parity/index.js";

test("the made bars: the same bytes on every machine, contiguous, each bar whole, prices in steps of 0.01", () => {
  const csv = madeBars();
  assert.equal(createHash("sha256").update(csv).digest("hex"), "4f28faf9c6e3041b0124bfde5e78e7ee44524f5297f8dba1c2decd5af8f10f18");
  const rows = parseCsv(csv).slice(1).map((row) => row.map(Number));
  assert.deepEqual([rows.length, rows[0]![0], rows.at(-1)![0]], [BARS, FIRST_MS, LAST_MS]);
  const step = priceStep();
  for (const [i, [t, open, high, low, close, volume]] of rows.entries()) {
    assert.equal(t, FIRST_MS + i * 14_400_000);
    assert.ok(low! > 1000 && low! <= Math.min(open!, close!) && high! >= Math.max(open!, close!) && volume! > 0, `bar ${i}`);
    for (const price of [open, high, low, close]) step.add(String(price));
  }
  assert.equal(step.value(), 0.01);
});

test("the list of trades: two rows a trade, the exit first, sizes as plain decimals, as the parity tool reads a TradingView export", () => {
  const lots = 1692 * 0.0001; // as the engine floors to a lot size
  assert.notEqual(lots, 0.1692);
  const list = listOfTrades([
    { entry_time: FIRST_MS, exit_time: FIRST_MS + 14_400_000, entry_price: 50000.5, exit_price: 50100, qty: 0.19998, pnl: 9.897 },
    { entry_time: FIRST_MS + 28_800_000, exit_time: LAST_MS, entry_price: 49000, exit_price: 48000.25, qty: lots, pnl: -169.22 },
  ]);
  const rows = parseCsv(list);
  assert.deepEqual(rows.slice(1, 3), [
    ["1", "Exit long", "2025-10-04 04:00", "Close entry(s) order Long", "50100", "0.19998", "9.90"],
    ["1", "Entry long", "2025-10-04 00:00", "Long", "50000.5", "0.19998", "9.90"],
  ]);
  assert.deepEqual(rows.slice(3).map((row) => row[5]), ["0.1692", "0.1692"]);
  assert.equal(lotOfList(list), 0.00001);
  assert.equal(exportSpan(list, "UTC").firstEntryMs, FIRST_MS);
});
