// The public texts of the tools that take an instrument say whose word it is, and say the same thing: a run uses what the
// caller states; what Binance's list has is told and not used; and the parity check asks for what is missing before it runs.
// A real Client on an in-memory transport reads tools/list; the sentences below are the oracle, written out by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import type { EngineRunner } from "../src/engine.js";

const TOLD =
  "What Binance's public exchangeInfo says of a Binance symbol (tick size, type, currencies, point value) is told in the " +
  "result, as the `syminfo` to pass on; no run uses it before you state it.";
const LOT =
  "The lot size is not in that list: state it as `syminfo.qty_step` (a script on the symbol's chart on TradingView reads it as " +
  "`syminfo.mincontract`). Without one the result says so.";
const HOURS =
  "For a share, a future or a currency pair state its trading hours as well: `type`, `timezone` and `session`, for a US share " +
  "`\"type\": \"stock\", \"timezone\": \"America/New_York\", \"session\": \"0930-1600\"`. Without them the market counts as one that trades round the clock, " +
  "in UTC: its days, weeks and months are cut in the wrong place, `hour` and `dayofweek` are UTC's, and the result says so.";
const ASKS =
  "Where one is missing, the tool runs nothing and answers `facts_needed` with the steps in which your list's sizes and " +
  "your bars' prices move, as the `syminfo` to pass on if they are the symbol's.";

async function said(mode: "local" | "docker") {
  const server = createServer({ mode } as unknown as EngineRunner, { imageTools: mode === "docker" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "descriptions-test", version: "1" });
  await server.connect(b);
  await client.connect(a);
  try {
    return { greeting: client.getInstructions()!, tools: (await client.listTools()).tools };
  } finally {
    await client.close();
  }
}
const tools = async () => (await said("local")).tools;

test("the greeting and each description fit into 2,048 characters: a widely used client cuts off what stands behind them", async () => {
  for (const mode of ["local", "docker"] as const) {
    const { greeting, tools } = await said(mode);
    for (const [name, text] of [["the greeting", greeting], ...tools.map((tool) => [tool.name, tool.description!])]) assert.ok(text!.length <= 2048, `${mode}, ${name}: ${text!.length}`);
  }
});

test("the greeting says of the comparison with TradingView what the README says, and no more", async () => {
  const { greeting } = await said("docker"), readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  for (const sentence of ["We ran more than 1,000 strategies on 11 markets and compared them with TradingView 11,080 times: every trade is the same.", "This says what was measured, not what any other script will do."]) {
    assert.ok(greeting.includes(sentence) && readme.includes(sentence), sentence);
  }
  assert.doesNotMatch(greeting, /probes|anomal|graded release/);
});

test("the greeting says once what the use costs, word for word as pineforge.dev does; nothing else that a tool says calls itself free or promises a coming version", async () => {
  const PRICE = "Free if you trade your own money in your own account. A company, a product or a prop-firm account needs a license (https://license.pineforge.dev).";
  for (const mode of ["local", "docker"] as const) {
    const { greeting, tools } = await said(mode);
    assert.equal(greeting.split(`What it costs, in the words for the user: "${PRICE}"`).length, 2, greeting);
    const rest = greeting.replace(PRICE, "") + JSON.stringify(tools);
    // "a free name" is one that no file has yet.
    assert.deepEqual(rest.match(/.{0,40}\bfree\b(?! name).{0,40}/gi), null);
    assert.doesNotMatch(rest, /future versions|\bthe box\b|recorded parity figures/);
  }
});

test("backtest_pine, backtest_pine_grid and check_tradingview_parity say that a run uses what you state, and what is told", async () => {
  const list = await tools();
  for (const [name, sentence] of [["backtest_pine", `${TOLD} ${LOT}`], ["backtest_pine_grid", `${TOLD} ${LOT}`], ["check_tradingview_parity", ASKS.slice(0, -1)]] as const) {
    const description = list.find((t) => t.name === name)!.description!;
    assert.ok(description.includes(sentence), `${name}: ${description}`);
  }
  assert.match(list.find((t) => t.name === "backtest_pine")!.description!, /state it in `syminfo` \(qty_step, mintick, \.\.\.\); a run uses that and nothing else\./);
  const check = list.find((t) => t.name === "check_tradingview_parity")!.description!;
  assert.match(check, /needs the symbol's lot size and price step and uses only what you say: `syminfo` \(qty_step, mintick, \.\.\.\)\./);
  assert.match(check, /for a BINANCE ticker what Binance's public exchangeInfo says of it \(price step, type, currencies, point value\) stands in the same line\./);
});

test("the three tools that run a script ask for a market's trading hours and say what the engine takes without them", async () => {
  const list = await tools();
  for (const name of ["backtest_pine", "backtest_pine_grid", "check_tradingview_parity"]) {
    const tool = list.find((t) => t.name === name)!, { syminfo } = (tool.inputSchema as any).properties;
    assert.ok(tool.description!.includes(HOURS), `${name}: ${tool.description}`);
    assert.match(syminfo.description, /timezone/, name);
    assert.doesNotMatch(syminfo.description, /timezone and session are not applied/, name);
    for (const field of ["timezone", "session", "session_holidays", "session_corrections"]) assert.ok(syminfo.properties[field].description, `${name} ${field}`);
  }
});

test("the symbol, market and syminfo arguments say the same, and why Binance's own lot step is not told as one", async () => {
  for (const name of ["backtest_pine", "backtest_pine_grid"]) {
    const props = ((await tools()).find((t) => t.name === name)!.inputSchema as any).properties;
    const symbol = props.symbol.description as string;
    assert.ok(symbol.includes(`${TOLD} ${LOT}`), `${name} symbol: ${symbol}`);
    assert.match(symbol, /Binance's own lot step is not told as one: TradingView's is another one for most symbols\./);
    assert.match(props.market.description, /default; a warning says when it is assumed/);
    assert.match(props.syminfo.description, /^What you state of the instrument, and all that a run gets of it: /);
  }
});

test("fetch_binance_ohlcv says what it records, that no run uses it by itself, and that the lot size is not in it", async () => {
  const text = (await tools()).find((t) => t.name === "fetch_binance_ohlcv")!.description!;
  assert.match(text, /records the symbol's tick size and currencies, from Binance's public exchangeInfo, in <output_path>\.instrument\.json/);
  assert.match(text, /which use nothing that you don't state\. The lot size is not in it: add it as `qty_step`\./);
});

test("each time that the parity check takes says by whose clock it counts, in the tool's own words and in the README, and the README names the change", async () => {
  const BY_THE_CHART = "by the chart's clock (`chart_timezone`) unless it has an offset";
  const { properties } = (await tools()).find((t) => t.name === "check_tradingview_parity")!.inputSchema as any;
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  for (const name of ["range_start", "range_end", "compare_from"]) {
    assert.ok(properties[name].description.includes(BY_THE_CHART), `${name}: ${properties[name].description}`);
    const row = readme.split("\n").find((line) => line.startsWith(`| \`${name}\` |`))!;
    assert.ok(row.includes(BY_THE_CHART), row);
  }
  const DAY = "a day alone is the whole of that day (today: until now)";
  assert.ok(properties.range_end.description.includes(DAY), properties.range_end.description);
  assert.ok(readme.split("\n").find((line) => line.startsWith("| `range_end` |"))!.includes(DAY));
  const plain = readme.replace(/\s+/g, " ");
  assert.match(plain, /Up to 0\.9\.55 `range_start` and `range_end` without an offset were UTC\. Times without an offset are the chart's now, [^.]*\. A day alone as `range_end` was its beginning/);
  assert.match(plain, /it is the whole of that day now, and today is taken until now\. To keep the old reading, name the time and write `Z` behind it \(`2025-04-01T00:00:00Z`\), or write `2025-04-01Z`/);
});

test("the README says the same sentences", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  for (const sentence of [TOLD, LOT, HOURS, ASKS]) assert.ok(readme.includes(sentence), `the README does not carry: ${sentence}`);
  assert.doesNotMatch(readme, /tv-grid|PINEFORGE_TV_GRID|not_on_tv|measured table|read off your trade list/);
});
