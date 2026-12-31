// The converter's own warnings on a script that it takes (PF-W and four digits). The release image prints none of them, so the server asks the
// converter there for its list, beside the work on the script, and every result says each once, in the converter's words. Nobody is left to
// think that there was nothing to say: where the list can't be had, the result says that.
import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { noteSentences, readNotes, withNotes, type ConverterNote } from "../src/converter-notes.js";
import { LocalRunner, parityCoreDir, type EngineRunner } from "../src/engine.js";
import { createServer } from "../src/server.js";

/** What the converter of release 2.0.2 says of a script that reads `n` in a request above `n := n + 1`, and `bar_index` twice. */
const BEFORE = {
  code: "PF-W2014", line: 5, message: "request.security on line 4 reads 'n' before this assignment writes it.",
  hint: "The request evaluates the variable's declaration on the requested bars. Its first later write cannot affect that read, including a read through a copy.",
};
const INDEX = (line: number) => ({
  code: "PF-W1067", line, message: "bar_index diverges from TradingView semantics in PineForge.",
  hint: "bar_index depends on the data window; PineForge and TradingView produce different values for the same script.",
});
const SAID = [
  "The converter's note PF-W2014 on line 5: request.security on line 4 reads 'n' before this assignment writes it. The request evaluates the variable's declaration on the requested bars. Its first later write cannot affect that read, including a read through a copy.",
  "The converter's note PF-W1067 on lines 6 and 8: bar_index diverges from TradingView semantics in PineForge. bar_index depends on the data window; PineForge and TradingView produce different values for the same script.",
];
const NOT_READ = "The converter's own warnings on this script could not be read, so there may be some.";

test("each warning is said once, with its code and its lines, and what every second script has stands behind the others", () => {
  assert.deepEqual(noteSentences([INDEX(6), INDEX(8), BEFORE]), SAID);
  assert.deepEqual(noteSentences([INDEX(6), INDEX(6)]).map((one) => one.slice(0, 43)), ["The converter's note PF-W1067 on line 6: ba"]);
  const lines = (...all: number[]) => /PF-W1067(.*?):/.exec(noteSentences(all.map(INDEX))[0]!)![1];
  assert.deepEqual([lines(6, 8, 9, 12), lines(6, 8, 9, 12, 15), lines(1, 2, 3, 4, 5, 6, 7)], [" on lines 6, 8, 9 and 12", " on lines 6, 8, 9 and 2 more", " on lines 1, 2, 3 and 4 more"]);
  assert.deepEqual(noteSentences([{ code: "PF-W1", message: "m" }]), ["The converter's note PF-W1: m"]);
  assert.deepEqual(noteSentences([]), []);
  const many = noteSentences(Array.from({ length: 13 }, (_, i) => ({ code: "PF-W2014", line: i + 1, message: `m${i}` })));
  assert.deepEqual([many.length, many[9], many[10]], [11, "The converter's note PF-W2014 on line 10: m9", "The converter has 3 more notes on this script."]);
});

test("a list in another form is an error, and not an empty one", () => {
  const bare = { code: "PF-W1", message: "m" };
  assert.deepEqual(readNotes([BEFORE, { ...bare, line: null, hint: null, more: 1 }]), [BEFORE, bare]);
  for (const other of [undefined, null, {}, "x", [null], [1], [{ code: "PF-W2014" }], [{ code: 1, message: "m" }]]) assert.throws(() => readNotes(other), /the converter's list/, JSON.stringify(other));
});

test("the program that asks the converter: its warnings alone, of a script on stdin; a refused script has none, and a converter without the list is an error", () => {
  const prefix = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-notes-")), place = join(prefix, "pycodegen", "pineforge_codegen");
  try {
    mkdirSync(place, { recursive: true });
    const ask = (init: string, script = "//@version=6\n// é 快線\n") => {
      writeFileSync(join(place, "__init__.py"), init);
      return spawnSync("python3", ["-I", "-B", "-c", readFileSync(join(parityCoreDir(), "converter_notes.py"), "utf8")], { input: script, encoding: "utf8", env: { ...process.env, PINEFORGE_PREFIX: prefix, LC_ALL: "C" } });
    };
    writeFileSync(join(place, "errors.py"), "class CompileError(Exception):\n    pass\n");
    // What the converter says of the place itself goes before what it says of the code in general.
    const LISTS = `from types import SimpleNamespace as S
from .errors import CompileError
def one(level, code, line, hint=None):
    return S(level=S(value=level), code=code, message="of " + code, hint=hint, location=line and S(line=line))
def diagnostics_catalog():
    return {"codes": {code: {"explanation": "in general"} for code in ("PF-W1508", "PF-W2014", "PF-W1067")}}
def transpile_full(source, filename):
    assert "快線" in source
    return {"cpp": "", "diagnostics": [one("note", "PF-W1508", 3), one("warning", "PF-W2014", 5), one("warning", "PF-W1067", 6, "here"), one("warning", "PF-W1", None)]}
`;
    const { status, stdout, stderr } = ask(LISTS);
    assert.deepEqual([status, stderr, JSON.parse(stdout)], [0, "", [
      { code: "PF-W2014", line: 5, message: "of PF-W2014", hint: "in general" }, { code: "PF-W1067", line: 6, message: "of PF-W1067", hint: "here" }, { code: "PF-W1", line: null, message: "of PF-W1", hint: null }]]);
    const GENERAL = "def diagnostics_catalog():\n    return {'codes': {}}\n";
    const refused = ask(`${GENERAL}from .errors import CompileError\ndef transpile_full(source, filename):\n    raise CompileError('no')\n`);
    assert.deepEqual([refused.status, refused.stdout], [0, "[]"]);
    for (const other of ["", GENERAL, `${GENERAL}def transpile_full(source, filename):\n    return {'cpp': ''}\n`, `${GENERAL}def transpile_full(source, filename):\n    raise ValueError('x')\n`]) {
      const { status: code, stdout: out } = ask(other);
      assert.deepEqual([code, out], [1, ""], other);
    }
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("the list is asked for beside the work, ends with it, and is never waited for longer than ten seconds behind it", async () => {
  const never = (seen: AbortSignal[]) => ({
    converterNotes: (_source: string, _image?: string, signal?: AbortSignal) => { seen.push(signal!); return new Promise<ConverterNote[]>((_, reject) => { signal!.addEventListener("abort", () => reject(new Error("given up"))); }); },
  }) as unknown as EngineRunner;
  // Both at once: the work goes on while the list isn't there, and the other way round.
  const order: string[] = [], slow = { converterNotes: async () => { order.push("asked"); await new Promise((done) => { setTimeout(done, 20); }); order.push("list"); return [BEFORE]; } } as unknown as EngineRunner;
  assert.deepEqual(await withNotes(slow, "x", undefined, undefined, async () => { order.push("work"); return 7; }), { result: 7, notes: SAID.slice(0, 1) });
  assert.deepEqual(order, ["asked", "work", "list"]);
  // The work fails: its own error is told, and the asking ends.
  const failed: AbortSignal[] = [];
  await assert.rejects(withNotes(never(failed), "x", undefined, undefined, async () => { throw new Error("transpile failed"); }), /^Error: transpile failed$/);
  assert.equal(failed[0]!.aborted, true);
  // The caller gives up: so does the asking, at once.
  const call = new AbortController(), given: AbortSignal[] = [];
  const both = withNotes(never(given), "x", undefined, call.signal, () => new Promise((_, reject) => { call.signal.addEventListener("abort", () => reject(new Error("The call was given up"))); }));
  assert.equal(given[0]!.aborted, false);
  call.abort();
  assert.equal(given[0]!.aborted, true);
  await assert.rejects(both, /given up/);
  // A list that never comes holds nothing up.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const waiting: AbortSignal[] = [], held = withNotes(never(waiting), "x", undefined, undefined, async () => "done");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mock.timers.tick(9_999);
    assert.equal(waiting[0]!.aborted, false);
    mock.timers.tick(1);
    assert.deepEqual([await held, waiting[0]!.aborted], [{ result: "done", notes: [NOT_READ] }, true]);
  } finally {
    mock.timers.reset();
  }
  // It can't be had: the result goes on, and says so.
  for (const broken of [async () => { throw new Error("exit 1"); }, () => Promise.reject(new Error("no docker"))]) {
    assert.deepEqual(await withNotes({ converterNotes: broken } as unknown as EngineRunner, "x", undefined, undefined, async () => 1), { result: 1, notes: [NOT_READ] });
  }
});

// ─── as a client sees it ──────────────────────────────────────────────────

const PRICES = "timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n1764567000000,1,2,0.5,1.5,10\n";
const LIST = "Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD\n1,Exit long,2026-01-02 00:30,close,102,1,0.25\n1,Entry long,2026-01-02 00:15,open,100,1,0.25\n";
const SYMINFO = { type: "crypto", qty_step: 1, mintick: 0.01 }, SOURCE = "\uFEFF//@version=6\nstrategy(\"x\")\n";
let dir: string, client: Client, list: () => Promise<ConverterNote[]>;
const asked: Array<[source: string, image: string | undefined]> = [];
const runner = {
  mode: "docker",
  transpile: async () => "// cpp",
  converterNotes: (source: string, image?: string) => { asked.push([source, image]); return list(); },
  backtest: async () => ({ engine: "pineforge", applied_runtime: { syminfo: { mincontract: 1, qty_step: 1, type: "crypto" } }, summary: { total_trades: 1, net_pnl: 1 }, metrics: { all: { commission_paid: 1 } }, trades: [{ n: 1, qty: 1 }] }),
  parity: async () => ({ ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 1, unmatched_tradingview: 0, unmatched_pineforge: 0, mismatches: [], warnings: [] }),
} as unknown as EngineRunner;

before(async () => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-notes-"));
  writeFileSync(join(dir, "prices.csv"), PRICES);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(runner, { imageTools: false }).connect(b);
  client = new Client({ name: "converter-notes-test", version: "0.0.0" });
  await client.connect(a);
});
after(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { asked.length = 0; });

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args }), texts = (r.content as Array<{ text?: string }>).map(({ text }) => text ?? "");
  assert.notEqual(r.isError, true, texts[0]);
  return { texts, warnings: () => ((r.structuredContent ?? JSON.parse(texts[0]!)) as { warnings?: string[] }).warnings ?? [] };
};
const RUN = { source: SOURCE, image: "mine:1", ohlcv_csv_path: "", syminfo: SYMINFO };

test("a backtest, a sweep, a transpile and a check say them", async () => {
  list = async () => [INDEX(6), INDEX(8), BEFORE];
  const run = { ...RUN, ohlcv_csv_path: join(dir, "prices.csv") };
  assert.deepEqual((await call("backtest_pine", run)).warnings(), SAID);
  assert.deepEqual((await call("backtest_pine_grid", { ...run, overrides: { slippage: [1, 2] } })).warnings().slice(0, 2), SAID);
  assert.deepEqual((await call("transpile_pine", { source: SOURCE, image: "mine:1" })).texts, ["// cpp", SAID.join("\n")]);
  assert.deepEqual(asked, Array(3).fill([SOURCE.slice(1), "mine:1"]), "once for each call, of the script that is converted, in the image that converts it");
  const check = await call("check_tradingview_parity", { pine: SOURCE, tradingview_trades: LIST, ohlcv_csv: PRICES, symbol: "BYBIT:XYZ", timeframe: "15", range_start: "2020-01-01", chart_timezone: "UTC", syminfo: SYMINFO });
  assert.deepEqual(check.warnings().filter((one) => /converter/.test(one)), SAID);
  assert.ok(check.texts[0]!.includes(SAID[0]!), check.texts[0]);
});

test("a script of which the converter has nothing to say: the result says nothing of it; where nobody could ask, it does", async () => {
  const run = { ...RUN, ohlcv_csv_path: join(dir, "prices.csv") };
  list = async () => [];
  assert.deepEqual((await call("backtest_pine", run)).warnings(), []);
  assert.deepEqual((await call("transpile_pine", { source: SOURCE })).texts, ["// cpp"]);
  list = async () => { throw new Error("exit 1"); };
  assert.deepEqual((await call("backtest_pine", run)).warnings(), [NOT_READ]);
  assert.deepEqual((await call("transpile_pine", { source: SOURCE })).texts, ["// cpp", NOT_READ]);
});

test("in the image the server asks the converter beside it, and gives up with the call", async () => {
  const prefix = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-notes-")), place = join(prefix, "pycodegen", "pineforge_codegen");
  try {
    mkdirSync(place, { recursive: true });
    writeFileSync(join(place, "errors.py"), "class CompileError(Exception):\n    pass\n");
    writeFileSync(join(place, "__init__.py"), "import time\nfrom types import SimpleNamespace as S\ndef diagnostics_catalog():\n    return {'codes': {}}\ndef transpile_full(source, filename):\n    if 'slow' in source:\n        time.sleep(60)\n" +
      "    return {'diagnostics': [S(level=S(value='warning'), code='PF-W2014', message=source, hint=None, location=S(line=5))]}\n");
    const local = new LocalRunner(prefix), from = process.cwd();
    writeFileSync(join(prefix, "json.py"), "raise RuntimeError('a file of the user, in the folder where the server runs')\n");
    process.chdir(prefix);
    try {
      assert.deepEqual(await local.converterNotes("one"), [{ code: "PF-W2014", line: 5, message: "one" }]);
    } finally {
      process.chdir(from);
    }
    const giveUp = new AbortController(), began = Date.now(), slow = local.converterNotes("slow", undefined, giveUp.signal);
    setTimeout(() => giveUp.abort(), 300);
    await assert.rejects(slow, /given up/);
    assert.ok(Date.now() - began < 10_000);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});
