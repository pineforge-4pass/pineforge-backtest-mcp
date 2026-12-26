/**
 * The engine's report as it comes out of its process. Two lists make it long: the equity curve, with a point of about sixty bytes
 * for each bar, and the trades. Ten million bars give more than one text in Node can hold, and gathering it ended the server. So
 * a long list is not gathered: it goes straight into a file, or, the curve of a run that names no file, nowhere. In its place the
 * report says how much there was; everything else of it stays.
 */

import { mkdir, open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { Readable } from "node:stream";

/** What makes a list long: the curve of half a million bars, or a hundred thousand trades. */
export const LONG_LIST_BYTES = 32 * 1024 * 1024;

/** Stands in a report as `trades_left_out` in place of `trades`, or as `equity_curve_left_out` in place of `equity_curve`. */
export interface LeftOut {
  count: number;
  bytes: number;
}

/** The file for a report with a long list. */
export interface ReportFile {
  /** Nothing may stand there yet. */
  path: string;
  /** Whether a long equity curve goes into it, too. */
  curve: boolean;
  /** What stands in it in front of the engine's own report; not empty. */
  head: Record<string, unknown>;
}

/** Whether the long lists of a report that was read stand in the file. */
export function isInFile(report: Record<string, unknown>, to: ReportFile | undefined): boolean {
  return to !== undefined && ("trades_left_out" in report || (to.curve && "equity_curve_left_out" in report));
}

interface List {
  name: string;
  /** What has come of it, its key included, until it turns out to be long. */
  pieces?: Buffer[];
  bytes: number;
  count: number;
  depth: number;
  inText: boolean;
  escaped: boolean;
}

const LISTS = ["trades", "equity_curve"].map((name) => ({ name, key: Buffer.from(`"${name}":[`) }));
const LONGEST_KEY = Math.max(...LISTS.map(({ key }) => key.length));

/** Counts a list's entries in `piece`; gives the place behind its closing bracket, or -1 where it goes on. */
function endOfList(list: List, piece: Buffer): number {
  for (let i = 0; i < piece.length; i++) {
    const c = piece[i];
    if (list.inText) {
      if (list.escaped) list.escaped = false;
      else if (c === 0x5c /* \ */) list.escaped = true;
      else if (c === 0x22 /* " */) list.inText = false;
    } else if (c === 0x22) list.inText = true;
    else if (c === 0x7b /* { */ || c === 0x5b /* [ */) { if (list.depth++ === 0) list.count++; }
    else if (c === 0x7d /* } */ || c === 0x5d /* ] */) { if (list.depth-- === 0) return i + 1; }
  }
  return -1;
}

/** Reads a report to its end and gives its text. Without a file the trades stay in it, however many they are. */
export async function readReport(stdout: Readable, to?: ReportFile, long = LONG_LIST_BYTES): Promise<string> {
  const text: Buffer[] = [];
  let held: Buffer = Buffer.alloc(0), list: List | undefined, file: FileHandle | undefined;
  const both = async (piece: Buffer) => { text.push(piece); await file?.appendFile(piece); };
  const hasPlace = (name: string) => to !== undefined && (name === "trades" || to.curve);

  /** From here on the list goes by. Its file, if there is one, begins with all that came before. */
  const letGo = async (now: List) => {
    const pieces = now.pieces!;
    now.pieces = undefined;
    if (!to || !hasPlace(now.name)) return;
    if (!file) {
      await mkdir(dirname(to.path), { recursive: true });
      file = await open(to.path, "wx");
      const before = Buffer.concat(text);
      await file.appendFile(JSON.stringify(to.head).slice(0, -1) + ",");
      await file.appendFile(before.subarray(before.indexOf("{") + 1));
    }
    for (const piece of pieces) await file.appendFile(piece);
  };

  try {
    for await (const chunk of stdout as AsyncIterable<Buffer>) {
      let piece = held.length ? Buffer.concat([held, chunk]) : chunk;
      held = Buffer.alloc(0);
      while (piece.length) {
        if (!list) {
          const [next] = LISTS.map(({ name, key }) => ({ name, key, at: piece.indexOf(key) })).filter(({ at }) => at >= 0).sort((a, b) => a.at - b.at);
          const before = next ? next.at : Math.max(0, piece.length - LONGEST_KEY + 1); // a key may begin in one chunk and end in the next
          await both(piece.subarray(0, before));
          piece = piece.subarray(before);
          if (!next) { held = piece; break; }
          list = { name: next.name, pieces: [next.key], bytes: next.key.length, count: 0, depth: 0, inText: false, escaped: false };
          piece = piece.subarray(next.key.length);
        }
        const end = endOfList(list, piece), part = end < 0 ? piece : piece.subarray(0, end);
        list.bytes += part.length;
        if (list.pieces) list.pieces.push(part); else if (hasPlace(list.name)) await file!.appendFile(part);
        if (list.pieces && list.bytes > long && (to || list.name !== "trades")) await letGo(list);
        if (end < 0) break;
        if (list.pieces) for (const whole of list.pieces) await both(whole);
        else {
          const said = Buffer.from(`"${list.name}_left_out":${JSON.stringify({ count: list.count, bytes: list.bytes } satisfies LeftOut)}`);
          text.push(said);
          if (!hasPlace(list.name)) await file?.appendFile(said);
        }
        list = undefined;
        piece = piece.subarray(end);
      }
    }
    await both(held);
  } finally {
    await file?.close();
  }
  return Buffer.concat(text).toString("utf8");
}
