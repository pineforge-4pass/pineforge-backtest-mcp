/**
 * The instrument a backtest runs on: lot size, tick size, point value, type and currencies.
 *
 * The engine knows nothing of the instrument unless it is told: with no lot size
 * (`qty_step`) it cuts an order down to six significant digits, and trades can differ
 * from TradingView's. This module builds the `pineforge-instrument/v1` object;
 * `syminfoFile` is the part of it that the engine reads itself, one flat JSON file
 * (PINEFORGE_SYMINFO).
 *
 * A run gets what its user states (`syminfo`) and nothing else. What is known besides is told in
 * the result, as the `syminfo` to pass on, and used by no run: what Binance's public exchangeInfo
 * says of a symbol that the user names, what fetch_binance_ohlcv wrote next to the CSV, and the
 * steps in which the user's own prices and sizes move. Binance's lot step is not even told as a
 * lot size, for TradingView's is another one for most symbols.
 *
 * Every number is finite and within 1e-12..1e12 and every string is at most 64
 * printable ASCII characters, or it is dropped (and named in `source.dropped`).
 * A run is never refused for want of an instrument: it goes ahead, and the result says so
 * in `instrument` and in a warning.
 */

import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { open, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { DEFAULT_PRICE_STEP, priceStep } from "./parity/index.js";

export type BinanceMarket = "spot" | "usdt_perp";

export const INSTRUMENT_SCHEMA = "pineforge-instrument/v1" as const;
export const NUMBER_MIN = 1e-12;
export const NUMBER_MAX = 1e12;
export const STRING_MAX = 64;
const REASON_MAX = 200;
const SIDECAR_MAX_BYTES = 64 * 1024;

export const NUMBER_KEYS = ["qty_step", "mincontract", "mintick", "pointvalue"] as const;
export const STRING_KEYS = ["type", "currency", "basecurrency"] as const;

/**
 * Whose word an instrument is: the user's (that of every run), Binance's public list (what fetch_binance_ohlcv records), or
 * TradingView's lot size beside Binance's values, in a sidecar of an earlier version.
 */
export type LotOrigin = "tradingview" | "exchange" | "user";

export interface InstrumentSource {
  kind: LotOrigin;
  market?: BinanceMarket;
  symbol?: string;
  /** Read from the CSV's sidecar. */
  via?: "sidecar";
  /** Only in a sidecar and in fetch_binance_ohlcv's result. */
  fetched_at?: string;
  dropped?: string[];
}

export interface Instrument {
  schema: typeof INSTRUMENT_SCHEMA;
  /** True when the lot grid (qty_step) is known; the other fields may be set either way. */
  resolved: boolean;
  reason?: string;
  qty_step?: number;
  mincontract?: number;
  mintick?: number;
  pointvalue?: number;
  type?: string;
  currency?: string;
  basecurrency?: string;
  source?: InstrumentSource;
}

// ─── Validation ───────────────────────────────────────────────────────────

/** The number when it is finite and within 1e-12..1e12, else undefined. */
export function cleanNumber(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return v >= NUMBER_MIN && v <= NUMBER_MAX ? v : undefined;
}

/** The string when it is 1..limit printable ASCII characters, else undefined. */
export function cleanString(v: unknown, limit = STRING_MAX): string | undefined {
  if (typeof v !== "string" || v.length === 0 || v.length > limit) return undefined;
  return /^[\x20-\x7e]+$/.test(v) ? v : undefined;
}

/**
 * A name from a file or a server (an asset, a symbol, a type): letters, digits and _ . : - only, at most 32
 * characters. It ends up in text the model reads, so free text is not carried.
 */
export function cleanToken(v: unknown): string | undefined {
  return typeof v === "string" && /^[A-Za-z0-9_.:-]{1,32}$/.test(v) ? v : undefined;
}

/** A Binance filter value ("0.00001000", or a number) as a clean number. */
function binanceNumber(v: unknown): number | undefined {
  if (typeof v === "string" && /^\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v)) return cleanNumber(Number(v));
  return cleanNumber(v);
}

/** Free text for `reason`, made printable ASCII and at most 200 characters. */
export function reasonText(text: string): string {
  return text.replace(/[^\x20-\x7e]+/g, "?").trim().slice(0, REASON_MAX) || "unknown";
}

/** Error text without the credentials of any URL in it (user:password@host). */
export function redactCredentials(text: string): string {
  return text.replace(/\/\/[^/@\s]*@/g, "//");
}

// ─── The `syminfo` tool argument ──────────────────────────────────────────

const stepNumber = z.number().min(NUMBER_MIN).max(NUMBER_MAX);
const shortText = z.string().min(1).max(STRING_MAX).regex(/^[\x20-\x7e]+$/, "printable ASCII only");

export const SyminfoArgSchema = z.object({
  qty_step: stepNumber.describe(
    "Lot size in base units: order quantities are floored to a multiple of it. " +
    "Defaults to mincontract when only that is given."
  ).optional(),
  mincontract: stepNumber.describe(
    "syminfo.mincontract: the smallest tradable quantity step (TradingView reports the lot size here). " +
    "Defaults to qty_step when only that is given."
  ).optional(),
  mintick: stepNumber.describe("Price tick size (syminfo.mintick). Fills round to it. Engine default 0.01.").optional(),
  pointvalue: stepNumber.describe("Money per price point per contract (syminfo.pointvalue). Engine default 1.").optional(),
  type: shortText.describe("syminfo.type, e.g. 'crypto', 'forex', 'stock'.").optional(),
  currency: shortText.describe("syminfo.currency, e.g. 'USDT'.").optional(),
  basecurrency: shortText.describe("syminfo.basecurrency, e.g. 'BTC'.").optional(),
}).strict();

export type UserSyminfo = z.infer<typeof SyminfoArgSchema>;

// ─── Building the instrument ──────────────────────────────────────────────

export function unresolvedInstrument(reason: string, source?: InstrumentSource): Instrument {
  return { schema: INSTRUMENT_SCHEMA, resolved: false, reason: reasonText(reason), ...(source ? { source } : {}) };
}

/**
 * The file the engine reads the instrument from (PINEFORGE_SYMINFO): one flat object with the values that
 * are known and nothing else, since every text and number in it becomes a fact of the market. Undefined
 * when nothing is known: the run is then the image's own.
 */
export function syminfoFile(i: Instrument): string | undefined {
  const known = [...NUMBER_KEYS, ...STRING_KEYS].filter((k) => i[k] !== undefined).map((k) => [k, i[k]] as const);
  return known.length ? JSON.stringify(Object.fromEntries(known)) + "\n" : undefined;
}

/** What the result says when nothing was applied: nothing of the instrument was stated, so the run is the image's own. */
export const NOT_APPLIED_WARNING =
  "no instrument was applied: the engine ran with its defaults (no lot size, tick 0.01, point value 1)";

/** One symbol of Binance's exchangeInfo (spot /api/v3 or USD-M /fapi/v1). */
export interface BinanceSymbolInfo {
  symbol: string;
  status?: string;
  contractType?: string;
  baseAsset?: string;
  quoteAsset?: string;
  filters?: unknown;
}

function filterOf(info: BinanceSymbolInfo, type: string): Record<string, unknown> | undefined {
  if (!Array.isArray(info.filters)) return undefined;
  const found = info.filters.find((f) => typeof f === "object" && f !== null && (f as { filterType?: unknown }).filterType === type);
  return found as Record<string, unknown> | undefined;
}

/** Why a Binance symbol has no lot size here. At most 64 characters: the grading core takes no longer reason. */
export const NO_LOT_REASON = "TradingView's lot size for this symbol was not given";
/** What a warning then tells the caller to do. */
export const LOT_HINT =
  "Pass the lot size as `syminfo.qty_step` (a script on the symbol's chart on TradingView reads it as `syminfo.mincontract`).";

/**
 * What Binance knows of one of its symbols: tick size (PRICE_FILTER.tickSize), currencies, point value 1, type crypto.
 * No lot size: LOT_SIZE.stepSize is the exchange's own and not what TradingView has for most symbols.
 */
export function instrumentFromBinance(info: BinanceSymbolInfo, market: BinanceMarket): Instrument {
  const out: Instrument = { schema: INSTRUMENT_SCHEMA, resolved: false, reason: NO_LOT_REASON };
  const tick = binanceNumber(filterOf(info, "PRICE_FILTER")?.tickSize);
  if (tick !== undefined) out.mintick = tick;
  out.pointvalue = 1;
  const text = { type: "crypto", currency: info.quoteAsset, basecurrency: info.baseAsset };
  for (const k of STRING_KEYS) {
    const v = cleanToken(text[k]);
    if (v !== undefined) out[k] = v;
  }
  out.source = { kind: "exchange", market, symbol: info.symbol.toUpperCase(), ...(tick === undefined ? { dropped: ["mintick"] } : {}) };
  return out;
}

/** The Binance symbol that a user names, with its market where that is known. */
export interface NamedSymbol {
  symbol: string;
  market?: BinanceMarket;
}

/**
 * The instrument of a run: what the user states. qty_step and mincontract each default to the other. `named` is the Binance
 * symbol that they name, for the result's words; nothing of it is a value of the run.
 */
export function statedInstrument(user: UserSyminfo = {}, named?: NamedSymbol): Instrument {
  const out: Instrument = { schema: INSTRUMENT_SCHEMA, resolved: false };
  const dropped: string[] = [];
  const fields = { ...user, qty_step: user.qty_step ?? user.mincontract, mincontract: user.mincontract ?? user.qty_step } as Record<string, unknown>;
  const o = out as unknown as Record<string, unknown>;
  for (const k of [...NUMBER_KEYS, ...STRING_KEYS]) {
    if (fields[k] === undefined) continue;
    const mine = (NUMBER_KEYS as readonly string[]).includes(k) ? cleanNumber(fields[k]) : cleanString(fields[k]);
    if (mine === undefined) dropped.push(k);
    else o[k] = mine;
  }
  out.resolved = out.qty_step !== undefined;
  if (!out.resolved) out.reason = NO_LOT_REASON;
  if (named || givenSyminfo(user)) out.source = { kind: "user", ...named, ...(dropped.length ? { dropped } : {}) };
  return out;
}

/**
 * One line for the result: what instrument the run has and where its price step is from. `exported`: the user's price step
 * stands in their TradingView export.
 */
export function describeInstrument(i: Instrument, exported = false): string {
  const s = i.source;
  const market = s?.market === undefined ? "" : s.market === "usdt_perp" ? " USDT-M perpetual" : " spot";
  const what = s?.symbol ? `${s.symbol}${market}: ` : "";
  const lot = i.resolved ? `lot size ${i.qty_step} (your syminfo), `
    : `no lot size (${i.reason ?? "unknown"}), so order quantity is not floored to one but cut down to six significant digits; `;
  const step = i.mintick === undefined ? `${DEFAULT_PRICE_STEP} (the engine's default)`
    : `${i.mintick} (${exported ? "from your export's Properties" : "your syminfo"})`;
  return `${what}${lot}price step ${step}, point value ${i.pointvalue ?? 1}.`;
}

// ─── What is told and not used ────────────────────────────────────────────

/** What is known of a symbol besides what the user states. It is told, as the line to pass on, and no run uses it. */
export interface Told {
  /** Who says so, as a sentence begins with it. */
  from: string;
  facts: UserSyminfo;
}

const FACT_WORDS: Record<keyof UserSyminfo, string> = {
  qty_step: "lot size", mincontract: "mincontract", mintick: "price step", pointvalue: "point value",
  type: "type", currency: "currency", basecurrency: "base currency",
};

/** What a record holds, in the form of the `syminfo` argument; the lot size once, for mincontract defaults to it. */
export function factsOf(i: Instrument): UserSyminfo {
  return Object.fromEntries([...NUMBER_KEYS, ...STRING_KEYS]
    .filter((k) => i[k] !== undefined && !(k === "mincontract" && i.mincontract === i.qty_step))
    .map((k) => [k, i[k]]));
}

/** What is told and not stated by `user`; undefined where nothing is left. qty_step and mincontract are one: the lot size. */
export function unstated(told: Told | undefined, user: UserSyminfo = {}): Told | undefined {
  const lot = user.qty_step ?? user.mincontract;
  const facts = Object.fromEntries(Object.entries(told?.facts ?? {})
    .filter(([k]) => (k === "qty_step" || k === "mincontract" ? lot : user[k as keyof UserSyminfo]) === undefined));
  return told && Object.keys(facts).length > 0 ? { from: told.from, facts } : undefined;
}

/** "Binance's public list (spot BTCUSDT) has price step 0.01, type crypto, ...", without the full stop. */
export function toldText({ from, facts }: Told): string {
  return `${from} has ${Object.entries(facts).map(([k, v]) => `${FACT_WORDS[k as keyof UserSyminfo]} ${v}`).join(", ")}`;
}

/** A result's sentence on what is told and not stated, with the line that states it; undefined where nothing is left. */
export function toldWarning(told: Told, user: UserSyminfo = {}, fileStep?: number): string | undefined {
  const open = unstated(told, user);
  if (!open) return undefined;
  const step = open.facts.mintick;
  const other = step !== undefined && step !== DEFAULT_PRICE_STEP;
  return `${toldText(open)}. You have not stated that, so this run did not use it` +
    (step === undefined ? "" : `; for the price step it used ${DEFAULT_PRICE_STEP}, the engine's own default`) +
    (other ? ", and rounded every fill to that" : "") +
    (other && step < DEFAULT_PRICE_STEP ? ` (a price below ${DEFAULT_PRICE_STEP} fills at 0)` : "") +
    (step !== undefined && fileStep !== undefined && fileStep !== step ? `. The prices in your file are multiples of ${fileStep}` : "") +
    `. If it holds for your bars, pass \`"syminfo": ${JSON.stringify({ ...user, ...open.facts })}\`.`;
}

// ─── Warnings ─────────────────────────────────────────────────────────────

/** The warning for an instrument whose lot grid is unknown (docs: "what unresolved means"). */
export function unresolvedWarning(label: string, reason: string): string {
  return (
    `instrument grid unavailable for ${label} (${reason}): order quantity is not floored to a lot size ` +
    `but cut down to six significant digits, so trades can differ from TradingView's. ${LOT_HINT}`
  );
}

/** Trade quantities that are not multiples of the lot step (tolerance: 1e-6 of one step, or float rounding of the quantity). */
function lotMismatches(report: unknown, step: number): { bad: number; total: number; onlyRangeEnd: boolean } | undefined {
  const trades = (report as { trades?: unknown } | null)?.trades;
  if (!Array.isArray(trades)) return undefined;
  let total = 0;
  const bad: boolean[] = []; // one entry per mismatch: whether it is the range-end mark
  for (const t of trades) {
    const q = (t as { qty?: unknown } | null)?.qty;
    if (typeof q !== "number" || !Number.isFinite(q)) continue;
    total++;
    const tolerance = Math.max(1e-6 * step, 8 * Number.EPSILON * Math.abs(q));
    if (Math.abs(q - Math.round(q / step) * step) > tolerance) bad.push((t as { open_at_end?: unknown }).open_at_end === true);
  }
  return { bad: bad.length, total, onlyRangeEnd: bad.length === 1 && bad[0] === true };
}

/** What the engine writes down of the instrument in applied_runtime.syminfo; it keeps no record of the tick and the point value. */
const RECORDED_KEYS = ["qty_step", "mincontract", ...STRING_KEYS] as const;

/**
 * The engine's own record of what it applied against what it was handed, and whether its trades bear the lot
 * size out. It speaks only when a value is missing from that record or differs there (an image that is too old
 * to read the file, or reads a part of it). An engine that predates the lot grid records it and ignores it,
 * which only the trade quantities show (`quantities`: false skips that check).
 */
export function appliedWarnings(asked: Instrument, report: unknown, quantities = true): string[] {
  const record = (report as { applied_runtime?: { syminfo?: unknown } } | null)?.applied_runtime?.syminfo;
  const applied = (typeof record === "object" && record !== null ? record : {}) as Record<string, unknown>;
  const missing = RECORDED_KEYS.filter((k) => asked[k] !== undefined && applied[k] !== asked[k]);
  if (missing.length > 0) {
    return [
      `the engine's report does not show ${missing.join(", ")} of the instrument as applied (applied_runtime.syminfo): ` +
      "its image may be too old to take them" +
      (missing.includes("qty_step") ? ", so the lot size was probably not applied" : ""),
    ];
  }
  const m = quantities && asked.qty_step !== undefined ? lotMismatches(report, asked.qty_step) : undefined;
  if (!m || m.bad === 0 || m.onlyRangeEnd) return [];
  return [
    `the engine reported the lot size applied, but ${m.bad} of ${m.total} trade quantities are not multiples of it ` +
    "(an older engine ignores it)",
  ];
}

// ─── The sidecar next to a fetched CSV ────────────────────────────────────

export function sidecarPath(csvPath: string): string {
  return `${csvPath}.instrument.json`;
}

export interface SidecarFeed {
  interval: string;
  first_open_time: number;
  last_open_time: number;
  bars: number;
}

/** Opening times of a CSV's first and last bar, reading only its two ends. */
export async function csvBarRange(csvPath: string): Promise<{ first: number; last: number } | undefined> {
  const fh = await open(csvPath, "r");
  try {
    const { size } = await fh.stat();
    const span = Math.min(size, 8192);
    const head = Buffer.alloc(span);
    const tail = Buffer.alloc(span);
    await fh.read(head, 0, span, 0);
    await fh.read(tail, 0, span, size - span);
    const rows = (b: Buffer) => b.toString("utf8").split(/\r?\n/).filter((l) => /^\d+,/.test(l));
    const first = Number(rows(head)[0]?.split(",")[0]);
    const last = Number(rows(tail).pop()?.split(",")[0]);
    return Number.isFinite(first) && Number.isFinite(last) ? { first, last } : undefined;
  } finally {
    await fh.close();
  }
}

/**
 * Write the sidecar of `csvPath`: the instrument, plus the bar range it was fetched for.
 * The CSV's path was scoped by the caller; the sidecar sits beside it, so what is already
 * at its name is removed first (a symbolic link itself, never its target) and the file is
 * created exclusively: nothing is ever written through a link.
 */
export async function writeSidecar(csvPath: string, instrument: Instrument, feed: SidecarFeed): Promise<string> {
  const path = sidecarPath(csvPath);
  const sha256 = await sha256Of(csvPath);
  await rm(path, { force: true });
  await writeFile(path, JSON.stringify({ ...instrument, csv: { ...feed, sha256 } }, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  return path;
}

/** sha256 of a file, read in chunks (a CSV can be large). */
async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function removeSidecar(csvPath: string): Promise<void> {
  await rm(sidecarPath(csvPath), { force: true });
}

/** The reasons this module itself writes for an unresolved instrument: all a sidecar may carry; anything else is "unspecified". */
const KNOWN_REASONS: ReadonlySet<string> = new Set([
  "no symbol, syminfo or sidecar was given",
  "sidecar ignored",
  "syminfo has no qty_step or mincontract",
  "the sidecar has no usable qty_step",
  NO_LOT_REASON,
]);

/** A sidecar's `reason` is text anyone may have written, and it ends up in text a model reads: fixed text only. */
function sidecarReason(raw: unknown): string {
  if (raw === undefined) return "the sidecar has no usable qty_step";
  return typeof raw === "string" && KNOWN_REASONS.has(raw) ? raw : "unspecified";
}

/** An instrument read from untrusted JSON: known keys only, every value validated. */
function sanitize(raw: Record<string, unknown>): Instrument {
  const out: Instrument = { schema: INSTRUMENT_SCHEMA, resolved: false };
  const o = out as unknown as Record<string, unknown>;
  for (const k of NUMBER_KEYS) {
    const v = cleanNumber(raw[k]);
    if (v !== undefined) o[k] = v;
  }
  for (const k of STRING_KEYS) {
    const v = cleanToken(raw[k]);
    if (v !== undefined) o[k] = v;
  }
  // As for the user's values: either one is the lot size.
  if (out.qty_step === undefined && out.mincontract !== undefined) out.qty_step = out.mincontract;
  if (out.mincontract === undefined && out.qty_step !== undefined) out.mincontract = out.qty_step;
  const src = (typeof raw.source === "object" && raw.source !== null ? raw.source : {}) as Record<string, unknown>;
  // An earlier version marked a lot size `default` where it had none for the symbol and took the usual one. Not taken.
  const guessed = src.kind === "default";
  if (guessed) {
    delete out.qty_step;
    delete out.mincontract;
  }
  out.resolved = out.qty_step !== undefined;
  if (!out.resolved) out.reason = guessed ? NO_LOT_REASON : sidecarReason(raw.reason);
  const market = src.market === "spot" || src.market === "usdt_perp" ? src.market : undefined;
  const symbol = typeof src.symbol === "string" && /^[A-Z0-9_]{2,40}$/.test(src.symbol) ? src.symbol : undefined;
  out.source = {
    kind: src.kind === "tradingview" ? "tradingview"
      : guessed || src.kind === "exchange" || src.kind === "binance_exchange_info" ? "exchange"
      : "user",
    ...(market ? { market } : {}),
    ...(symbol ? { symbol } : {}),
    via: "sidecar",
  };
  return out;
}

export interface SidecarRead {
  instrument?: Instrument;
  /** Why a sidecar that exists was not used. */
  ignored?: string;
}

/**
 * The sidecar's bytes, or why not: opened without following a symbolic link, checked on the open file
 * (a regular file), and read up to the size limit and no further.
 */
async function readSmallFile(path: string): Promise<{ text?: string; missing?: boolean; notSmall?: boolean; unreadable?: boolean }> {
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { missing: true };
    if (code === "ELOOP" || code === "EMLINK" || code === "ENOTDIR") return { notSmall: true };
    return { unreadable: true };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > SIDECAR_MAX_BYTES) return { notSmall: true };
    const buf = Buffer.alloc(SIDECAR_MAX_BYTES + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > SIDECAR_MAX_BYTES) return { notSmall: true };
    return { text: buf.subarray(0, bytesRead).toString("utf8") };
  } finally {
    await fh.close();
  }
}

/** Locate the sidecar beside the caller's file and verify it against the input snapshot. */
export async function readSidecar(csvPath: string, inputPath: string = csvPath): Promise<SidecarRead> {
  const path = sidecarPath(csvPath);
  const name = basename(path);
  const file = await readSmallFile(path);
  if (file.missing) return {};
  if (file.notSmall) return { ignored: `${name} is not a small regular file` };
  if (file.text === undefined) return { ignored: `${name} cannot be read` };
  let raw: unknown;
  try {
    raw = JSON.parse(file.text);
  } catch {
    return { ignored: `${name} is not valid JSON` };
  }
  if (typeof raw !== "object" || raw === null || (raw as { schema?: unknown }).schema !== INSTRUMENT_SCHEMA) {
    return { ignored: `${name} is not a ${INSTRUMENT_SCHEMA} file` };
  }
  const rec = raw as Record<string, unknown>;
  const csv = rec.csv as (Partial<SidecarFeed> & { sha256?: unknown }) | undefined;
  if (csv && typeof csv === "object") {
    const range = await csvBarRange(inputPath).catch(() => undefined);
    if (!range || range.first !== csv.first_open_time || range.last !== csv.last_open_time) {
      // The sidecar is a file anyone may have written: only numbers go into text the model reads.
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? String(v) : "?");
      return {
        ignored: reasonText(
          `${name} was written for bars ${num(csv.first_open_time)}..${num(csv.last_open_time)} and the CSV now holds ` +
          `${range ? `${range.first}..${range.last}` : "no readable bars"}`,
        ),
      };
    }
    if (typeof csv.sha256 === "string" && csv.sha256 !== (await sha256Of(inputPath).catch(() => ""))) {
      return { ignored: `${name} was written for a different CSV (the bars' range is the same, the content differs)` };
    }
  }
  return { instrument: sanitize(rec) };
}

// ─── Resolution ───────────────────────────────────────────────────────────

export interface InstrumentRequest {
  symbol?: string;
  market?: BinanceMarket;
  syminfo?: UserSyminfo;
  /** The file whose own price step is told where no tick size is known (default: the CSV of the run). */
  pricesPath?: string;
}

export interface Resolution {
  /** What the user states, and so all that the run gets. */
  instrument: Instrument;
  warnings: string[];
  /** What is known besides, for the user to state. */
  told?: Told;
  /** The step in which the file's prices move; measured only where no tick size is stated. */
  fileStep?: number;
}

/** `syminfo: {}` says nothing. */
export function givenSyminfo(syminfo: UserSyminfo | undefined): UserSyminfo | undefined {
  return syminfo && Object.keys(syminfo).length > 0 ? syminfo : undefined;
}

/**
 * The instrument that the user states, and the warnings the result carries. `notes` go in as they are. What is `told` and
 * not stated is named with the line that states it; where no tick size is known from anywhere, the step in which the prices
 * of `pricesPath` move is told in the same way. None of it is applied.
 */
export async function settleInstrument(input: {
  user?: UserSyminfo;
  label: string;
  named?: NamedSymbol;
  told?: Told;
  notes?: string[];
  pricesPath?: string;
}): Promise<Resolution> {
  const user = givenSyminfo(input.user);
  const instrument = statedInstrument(user, input.named);
  const warnings: string[] = [];
  if (!instrument.resolved) warnings.push(unresolvedWarning(input.label, NO_LOT_REASON));
  warnings.push(...(input.notes ?? []));
  const dropped = instrument.source?.dropped;
  if (dropped?.length) {
    warnings.push(
      `instrument values dropped (not finite numbers within ${NUMBER_MIN}..${NUMBER_MAX}, or not printable ASCII): ` +
      `${dropped.join(", ")}; the engine's default applies to them`,
    );
  }
  const fileStep = instrument.mintick !== undefined || input.pricesPath === undefined ? undefined : await csvPriceStep(input.pricesPath);
  const told = input.told && toldWarning(input.told, user, fileStep);
  if (told !== undefined) warnings.push(told);
  if (instrument.mintick === undefined && input.told?.facts.mintick === undefined &&
      (fileStep === undefined ? instrument.resolved : fileStep !== DEFAULT_PRICE_STEP)) {
    warnings.push(
      `the instrument has no mintick, so the engine's default tick of ${DEFAULT_PRICE_STEP} applies and rounds every fill to it ` +
      "(a price below 0.01 fills at 0): pass `syminfo.mintick`" +
      (fileStep === undefined ? "" : `. The prices in the file are multiples of ${fileStep}; if that is the symbol's price step: ` +
        `\`"syminfo": ${JSON.stringify({ ...user, mintick: fileStep })}\``),
    );
  }
  return { instrument, warnings, ...(input.told ? { told: input.told } : {}), ...(fileStep === undefined ? {} : { fileStep }) };
}

/** The step in which the opens, highs, lows and closes of a CSV move (src/parity/price-step.ts). */
async function csvPriceStep(csvPath: string): Promise<number | undefined> {
  const step = priceStep();
  for await (const line of createInterface({ input: createReadStream(csvPath), crlfDelay: Infinity })) {
    if (/^\d/.test(line)) for (const price of line.split(",", 5).slice(1)) step.add(price.trim());
  }
  return step.value();
}

/** What Binance's public list can tell of a symbol. Whoever has stated all of it needs no look. */
const LISTED: readonly (keyof UserSyminfo)[] = ["mintick", "pointvalue", "type", "currency", "basecurrency"];

/**
 * Settle the instrument of one run: what `syminfo` states. What Binance's exchangeInfo (`lookup`) says of the `symbol`, or
 * without one the sidecar next to the CSV, is told beside it and not applied. A look that fails is a note, never an error.
 */
export async function resolveInstrument(
  req: InstrumentRequest,
  csvPath: string | undefined,
  lookup: (market: BinanceMarket, symbol: string) => Promise<BinanceSymbolInfo | undefined>,
  inputPath: string | undefined = csvPath,
): Promise<Resolution> {
  const symbol = req.symbol?.trim().toUpperCase();
  const user = givenSyminfo(req.syminfo);
  const notes: string[] = [];
  const pricesPath = req.pricesPath ?? inputPath;
  const read = csvPath ? await readSidecar(csvPath, inputPath) : {};
  const recorded = read.instrument?.source;
  if (!symbol) {
    if (read.ignored) notes.push(`the note beside your CSV was not read: ${reasonText(read.ignored)}`);
    const label = recorded?.symbol ? `Binance ${recorded.market ?? "spot"} ${recorded.symbol}` : csvPath ? basename(csvPath) : "the instrument";
    const facts = read.instrument && factsOf(read.instrument);
    const told = facts && Object.keys(facts).length > 0 ? { from: `The file ${basename(sidecarPath(csvPath!))} beside your CSV`, facts } : undefined;
    return settleInstrument({ user, label, told, notes, pricesPath });
  }
  // Without `market`, a CSV fetched for a symbol keeps its market: the sidecar that names this symbol says which.
  const fetchedFor = recorded?.symbol === symbol ? recorded.market : undefined;
  let market = req.market ?? fetchedFor;
  if (req.market !== undefined && fetchedFor !== undefined && req.market !== fetchedFor) {
    notes.push(
      `the CSV was fetched for ${fetchedFor} (its sidecar says so), but market ${req.market} was given: ` +
      `the instrument is ${symbol} on ${req.market}`,
    );
  }
  let told: Told | undefined;
  if (LISTED.some((k) => user?.[k] === undefined)) {
    if (!market) {
      market = "spot";
      notes.push(`market not given: spot assumed for ${symbol} (pass market "usdt_perp" for a USD-M perpetual)`);
    }
    try {
      const info = await lookup(market, symbol);
      if (info) told = { from: `Binance's public list (${market} ${symbol})`, facts: factsOf(instrumentFromBinance(info, market)) };
      else notes.push(`${symbol} is not in Binance's public list (${market}), so nothing of it can be told`);
    } catch (e) {
      notes.push(`Binance's public list can't be read, so nothing of ${symbol} can be told: ` +
        reasonText(redactCredentials(e instanceof Error ? e.message : String(e))));
    }
  }
  return settleInstrument({ user, label: `Binance ${market ? `${market} ` : ""}${symbol}`, named: { symbol, ...(market ? { market } : {}) }, told, notes, pricesPath });
}
