// Scripts that the running release converts into wrong values without a message, and their neighbours that are right (the converter's public
// list, https://github.com/pineforge-4pass/pineforge-codegen-oss/issues/867): the first are found with their lines, the others stay quiet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { EngineRunner } from "../src/engine.js";
import { faultWarnings } from "../src/known-faults.js";
import { requestFaults } from "../src/parity/request-faults.js";
import { HUB_CODEGEN } from "../src/release.generated.js";
import { createServer } from "../src/server.js";

const script = (...lines: string[]) => ["//@version=6", "strategy(\"x\")", ...lines].join("\n") + "\n";
const SUM = ["var float total = 0.0", "total += close"], ASK = (what: string) => `x = request.security(syminfo.tickerid, "60", ${what})`;
/** The lines that are found, each with the names of what it says. */
const found = (source: string) => requestFaults(source).map(({ line, what }) => [line, ...[...what.matchAll(/(?:asks for|reads|a setting) (\w+)/g)].map(([, name]) => name)]);

test("a request for one function of the script and nothing else, that reads a variable which the script writes again", () => {
  const [fault] = requestFaults(script(...SUM, "sum() => total", ASK("sum()")));
  assert.deepEqual(fault, {
    line: 6, what: "the request.security call asks for sum() and nothing else, and sum() reads total, which line 4 changes: it has the value of the chart's own bar and not that of the requested timeframe",
    instead: "write `total` into the call in place of `sum()`",
  });
  for (const [name, lines, line] of [
    ["it calculates with it", [...SUM, "sum() => total * 2", ASK("sum()")], 6],
    ["it calls another one that does", [...SUM, "inner() => total", "sum() => inner() + 1", ASK("sum()")], 7],
    ["its line stands below its head", [...SUM, "sum() =>", "    total * 2", ASK("sum()")], 7],
    ["a parameter", [...SUM, "sum(float more) => total + more", ASK("sum(close)")], 6],
    ["a parameter, and changed below the function alone", ["float way = close", "dir(float more) => way + more", ASK("dir(1)"), "way := open"], 5],
    ["several lines without a parameter, and changed below the function alone", ["float way = close", "dir() =>", "    float now = way", "    now", ASK("dir()"), "way := open"], 7],
    ["changed in an if", ["var float total = 0.0", "if close > open", "    total := close", "sum() => total", ASK("sum()")], 7],
    ["without var, changed above the function", ["float total = 0.0", "total := close", "sum() => total", ASK("sum()")], 6],
    ["over several lines, by name", [...SUM, "sum() => total", "x = request.security(", "     syminfo.tickerid, \"60\", // the hour", "     expression = sum(), gaps = barmerge.gaps_on)"], 6],
    ["in the middle of a statement", [...SUM, "sum() => total", "if request.security(syminfo.tickerid, \"D\", sum()) > close", "    strategy.entry(\"L\", strategy.long)"], 6],
    ["two in one line", [...SUM, "sum() => total", `${ASK("close")} + request.security(syminfo.tickerid, "240", sum())`], 6],
  ] as const) {
    assert.deepEqual(requestFaults(script(...lines)).map((one) => one.line), [line], name);
  }
  // Where the function's text can't stand in the call as it is, the way out names the function.
  assert.equal(requestFaults(script(...SUM, "sum(float more) => total + more", ASK("sum(close)")))[0]!.instead, "write what sum() calculates into the call itself");
  const [turned] = requestFaults(script("float way = close", "dir() =>", "    float now = way", "    now", ASK("dir()"), "way := open"));
  assert.match(turned!.what, /line 8 changes: in Pine it has the value of the chart's own bar there, and here it has that of the requested timeframe$/);
  assert.equal(turned!.instead, "write dir() in one line, or use way without a request");
});

test("a request in one arm of a block that reads what only another arm changes", () => {
  const HEAD = ["even = hour(time, \"UTC\") % 2 == 0", "float x = 1.0", "float asked = na"];
  for (const [name, lines, expected] of [
    ["if and else", [...HEAD, "if even", "    x := 50.0", "else", "    asked := request.security(syminfo.tickerid, \"60\", x)"], [[9, "x"]]],
    ["the other way round", [...HEAD, "if even", "    asked := request.security(syminfo.tickerid, \"60\", x + 0.5)", "else", "    x := 50.0"], [[7, "x"]]],
    ["else if, the bar before", [...HEAD, "if even", "    x := 50.0", "else if close > open", "    asked := request.security(syminfo.tickerid, \"60\", x[1])", "else", "    asked := 1.0"], [[9, "x"]]],
    ["deeper in the arm", [...HEAD, "if even", "    if close > open", "        x := 50.0", "else", "    if close < open", "        asked := request.security(syminfo.tickerid, \"60\", x)"], [[11, "x"]]],
    ["a switch", [...HEAD, "switch", "    even => x := 50.0", "    close > open =>", "        asked := request.security(syminfo.tickerid, \"60\", x)", "    => asked := 0.0"], [[9, "x"]]],
    ["a switch whose arms stand on one line each", [...HEAD, "switch", "    even => x := 50.0", "    => asked := request.security(syminfo.tickerid, \"60\", x)"], [[8, "x"]]],
    ["the same with a condition in front of the arm", [...HEAD, "switch", "    even => asked := request.security(syminfo.tickerid, \"60\", x)", "    close > open => x := 50.0", "    => asked := 0.0"], [[7, "x"]]],
    ["such a switch in the arm of an if", [...HEAD, "if even", "    x := 50.0", "else", "    switch", "        close > open => asked := request.security(syminfo.tickerid, \"60\", x)", "        => asked := 1.0"], [[10, "x"]]],
    ["a list", [...HEAD, "var levels = array.new_float()", "if even", "    levels.push(close)", "else", "    asked := request.security(syminfo.tickerid, \"60\", levels.size())"], [[10, "levels"]]],
  ] as const) assert.deepEqual(found(script(...lines)), expected, name);
  assert.match(requestFaults(script(...HEAD, "if even", "    x := 50.0", "else", "    asked := request.security(syminfo.tickerid, \"60\", x)"))[0]!.what, /which line 7 changes in another arm: it looks like it has that arm's value$/);
});

test("a setting that bears one of Pine's own names", () => {
  assert.deepEqual(found(script("month = input.int(38, \"Length\")", "int hour = input(5)", "average = ta.sma(close, month)")), [[3, "month"], [4, "hour"]]);
  assert.deepEqual(found(script("length = input.int(38, \"Length\")", "bar_index = length")), [[4, "bar_index"]]);
});

test("a result says it before all else, as long as the converter is the one that has the faults, whatever the release's number", async () => {
  const CONVERTER = "09e93490ff424fb059eeed53724720be3703d130", source = script(...SUM, "sum() => total", ASK("sum()"));
  for (const release of ["2.0.2", "9.9.8"]) {
    const [said, ...more] = faultWarnings(source, CONVERTER, release);
    assert.ok(said!.startsWith("THE FIGURES BELOW ARE PROBABLY WRONG because of line 6 of the script: the request.security call asks for sum() and nothing else, "), said);
    assert.ok(said!.endsWith(`PineForge ${release} has this fault and gives no message of its own. Write \`total\` into the call in place of \`sum()\`, and run it again. The whole list: https://github.com/pineforge-4pass/pineforge-codegen-oss/issues/867`), said);
    assert.deepEqual(more, []);
  }
  for (const other of ["0".repeat(40), null]) assert.deepEqual(faultWarnings(source, other, "9.9.9"), []);
  // The way out for a request in one arm: what it reads there, and what to write for the value that goes on.
  const arm = faultWarnings(script("var float x = 1.0", "float asked = na", "if close > open", "    x := close", "else", "    asked := request.security(syminfo.tickerid, \"60\", x)"), CONVERTER, "2.0.2");
  assert.deepEqual([arm.length, arm[0]!.split("no message of its own. ")[1]], [1, "Write the call above the block and use its value in the arm, and run it again. There it reads the variable as it was above the block, " +
    "as on TradingView: a `var` that only lines below change keeps its first value for the whole run. If you want the value that goes on, write the line that changes it above the call, too, together with its `if`. " +
    "The whole list: https://github.com/pineforge-4pass/pineforge-codegen-oss/issues/867"]);

  // Every tool that shows figures, on a server that carries this converter.
  const dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-faults-")), prices = join(dir, "prices.csv"), client = new Client({ name: "request-faults-test", version: "0.0.0" });
  try {
    writeFileSync(prices, "timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n1764567000000,1,2,0.5,1.5,10\n");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({
      mode: "docker", transpile: async () => "// cpp",
      backtest: async () => ({ engine: "pineforge", applied_runtime: { syminfo: { mincontract: 1, qty_step: 1, type: "stock" } }, summary: { total_trades: 1, net_pnl: 1 }, metrics: { all: { commission_paid: 1 } }, trades: [{ n: 1, qty: 1 }] }),
      parity: async () => ({ ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 1, unmatched_tradingview: 0, unmatched_pineforge: 0, mismatches: [], warnings: ["one of the core's"] }),
    } as unknown as EngineRunner, { imageTools: false }).connect(b);
    await client.connect(a);
    const syminfo = { type: "stock", qty_step: 1, mintick: 0.01 }, expected = HUB_CODEGEN === CONVERTER;
    for (const [name, args] of [["backtest_pine", { source }], ["backtest_pine_grid", { source, overrides: { slippage: [1] } }], ["check_tradingview_parity", {
      pine: source, symbol: "NASDAQ:XYZ", timeframe: "15", range_start: "2020-01-01", chart_timezone: "UTC",
      tradingview_trades: "Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD\n1,Exit long,2026-01-02 00:30,close,102,1,0.25\n1,Entry long,2026-01-02 00:15,open,100,1,0.25\n",
    }]] as const) {
      const r = await client.callTool({ name, arguments: { ...args, ohlcv_csv_path: prices, syminfo } }), text = (r.content as Array<{ text: string }>).at(-1)!.text;
      assert.equal(r.isError ?? false, false, text);
      assert.equal(String(JSON.parse(text).warnings?.[0]).startsWith("THE FIGURES BELOW ARE PROBABLY WRONG because of line 6"), expected, name);
    }
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what is right stays quiet", () => {
  for (const [name, lines] of [
    ["the variable itself", [...SUM, "sum() => total", ASK("total")]],
    ["something beside the function", [...SUM, "sum() => total", ASK("sum() + 0")]],
    ["the function twice", [...SUM, "sum() => total", ASK("sum() - sum()")]],
    ["a tuple", [...SUM, "sum() => total", "[x, y] = request.security(syminfo.tickerid, \"60\", [sum(), close])"]],
    // Played on the released engine: a function of several lines has the requested timeframe's value, also inside another one or around one.
    ["several lines", [...SUM, "sum() =>", "    float twice = total * 2", "    twice", ASK("sum()")]],
    ["several lines and a parameter", [...SUM, "sum(float more) =>", "    float twice = total * 2", "    twice + more", ASK("sum(1)")]],
    ["one line that calls one of several", [...SUM, "inner() =>", "    float twice = total * 2", "    twice", "sum() => inner() + 1", ASK("sum()")]],
    ["several lines that call one of one line", [...SUM, "inner() => total", "sum() =>", "    float twice = inner() * 2", "    twice", ASK("sum()")]],
    ["a function that reads no such variable",[...SUM, "half = close / 2", "sum(float v) => v + half", ASK("sum(close)")]],
    ["a parameter or a name of its own that is called so", [...SUM, "sum(float total) => total * 2", "other() =>", "    float total = close", "    total", ASK("sum(close)"), "y = request.security(syminfo.tickerid, \"60\", other())"]],
    ["written below the function alone, without var: the chart's value is Pine's as well", ["int way = -1", "dir() => way", "if close > open", "    way := 1", ASK("dir()")]],
    ["a function outside of a request", [...SUM, "sum() => total", "x = sum()", "y = request.security(syminfo.tickerid, \"60\", close)"]],
    ["in a comment and in a text", [...SUM, "sum() => total", `// ${ASK("sum()")}`, "label.new(bar_index, close, \"request.security(a, b, sum())\")"]],
    ["the request above the block", ["float x = 1.0", "above = request.security(syminfo.tickerid, \"60\", x)", "if close > open", "    x := 50.0", "else", "    y = above"]],
    ["its own arm has written it", ["float x = 1.0", "if close > open", "    x := 50.0", "else", "    x := 20.0", "    y = request.security(syminfo.tickerid, \"60\", x)"]],
    ["another block has written it", ["float x = 1.0", "if close > open", "    x := 50.0", "if close < open", "    y = request.security(syminfo.tickerid, \"60\", x)"]],
    ["a switch on one line each, in which nobody writes what it reads", ["float x = 1.0", "x := 50.0", "y = switch", "    close > open => request.security(syminfo.tickerid, \"60\", x)", "    => 0.0"]],
    ["a function of one line that asks", ["float x = 1.0", "x := 50.0", "asks(float more) => request.security(syminfo.tickerid, \"60\", x)"]],
    ["a loop is no arm", ["float x = 1.0", "for i = 0 to 3", "    x := 50.0", "    y = request.security(syminfo.tickerid, \"60\", x)"]],
    ["names that only begin so, or are worked out", ["monthLength = input.int(38)", "dayofweek = input.int(3)", "length = input.int(4)", "month = length * 2", "x = month + hour"]],
    ["nothing at all", []],
  ] as Array<[string, string[]]>) assert.deepEqual(requestFaults(script(...lines)), [], name);
});
