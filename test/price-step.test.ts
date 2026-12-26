// The step in which the prices of a file move (src/parity/price-step.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { priceStep } from "../src/parity/index.js";

const stepOf = (prices: string[]) => {
  const step = priceStep();
  for (const price of prices) step.add(price);
  return step.value();
};

test("the greatest step of which all prices are multiples, whatever digits the file writes", () => {
  assert.equal(stepOf(["3012.45000000", "3012.5", "3013"]), 0.05);
  assert.equal(stepOf(["3012.45000000", "3012.51", "3013"]), 0.01);
  assert.equal(stepOf(["4500.25", "4501.00", "4499.5"]), 0.25);
  assert.equal(stepOf(["0.00001234", "0.00001200"]), 0.00000002, "two prices alone: a multiple of the step");
  assert.equal(stepOf(["0.00001234", "0.00001200", "0.00001201"]), 0.00000001);
  assert.equal(stepOf(["18250", "18255", "18300"]), 5);
  assert.equal(stepOf(["1", "0.5", "10"]), 0.5);
  assert.equal(stepOf(["182.0135", "181.4402", "183.0009"]), 0.0001, "a share's prices put right for dividends: the file's step, not the exchange's");
  assert.equal(stepOf(["-37.63", "-37.60", "12.11"]), 0.01, "a price below zero is one");
});

test("each step that a market trades in comes out of a few dozen prices", () => {
  for (const [step, digits] of [[0.01, 2], [0.1, 1], [0.0001, 4], [0.00000001, 8], [0.25, 2], [0.5, 1], [0.005, 3], [1, 0], [5, 0], [0.03125, 5]] as const) {
    // a made walk, the same on every run
    let n = 40_000;
    const prices = Array.from({ length: 48 }, (_, i) => { n += ((i * 7919) % 23) - 11; return (n * step).toFixed(digits); });
    assert.equal(stepOf(prices), step, String(step));
  }
});

test("no price, or one that is no plain decimal number: no answer", () => {
  assert.equal(stepOf([]), undefined);
  assert.equal(stepOf(["0", "0.00"]), undefined);
  for (const bad of ["", "abc", "1e-5", "1,5", " 1.5", "NaN", "0.0000000000001", "182.01345825195312"]) {
    assert.equal(stepOf(["1.25", bad]), undefined, `'${bad}'`);
  }
});
