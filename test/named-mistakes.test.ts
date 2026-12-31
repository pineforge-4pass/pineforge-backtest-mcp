// A mistake of the caller's is named, with what there is in its place: an argument that a tool doesn't have, an input that the script doesn't
// have, a file under another name, a row that lies out of order, a server without a network. None of them is dropped in silence.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DockerRunner, LocalRunner, type BacktestCall, type EngineRunner, type ParityCall } from "../src/engine.js";
import { inputsOf } from "../src/script-inputs.js";
import { createServer } from "../src/server.js";
import { core } from "./core.js";

/** What the converter of release 2.0.2 writes of a script's inputs, cut to the columns that count. */
const listed = (...inputs: Array<[title: string, type: string]>) => `    std::vector<::pineforge::checked_settings::Setting> _pf_settings_inputs() const {
        return {${inputs.length === 0 ? "" : "\n"}${inputs.map(([title, type]) => `            {${JSON.stringify(title)}, "${type}", ::pineforge::checked_settings::number(9), {}, 32, true, {}, "${type}"},\n`).join("")}${inputs.length === 0 ? "" : "        "}};
    }`;
const CPP = listed(["Fast length", "int"], ["Slow \"SMA\" \\ length", "int"], ["快線", "source"], ["useIt", "bool"]);
const LIST = "Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD\n1,Exit long,2026-01-02 00:30,close,102,1,0.25\n1,Entry long,2026-01-02 00:15,open,100,1,0.25\n";
const SYMINFO = { type: "stock", qty_step: 1, mintick: 0.01 }, PRICES = "timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n1764567000000,1,2,0.5,1.5,10\n";

let dir: string, client: Client;
const runs: string[] = [], lists: string[] = [], realFetch = globalThis.fetch;
const runner = {
  mode: "docker",
  transpile: async () => { runs.push("transpile"); return CPP; },
  async backtest(call: BacktestCall) {
    runs.push(readFileSync(call.csvPath, "utf8"));
    return { engine: "pineforge", applied_runtime: { syminfo: { mincontract: 1, qty_step: 1, type: "stock" } }, summary: { total_trades: 1, net_pnl: 1 }, metrics: { all: { commission_paid: 1 } }, trades: [{ n: 1, qty: 1 }] };
  },
  async parity(call: ParityCall) {
    lists.push(String(call.request.tradingview_trades_csv));
    return { ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 1, unmatched_tradingview: 0, unmatched_pineforge: 0, mismatches: [], warnings: [] };
  },
} as unknown as EngineRunner;

async function connect(engine: EngineRunner): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair(), made = new Client({ name: "named-mistakes-test", version: "0.0.0" });
  await createServer(engine, { imageTools: engine.mode === "docker" }).connect(b);
  await made.connect(a);
  return made;
}
before(async () => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-mistakes-"));
  mkdirSync(join(dir, "Data"));
  writeFileSync(join(dir, "Data", "Prices 1h.csv"), PRICES);
  writeFileSync(join(dir, "trades.csv"), LIST);
  client = await connect(runner);
});
after(async () => {
  globalThis.fetch = realFetch;
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { runs.length = 0; lists.length = 0; });

async function said(name: string, args: Record<string, unknown>, by = client): Promise<{ failed: boolean; text: string }> {
  const r = await by.callTool({ name, arguments: args });
  return { failed: r.isError === true, text: (r.content as Array<{ text?: string }>)[0]!.text! };
}
const backtest = (more: object = {}) => ({ source: "//@version=6\nstrategy(\"x\")\n", ohlcv_csv_path: join(dir, "Data", "Prices 1h.csv"), syminfo: SYMINFO, ...more });
const check = (more: object = {}) => ({ pine: "x", tradingview_trades: LIST, ohlcv_csv: PRICES, symbol: "NASDAQ:XYZ", timeframe: "15", range_start: "2020-01-01", chart_timezone: "UTC", syminfo: SYMINFO, ...more });

test("an argument that a tool doesn't have is refused by its name, with those that there are, and nothing runs", async () => {
  for (const [name, args, wrong] of [["backtest_pine", backtest({ input: { "Fast length": 5 } }), "`input`"], ["backtest_pine_grid", backtest({ overrides: { slippage: [1] }, fixed_input: {}, Inputs: {} }), "`fixed_input`, `Inputs`"], ["check_tradingview_parity", check({ timezone: "UTC" }), "`timezone`"]] as const) {
    const { failed, text } = await said(name, args);
    assert.equal(failed, true, name);
    assert.ok(text.includes(`Invalid arguments for tool ${name}: it has no argument ${wrong}, and nothing has run. Its arguments are `), text);
    const { inputSchema } = (await client.listTools()).tools.find((tool) => tool.name === name)!;
    assert.ok(text.endsWith(` ${Object.keys(inputSchema.properties!).join(", ")}.`), text);
    assert.equal(inputSchema.additionalProperties, false, "a client can see it beforehand");
  }
  assert.deepEqual([runs, lists], [[], []]);
  // Some clients send a field of their own to a tool that has none.
  assert.equal((await said("list_engine_params", { random_string: "" })).failed, false);
});

test("the titles of a script's inputs are read out of the converter's own list", () => {
  assert.deepEqual(inputsOf(CPP), ["Fast length", "Slow \"SMA\" \\ length", "快線", "useIt"]);
  assert.deepEqual(inputsOf(listed()), []);
  assert.equal(inputsOf("// some other C++"), undefined);
});

test("an input that the script doesn't have is named, with those that it has; a sweep ends with it, and a value that doesn't fit names its input", async () => {
  const at = join(dir, "bin"), log = join(dir, "runs"), path = process.env.PATH;
  mkdirSync(at);
  const engine = (args: string) => `#!/usr/bin/env bash
if [[ "$*" == *PINEFORGE_TRANSPILE_ONLY=1* || "$PINEFORGE_TRANSPILE_ONLY" == 1 ]]; then cat '${join(dir, "x.cpp")}'; exit 0; fi
if [[ "$*" == *transpile_full* ]]; then echo '[]'; exit 0; fi # asked for the converter's warnings
echo run >> '${log}'
echo '{"engine":"pineforge",${args}}'
echo "[pineforge] backtest failed" >&2
exit 4
`;
  const UNKNOWN = '"error":"strategy_set_input: unknown input key","code":"setting_rejected","args":{"entrypoint":"strategy_set_input","reason":"unknown_key"}';
  const OPTION = '"error":"strategy_set_input: value below minimum","code":"setting_rejected","args":{"entrypoint":"strategy_set_input","reason":"value_below_minimum","input":"Fast length"}';
  const clients: Client[] = [];
  try {
    process.env.PATH = `${at}:${path}`;
    for (const mode of ["docker", "local"]) {
      const program = join(at, mode === "docker" ? "docker" : "entrypoint.sh"), one = await connect(mode === "docker" ? new DockerRunner("img:1") : new LocalRunner(dir));
      clients.push(one);
      const says = (args: string, cpp = CPP) => { writeFileSync(join(dir, "x.cpp"), cpp); writeFileSync(program, engine(args)); chmodSync(program, 0o755); writeFileSync(log, ""); };
      says(UNKNOWN);
      const NAMED = "The script has no input named \"Fast lenght\", so nothing has run. Its inputs are \"Fast length\", \"Slow \"SMA\" \\ length\", \"快線\", \"useIt\".";
      assert.deepEqual(await said("backtest_pine", backtest({ inputs: { "Fast lenght": 5, useIt: true } }), one), { failed: true, text: NAMED }, mode);
      writeFileSync(log, "");
      assert.deepEqual(await said("backtest_pine_grid", backtest({ inputs: { "Fast lenght": [5, 6, 7] }, fixed_inputs: { useIt: true } }), one), { failed: true, text: NAMED }, mode);
      assert.equal(readFileSync(log, "utf8"), "run\n", "no other combination has other inputs");
      says(UNKNOWN, listed());
      assert.equal((await said("backtest_pine", backtest({ inputs: { Length: 5 } }), one)).text, "The script has no input named \"Length\", so nothing has run. It has no inputs.");
      says(UNKNOWN, "// a converter of another day");
      assert.equal((await said("backtest_pine", backtest({ inputs: { Length: 5 } }), one)).text, "The engine ended the run: strategy_set_input: unknown input key (setting_rejected)");
      says(OPTION);
      assert.equal((await said("backtest_pine", backtest({ inputs: { "Fast length": 0 } }), one)).text, "The engine ended the run: strategy_set_input: value below minimum for the input \"Fast length\" (setting_rejected)");
    }
  } finally {
    process.env.PATH = path;
    for (const one of clients) await one.close();
  }
  // The comparison's core says the same of its own run.
  const [named, none, unread] = core("[said(pf.refuse_unknown_inputs, {'Fast lenght': 5, 'useIt': 1}, cpp) for cpp in x]", [CPP, listed(), "// another"]);
  assert.equal(named, "bad_request: The script has no input named \"Fast lenght\", so nothing was compared. Its inputs are \"Fast length\", \"Slow \"SMA\" \\ length\", \"快線\", \"useIt\".");
  assert.equal(none, "bad_request: The script has no input named \"Fast lenght\", \"useIt\", so nothing was compared. It has no inputs.");
  assert.equal(unread, null);
});

test("a file under another name is named: other capitals, the slashes of Windows, a blank behind it, its place on the user's own computer", async () => {
  const here = relative(process.cwd(), dir), there = `${here}/Data/Prices 1h.csv`;
  for (const given of [`${here}/data/prices 1h.csv`, `${here}\\Data\\Prices 1h.csv`, `${there} `, `/home/me/${there}`, `C:\\Users\\me\\${here}\\Data\\Prices 1h.csv`]) {
    for (const [name, args] of [["backtest_pine", backtest({ ohlcv_csv_path: given })], ["backtest_pine_grid", backtest({ ohlcv_csv_path: given, overrides: { slippage: [1] } })], ["check_tradingview_parity", check({ ohlcv_csv: undefined, ohlcv_csv_path: given })]] as const) {
      const { failed, text } = await said(name, args);
      assert.equal(failed, true, given);
      assert.ok(text.includes(`. There is ${there}: name it so.`), `${name} ${given}: ${text}`);
    }
  }
  const nowhere = await said("backtest_pine", backtest({ ohlcv_csv_path: `${here}/other.csv` }));
  assert.equal(nowhere.text, `OHLCV file not found: ${join(dir, "other.csv")}`);
  assert.deepEqual(runs, []);
});

test("in the image without a folder of the user's, \"file not found\" says how to mount one", () => {
  const code = `import { nothingMounted, OWN_FOLDER } from ${JSON.stringify(join(process.cwd(), "src/workdir.ts"))}; console.log(OWN_FOLDER + "|" + nothingMounted());`;
  const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(r.stdout.trim(), `${process.cwd()}|${process.cwd().startsWith("/app") ? ". No folder of yours is mounted: start the server with `-v \"${PWD}:/work\"`, and name a file as it is called in that folder." : ""}`, r.stderr);
});

test("the trade list can be the name of its file", async () => {
  const name = relative(process.cwd(), join(dir, "trades.csv"));
  for (const given of [LIST, name, ` ${join(dir, "trades.csv")}\n`]) assert.equal((await said("check_tradingview_parity", check({ tradingview_trades: given }))).failed, false, given);
  assert.deepEqual(lists, [LIST, LIST, LIST]);
  const { failed, text } = await said("check_tradingview_parity", check({ tradingview_trades: name.replace("trades", "Trades") }));
  assert.equal(failed, true);
  assert.ok(text.includes(`. There is ${name}: name it so.`), text);
});

test("a row out of order is refused with its line, by the times as they stand there", async () => {
  const prices = join(dir, "order.csv");
  writeFileSync(prices, "Date,Open,High,Low,Close\n2025-12-01 09:00,1,2,0.5,1.5\n\n2025-12-01 12:30,1,2,0.5,1.5\n2025-12-01 01:30,1,2,0.5,1.5\n");
  const WHY = "the time \"2025-12-01 01:30\" doesn't come behind \"2025-12-01 12:30\" in the row in front of it. Sort the file by time, the oldest bar first and each bar once.";
  const syminfo = { ...SYMINFO, timezone: "America/New_York", session: "24x7" };
  assert.equal((await said("backtest_pine", backtest({ ohlcv_csv_path: prices, syminfo }))).text, `${prices}, line 5: ${WHY}`);
  assert.ok((await said("check_tradingview_parity", check({ ohlcv_csv: undefined, ohlcv_csv_path: prices, syminfo }))).text.includes(`Bars row 5: ${WHY}`));
});

test("a server without a network says so when it is to load prices", async () => {
  for (const [code, says] of [["EAI_AGAIN", true], ["ENOTFOUND", true], ["ECONNRESET", false]] as const) {
    globalThis.fetch = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); }) as typeof fetch;
    const { failed, text } = await said("fetch_binance_ohlcv", { symbol: "BTCUSDT", interval: "1h", limit: 10, output_path: join(dir, "btc.csv") });
    assert.equal(failed, true);
    assert.equal(text.includes("If it was started with `--network=none`, leave that out to load prices; a backtest needs no network."), says, text);
  }
});
