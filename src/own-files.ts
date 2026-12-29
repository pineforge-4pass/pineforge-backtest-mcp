/**
 * What the server writes into the user's folder: the report of a run, downloaded prices and the note beside them. It never writes over a
 * file that it hasn't made itself. Where one stands under the name, the server takes a free name beside it, and the answer says so. It knows
 * its own reports by their first field, and its own prices by the note beside them, which holds their checksum.
 */

import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { INSTRUMENT_SCHEMA, isOwnNote, madeWithNote, sidecarPath } from "./instrument.js";

/** The first field of every report in a file. */
export const MADE_BY = { made_by: "pineforge-backtest-mcp" } as const;

const MARKED = /^\s*\{\s*"made_by"\s*:\s*"pineforge-backtest-mcp"/;
/** Reports had no such field up to 0.9.55. These two stand in front of the engine's own part. */
const OLDER = [new RegExp(`"instrument":\\s*\\{\\s*"schema":\\s*"${INSTRUMENT_SCHEMA}"`), /"instrument_text":/];
const BEGINNING_BYTES = 64 * 1024;

const isThere = (path: string) => lstat(path).then(() => true, (e: NodeJS.ErrnoException) => {
  if (e.code === "ENOENT") return false;
  throw e;
});

/** A regular file, and no link to one: what stands in it can be the server's own. */
const isFile = (path: string) => lstat(path).then((found) => found.isFile(), () => false);

export interface OwnKind {
  ending: string;
  /** What comes between a name with another ending and this one: strategy.pine.report.json. */
  between: string;
  isOurs(path: string): Promise<boolean>;
  /** Whether what else is written under that name has a place, too. */
  hasRoom?(path: string): Promise<boolean>;
  said(taken: string, given: string): string;
}

export const REPORT: OwnKind = {
  ending: ".json", between: ".report",
  async isOurs(path) {
    if (!(await isFile(path))) return false;
    const file = await open(path, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(BEGINNING_BYTES), 0, BEGINNING_BYTES, 0), text = buffer.toString("utf8", 0, bytesRead);
      return MARKED.test(text) || (/^\s*\{/.test(text) && OLDER.every((sign) => sign.test(text)));
    } finally {
      await file.close();
    }
  },
  said: (taken, given) => `${taken} is not a report that this server wrote, so it was left as it is. The report is in ${given}.`,
};

export const PRICES: OwnKind = {
  ending: ".csv", between: "",
  isOurs: async (path) => (await isFile(path)) && madeWithNote(path),
  hasRoom: async (path) => !(await isThere(sidecarPath(path))) || isOwnNote(path),
  said: (taken, given) => `${taken} is not a file of prices as this server wrote it, so it was left as it is. The prices are in ${given}.`,
};

/** The name that is tried after the first `n`: strategy.pine.report.json, strategy.pine.report-2.json; for notes.json notes-2.json. */
function beside(wanted: string, n: number, { ending, between }: OwnKind): string {
  const same = extname(wanted).toLowerCase() === ending, count = same ? n + 1 : n;
  return `${same ? wanted.slice(0, -ending.length) : wanted + between}${count > 1 ? `-${count}` : ""}${ending}`;
}

/** Gives a file a name that is free; false where somebody has taken it meanwhile, for a renamed file would go over theirs. */
async function claim(part: string, path: string): Promise<boolean> {
  try {
    await link(part, path);
  } catch {
    if (await isThere(path)) return false;
    await rename(part, path); // this folder knows no links
    return true;
  }
  await rm(part, { force: true });
  return true;
}

/** The first name, the wanted one before those beside it, that is free or has a file of the server's own that may be written `anew`. */
async function nameFor(part: string, wanted: string, kind: OwnKind, anew: boolean): Promise<string> {
  for (let n = 0; ; n++) {
    const path = n === 0 ? wanted : beside(wanted, n, kind);
    if (!(await kind.hasRoom?.(path) ?? true)) continue;
    if (!(await isThere(path)) && await claim(part, path)) return path;
    if (!anew || !(await kind.isOurs(path))) continue;
    await rename(part, path);
    return path;
  }
}

/** Where a file is written until it is whole. */
export const partOf = (wanted: string) => `${wanted}.${randomBytes(4).toString("hex")}.part`;

export interface Kept {
  path: string;
  /** What the answer says where it is another name than the one that was wanted. */
  said?: string;
}

/** Gives a whole file its name. */
export async function keep(part: string, wanted: string, kind: OwnKind, anew = true): Promise<Kept> {
  try {
    const path = await nameFor(part, wanted, kind, anew);
    return { path, ...(path === wanted ? {} : { said: kind.said(basename(wanted), basename(path)) }) };
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Writes a file and gives it its name when it is whole. */
export async function writeOwn(wanted: string, kind: OwnKind, write: (part: string) => Promise<void>, anew = true): Promise<Kept> {
  const part = partOf(wanted);
  await mkdir(dirname(wanted), { recursive: true });
  try {
    await write(part);
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined);
    throw error;
  }
  return keep(part, wanted, kind, anew);
}
