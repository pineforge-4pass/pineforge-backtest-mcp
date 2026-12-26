import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { firstLine, linesOf, rewrite } from "../src/csv-lines.js";
import { isInFile, readReport } from "../src/report-stream.js";

/** Runs in a folder of its own. */
async function inFolder(work: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pf-large-"));
  try { await work(dir); } finally { await rm(dir, { recursive: true }); }
}

test("the first line is read alone, and the lines piece by piece, whatever ends them", () => inFolder(async (dir) => {
  const path = join(dir, "bars.csv"), to = join(dir, "to.csv");
  const all = async () => { const out: string[] = []; for await (const lines of linesOf(path)) out.push(...lines); return out; };
  await writeFile(path, "a,b\r\n1,2\r\n3,4");
  assert.equal(await firstLine(path), "a,b");
  assert.deepEqual(await all(), ["a,b", "1,2", "3,4"]);
  await writeFile(path, "");
  assert.equal(await firstLine(path), "");
  assert.deepEqual(await all(), []);
  // More than one piece: lines that begin in one megabyte and end in the next, and letters of three bytes on the border.
  const lines = Array.from({ length: 70_000 }, (_, i) => `${i},價,${"x".repeat(i % 40)}`);
  await writeFile(path, lines.join("\n") + "\n");
  assert.ok((await stat(path)).size > 1.5 * 1024 * 1024);
  assert.deepEqual(await all(), lines);
  await rewrite(path, to, (line, row) => (row === 1 ? "first" : row % 2 ? undefined : line.toUpperCase()));
  assert.deepEqual((await readFile(to, "utf8")).split("\n"), ["first", ...lines.filter((_, i) => i % 2 === 1).map((l) => l.toUpperCase()), ""]);
  assert.equal((await stat(to)).mode & 0o777, 0o644);
  await assert.rejects(rewrite(path, to, (_, row) => { if (row === 60_000) throw new Error("row 60000 is wrong"); return ""; }), /row 60000 is wrong/);
}));

// Brackets and quotes inside the texts, and a title that looks like the beginning of a list.
const TRADES = [1, 2].map((n) => ({ n, side: "long", id: `a "]}\\ of ${n}`, fills: [{ at: n }] }));
const CURVE = [1, 2, 3, 4, 5].map((n) => ({ time_ms: n, equity: 100 * n, open_profit: -n }));
const [FRONT, MIDDLE, END] = [{ engine: "pineforge", summary: { title: 'a "equity_curve":[ in a title' } }, { metrics: { all: {} } }, { fingerprint: { list: [1, 2] } }];
const REPORT = { ...FRONT, trades: TRADES, ...MIDDLE, equity_curve: CURVE, ...END };
const HEAD = { instrument: { qty_step: 0.001 } };
const size = (name: string, list: unknown[]) => JSON.stringify({ [name]: list }).length - 2;
const LONG_TRADES = { trades_left_out: { count: 2, bytes: size("trades", TRADES) } }, LONG_CURVE = { equity_curve_left_out: { count: 5, bytes: size("equity_curve", CURVE) } };

test("the long lists of a report go by, into its file or nowhere, wherever the pieces are divided", () => inFolder(async (dir) => {
  const text = JSON.stringify(REPORT), path = join(dir, "new", "report.json");
  const read = async (piece: number, long: number, curve?: boolean) => {
    const pieces = Array.from({ length: Math.ceil(text.length / piece) }, (_, i) => Buffer.from(text.slice(i * piece, (i + 1) * piece)));
    await rm(path, { force: true });
    const to = curve === undefined ? undefined : { path, curve, head: HEAD };
    const report = JSON.parse(await readReport(Readable.from(pieces, { objectMode: true }), to, long)) as Record<string, unknown>;
    assert.equal(isInFile(report, to), existsSync(path));
    return { report, file: existsSync(path) ? JSON.parse(await readFile(path, "utf8")) as unknown : undefined };
  };
  const [trades, curve] = [LONG_TRADES.trades_left_out.bytes, LONG_CURVE.equity_curve_left_out.bytes];
  assert.ok(trades < curve);
  for (let piece = 1; piece <= text.length; piece++) {
    assert.deepEqual(await read(piece, curve, true), { report: REPORT, file: undefined }, `lists of just the size that is kept, in pieces of ${piece}`);
    // Without a file only the curve goes: whoever wants the trades has no other place for them.
    assert.deepEqual(await read(piece, 0), { report: { ...FRONT, trades: TRADES, ...MIDDLE, ...LONG_CURVE, ...END }, file: undefined });
    assert.deepEqual(await read(piece, trades, false), { report: { ...FRONT, trades: TRADES, ...MIDDLE, ...LONG_CURVE, ...END }, file: undefined });
    assert.deepEqual(await read(piece, trades, true), { report: { ...FRONT, trades: TRADES, ...MIDDLE, ...LONG_CURVE, ...END }, file: { ...HEAD, ...REPORT } });
    assert.deepEqual(await read(piece, 0, false), { report: { ...FRONT, ...LONG_TRADES, ...MIDDLE, ...LONG_CURVE, ...END },
      file: { ...HEAD, ...FRONT, trades: TRADES, ...MIDDLE, ...LONG_CURVE, ...END } });
    assert.deepEqual(await read(piece, 0, true), { report: { ...FRONT, ...LONG_TRADES, ...MIDDLE, ...LONG_CURVE, ...END }, file: { ...HEAD, ...REPORT } });
  }
  // No such list, an empty one, or no report at all: nothing is lost.
  for (const other of ['{"engine":"pineforge"}', '{"trades":[],"equity_curve":[]}', "no JSON at all", ""]) {
    assert.equal(await readReport(Readable.from([Buffer.from(other)], { objectMode: true }), undefined, 100), other);
  }
  // A file that can't be written ends the reading with its own error, and nothing that stands there already is written over.
  await assert.rejects(readReport(Readable.from([Buffer.from(text)], { objectMode: true }), { path: join(dir, "new"), curve: true, head: HEAD }, 0), /EEXIST/);
}));
