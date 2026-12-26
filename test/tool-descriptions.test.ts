// The public texts of the tools that take an instrument say where its numbers come from, and say the same
// thing: the tick size and currencies are Binance's; the lot size is the caller's; and the parity check asks for what is
// missing before it runs.
// A real Client on an in-memory transport reads tools/list; the sentences below are the oracle, written out by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import type { EngineRunner } from "../src/engine.js";

const TICK =
  "The tick size and currencies of a Binance symbol come from Binance's public exchangeInfo (or from the sidecar " +
  "next to a CSV fetched by fetch_binance_ohlcv).";
const LOT =
  "The lot size is yours to give, as `syminfo.qty_step` (a script on the symbol's chart on TradingView reads it as " +
  "`syminfo.mincontract`). Without one the result says so.";
const ASKS =
  "Where one is missing, the tool runs nothing and answers `facts_needed` with the steps in which your list's sizes and " +
  "your bars' prices move, as the `syminfo` to pass on if they are the symbol's.";

async function tools() {
  const server = createServer({ mode: "local" } as unknown as EngineRunner, { imageTools: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "descriptions-test", version: "1" });
  await server.connect(b);
  await client.connect(a);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

test("backtest_pine, backtest_pine_grid and check_tradingview_parity state where the lot size and tick size come from", async () => {
  const list = await tools();
  for (const [name, sentence] of [["backtest_pine", `${TICK} ${LOT}`], ["backtest_pine_grid", `${TICK} ${LOT}`], ["check_tradingview_parity", `${TICK} ${ASKS}`]] as const) {
    const description = list.find((t) => t.name === name)!.description!;
    assert.ok(description.includes(sentence), `${name}: ${description}`);
  }
  assert.match(list.find((t) => t.name === "backtest_pine")!.description!, / `syminfo` goes over all of it\./);
  assert.match(list.find((t) => t.name === "check_tradingview_parity")!.description!,
    /needs the symbol's lot size and price step and uses only what you say: `syminfo` \(qty_step, mintick, \.\.\.\)\./);
});

test("the symbol and market arguments say the same, and why Binance's step is not taken", async () => {
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    const props = ((await tools()).find((t) => t.name === name)!.inputSchema as any).properties;
    const symbol = props.symbol.description as string;
    assert.ok(symbol.includes(`${TICK} ${LOT}`), `${name} symbol: ${symbol}`);
    assert.match(symbol, /Binance's own lot step is not taken for it: TradingView's is another one for most symbols\./);
    assert.match(props.market.description, /default; a warning says when it is assumed/);
    assert.match(props.syminfo.description, /win over what `symbol` or the CSV's sidecar gives/);
  }
});

test("fetch_binance_ohlcv says what it records, the exchange's tick and currencies, and that the lot size is not in it", async () => {
  const text = (await tools()).find((t) => t.name === "fetch_binance_ohlcv")!.description!;
  assert.match(text, /records the symbol's tick size and currencies, from Binance's public exchangeInfo, in <output_path>\.instrument\.json/);
  assert.match(text, /The lot size is not in it: give it as `syminfo\.qty_step`\./);
});

test("the README says the same sentences and names where a lot size can come from", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  for (const sentence of [TICK, LOT, ASKS]) assert.ok(readme.includes(sentence), `the README does not carry: ${sentence}`);
  assert.match(readme, /`source\.kind`[^.]*`user`[^.]*`exchange`/);
  assert.doesNotMatch(readme, /tv-grid|PINEFORGE_TV_GRID|not_on_tv|measured table|read off your trade list/);
});
