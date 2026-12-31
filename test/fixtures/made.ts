/**
 * A made market for the plays on the real engine: a year of 4-hour bars that no exchange ever printed, the same on every
 * run, a script that trades on them, and its trades as TradingView's "List of trades" has them.
 */

export const BARS = 2188;
const BAR_MS = 4 * 60 * 60_000;
export const FIRST_MS = Date.UTC(2025, 9, 4);
export const LAST_MS = FIRST_MS + (BARS - 1) * BAR_MS;

/** Prices in steps of 0.01: ten days up, ten days down, and noise. Whole cents only, so every machine makes the same bytes. */
export function madeBars(): string {
  let seed = 20261226;
  const below = (n: number): number => { // a linear congruential generator (Numerical Recipes); its high bits
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const price = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
  const rows = ["timestamp,open,high,low,close,volume"];
  let open = 5_000_000;
  for (let i = 0; i < BARS; i++) {
    const close = open + (i % 120 < 60 ? 15_000 : -15_000) + below(90_001) - 45_000;
    const high = Math.max(open, close) + below(25_000);
    const low = Math.min(open, close) - below(25_000);
    rows.push([FIRST_MS + i * BAR_MS, ...[open, high, low, close].map(price), price(10_000 + below(90_000))].join(","));
    open = close;
  }
  return rows.join("\n") + "\n";
}

/** Two averages that cross, long only, with nothing left open at the end: bar 2,100 opens on 19 September 2026. The converter has nothing to say of it, as it would of `bar_index`. */
export const MADE_PINE = `//@version=6
strategy("Made crossover", overlay = true, initial_capital = 10000, default_qty_type = strategy.percent_of_equity, default_qty_value = 100, commission_type = strategy.commission.percent, commission_value = 0.1)
fastEma = ta.ema(close, input.int(20, "Fast Length", minval = 1))
slowEma = ta.ema(close, input.int(50, "Slow Length", minval = 1))
up = ta.crossover(fastEma, slowEma)
down = ta.crossunder(fastEma, slowEma)
last = timestamp("UTC", 2026, 9, 19)
if up and time < last
    strategy.entry("Long", strategy.long)
if down or time == last
    strategy.close("Long")
`;

export interface ReportTrade { entry_time: number; exit_time: number; entry_price: number; exit_price: number; qty: number; pnl: number }

/**
 * The trades of a report as TradingView exports them, times in UTC: two rows a trade, the exit first. Its sizes are plain
 * decimals, where a report has the number itself: 1692 lots of 0.0001 are 0.16920000000000002 there.
 */
export function listOfTrades(trades: ReportTrade[]): string {
  const time = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  const size = (qty: number) => Number(qty.toPrecision(12));
  return ["Trade number,Type,Date and time,Signal,Price USDT,Size (qty),Net PnL USDT", ...trades.flatMap((t, i) => [
    [i + 1, "Exit long", time(t.exit_time), "Close entry(s) order Long", t.exit_price, size(t.qty), t.pnl.toFixed(2)].join(","),
    [i + 1, "Entry long", time(t.entry_time), "Long", t.entry_price, size(t.qty), t.pnl.toFixed(2)].join(","),
  ])].join("\n") + "\n";
}
