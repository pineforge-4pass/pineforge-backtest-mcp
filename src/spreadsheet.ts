/**
 * A price file as a spreadsheet saves it: semicolons or tabs between the columns, a comma before the decimals, marks between the thousands,
 * UTF-16, the day in one column and the hour in the next. The engine reads none of that, so such a file is written anew in the plain form,
 * line for line: commas, a point before the decimals, UTF-8. The times stay as they are written (src/price-file.ts reads them). A number that
 * can be read in two ways is refused, with its line and what to write in its place.
 */

import { createReadStream } from "node:fs";
import { cellsOf, encodingOf, firstBytes, linesOf, rewrite, type Encoding } from "./csv-lines.js";
import { csvCell } from "./parity/index.js";
import { PRICE_NAMES, PriceFileError, TIME_NAMES } from "./price-file.js";

const SEPARATORS = [",", ";", "\t"] as const;
type Separator = (typeof SEPARATORS)[number];
type Sign = "." | ",";

/** Some programs put a name in angle brackets: <CLOSE>. */
const nameOf = (cell: string) => cell.trim().replace(/^<(.*)>$/, "$1").trim();

interface Layout {
  separator: Separator;
  names: string[];
  /** A name that counts stands in brackets, where the engine doesn't find it. */
  bracketed: boolean;
  /** The columns with a time, under the names that they have; the day and the hour of two columns are one of them. */
  times: Array<{ name: string; at: number[] }>;
  numbers: Array<{ name: string; at: number }>;
}

const OF_DAY = /^(\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?( *[AP]\.?M\.?)?|([01]\d|2[0-3])[0-5]\d([0-5]\d)?)$/i;

/** The columns of a name: those in its own spelling, or if there is none those in other capitals. */
function columnsOf(names: string[], name: string): number[] {
  const all = (list: string[]) => list.flatMap((one, at) => (one === name ? [at] : [])), own = all(names);
  return own.length > 0 ? own : all(names.map((one) => one.toLowerCase()));
}

/** Where everything stands, of equal names the last as the engine has it; undefined for a first line that doesn't name the four prices. `row`: the first one behind it. */
function layoutOf(head: string, row: string | undefined): Layout | undefined {
  for (const separator of SEPARATORS) {
    const written = cellsOf(head.replace(/^\uFEFF/, ""), separator), names = written.map(nameOf), place = (name: string) => columnsOf(names, name).at(-1) ?? -1;
    if (!PRICE_NAMES.slice(0, 4).every((name) => place(name) >= 0)) continue;
    const cells = row === undefined ? [] : cellsOf(row, separator).map((cell) => cell.trim()), [day, hour] = [place("date"), place("time")];
    const joined = day >= 0 && hour >= 0 && OF_DAY.test(cells[hour] ?? "") && !(cells[day] ?? ":").includes(":");
    const times = TIME_NAMES.map(place).filter((at) => at >= 0 && !(joined && (at === day || at === hour))).map((at) => ({ name: names[at]!, at: [at] }));
    return {
      separator, names, bracketed: [...TIME_NAMES, ...PRICE_NAMES].some((name) => written[place(name)]?.includes("<")),
      times: joined ? [{ name: "datetime", at: [day, hour] }, ...times] : times,
      numbers: PRICE_NAMES.map((name) => ({ name, at: place(name) })).filter(({ at }) => at >= 0),
    };
  }
  return undefined;
}

/** What may stand between the thousands beside a comma and a point: blanks, of which some don't break a line, and an apostrophe. */
const GAPS = /(?<=\d)[ \u00A0\u2009\u202F'’](?=\d{3}(?!\d))/g;

/**
 * Which sign stands before the decimals of a number; "either" for one that could be a thousands mark as well (1,234), null for a number without
 * any, undefined for no number at all.
 */
function decimalSign(cell: string): Sign | "either" | null | undefined {
  const text = cell.replace(GAPS, ""), gaps = text !== cell;
  if (/^[-+]?\d+(E[-+]?\d+)?$/i.test(text)) return null;
  const power = /^[-+]?\d([.,])\d+E[-+]?\d+$/i.exec(text);
  if (power) return power[1] as Sign;
  const signs = [...text].filter((c) => c === "." || c === ",") as Sign[], last = signs.at(-1);
  if (last === undefined || !/^[-+]?[\d.,]*\d$/.test(text)) return undefined;
  const thousands = (mark: Sign, whole: string) => new RegExp(`^[-+]?[1-9]\\d{0,2}(\\${mark}\\d{3})+$`).test(whole), other = last === "." ? "," : ".";
  if (signs.length === 1) return !gaps && thousands(last, text) ? "either" : last;
  if (gaps) return undefined;
  if (signs.every((sign) => sign === last)) return thousands(last, text) ? other : undefined;
  return signs.slice(0, -1).every((sign) => sign === other) && thousands(other, text.slice(0, text.lastIndexOf(last))) ? last : undefined;
}

/** A number in the engine's spelling. */
const plainNumber = (cell: string, decimal: Sign) => cell.replace(GAPS, "").replaceAll(decimal === "." ? "," : ".", "").replace(",", ".").replace(/^\+/, "");

/** A thousands mark or a decimal comma can stand in a file with commas only between quotation marks. */
const MARKED = /"[^"]*\d[,' \u00A0\u2009\u202F’]\d[^"]*"/;

async function hasMarks(path: string): Promise<boolean> {
  let quoted = false; // looked for in the bytes: nearly no file has one, and ten million rows are searched in a moment
  for await (const piece of createReadStream(path, { highWaterMark: 1 << 20 })) if ((piece as Buffer).includes(0x22)) { quoted = true; break; }
  if (quoted) for await (const lines of linesOf(path)) if (lines.some((line) => line.includes('"') && MARKED.test(line))) return true;
  return false;
}

async function firstRows(path: string, encoding: Encoding): Promise<[string, string | undefined]> {
  const found: string[] = [];
  for await (const lines of linesOf(path, encoding)) for (const line of lines) {
    if (found.length === 0 || line.trim() !== "") found.push(line);
    if (found.length === 2) return [found[0]!, found[1]];
  }
  return [found[0] ?? "", undefined];
}

/** Whether nothing stands in a row: a spreadsheet writes the separators of cells that were emptied. */
const isEmpty = (line: string, separator: Separator) => line.replaceAll(separator, "").trim() === "";

/** Nobody guesses which column is the volume, but a script that sees none has to be told. */
function withoutVolume({ names, numbers }: Layout): string | undefined {
  const maybe = numbers.some(({ name }) => name === "volume") ? [] : names.filter((name) => /vol|成交量/i.test(name));
  if (maybe.length === 0) return undefined;
  return `No column of your price file is named volume, so the script sees no volume. If ${maybe.join(" or ")} holds it, name that column volume; its numbers are taken as they are written.`;
}

export interface PlainFile {
  path: string;
  /** How its numbers were read, where they had to be, and what of it nobody has read. */
  said: string[];
}

/** The first bytes of files that aren't text: packed ones, among them the workbooks of spreadsheets (.xlsx and .ods are zip files). */
const PACKED = /^(504b0304|1f8b|d0cf11e0|377abcaf|52617221|28b52ffd|fd377a58|50415231)/;

/** The file itself where it is plain already, or can't be told; else a copy in the plain form at `to`. */
export async function plainForm(from: string, to: string): Promise<PlainFile> {
  if (PACKED.test(await firstBytes(from, 4))) throw new PriceFileError("this is a packed file or a workbook, not text. Unpack it, or save it as CSV.", 1);
  const encoding = await encodingOf(from), [head, second] = await firstRows(from, encoding), layout = layoutOf(head, second);
  if (!layout) return { path: from, said: [] };
  const { separator, names, times, numbers } = layout, columns = names.length, noVolume = withoutVolume(layout);
  const plain = separator === "," && encoding === "utf-8" && !layout.bracketed && times.every(({ at }) => at.length === 1);
  if (plain && !(await hasMarks(from))) return { path: from, said: noVolume === undefined ? [] : [noVolume] };
  for (const { name } of numbers) {
    if (columnsOf(names, name).length > 1) throw new PriceFileError(`it names the column ${name} more than once. Give the one that counts this name, and the others another.`, 1);
  }

  const cellsIn = (line: string, row: number): string[] => {
    const cells = cellsOf(line, separator).map((cell) => cell.trim());
    if (cells.length === columns || cells.slice(columns).every((cell) => cell === "") && cells.length > columns) return cells;
    throw new PriceFileError(`it has ${cells.length} cells, and the first line names ${columns} columns. ${cells.length > columns
      ? "A column has no name, or a number has a mark in it that parts the columns." : "The file ends in the middle of a row, or a cell is missing."}`, row);
  };
  // Which sign stands before the decimals shows in the whole file, not in each number.
  const seen = new Map<Sign | "1,234" | "1.234", { cell: string; row: number }>();
  let row = 0;
  for await (const lines of linesOf(from, encoding)) for (const line of lines) {
    if (++row === 1 || isEmpty(line, separator)) continue;
    const cells = cellsIn(line, row);
    for (const { name, at } of numbers) {
      const cell = cells[at]!;
      if (cell === "" || (name === "volume" && /^nan$/i.test(cell))) continue;
      const sign = decimalSign(cell);
      if (sign === undefined) throw new PriceFileError(`"${cell.slice(0, 40)}" in the column ${name} is no number.`, row);
      const kind = sign === "either" ? (cell.includes(",") ? "1,234" : "1.234") : sign;
      if (kind !== null && !seen.has(kind)) seen.set(kind, { cell, row });
    }
  }
  const [point, comma, eitherComma, eitherPoint] = ([".", ",", "1,234", "1.234"] as const).map((sign) => seen.get(sign));
  if (point && comma) {
    throw new PriceFileError(`${comma.cell} has a comma before the decimals, and ${point.cell} in line ${point.row} a point. Write the numbers of the whole file alike.`, comma.row);
  }
  if (eitherComma && !point && !comma) {
    const { cell, row } = eitherComma, [whole, small] = [cell.replace(",", ""), cell.replace(",", ".")];
    throw new PriceFileError(`${cell} can be ${whole} or ${small}, and no number in the file shows which. Write it as ${whole} or as ${small}.`, row);
  }
  const decimal: Sign = comma ? "," : ".", said: string[] = [];
  // Three decimals behind a point are common, and thousands with points in every number of a file are not.
  if (eitherPoint && !point && !comma) {
    said.push(`${eitherPoint.cell} in line ${eitherPoint.row} of your price file was read as a number with three decimals, and so was every number like it. If the point stands between thousands, write the numbers without it.`);
  }

  let example: string | undefined;
  await rewrite(from, to, (line, at) => {
    if (at === 1) return [...times, ...numbers].map(({ name }) => csvCell(name)).join(",");
    if (isEmpty(line, separator)) return "";
    const cells = cellsIn(line, at);
    return [
      ...times.map(({ at }) => csvCell(at.map((one) => cells[one]!).join(" "))),
      ...numbers.map(({ at: place }) => {
        const cell = cells[place]!, number = /\d/.test(cell) ? plainNumber(cell, decimal) : cell;
        if (number !== cell) example ??= `${cell} as ${number}`;
        return number;
      }),
    ].join(",");
  }, encoding);
  if (example !== undefined) said.push(`The numbers in your price file were read as a spreadsheet writes them: ${example}.`);
  if (noVolume !== undefined) said.push(noVolume);
  return { path: to, said };
}
