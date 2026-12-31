/**
 * check_tradingview_parity for the local MCP: read the user's TradingView
 * export, settle the settings, find bars (the user's own, or Binance's public
 * API), run the grading core through the runner, and shape the answer.
 */

import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { EngineRunner, ParamMap, RuntimeArgsLike } from "./engine.js";
import { copyBindInput, writeBindInput } from "./bind-input.js";
import { cellsOf, firstLine, rewrite } from "./csv-lines.js";
import { engineNotes } from "./engine-notes.js";
import { withNotes } from "./converter-notes.js";
import { faultWarnings } from "./known-faults.js";
import { PriceFileError, placeOf, rowOf, timesOf, type MarketClock, type PriceTimes } from "./price-file.js";
import { plainForm } from "./spreadsheet.js";
import { HUB_ENGINE, HUB_IMAGE } from "./release.generated.js";
import {
  HOURS_KEYS,
  NUMBER_KEYS,
  STRING_KEYS,
  describeInstrument,
  marketClock,
  settleInstrument,
  toldText,
  unstated,
  type Instrument,
  type InstrumentRequest,
  type Resolution,
  type UserSyminfo,
} from "./instrument.js";
import {
  DEFAULT_PRICE_STEP,
  ParityInputError,
  declaresMagnifier,
  magnifiesChart,
  exportSpan,
  factsQuestion,
  magnifierNotRun,
  magnifierWindow,
  formatParityResult,
  formatWall,
  howRead,
  lotOfList,
  sizesOfList,
  parseTicker,
  readTradingViewExport,
  resolveSettings,
  timeframeMs,
  RETENTION_LOCAL,
  type InflateFn,
  type Scalar,
} from "./parity/index.js";

export interface ParityToolArgs {
  pine: string;
  tradingview_trades: string;
  symbol?: string;
  timeframe?: string;
  range_start?: string;
  range_end?: string;
  compare_from?: string;
  chart_timezone?: string;
  inputs?: ParamMap;
  strategy_overrides?: Record<string, Scalar>;
  runtime?: RuntimeArgsLike;
  max_mismatches?: number;
  ohlcv_csv?: string;
  ohlcv_csv_path?: string;
  magnifier_ohlcv_csv?: string;
  magnifier_ohlcv_csv_path?: string;
  /** What the user states of the instrument (lot size, tick size, ...): beside what an XLSX export states, all that the run gets. */
  syminfo?: UserSyminfo;
}

export interface ParityDeps {
  /** The user's file under this name, by backtest_pine's path rule (cwd-scoped unless PINEFORGE_ALLOW_ANYWHERE=1); throws where there is none. */
  resolvePath(p: string, label: string): string | Promise<string>;
  /** Loads Binance klines, [startMs, endMs], into a new engine CSV at `to`; `each` hears every opening time. */
  loadBinanceCsv(market: "spot" | "usdt_perp", symbol: string, interval: string,
    startMs: number, endMs: number, to: string, each?: (openMs: number) => void, signal?: AbortSignal): Promise<{ bars: number }>;
  /**
   * The instrument that the user states, and what is told beside it: of a Binance symbol, or (no symbol) from the sidecar
   * next to the user's bars file (src/instrument.ts). Omitted: no instrument is passed to the grading core.
   */
  resolveInstrument?(req: InstrumentRequest, csvPath: string | undefined, inputPath?: string): Promise<Resolution>;
}

const MAX_INLINE_BARS_CHARS = 64 * 1024 * 1024;
const ENGINE_HEADER = "timestamp,open,high,low,close,volume";

const nodeInflate: InflateFn = (data, max) => new Uint8Array(inflateRawSync(data, { maxOutputLength: max }));

// TradingView resolution -> Binance kline interval.
const BINANCE_INTERVAL: Record<string, string> = {
  "1S": "1s", "1": "1m", "3": "3m", "5": "5m", "15": "15m", "30": "30m",
  "60": "1h", "120": "2h", "240": "4h", "360": "6h", "480": "8h", "720": "12h",
  "1D": "1d", "3D": "3d", "1W": "1w", "1M": "1M",
};

function noBars(why: string): ParityInputError {
  return new ParityInputError(
    "no_bars",
    `${why} Pass your own bars: ohlcv_csv (CSV text) or ohlcv_csv_path, with the header ` +
      `${ENGINE_HEADER} (timestamp in epoch ms) or TradingView's chart export time,open,high,low,close,Volume.`,
  );
}

/**
 * Writes the grading core's CSV from a file in another form, line by line: TradingView's "Export chart data" with its column `time`, or the
 * core's own names in other capitals, in quotation marks or without a volume.
 */
async function convertBars(from: string, head: string, to: string, times: Pick<PriceTimes, "place" | "read">): Promise<void> {
  const prices = ["open", "high", "low", "close"].map((name) => placeOf(head, name)), volume = placeOf(head, "volume");
  const names = cellsOf(head).length;
  let bars = 0;
  await rewrite(from, to, (line, row) => {
    if (row === 1) return ENGINE_HEADER;
    if (line.trim() === "") return undefined;
    const cells = rowOf(line, names, row), cell = (at: number) => (cells[at] ?? "").trim();
    const ms = times.read(cell(times.place), row), nums = prices.map(cell), size = cell(volume);
    if (!nums.every((v) => NUMBER.test(v))) throw noBars(`Bars row ${row} has a missing or non-numeric price.`);
    if (size !== "" && !NUMBER.test(size) && !/^nan$/i.test(size)) throw noBars(`Bars row ${row} has a volume that is no number.`);
    bars++;
    return `${ms},${nums.join(",")},${NUMBER.test(size) ? size : ""}`; // an empty one is na
  });
  if (!bars) throw noBars("The bars file has no rows.");
}

const NUMBER = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

interface Bars {
  path: string;
  source: string;
  /** The user's own bars file, if that is where they came from (its sidecar may tell of the instrument). */
  origin?: string;
  /** The exact caller bytes read by this request, before any format conversion. */
  snapshot?: string;
  /** How its numbers were read, and its times where they don't say their moment themselves. */
  said?: string[];
  /** Present only for fetched chart bars inside the harness's run bounds. */
  fetched?: { firstOpenMs: number; lastOpenMs: number };
}

function writeBars(path: string, csv: string, docker: boolean): Promise<void> {
  return docker ? writeBindInput(path, csv) : writeFile(path, csv, "utf8");
}

async function suppliedBars(
  csvText: string | undefined,
  csvPath: string | undefined,
  kind: "ohlcv" | "magnifier_ohlcv",
  work: string,
  docker: boolean,
  deps: ParityDeps,
  clock: MarketClock,
): Promise<Bars | undefined> {
  if (csvText !== undefined && csvPath !== undefined) {
    throw new ParityInputError("bad_request", `Pass ${kind}_csv or ${kind}_csv_path, not both.`);
  }
  const input = join(work, `${kind}-input.csv`);
  /** The file that the grading core reads: the one at `from`, or a copy in the core's own form and without a byte-order mark. */
  const forCore = async (file: string): Promise<{ path: string; converted?: string; said?: string[] }> => {
    try {
      const { path: from, said } = await plainForm(file, join(work, `${kind}-plain.csv`));
      const head = await firstLine(from), path = join(work, `${kind}.csv`), names = head.replace(/^\uFEFF/, "").split(",").map((name) => name.trim());
      const times = await timesOf(from, clock), all = () => [...said, ...(times?.said === undefined ? [] : [times.said])]; // the last one is known behind the last row
      if (times?.asItCame && ENGINE_HEADER.split(",").every((name) => names.includes(name))) {
        if (!head.startsWith("\uFEFF")) return { path: from, said: all(), ...(from === file ? {} : { converted: "converted" }) };
        await rewrite(from, path, (line, row) => (row === 1 ? line.slice(1) : line));
        return { path, said: all() };
      }
      // The first line itself is not echoed: the path may name any readable file.
      if (!times || ["open", "high", "low", "close"].some((name) => placeOf(head, name) < 0)) throw noBars("The bars file's first line is neither header.");
      await convertBars(from, head, path, times);
      return { path, converted: names.includes("time") ? "TradingView chart export, converted" : "converted", said: all() };
    } catch (error) {
      throw error instanceof PriceFileError ? new ParityInputError("no_bars", `Bars row ${error.row}: ${error.why}`) : error;
    }
  };
  if (csvText !== undefined) {
    if (csvText.length > MAX_INLINE_BARS_CHARS) {
      throw noBars(`${kind}_csv is larger than ${MAX_INLINE_BARS_CHARS} characters; pass ${kind}_csv_path instead.`);
    }
    await writeBars(input, csvText, docker);
    const { path, said } = await forCore(input);
    return { path, source: `the ${kind}_csv you passed`, said };
  }
  if (csvPath !== undefined) {
    let abs: string;
    try {
      abs = await deps.resolvePath(csvPath, kind === "ohlcv" ? "OHLCV" : "Magnifier OHLCV");
    } catch (e) {
      throw new ParityInputError("no_bars", (e as Error).message);
    }
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new ParityInputError("no_bars", `OHLCV file not found: ${abs}`);
    // Inspect and convert the same snapshot that supplies the run. A sidecar
    // describes the original format, so authenticate the snapshot before
    // normalization, using the origin only to locate and name the sidecar.
    // The new owner of the copy may lack owner-read on the inherited mode.
    if (docker) await copyBindInput(abs, input);
    const { path, converted, said } = await forCore(docker ? input : abs);
    return { path, source: `your file ${abs}${converted ? ` (${converted})` : ""}`, origin: abs, said, ...(docker ? { snapshot: input } : {}) };
  }
  return undefined;
}

async function findBars(
  args: ParityToolArgs,
  symbol: string | null,
  timeframe: string,
  startMs: number,
  endMs: number,
  work: string,
  docker: boolean,
  deps: ParityDeps,
  clock: MarketClock,
  signal?: AbortSignal,
): Promise<Bars> {
  const supplied = await suppliedBars(args.ohlcv_csv, args.ohlcv_csv_path, "ohlcv", work, docker, deps, clock);
  if (supplied) return supplied;
  if (!symbol) throw noBars("No bars and no symbol.");
  const t = parseTicker(symbol);
  if (t.exchange !== "BINANCE") {
    throw noBars(`${t.ticker} has no bars source here: only BINANCE spot and BINANCE .P perpetual bars are fetched.`);
  }
  const interval = BINANCE_INTERVAL[timeframe];
  if (!interval || (interval === "1s" && t.perpetual)) {
    throw noBars(`Binance has no ${timeframe} klines for ${t.perpetual ? "perpetuals" : "spot"}.`);
  }
  const fetchEndMs = endMs + timeframeMs(timeframe); // Preserve the chart feed padding; the harness trims to endMs.
  const market = t.perpetual ? "usdt_perp" : "spot", path = join(work, "ohlcv.csv");
  let bars: number, firstOpenMs: number | undefined, lastOpenMs = 0;
  try {
    ({ bars } = await deps.loadBinanceCsv(market, t.symbol, interval, startMs, fetchEndMs, path, (ms) => {
      if (ms < startMs || ms > endMs) return;
      firstOpenMs ??= ms;
      lastOpenMs = ms;
    }, signal));
  } catch (e) {
    throw noBars(`Fetching ${t.ticker} ${interval} klines from Binance failed: ${(e as Error).message.slice(0, 300)}.`);
  }
  if (firstOpenMs === undefined) throw noBars("Binance returned no chart bars inside the run's range.");
  if (docker) await chmod(path, 0o644); // as in src/bind-input.ts
  return {
    path,
    fetched: { firstOpenMs, lastOpenMs },
    source: `Binance ${market === "spot" ? "spot" : "USDT-M perpetual"} ${t.symbol} ${interval} klines ` +
      `(${bars} bars, fetched from the public API)`,
  };
}

/**
 * The instrument the grading core runs on: what the user's `syminfo` and their XLSX export state of the symbol, and nothing
 * else. What Binance's public list says of a BINANCE ticker, or without a ticker the sidecar of the user's own bars file, is
 * told beside it, as in backtest_pine. Of any other exchange only the user's own prices tell something.
 */
export async function parityInstrument(
  args: ParityToolArgs,
  symbol: string | null,
  bars: Pick<Bars, "path" | "origin" | "snapshot">,
  deps: ParityDeps,
): Promise<Resolution | undefined> {
  if (!deps.resolveInstrument) return undefined;
  const asked = { syminfo: args.syminfo, pricesPath: bars.path };
  if (symbol) {
    const t = parseTicker(symbol);
    if (t.exchange === "BINANCE") {
      return deps.resolveInstrument({ symbol: t.symbol, market: t.perpetual ? "usdt_perp" : "spot", ...asked }, undefined);
    }
    return settleInstrument({ user: args.syminfo, label: t.ticker, pricesPath: bars.path });
  }
  return deps.resolveInstrument(asked, bars.origin, bars.snapshot);
}

/**
 * An instrument in the shape the grading core accepts (parity/pf_parity.py check_instrument): known
 * keys only, `reason` at most 64 characters, `source` limited to kind, venue, symbol and dropped.
 */
export function coreInstrument(i: Instrument): Record<string, unknown> {
  const out: Record<string, unknown> = { schema: i.schema, resolved: i.resolved };
  if (!i.resolved) out.reason = (i.reason ?? "unknown").slice(0, 64) || "unknown";
  for (const k of [...NUMBER_KEYS, ...STRING_KEYS, ...HOURS_KEYS]) if (i[k] !== undefined) out[k] = i[k];
  const s = i.source;
  if (s) {
    out.source = {
      kind: s.kind,
      ...(s.market ? { venue: s.market === "usdt_perp" ? "binance_usdt_perp" : "binance_spot" } : {}),
      ...(s.symbol ? { symbol: s.symbol } : {}),
      ...(s.dropped?.length ? { dropped: s.dropped.slice(0, 16) } : {}),
    };
  }
  return out;
}

// The server's own release never warns: `own` is its engine's number, which the converter shares. With npm the engine
// is whatever image PINEFORGE_IMAGE names, so say when it is another one.
export function releaseWarning(versions: unknown, own = HUB_ENGINE): string | null {
  if (typeof versions !== "object" || versions === null) return null;
  const v = versions as Record<string, unknown>;
  const plain = (x: unknown) => String(x ?? "unknown").replace(/^v/, "");
  const engine = plain(v.engine);
  const codegen = plain(v.codegen);
  if (engine === own && codegen === own) return null;
  return `This check ran on engine ${engine} and codegen ${codegen}, not on ${own}, the release this server ships with, ` +
    `so the tier may differ. Without PINEFORGE_IMAGE the server runs its own release: ${HUB_IMAGE}.`;
}

/** The trade list itself, or out of the file whose name stands in its place: the list's text, or an XLSX report in base64. */
async function tradeList(given: string, deps: ParityDeps): Promise<string> {
  const name = given.trim();
  if (!/^[^\r\n]{1,4096}\.(csv|txt|xlsx)$/i.test(name)) return given;
  try {
    const bytes = await readFile(await deps.resolvePath(name, "Trade list"));
    return bytes.toString("latin1", 0, 2) === "PK" ? bytes.toString("base64") : bytes.toString("utf8");
  } catch (e) {
    throw new ParityInputError("bad_trades_csv", (e as Error).message);
  }
}

/** The core's response for one call; user problems come back as ok:false. */
export async function checkParity(
  runner: EngineRunner,
  args: ParityToolArgs,
  deps: ParityDeps,
  notes: string[],
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const exp = await readTradingViewExport(await tradeList(args.tradingview_trades, deps), nodeInflate);
  const barsGiven = args.ohlcv_csv !== undefined || args.ohlcv_csv_path !== undefined;
  const s = resolveSettings(
    {
      symbol: args.symbol,
      timeframe: args.timeframe,
      range_start: args.range_start,
      range_end: args.range_end,
      compare_from: args.compare_from,
      chart_timezone: args.chart_timezone,
      strategy_overrides: args.strategy_overrides,
      runtime: args.runtime as Record<string, Scalar> | undefined,
      syminfo: args.syminfo as Record<string, unknown> | undefined as Record<string, Scalar> | undefined, // the lists of days go through as they are
    },
    exp.settings,
    { symbolRequired: !barsGiven },
  );
  const times = howRead(s.timesRead);
  if (times) notes.push(`Times: ${times}.`); // first of all, so that a refusal has it, too
  const span = exportSpan(exp.csv, s.chartTimezone);
  if (span.firstEntryMs < s.rangeStartMs) {
    throw new ParityInputError(
      "trades_before_range_start",
      `TradingView's first entry (${span.firstEntry} ${s.chartTimezone}) is before the range start ` +
        `(${formatWall(s.rangeStartMs, s.chartTimezone)}): set range_start to the first bar of the TradingView backtest.`,
    );
  }
  const endMs = Math.max(s.rangeEndMs ?? span.lastRowMs, span.lastRowMs);
  const docker = runner.mode === "docker";
  const clock = marketClock(s.syminfo as UserSyminfo, s.symbol !== null && parseTicker(s.symbol).exchange === "BINANCE");
  const work = await mkdtemp(join(tmpdir(), "pineforge-pt-"));
  try {
    let magnifier = await suppliedBars(args.magnifier_ohlcv_csv, args.magnifier_ohlcv_csv_path,
      "magnifier_ohlcv", work, docker, deps, clock);
    const bars = await findBars(args, s.symbol, s.timeframe, s.rangeStartMs, endMs, work, docker, deps, clock, signal);
    // runtime.bar_magnifier false (passed, or from the XLSX Properties) turns the magnifier off:
    // the harness then runs without it, so no 1-minute feed is fetched or budgeted.
    // Only chart timeframes the harness magnifies (coarser than 1 minute, at most 1 day) need the feed.
    const chartTf = String(s.runtime.script_tf || s.timeframe);
    const chart = bars.fetched;
    const mayMagnify = !magnifier && s.runtime.bar_magnifier !== false && magnifiesChart(chartTf);
    const fetchMinutes = async (feed: NonNullable<Bars["fetched"]>): Promise<Bars> => {
      const window = magnifierWindow(feed.firstOpenMs, feed.lastOpenMs, timeframeMs(chartTf));
      const t = parseTicker(s.symbol!);
      const market = t.perpetual ? "usdt_perp" : "spot", path = join(work, "magnifier_ohlcv.csv");
      let fine: { bars: number };
      try {
        fine = await deps.loadBinanceCsv(market, t.symbol, "1m", window.startMs, window.endMs, path, undefined, signal);
      } catch (e) {
        throw noBars(`Fetching ${t.ticker} 1m magnifier bars from Binance failed: ${(e as Error).message.slice(0, 300)}.`);
      }
      if (docker) await chmod(path, 0o644);
      return { path, source: `Binance ${market === "spot" ? "spot" : "USDT-M perpetual"} ${t.symbol} 1m klines ` +
        `(${fine.bars} bars, fetched from the public API)` };
    };
    const instrument = await parityInstrument({ ...args, syminfo: s.syminfo }, s.symbol, bars, deps);
    if (instrument) {
      const seen = { qty_step: lotOfList(exp.csv), sizes: sizesOfList(exp.csv), mintick: instrument.fileStep };
      // What is told of the symbol and stated by nobody goes into the same line, so that one word of the user's is enough:
      // its price step too, which then goes before the step that the bars show. The lot size is the one of the user's list.
      const told = unstated(instrument.told, s.syminfo);
      const { qty_step: _lot, mincontract: _least, ...listed } = told?.facts ?? {};
      const line = { ...listed, ...args.syminfo };
      const question = factsQuestion({ mintick: listed.mintick, ...instrument.instrument }, seen, line);
      if (question) {
        // Nobody knows the market's hours but the user, so they are asked for in the same breath and stand in no line to pass on.
        throw new ParityInputError("facts_needed", [question.message, ...(told ? [`${toldText(told)}.`] : []), instrument.noHours ?? ""].join(" ").trim(),
          { syminfo: question.syminfo });
      }
      if (told && listed.mintick !== undefined && listed.mintick !== DEFAULT_PRICE_STEP) {
        throw new ParityInputError("facts_needed", "This check needs the symbol's price step and uses only what you say. " +
          `${toldText(told)}. If that is what the symbol's chart on TradingView has, call again with the same arguments and ` +
          `\`"syminfo": ${JSON.stringify(line)}\`; if not, with the right price step: a script on that chart reads it as ` +
          "`syminfo.mintick`. Nothing has run.", { syminfo: line });
      }
    }
    if (chart && mayMagnify && declaresMagnifier(args.pine)) magnifier = await fetchMinutes(chart);
    const request: Record<string, unknown> = {
      pine: args.pine,
      tradingview_trades_csv: exp.csv,
      chart_timezone: s.chartTimezone,
      timeframe: s.timeframe,
      range_start_ms: s.rangeStartMs,
      range_end_ms: s.rangeEndMs,
      ...(s.compareFromMs === null ? {} : { compare_from_ms: s.compareFromMs }),
      ...(chart && s.rangeEndMs === null ? { bars_end_with_list: true } : {}), // fetched as far as the list goes, so nobody knows what comes after it
      inputs: args.inputs ?? {},
      strategy_overrides: s.strategyOverrides,
      runtime: s.runtime,
      max_mismatches: args.max_mismatches ?? 10,
      ...(instrument ? { instrument: coreInstrument(instrument.instrument) } : {}),
    };
    const { result, notes: ofTheConverter } = await withNotes(runner, args.pine, undefined, signal, () => runner.parity({ request, barsPath: bars.path, magnifierBarsPath: magnifier?.path, signal }));
    let response = result;
    // The text shows only `use_bar_magnifier = true` itself. A script that sets it another way, with a constant for
    // example, declares it all the same, and the compiled strategy says so: then its minute bars are brought and it
    // runs once more, so that the grade never depends on how the setting is written.
    const harnessLog = (response.window as { harness_log?: unknown } | undefined)?.harness_log;
    if (chart && mayMagnify && !magnifier && magnifierNotRun(harnessLog) !== null) {
      magnifier = await fetchMinutes(chart);
      response = await runner.parity({ request, barsPath: bars.path, magnifierBarsPath: magnifier.path, signal });
    }
    notes.push(`Bars: ${bars.source}.`);
    if (instrument) notes.push(`Instrument: ${describeInstrument(instrument.instrument, s.fromExport.includes("syminfo.mintick"))}`);
    if (magnifier) notes.push(`Magnifier bars: ${magnifier.source}.`);
    if (s.rangeEndMs === null) {
      notes.push(`Range end: not given, so the export's last row (${span.lastRow} ${s.chartTimezone}) ends the run. ` +
        "With the last bar of your test on TradingView as `range_end` every trade up to there counts.");
    }
    if (s.fromExport.length) notes.push(`From the export's Properties: ${s.fromExport.join(", ")}.`);
    if (exp.warnings.length && Array.isArray(response.warnings)) {
      response.warnings = [...exp.warnings, ...(response.warnings as unknown[])];
    } else if (exp.warnings.length) {
      response.warnings = exp.warnings;
    }
    const { engine_warnings: noted } = response;
    delete response.engine_warnings;
    const engine = [...new Set([...(bars.said ?? []), ...(magnifier?.said ?? [])]), ...(response.ok === true ? ofTheConverter : []), ...engineNotes(noted)];
    if (engine.length) response.warnings = [...engine, ...(Array.isArray(response.warnings) ? response.warnings : [])];
    if (instrument?.warnings.length) {
      response.warnings = [...instrument.warnings, ...(Array.isArray(response.warnings) ? response.warnings : [])];
    }
    const release = releaseWarning(response.versions);
    const first = [...faultWarnings(args.pine), ...(release ? [release] : [])];
    if (first.length) response.warnings = [...first, ...(Array.isArray(response.warnings) ? response.warnings : [])];
    response.export = {
      format: exp.format,
      rows: exp.rows,
      closed_trades: exp.closedTrades,
      settings_from_export: s.fromExport,
      ...(exp.format === "xlsx" ? { properties: exp.properties } : {}),
    };
    if (times) response.times_read = s.timesRead;
    response.bars_source = bars.source;
    if (magnifier) response.magnifier_bars_source = magnifier.source;
    return response;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** MCP tool result: the plain-text block, the JSON, and structured content. */
export async function parityToolResult(runner: EngineRunner, args: ParityToolArgs, deps: ParityDeps, signal?: AbortSignal) {
  const notes: string[] = [];
  let response: Record<string, unknown>;
  try {
    response = await checkParity(runner, args, deps, notes, signal);
  } catch (e) {
    response = e instanceof ParityInputError
      ? { ok: false, error: e.kind, message: e.message, ...e.more }
      : { ok: false, error: "internal", message: e instanceof Error ? e.message : String(e) };
  }
  const text = formatParityResult(response, { retention: RETENTION_LOCAL, notes });
  // The text has a sentence of its own for a script that declares the magnifier and ran without one. Whoever reads the
  // JSON finds it in the list of warnings, with the harness's reason.
  const notRun = magnifierNotRun((response.window as { harness_log?: unknown } | undefined)?.harness_log);
  if (notRun !== null) {
    response.warnings = [...(Array.isArray(response.warnings) ? response.warnings : []),
      `The script declares the bar magnifier (use_bar_magnifier = true), but this run had none (${notRun}); ` +
        "fills inside bars may differ from TradingView's."];
  }
  return {
    content: [
      { type: "text" as const, text },
      { type: "text" as const, text: JSON.stringify(response) },
    ],
    structuredContent: response,
    isError: response.ok !== true,
  };
}
