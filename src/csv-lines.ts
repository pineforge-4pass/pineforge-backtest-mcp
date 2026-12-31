/**
 * Price files of any size: the first line alone, or the lines piece by piece, never the whole file as one text. A text in Node
 * ends at half a gigabyte, which is nine to ten million bars, and a million bars as one cost some hundred megabytes for nothing.
 */

import { createReadStream, createWriteStream } from "node:fs";
import { chmod, open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

/** The first line of a file, as far as 64 KiB go. */
export async function firstLine(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(65_536), 0, 65_536, 0);
    return buffer.toString("utf8", 0, bytesRead).split(/\r?\n/, 1)[0]!;
  } finally {
    await file.close();
  }
}

/** The cells of a line, a quoted one without its quotation marks and the blanks around them. */
export function cellsOf(line: string, separator = ","): string[] {
  if (!line.includes('"')) return line.split(separator);
  return [...`${separator}${line}`.matchAll(CELLS[separator]!)].map(([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain!);
}

const CELLS: Record<string, RegExp> = Object.fromEntries([",", ";", "\t"].map((s) => [s, new RegExp(`${s}(?: *"((?:[^"]|"")*)" *(?=${s}|$)|([^${s}]*))`, "g")]));

export type Encoding = "utf-8" | "utf-16le" | "utf-16be";

/** The first bytes of a file, in hex. */
export async function firstBytes(path: string, count: number): Promise<string> {
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(count), 0, count, 0);
    return buffer.toString("hex", 0, bytesRead);
  } finally {
    await file.close();
  }
}

/** How a file is written, by its byte-order mark: a spreadsheet's "Unicode text" is UTF-16. */
export async function encodingOf(path: string): Promise<Encoding> {
  const mark = await firstBytes(path, 2);
  return mark === "fffe" ? "utf-16le" : mark === "feff" ? "utf-16be" : "utf-8";
}

/** The lines of a file, a megabyte's worth at a time. */
export async function* linesOf(path: string, encoding: Encoding = "utf-8"): AsyncGenerator<string[]> {
  const decoder = new TextDecoder(encoding, { ignoreBOM: encoding === "utf-8" });
  let rest = "";
  for await (const piece of createReadStream(path, { highWaterMark: 1 << 20 })) {
    const lines = (rest + decoder.decode(piece as Buffer, { stream: true })).split("\n");
    rest = lines.pop()!;
    yield lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  }
  if (rest) yield [rest];
}

/** Writes `to` as `change` makes it of each line of `from`; a line for which it gives nothing is left out. */
export async function rewrite(from: string, to: string, change: (line: string, row: number) => string | undefined, encoding?: Encoding): Promise<void> {
  await pipeline(async function* () {
    let row = 0;
    for await (const lines of linesOf(from, encoding)) {
      let text = "";
      for (const line of lines) {
        const changed = change(line, ++row);
        if (changed !== undefined) text += changed + "\n";
      }
      if (text) yield text;
    }
  }, createWriteStream(to, "utf8"));
  await chmod(to, 0o644); // docker mounts the file itself, and the engine's user has to be able to read it (src/bind-input.ts)
}
