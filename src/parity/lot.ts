/**
 * The step in which the sizes of a TradingView "List of trades" move: the greatest power of ten of which all of them are
 * multiples. It is told (facts.ts), never used by itself.
 *
 * TradingView floors every size to the symbol's lot size, a power of ten (0.001, 1). So the answer is the lot size or, in a
 * list with few or round sizes, a multiple of it. The engine makes the listed sizes with either: what the lot size floors
 * to t is floored to t by each multiple of the lot size that divides t.
 */

import { parseCsv } from "./csv.js";

const SIZE_COLUMNS: readonly string[] = ["Position size (qty)", "Size (qty)", "Qty"];
/** A lot size is within 1e-12..1e12, given by hand or read here. */
const POWERS = 12;

function sizesIn(csv: string): number[] {
  const [header = [], ...rows] = parseCsv(csv);
  const at = header.findIndex((name) => SIZE_COLUMNS.includes(name));
  return [...new Set(rows.map((row) => Number(row[at] || NaN)))];
}

const isMultiple = (size: number, power: number): boolean =>
  power > 0 ? size % 10 ** power === 0 : Number(size.toFixed(-power)) === size;

/** How many different sizes the list has. One alone says of the lot size only what it is a multiple of. */
export const sizesOfList = (csv: string): number => sizesIn(csv).length;

/** Undefined where the list has no column of sizes, or a size in it is no number above zero. */
export function lotOfList(csv: string): number | undefined {
  const sizes = sizesIn(csv);
  if (sizes.length === 0 || !sizes.every((size) => size > 0)) return undefined;
  for (let power = POWERS; power >= -POWERS; power--) {
    if (sizes.every((size) => isMultiple(size, power))) return Number(`1e${power}`);
  }
  return undefined;
}
