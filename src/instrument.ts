/**
 * The instrument a backtest runs on: lot size, tick size, point value, type, currencies and trading hours.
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
 * The trading hours and the days that differ go to the engine as they were stated, and it says where
 * it can't read them. This server reads them only for a price file that holds days without a time (src/price-file.ts).
 * A run is never refused for want of an instrument: it goes ahead, and the result says so
 * in `instrument` and in a warning.
 */

import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { open, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { cellsOf, linesOf } from "./csv-lines.js";
import { DEFAULT_PRICE_STEP, priceStep } from "./parity/index.js";
import { placeOf, type MarketClock } from "./price-file.js";

export type BinanceMarket = "spot" | "usdt_perp";

export const INSTRUMENT_SCHEMA = "pineforge-instrument/v1" as const;
export const NUMBER_MIN = 1e-12;
export const NUMBER_MAX = 1e12;
export const STRING_MAX = 64;
const REASON_MAX = 200;
const SIDECAR_MAX_BYTES = 64 * 1024;

export const NUMBER_KEYS = ["qty_step", "mincontract", "mintick", "pointvalue"] as const;
export const STRING_KEYS = ["type", "currency", "basecurrency"] as const;
/** The market's trading hours and the days that differ, by the engine's own names and in its forms. */
export const HOURS_KEYS = ["timezone", "session", "session_kind", "regular_hours", "session_holidays", "session_corrections"] as const;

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
  timezone?: string;
  session?: string;
  /** `extended`: the bars and the `session` have early and late trade, and `regular_hours` are the hours without it. */
  session_kind?: "regular" | "extended";
  regular_hours?: string;
  /** Days off, as 20251127. */
  session_holidays?: number[];
  /** Days with other hours, as [20251128, "0930-1300"]. */
  session_corrections?: Array<Array<number | string>>;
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
/** A market with a night of its own and hours for each weekday needs more than a short text. */
const HOURS_MAX = 1024;
const DAYS_MAX = 10_000;
const hoursText = z.string().min(1).max(HOURS_MAX).regex(/^[\x20-\x7e]+$/, "printable ASCII only");
const date = z.number().int().min(10000101).max(99991231);
// A tuple would say it better, but its form in JSON Schema (a list in the place of `items`) makes some assistants refuse every tool of the server.
const dateWithHours = z.array(z.union([date, z.string().min(1).max(HOURS_MAX)])).length(2)
  .refine(([day, hours]) => typeof day === "number" && typeof hours === "string", 'each entry is a date and its hours: [20251128, "0930-1300"]');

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
  timezone: shortText.describe("The exchange's time zone (syminfo.timezone), e.g. 'America/New_York'. Engine default UTC.").optional(),
  session: hoursText.describe(
    "The market's trading hours in that time zone, e.g. '0930-1600' (Monday to Friday), '1700-1600:1234567' (with its days, 1 is Sunday) " +
    "or '24x7'. Engine default 24x7."
  ).optional(),
  session_kind: z.enum(["regular", "extended"]).describe(
    "'extended' where the price file has early and late trade; `session` then gives the hours that its bars cover, e.g. '0400-2000'. Engine default regular."
  ).optional(),
  regular_hours: hoursText.describe("With session_kind 'extended': the hours without the early and the late trade, e.g. '0930-1600'.").optional(),
  session_holidays: z.array(date).max(DAYS_MAX).describe(
    "Days off, e.g. [20251127, 20251225]. Give both lists of days for the whole run, or neither: without them a day of a share ends with its last bar."
  ).optional(),
  session_corrections: z.array(dateWithHours).max(DAYS_MAX).describe(
    "Days with other hours, each a date and its hours, e.g. [[20251128, \"0930-1300\"]]."
  ).optional(),
}).strict();

export type UserSyminfo = z.infer<typeof SyminfoArgSchema>;

/** The market's clock, by which the times of a price file count that don't say their moment themselves. `coin`: something other than its `syminfo` says that it is one. */
export function marketClock(user: UserSyminfo | undefined, coin: boolean): MarketClock {
  return { ...user, coin: coin || user?.type === "crypto" || user?.session === "24x7" };
}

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
  const known = [...NUMBER_KEYS, ...STRING_KEYS, ...HOURS_KEYS].filter((k) => i[k] !== undefined).map((k) => [k, i[k]] as const);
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
  for (const k of HOURS_KEYS) if (fields[k] !== undefined) o[k] = fields[k];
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
  return `${[`${what}${lot}price step ${step}`, `point value ${i.pointvalue ?? 1}`, ...describeHours(i)].join(", ")}.`;
}

/** "trading hours 0930-1600 in America/New_York (your syminfo)", "2 days off", ...; nothing where nobody states any. */
function describeHours(i: Instrument): string[] {
  const whose = (v: unknown) => (v === undefined ? "the engine's default" : "your syminfo");
  const [hours, zone] = [whose(i.session), whose(i.timezone)];
  const days = (list: unknown[] | undefined, what: string) => (list?.length ? [`${list.length} day${list.length > 1 ? "s" : ""} ${what}`] : []);
  return [
    ...(i.session === undefined && i.timezone === undefined ? []
      : [`trading hours ${i.session ?? "24x7"}${hours === zone ? "" : ` (${hours})`} in ${i.timezone ?? "UTC"} (${zone})`]),
    ...(i.regular_hours === undefined ? [] : [`regular hours ${i.regular_hours}`]),
    ...days(i.session_holidays, "off"), ...days(i.session_corrections, "of other hours"),
  ];
}

// ─── What is told and not used ────────────────────────────────────────────

/** What is known of a symbol besides what the user states. It is told, as the line to pass on, and no run uses it. */
export interface Told {
  /** Who says so, as a sentence begins with it. */
  from: string;
  facts: UserSyminfo;
}

/** What can be told of a symbol. Nobody tells a market's hours. */
type ToldKey = (typeof NUMBER_KEYS | typeof STRING_KEYS)[number];

const FACT_WORDS: Record<ToldKey, string> = {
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
  return `${from} has ${Object.entries(facts).map(([k, v]) => `${FACT_WORDS[k as ToldKey]} ${v}`).join(", ")}`;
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
    (other && step < DEFAULT_PRICE_STEP ? ` ${FILLS_AT_ZERO}` : "") +
    (step !== undefined && fileStep !== undefined && fileStep !== step ? `. The prices in your file are multiples of ${fileStep}` : "") +
    `. If it holds for your bars, pass \`"syminfo": ${JSON.stringify({ ...user, ...open.facts })}\`.`;
}

// ─── Warnings ─────────────────────────────────────────────────────────────

const FILLS_AT_ZERO = "(far lower prices fill at 0)";

/** Beside no trades at all, where the run used the engine's own price step and the prices go so low that they fill at 0. */
export function noTradesByStep({ belowStep }: Pick<Resolution, "belowStep">): string[] {
  return belowStep
    ? [`This run has no trades, and the price step can be the reason: it was ${DEFAULT_PRICE_STEP}, and far lower prices count as 0. The step to state stands below.`] : [];
}

/** The warning for an instrument whose lot grid is unknown (docs: "what unresolved means"). */
export function unresolvedWarning(label: string, reason: string): string {
  return (
    `instrument grid unavailable for ${label} (${reason}): order quantity is not floored to a lot size ` +
    `but cut down to six significant digits, so trades can differ from TradingView's. ${LOT_HINT}`
  );
}

/** What names a market's trading hours, with a US share as the example. */
const US_SHARE = { type: "stock", timezone: "America/New_York", session: "0930-1600" } as const;

/**
 * The sentence on a market whose trading hours nobody has named: what the engine takes instead, and what follows. Its first words are
 * the engine image's own. Undefined where nothing is missing, and for a market that never closes, which is what the engine takes by
 * itself (`coin`: something other than the user says that it is a coin). The type belongs to the hours: only where the market isn't a
 * coin's is a day that ends early over with its last bar.
 */
export function hoursWarning(i: Instrument, coin = false): string | undefined {
  if (i.type === "crypto" || (coin && i.type === undefined) || i.session === "24x7") return undefined;
  const missing = (["type", "timezone", "session"] as const).filter((k) => i[k] === undefined);
  if (missing.length === 0) return undefined;
  const [otherZone, clock] = i.timezone === undefined ? [" or another time zone", ", and `hour` or `dayofweek` is UTC's"] : ["", ""];
  const wrong = `its days, weeks and months are cut in the wrong place${clock}`;
  const [what, whose, them] = i.type === undefined ? ["market of this file", "yours", "it"] : ["trading hours of this market", "it", "them"];
  const said = i.session === undefined
    ? `Nobody named the ${what}, so it counts as one that trades round the clock, in ${i.timezone ?? "UTC"}. If ${whose} has trading hours${otherZone}, ${wrong}. Name ${them}`
    : i.timezone === undefined
      ? `Nobody named the time zone of this market, so its hours ${i.session} count in UTC. If they are another zone's, ${wrong}. Name it`
      : "Nobody named the type of this market, so it counts as a coin's. If it isn't one, a day that ends early gives its values a bar late. Name it";
  return `${said} in \`syminfo\`, for a US share \`${missing.map((k) => `"${k}": "${US_SHARE[k]}"`).join(", ")}\`` +
    `${i.type === undefined ? '; for a coin `"type": "crypto"` is enough' : ""}.`;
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

/** What the engine writes down of the instrument in applied_runtime.syminfo; it keeps no record of the tick, the point value, the time zone and `session`. */
const RECORDED_KEYS = ["qty_step", "mincontract", ...STRING_KEYS, "session_kind", "regular_hours"] as const;
/** Lists: an empty one sets nothing and leaves no record. */
const RECORDED_DAYS = ["session_holidays", "session_corrections"] as const;

/**
 * The engine's own record of what it applied against what it was handed, and whether its trades bear the lot
 * size out. It speaks only when a value is missing from that record or differs there (an image that is too old
 * to read the file, or reads a part of it). An engine that predates the lot grid records it and ignores it,
 * which only the trade quantities show (`quantities`: false skips that check).
 */
export function appliedWarnings(asked: Instrument, report: unknown, quantities = true): string[] {
  const record = (report as { applied_runtime?: { syminfo?: unknown } } | null)?.applied_runtime?.syminfo;
  const applied = (typeof record === "object" && record !== null ? record : {}) as Record<string, unknown>;
  const missing: string[] = [
    ...RECORDED_KEYS.filter((k) => asked[k] !== undefined && applied[k] !== asked[k]),
    ...RECORDED_DAYS.filter((k) => asked[k]?.length && JSON.stringify(applied[k]) !== JSON.stringify(asked[k])),
  ];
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

/** The checksum of the CSV beside which this server has written the sidecar; undefined where another file or none stands there. */
async function writtenFor(csvPath: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse((await readSmallFile(sidecarPath(csvPath))).text ?? "") as { schema?: unknown; csv?: { sha256?: unknown } } | null;
    return raw?.schema === INSTRUMENT_SCHEMA && typeof raw.csv?.sha256 === "string" ? raw.csv.sha256 : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the file at the sidecar's name is one that this server has written. */
export const isOwnNote = async (csvPath: string): Promise<boolean> => (await writtenFor(csvPath)) !== undefined;

/** Whether this server has written the CSV, and it is still the same to the byte. */
export async function madeWithNote(csvPath: string): Promise<boolean> {
  const sha256 = await writtenFor(csvPath);
  return sha256 !== undefined && sha256 === await sha256Of(csvPath);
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
  /** The one of the `warnings` that is about the market's hours. */
  noHours?: string;
  /** The step in which the file's prices move; measured only where no tick size is stated. */
  fileStep?: number;
  /** The run rounds to the engine's own price step, and some price in the file is nearer to 0 than to that. */
  belowStep?: boolean;
}

/** `syminfo: {}` says nothing. */
export function givenSyminfo(syminfo: UserSyminfo | undefined): UserSyminfo | undefined {
  return syminfo && Object.keys(syminfo).length > 0 ? syminfo : undefined;
}

/**
 * The instrument that the user states, and the warnings the result carries. `notes` go in as they are. What is `told` and
 * not stated is named with the line that states it; where no tick size is known from anywhere, the step in which the prices
 * of `pricesPath` move is told in the same way. None of it is applied. A symbol of Binance's is a coin, also where its list
 * can't be read.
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
  const { step: fileStep, lowest = Infinity } = instrument.mintick !== undefined || input.pricesPath === undefined ? {} : await csvPrices(input.pricesPath);
  const told = input.told && toldWarning(input.told, user, fileStep);
  if (told !== undefined) warnings.push(told);
  if (instrument.mintick === undefined && input.told?.facts.mintick === undefined &&
      (fileStep === undefined ? instrument.resolved : fileStep !== DEFAULT_PRICE_STEP)) {
    warnings.push(
      `the instrument has no mintick, so the engine's default tick of ${DEFAULT_PRICE_STEP} applies and rounds every fill to it ` +
      `${FILLS_AT_ZERO}: pass \`syminfo.mintick\`` +
      (fileStep === undefined ? "" : `. The prices in the file are multiples of ${fileStep}; if that is the symbol's price step: ` +
        `\`"syminfo": ${JSON.stringify({ ...user, mintick: fileStep })}\``),
    );
  }
  const noHours = hoursWarning(instrument, input.named !== undefined || input.told?.facts.type === "crypto");
  if (noHours !== undefined) warnings.unshift(noHours); // it moves the most trades
  return {
    instrument, warnings,
    ...(input.told ? { told: input.told } : {}), ...(noHours === undefined ? {} : { noHours }), ...(fileStep === undefined ? {} : { fileStep }),
    ...(lowest < DEFAULT_PRICE_STEP / 2 ? { belowStep: true } : {}),
  };
}

/** The step in which the opens, highs, lows and closes of a CSV move (src/parity/price-step.ts), and the lowest of them. */
async function csvPrices(csvPath: string): Promise<{ step?: number; lowest?: number }> {
  const step = priceStep();
  let lowest = Infinity;
  let places: number[] | undefined;
  for await (const lines of linesOf(csvPath)) for (const line of lines) {
    if (places === undefined) {
      places = ["open", "high", "low", "close"].map((name) => placeOf(line, name)).filter((at) => at >= 0);
      if (places.length === 0) return {};
      continue;
    }
    const cells = cellsOf(line);
    for (const at of places) if (cells[at] !== undefined) {
      const price = cells[at].trim();
      step.add(price);
      if (price !== "" && Number(price) < lowest) lowest = Number(price);
    }
  }
  return { step: step.value(), lowest };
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
