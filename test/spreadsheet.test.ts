// A price file as a spreadsheet saves it is read by every tool: semicolons and tabs, a comma before the decimals, marks between the thousands,
// UTF-16, the day and the hour in two columns. What two readings fit is refused with its line. And the engine's own column in seconds.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import type { BacktestCall, EngineRunner, ParityCall } from "../src/engine.js";
import { zip } from "./fixtures/parity/xlsx.js";

const TOOLS = ["backtest_pine", "backtest_pine_grid", "check_tradingview_parity"] as const;
const LIST = "Trade number,Type,Date and time,Signal,Price USD,Size (qty),Net PnL USD\n1,Exit long,2026-01-02 00:30,close,102,1,0.25\n1,Entry long,2026-01-02 00:15,open,100,1,0.25\n";
const ZURICH = { type: "stock", timezone: "Europe/Zurich", session: "0900-1730", qty_step: 1, mintick: 0.01 };

let dir: string, client: Client, n = 0;
const got: string[] = []; // the price file of each run, read while the run lasts
const runner = {
  mode: "docker",
  transpile: async () => "// cpp",
  async backtest(call: BacktestCall) {
    got.push(readFileSync(call.csvPath, "utf8"));
    const { type } = JSON.parse(readFileSync(call.syminfoPath!, "utf8"));
    return { engine: "pineforge", applied_runtime: { syminfo: { mincontract: 1, qty_step: 1, type } }, summary: { total_trades: 1, net_pnl: 1 }, metrics: { all: { commission_paid: 1 } }, trades: [{ n: 1, qty: 1 }] };
  },
  async parity(call: ParityCall) {
    got.push(readFileSync(call.barsPath, "utf8"));
    return { ok: true, tier: "excellent", tier_meaning: "m", checks: [], matched: 1, unmatched_tradingview: 0, unmatched_pineforge: 0, mismatches: [], warnings: [] };
  },
} as unknown as EngineRunner;

before(async () => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-spreadsheet-"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(runner, { imageTools: false }).connect(b);
  client = new Client({ name: "spreadsheet-test", version: "0.0.0" });
  await client.connect(a);
});
after(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { got.length = 0; });

/** Every tool on one file: the bars that the engine got, and what the result says; or the refusal, behind the name of the file. */
async function ask(content: string | Buffer, syminfo: object = ZURICH): Promise<Array<{ bars?: string[]; warnings?: string[]; refused?: string }>> {
  const path = join(dir, `prices-${++n}.csv`), out = [];
  writeFileSync(path, content);
  for (const name of TOOLS) {
    const own = name === "check_tradingview_parity" ? { pine: "x", tradingview_trades: LIST, symbol: "SIX:XYZ", timeframe: "15", range_start: "2020-01-01", chart_timezone: "UTC" }
      : { source: "x", ...(name === "backtest_pine_grid" ? { overrides: { commission_value: [0.1] } } : {}) };
    const r = await client.callTool({ name, arguments: { ...own, ohlcv_csv_path: path, syminfo } }), text = (r.content as Array<{ text?: string }>)[0]!.text!;
    if (r.isError) out.push({ refused: text.split("\n")[0]!.replace(/^Parity check failed \(no_bars\): Bars row /, "").replace(`${path}, line `, "") });
    else out.push({ bars: got.pop()!.split("\n").filter((line) => line !== ""), warnings: ((r.structuredContent as { warnings?: string[] } | undefined) ?? JSON.parse(text)).warnings ?? [] });
  }
  return out;
}
const same = <T>(all: T[]): T => { for (const one of all) assert.deepEqual(one, all[0]); return all[0]!; };

const HEAD = "timestamp,open,high,low,close,volume";
const BARS = [HEAD, "1764576000000,93576.12,93600.5,93489.03,93501,1755.9", "1764576900000,93501,93702.25,93500.1,93699.99,586"];
const LOCAL = "The times in your price file have no offset, so they count by the market's own clock, Europe/Zurich. If the file follows another clock, write each time with its offset.";
const NUMBERS = (example: string) => `The numbers in your price file were read as a spreadsheet writes them: ${example}.`;
const utf16 = (text: string, big = false) => { const bytes = Buffer.from(`\uFEFF${text}`, "utf16le"); return big ? bytes.swap16() : bytes; };

test("the same two bars in every form in which a spreadsheet saves them", async () => {
  const forms: Array<[string, string | Buffer, string | undefined]> = [
    ["semicolons and decimal commas", "Date;Open;High;Low;Close;Volume\r\n01.12.2025 09:00;93576,12;93600,5;93489,03;93501;1755,9\r\n01.12.2025 09:15;93501;93702,25;93500,1;93699,99;586\r\n", "93576,12 as 93576.12"],
    ["points between the thousands", "Date;Open;High;Low;Close;Volume\n01.12.2025 09:00;93.576,12;93.600,5;93.489,03;93.501;1.755,9\n01.12.2025 09:15;93.501;93.702,25;93.500,1;93.699,99;586\n", "93.576,12 as 93576.12"],
    ["narrow blanks between the thousands", "Date;Open;High;Low;Close;Volume\n01/12/2025 09:00;93\u202F576,12;93\u202F600,5;93\u00A0489,03;93 501;1\u202F755,9\n01/12/2025 09:15;93 501;93\u202F702,25;93\u202F500,1;93\u202F699,99;586\n13/12/2025 09:15;1;1;1;1;1\n", "93\u202F576,12 as 93576.12"],
    ["apostrophes, and a point before the decimals", "Date;Open;High;Low;Close;Volume\n01.12.2025 09:00;93'576.12;93'600.5;93'489.03;93'501;1'755.9\n01.12.2025 09:15;93’501;93’702.25;93’500.1;93’699.99;586\n", "93'576.12 as 93576.12"],
    ["quotation marks and commas between the thousands", 'Date,Open,High,Low,Close,Volume\n2025-12-01 09:00,"93,576.12","93,600.5","93,489.03","93,501","1,755.9"\n2025-12-01 09:15,"93,501","93,702.25","93,500.1","93,699.99",586\n', "93,576.12 as 93576.12"],
    ["Unicode text: tabs in UTF-16", utf16("Date\tOpen\tHigh\tLow\tClose\tVolume\r\n2025-12-01 09:00\t93576.12\t93600.5\t93489.03\t93501\t1755.9\r\n2025-12-01 09:15\t93501\t93702.25\t93500.1\t93699.99\t586\r\n"), undefined],
    ["the same with its bytes the other way round", utf16("Date\tOpen\tHigh\tLow\tClose\tVolume\r\n2025-12-01 09:00\t93576.12\t93600.5\t93489.03\t93501\t1755.9\r\n2025-12-01 09:15\t93501\t93702.25\t93500.1\t93699.99\t586\r\n", true), undefined],
    ["the day and the hour in two columns", "Date,Time,Open,High,Low,Close,Volume\n01.12.2025,09:00,93576.12,93600.5,93489.03,93501,1755.9\n01.12.2025,09:15,93501,93702.25,93500.1,93699.99,586\n", undefined],
    ["the same with names in brackets, and columns that nobody needs", "<TICKER>\t<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<VOLUME>\nXYZ\t2025.12.01\t09:00:00\t93576.12\t93600.5\t93489.03\t93501\t1755.9\nXYZ\t2025.12.01\t09:15:00\t93501\t93702.25\t93500.1\t93699.99\t586\n", undefined],
    ["hours without a colon", "Date;Time;Open;High;Low;Close;Volume\n2025-12-01;0900;93576.12;93600.5;93489.03;93501;1755.9\n2025-12-01;0915;93501;93702.25;93500.1;93699.99;586\n", undefined],
    ["names in brackets between commas", "<TICKER>,<PER>,<DATE>,<TIME>,<OPEN>,<HIGH>,<LOW>,<CLOSE>,<VOLUME>\nXYZ,15,20251201,090000,93576.12,93600.5,93489.03,93501,1755.9\nXYZ,15,20251201,091500,93501,93702.25,93500.1,93699.99,586\n", undefined],
    ["emptied rows and an emptied column","Date;Open;High;Low;Close;Volume;\n01.12.2025 09:00;93576,12;93600,5;93489,03;93501;1755,9;\n;;;;;;\n01.12.2025 09:15;93501;93702,25;93500,1;93699,99;586;\n;;;;;;\n;;;;;;\n", "93576,12 as 93576.12"],
  ];
  for (const [name, content, example] of forms) {
    const { bars, warnings, refused } = same(await ask(content));
    assert.equal(refused, undefined, name);
    assert.deepEqual(bars!.slice(0, 3), BARS, name);
    assert.deepEqual(warnings, [...(example === undefined ? [] : [NUMBERS(example)]), LOCAL], name);
  }
});

test("the smallest prices, as a spreadsheet writes them with a power of ten", async () => {
  const { bars } = same(await ask("Date;Open;High;Low;Close;Volume\n01.12.2025 09:00;1,25E-05;1,3E-05;0,0000121;1,25E-05;1E+6\n01.12.2025 09:15;1,25E-05;1,3E-05;1,2E-05;1,25E-05;\n"));
  assert.deepEqual(bars, [HEAD, "1764576000000,1.25E-05,1.3E-05,0.0000121,1.25E-05,1E+6", "1764576900000,1.25E-05,1.3E-05,1.2E-05,1.25E-05,"]);
});

test("what two readings fit, and what is no number, is refused with its line and with what to write", async () => {
  const file = (...rows: string[]) => ["Date;Open;High;Low;Close;Volume", ...rows.map((row, i) => `01.12.2025 09:${15 * i || "00"};${row}`)].join("\n") + "\n";
  for (const [content, why] of [
    // 1,234 can be a price of a little more than one, or one of more than a thousand.
    [file("1,234;1,240;1,230;1,236;10", "1,236;1,241;1,233;1,239;12"), "2: 1,234 can be 1234 or 1.234, and no number in the file shows which. Write it as 1234 or as 1.234."],
    [file("157.123;157.200;157.100;157.150;1,234"), "2: 1,234 can be 1234 or 1.234, and no number in the file shows which. Write it as 1234 or as 1.234."],
    ["Date;Open;High;Low;Close;close\n01.12.2025 09:00;1;2;1;2;3\n01.12.2025 09:15;1;2;1;2;3\n".replace("Close;close", "Close;Close"), "1: it names the column close more than once. Give the one that counts this name, and the others another."],
    [file("1,5;1,6;1,4;1,5;10", "1.5;1.6;1.4;1.5;10"), "2: 1,5 has a comma before the decimals, and 1.5 in line 3 a point. Write the numbers of the whole file alike."],
    [file("1,5;1,6;1,4;1,5;10", "1,5;1,6;n/a;1,5;10"), '3: "n/a" in the column low is no number.'],
    [file("1,5;1,6;1,4;1,5;12,5K"), '2: "12,5K" in the column volume is no number.'],
    [file("1.23,5;1,6;1,4;1,5;10"), '2: "1.23,5" in the column open is no number.'],
    [file("1,5;1,6;1,4"), "2: it has 4 cells, and the first line names 6 columns. The file ends in the middle of a row, or a cell is missing."],
    [file("1,5;1,6;1,4;1,5;10;9"), "2: it has 7 cells, and the first line names 6 columns. A column has no name, or a number has a mark in it that parts the columns."],
  ] as const) {
    const { refused } = same(await ask(content));
    assert.equal(refused, why);
  }
  // One number that shows it is enough for the whole file.
  const { bars } = same(await ask(file("1,234;1,240;1,230;1,236;1.000", "1,236;1,2415;1,233;1,239;12")));
  assert.deepEqual(bars!.slice(1).map((row) => row.split(",").slice(1).join(" ")), ["1.234 1.240 1.230 1.236 1000", "1.236 1.2415 1.233 1.239 12"]);
  // Three decimals behind a point in every number are common: they are read, and the result says so.
  const yen = same(await ask(file("157.123;157.200;157.100;157.150;10", "157.150;157.160;157.000;157.010;12")));
  assert.deepEqual(yen.bars!.slice(1).map((row) => row.split(",")[1]), ["157.123", "157.150"]);
  assert.deepEqual(yen.warnings, ["157.123 in line 2 of your price file was read as a number with three decimals, and so was every number like it. If the point stands between thousands, write the numbers without it.", LOCAL]);
});

// What a person calls "my Excel file" is the workbook, and the engine would say of it only that it has no column open.
test("a workbook itself and a packed file are refused with the way out", async () => {
  const old = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(504)]);
  for (const content of [zip([{ name: "xl/workbook.xml", data: Buffer.from("<workbook/>") }]), old, gzipSync(BARS.join("\n"))]) {
    const { refused } = same(await ask(content));
    assert.equal(refused, "1: this is a packed file or a workbook, not text. Unpack it, or save it as CSV.");
  }
});

test("a volume under another name is never lost in silence", async () => {
  const SAID = (names: string) => `No column of your price file is named volume, so the script sees no volume. If ${names} holds it, name that column volume; its numbers are taken as they are written.`;
  const moments = "2025-12-01T08:00:00Z";
  for (const [content, names] of [
    [`<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>\n2025.12.01\t09:00:00\t1\t2\t0.5\t1.5\t10\t0\t3\n`, "TICKVOL or VOL"],
    [`time,open,high,low,close,Volume ABC,Volume XYZ\n${moments},1,2,0.5,1.5,10,15\n`, "Volume ABC or Volume XYZ"],
  ]) {
    for (const { bars, warnings } of await ask(content!)) {
      assert.match(bars![1]!, /^[^,]+,1,2,0\.5,1\.5(,|$)/);
      assert.equal(warnings![0], SAID(names!));
    }
  }
  for (const { warnings } of await ask(`time,open,high,low,close,Volume,Volume MA\n${moments},1,2,0.5,1.5,10,9\n`)) assert.deepEqual(warnings, []);
});

test("a plain file goes to the engine as it is, and a comma between quotation marks in a time is none in a number", async () => {
  for (const content of [`${BARS.join("\n")}\n`, `${BARS.join("\r\n")}\r\n`, "time,open,high,low,close,Volume\n1764576000,1,2,0.5,1.5,10\n"]) {
    const path = join(dir, `plain-${++n}.csv`);
    writeFileSync(path, content);
    const r = await client.callTool({ name: "backtest_pine", arguments: { source: "x", ohlcv_csv_path: path, syminfo: ZURICH } });
    assert.deepEqual([r.isError ?? false, got.pop()], [false, content]);
  }
  const { bars } = same(await ask('Date,Open,High,Low,Close,Volume\n"2025-12-01, 09:00",1,2,0.5,1.5,10\n'));
  assert.deepEqual(bars, [HEAD, "1764576000000,1,2,0.5,1.5,10"]);
});

test("the engine's own column in seconds is read as seconds, and the engine never sees such a file", async () => {
  const file = (...times: Array<string | number>) => `${[HEAD, ...times.map((at) => `${at},1,2,0.5,1.5,10`)].join("\n")}\n`;
  const read = async (...times: Array<string | number>) => { const { bars, warnings, refused } = same(await ask(file(...times))); return { at: bars?.slice(1).map((row) => row.split(",")[0]), warnings, refused }; };
  const SECONDS = "The column timestamp of your price file holds seconds and not milliseconds, and was read so: 1764576000 is 2025-12-01T08:00:00.000Z.";
  assert.deepEqual(await read(1764576000, 1764576900), { at: ["1764576000000", "1764576900000"], warnings: [SECONDS], refused: undefined });
  assert.deepEqual((await read(1764576000)).at, ["1764576000000"], "one bar alone");
  // From one trading day to the next there can be sixteen hours and forty minutes, 60,000 seconds: the bars behind it show what it is.
  assert.deepEqual((await read(1764576000, 1764636000, 1764636900)).at, ["1764576000000", "1764636000000", "1764636900000"]);
  // Milliseconds stay what they are, those of the years up to 1973 too.
  for (const times of [[1764576000000, 1764576900000], [129600000, 130500000, 131400000], [1000, 2000]]) assert.deepEqual(await read(...times), { at: times.map(String), warnings: [], refused: undefined });
  // Another form in that column says its moment as well as in any other one.
  assert.deepEqual((await read("2025-12-01T08:00:00Z", "1764576900000.0")).at, ["1764576000000", "1764576900000"]);
  assert.match((await read("1.76458E+12")).refused!, /^2: the time "1\.76458E\+12" can't be read\./);
});

test("a time that nobody can read is told with its line in the first row, too; the day in digits with its hour is read", async () => {
  for (const [cell, name] of [["Thu Jan 02 2025 09:30", "time"], ["2 Jan 2025 09:30", "time"], ["2025-01-02 00:30 AM", "time"], ["45992.5", "time"], ["yesterday", "timestamp"]]) {
    const { refused } = same(await ask(`${name},open,high,low,close,volume\n${cell},1,2,0.5,1.5,10\n`));
    assert.equal(refused, `2: the time "${cell}" can't be read. Write it as year, month, day, time and offset, such as 2025-12-01T13:15:00+08:00, or in seconds since 1970.`);
  }
  for (const cell of ["20251201 09:00", "20251201 0900", "20251201 090000", "20251201T0900", "2025/12/01 0900", "01.12.2025 0900", "20251201 9:00 AM", "20251201T080000Z", "2025-12-01T0300-0500"]) {
    assert.deepEqual(same(await ask(`time,open,high,low,close,volume\n${cell},1,2,0.5,1.5,10\n`)).bars, [HEAD, "1764576000000,1,2,0.5,1.5,10"], cell);
  }
  // Which comes first, the day or the month, shows in the dates, whatever stands behind them; the message names the first date that can be both.
  const dates = async (...cells: string[]) => same(await ask(`time,open,high,low,close,volume\n${cells.map((cell) => `${cell},1,2,0.5,1.5,10\n`).join("")}`));
  assert.deepEqual((await dates("17/01/2025 0930", "20/01/2025 0930")).bars!.slice(1).map((row) => row.split(",")[0]), ["1737102600000", "1737361800000"]);
  assert.match((await dates("17/01/2025 at noon")).refused!, /^2: the time "17\/01\/2025 at noon" can't be read\./);
  assert.match((await dates("01/01/2025 0930", "02/01/2025 0930")).refused!, /^3: 02\/01\/2025 can be the 2nd of January or the 1st of February, and no date in the file says which\./);
});

test("an hour beside a day that only marks it: every bar at midnight, at the day's last minute or at the close counts from the opening of the market", async () => {
  const NEW_YORK = { type: "stock", timezone: "America/New_York", session: "0930-1600", qty_step: 1, mintick: 0.01 };
  const minute = (cell: string) => (/^\d+$/.test(cell) ? new Date(cell.length > 11 ? Number(cell) : Number(cell) * 1000).toISOString() : cell).slice(0, 16);
  /** From when each bar counts, the same for every tool, and what the results say. */
  const counted = async (syminfo: object, ...cells: string[]) => same((await ask(`time,open,high,low,close,volume\n${cells.map((cell) => `${cell},1,2,0.5,1.5,10\n`).join("")}`, syminfo))
    .map(({ bars, warnings }) => ({ at: bars!.slice(1).map((row) => minute(row.split(",")[0]!)), warnings })));
  const OPENS = ["2025-03-06T14:30", "2025-03-07T14:30", "2025-03-10T13:30"], from = "which only marks its day, so each counts from the opening of the market: 2025-03-06 from 09:30 in America/New_York.";
  for (const [cells, stands] of [
    [["2025-03-06T00:00:00Z", "2025-03-07T00:00:00Z", "2025-03-10T00:00:00Z"], "midnight"],
    [["1741219200", "1741305600", "1741564800"], "midnight"],
    [["2025-03-06 00:00:00-05:00", "2025-03-07 00:00:00-05:00", "2025-03-10 00:00:00-04:00"], "midnight"],
    [["2025-03-06 00:00", "2025-03-07 00:00", "2025-03-10 00:00"], "midnight"],
    [["2025-03-06T05:00:00Z", "2025-03-07T05:00:00Z", "2025-03-10T04:00:00Z"], "midnight in America/New_York"],
    [["2025-03-06 16:00", "2025-03-07 16:00", "2025-03-10 16:00"], "the close of the market"],
  ] as const) assert.deepEqual(await counted(NEW_YORK, ...cells), { at: OPENS, warnings: [`Every bar in your price file stands at ${stands}, ${from}`] }, cells[0]);
  // The newest bar of a file that was made while that day was still open.
  assert.deepEqual(await counted(NEW_YORK, "2025-03-06T00:00:00Z", "2025-03-07T00:00:00Z", "2025-03-10T17:41:07Z"), { at: OPENS, warnings: [`Every bar in your price file but the newest stands at midnight, ${from}`] });
  // A coin's day begins at midnight UTC: nothing is to be said of it, but one that is written with its last second is that day, too.
  const coin = { type: "crypto", qty_step: 1, mintick: 0.01 }, MIDNIGHTS = ["2025-03-06T00:00", "2025-03-07T00:00", "2025-03-08T00:00", "2025-03-09T00:00", "2025-03-10T00:00"];
  assert.deepEqual(await counted(coin, ...MIDNIGHTS.map((at) => `${at}:00Z`)), { at: MIDNIGHTS, warnings: [] });
  assert.deepEqual((await counted(coin, ...MIDNIGHTS.map((at) => `${at.slice(0, 11)}23:59:59Z`))).at, MIDNIGHTS);
});

test("bars that open when they say so stay as they are, and days at an hour of their own are left, too, but the result says so", async () => {
  const NEW_YORK = { type: "stock", timezone: "America/New_York", session: "0930-1600", qty_step: 1, mintick: 0.01 }, CHICAGO = { ...NEW_YORK, type: "futures", timezone: "America/Chicago", session: "1700-1600" };
  const file = (...cells: string[]) => `time,open,high,low,close,volume\n${cells.map((cell) => `${cell},1,2,0.5,1.5,10\n`).join("")}`;
  const LEFT = (hour: string, opens: string) => `Every bar in your price file stands at ${hour}, and the market opens at ${opens}. A time counts as the moment at which a bar opens. If yours only marks the day, write the dates alone.`;
  for (const [syminfo, cells, warnings] of [
    [NEW_YORK, ["2025-03-06T14:30:00Z", "2025-03-07T14:30:00Z", "2025-03-10T13:30:00Z"], []], // the opening
    [NEW_YORK, ["2025-03-06T00:00:00Z", "2025-03-06T01:00:00Z", "2025-03-07T00:00:00Z"], []], // hours, of which one is midnight
    [NEW_YORK, ["2025-03-07T00:00:00Z"], []], // one bar alone
    [NEW_YORK, ["2025-03-07T00:00:00Z", "2025-03-08T00:00:00Z", "2025-03-11T00:00:00Z"], [LEFT("00:00 UTC", "09:30 in America/New_York")]], // a Saturday
    [NEW_YORK, ["2025-03-05T23:00:00Z", "2025-03-06T23:00:00Z", "2025-03-07T23:00:00Z"], [LEFT("18:00 in America/New_York", "09:30")]],
    // At this hour one day ends in Chicago, and with many brokers the next one begins.
    [CHICAGO, ["2025-01-06T22:00:00Z", "2025-01-07T22:00:00Z", "2025-01-08T22:00:00Z"], [LEFT("16:00 in America/Chicago", "17:00")]],
  ] as const) {
    for (const name of ["backtest_pine", "backtest_pine_grid"]) {
      const path = join(dir, `left-${++n}.csv`);
      writeFileSync(path, file(...cells));
      const r = await client.callTool({ name, arguments: { source: "x", ohlcv_csv_path: path, syminfo, ...(name === "backtest_pine_grid" ? { overrides: { commission_value: [0.1] } } : {}) } });
      const text = (r.content as Array<{ text?: string }>)[0]!.text!;
      assert.deepEqual([r.isError ?? false, got.pop(), JSON.parse(text).warnings ?? []], [false, file(...cells), warnings], cells.join());
    }
  }
});
