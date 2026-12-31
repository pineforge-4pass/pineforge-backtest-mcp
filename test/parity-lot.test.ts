// The lot size that a TradingView "List of trades" shows by itself (src/parity/lot.ts): the greatest power of ten of which
// every size is a multiple. What counts is that the engine makes the list's own sizes with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { factsQuestion, lotOfList, sizesOfList } from "../src/parity/index.js";

/** A list with one trade per size, exit row before entry row, as TradingView writes it. */
const list = (sizes: string[], column = "Size (qty)") => [
  `Trade number,Type,Date and time,Signal,Price USDT,${column},Net PnL USDT`,
  ...sizes.flatMap((size, i) => [`${i + 1},Exit long,2025-01-02 00:00,"close, all",10,${size},1`, `${i + 1},Entry long,2025-01-01 00:00,open,9,${size},1`]),
].join("\n");

test("the lot size is the last digit that the sizes use", () => {
  assert.equal(lotOfList(list(["0.07313", "0.08292", "0.0941"])), 0.00001);
  assert.equal(lotOfList(list(["12.5", "3", "0.25"])), 0.01);
  assert.equal(lotOfList(list(["0.00000001", "1.2"])), 0.00000001);
  assert.equal(lotOfList(list(["1e-7", "0.5"])), 0.0000001);
  assert.equal(lotOfList(list(["7", "12", "125"])), 1);
});

test("round sizes give a greater power of ten: the lot size's multiple, never a number that is none of its own", () => {
  assert.equal(lotOfList(list(["100", "300", "1200"])), 100);
  assert.equal(lotOfList(list(["0.5", "2"])), 0.1);
  assert.equal(lotOfList(list(["0.123456"])), 0.000001, "one trade: not the size itself, which would hide a size of nearly twice as much");
});

test("a list with one single size says so in the question for the lot size: it can't show more than a multiple", () => {
  const asked = (sizes: string[]) => factsQuestion({ mintick: 0.01 }, { qty_step: lotOfList(list(sizes)), sizes: sizesOfList(list(sizes)) })!.message;
  assert.match(asked(["10", "10", "10"]), / The sizes in your trade list are multiples of 10 \(all trades have one size, so the lot size can be smaller\)\. If that is the symbol's lot size, /);
  assert.match(asked(["10", "30"]), / The sizes in your trade list are multiples of 10\. If that is the symbol's lot size, /);
});

test("a size that the lot size floors to a listed one is floored to it by the answer too", () => {
  const floor = (size: number, step: number) => Math.floor(size / step + 1e-9) * step;
  for (const lot of [0.000001, 0.00001, 0.0001, 0.001, 0.01, 0.1, 1, 100]) {
    // sizes as a strategy asks for them: a tenth, a half and nine tenths of a lot over a multiple of it
    const wanted = [3, 40, 700, 12_345].flatMap((n) => [0.1, 0.5, 0.9].map((over) => (n + over) * lot));
    const listed = wanted.map((size) => Number(floor(size, lot).toPrecision(12)));
    for (const [from, to] of [[0, 12], [3, 6], [6, 9], [0, 1]] as const) {
      const answer = lotOfList(list(listed.slice(from, to).map(String)))!;
      for (let i = from; i < to; i++) {
        const got = floor(wanted[i]!, answer);
        assert.ok(Math.abs(got - listed[i]!) < lot * 1e-6, `lot ${lot}, answer ${answer}: ${wanted[i]} gives ${got}, the list has ${listed[i]}`);
      }
    }
  }
});

test("the column by each of its names; no such column, no trades, or a size that is no number above zero: no answer", () => {
  for (const column of ["Size (qty)", "Position size (qty)", "Qty"]) assert.equal(lotOfList(list(["0.25"], column)), 0.01, column);
  assert.equal(lotOfList(list(["0.25"], "Size (value)")), undefined);
  assert.equal(lotOfList(list([])), undefined);
  assert.equal(lotOfList(""), undefined);
  for (const bad of ["", "0", "-1", "1 K", "n/a", "0.0000000000001"]) assert.equal(lotOfList(list(["0.25", bad])), undefined, `'${bad}'`);
});
