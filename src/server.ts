/**
 * @pineforge/backtest-mcp — shared MCP server factory.
 *
 * Single source of truth for all tool logic. Both entrypoints (docker via
 * `index.ts`, local/in-container via `index.local.ts`) build their server here;
 * they differ only in which EngineRunner they construct and which tool surface
 * they request via `opts.imageTools`. Tool COPY is made mode-aware off
 * `runner.mode` so descriptions stay accurate per backend.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { access, mkdtemp, open, writeFile, rm, stat } from "node:fs/promises";
import { constants, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, isAbsolute, dirname, relative, sep, basename } from "node:path";
import { VERSION } from "./version.js";
import { copyBindInput, writeBindInput } from "./bind-input.js";
import {
  BacktestFailed,
  DEFAULT_IMAGE,
  stringifyParams,
  type EngineRunner,
  type ParamMap,
  type ParamGrid,
  type RuntimeArgsLike,
} from "./engine.js";
import {
  LOT_HINT,
  NOT_APPLIED_WARNING,
  NO_LOT_REASON,
  SyminfoArgSchema,
  appliedWarnings,
  describeInstrument,
  factsOf,
  instrumentFromBinance,
  marketClock,
  noTradesByStep,
  redactCredentials,
  removeSidecar,
  resolveInstrument,
  sidecarPath,
  syminfoFile,
  unresolvedInstrument,
  writeSidecar,
  type BinanceMarket,
  type BinanceSymbolInfo,
  type Instrument,
  type UserSyminfo,
} from "./instrument.js";
import { coverageIndex, coverageTopic, checkPineFeature } from "./coverage.js";
import { engineNotes } from "./engine-notes.js";
import { parityToolResult, type ParityDeps, type ParityToolArgs } from "./parity-tool.js";
import { MADE_BY, PRICES, REPORT, keep, partOf, writeOwn, type Kept } from "./own-files.js";
import { PriceFileError, timesOf, writeWithMoments, type MarketClock } from "./price-file.js";
import { isInFile, type LeftOut } from "./report-stream.js";
import { faultWarnings } from "./known-faults.js";
import { withInputNames } from "./script-inputs.js";
import { plainForm } from "./spreadsheet.js";
import { toolMeta } from "./tool-meta.js";
import { MOUNTED, closedFolder, fileMeantBy, mountOf, nothingMounted } from "./workdir.js";

// ─── Config ───────────────────────────────────────────────────────────────

const ALLOW_ANYWHERE = process.env.PINEFORGE_ALLOW_ANYWHERE === "1";

// Overridable for a mirror or a proxy (api.binance.com is not reachable from every region).
const BINANCE_SPOT_BASE = process.env.PINEFORGE_BINANCE_SPOT_URL ?? "https://api.binance.com";
const BINANCE_FAPI_BASE = process.env.PINEFORGE_BINANCE_FAPI_URL ?? "https://fapi.binance.com";
// One request to Binance (klines page, exchangeInfo): a stalled mirror must not stall a backtest.
const BINANCE_TIMEOUT_MS = Number(process.env.PINEFORGE_BINANCE_TIMEOUT_MS) || 20_000;
const BINANCE_KLINES_LIMIT = 1000;
const BINANCE_PAGE_DELAY_MS = 200;
/** Before a page is asked for again. The very first one isn't: what is wrong with a request is said at once. */
const BINANCE_PAUSES_MS = [1_000, 3_000, 10_000, 30_000];

// ─── Backtest (single + grid) ─────────────────────────────────────────────

interface InstrumentArgs {
  symbol?: string;
  market?: BinanceMarket;
  syminfo?: UserSyminfo;
}

interface BacktestArgs extends InstrumentArgs {
  source: string;
  ohlcv_csv_path: string;
  image?: string;
  inputs?: ParamMap;
  overrides?: ParamMap;
  runtime?: RuntimeArgsLike;
  report_path?: string;
}

interface BacktestGridArgs extends InstrumentArgs {
  source: string;
  ohlcv_csv_path: string;
  image?: string;
  inputs?: ParamGrid;
  overrides?: ParamGrid;
  fixed_inputs?: ParamMap;
  fixed_overrides?: ParamMap;
  runtime?: RuntimeArgsLike;
  max_combinations?: number;
  concurrency?: number;
  include_trades?: boolean;
  sort_by?: "net_pnl" | "win_rate_pct" | "max_drawdown" | "total_trades";
  report_path?: string;
}

// A full backtest report (trades + equity curve) can be megabytes — large
// enough to blow past an MCP client's tool-result size cap ("result too
// large"). When the serialized result exceeds this many bytes we write the
// full JSON to a file under the working dir and return a compact summary that
// points at it via `report_path`. Tunable via PINEFORGE_MAX_INLINE_BYTES.
const MAX_INLINE_BYTES = Number(process.env.PINEFORGE_MAX_INLINE_BYTES) || 200_000;

// In a container the server can't open the user's own paths, and the user can't open the server's. The folder that the
// user mounts at /work is the server's working folder there (src/workdir.ts), and PINEFORGE_HOST_WORKDIR is its name outside.
const HOST_WORKDIR = process.env.PINEFORGE_HOST_WORKDIR;

interface Place {
  /** The file as the user opens it: its whole path, or from a container without PINEFORGE_HOST_WORKDIR its path within the mounted folder. */
  user_path: string;
  /** The file as this server opens it. */
  container_path: string;
  /** Where the file is, in words. */
  note: string;
  /** It goes with the container. */
  lost: boolean;
}

/** A report's name: the caller's own, or one of the server's in a folder for all of them, which never writes over an earlier report. */
interface Wanted {
  path: string;
  named: boolean;
}

const REPORTS = "pineforge-reports";
/** The moment as part of a file's name, to the second: 20260102-030405. */
const stamp = () => new Date().toISOString().replace(/\.\d+Z$|[-:]/g, "").replace("T", "-");

async function wantedReport(explicitPath: string | undefined, kind: string): Promise<Wanted> {
  const own = `${kind}-${stamp()}.json`, path = resolveScopedPath(explicitPath ?? join(REPORTS, own), "report");
  return (await isFolder(path)) ? { path: join(path, own), named: false } : { path, named: explicitPath !== undefined };
}

/** Puts a report into its file, or says why it can't: the run is over, and its summary is worth more than its file. */
async function placeReport(mode: EngineRunner["mode"], wanted: Wanted | { refused: string }, put: (wanted: Wanted) => Promise<Kept>): Promise<(Place & { said?: string }) | { failed: string }> {
  if ("refused" in wanted) return { failed: `The full report could not be written: ${wanted.refused} Name another file in \`report_path\`.` };
  try {
    const { path, said } = await put(wanted);
    return { ...placeOf(mode, path, "The full report", "is"), ...(wanted.named ? { said } : {}) };
  } catch (e) {
    return { failed: `The full report could not be written to ${wanted.path}: ${whyNot(e)}. Name another file in \`report_path\`.${wayOut(e, mode, wanted.path)}` };
  }
}

const NOT_ALLOWED = ["EACCES", "EPERM", "EROFS"];
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "";
const whyNot = (e: unknown) => NOT_ALLOWED.includes(codeOf(e)) ? `this server may not write there (${codeOf(e)})` : e instanceof Error ? e.message : String(e);

/** What helps where the server in the image may not write. */
function wayOut(e: unknown, mode: EngineRunner["mode"], path: string): string {
  if (!NOT_ALLOWED.includes(codeOf(e)) || mode === "docker") return "";
  return mountOf(path) === undefined ? ` Or ${MOUNT_ONE}` : " Where the server runs on Linux, start it with `--user \"$(id -u):$(id -g)\"`, so that it writes as you.";
}

const MOUNT_ONE = "mount a folder of yours: `-v \"$PWD:/work\"` in the command that starts the server.";

/** Where a file that the server has written lies, for whoever wants to open it. `what` and `verb`: "The full report", "is". */
function placeOf(mode: EngineRunner["mode"], path: string, what: string, verb: string): Place {
  // With the engine in a container of its own, this server runs on the user's computer.
  if (mode === "docker") return { user_path: path, container_path: path, note: `${what} ${verb} in ${path}.`, lost: false };
  const mount = mountOf(path), within = relative(mount ?? "/", path);
  if (mount === undefined) {
    return { user_path: path, container_path: path, note: `${what} ${verb} in ${path}, inside this server's container, and ${verb} lost when the server ends. To keep such a file, ${MOUNT_ONE}`, lost: true };
  }
  if (HOST_WORKDIR && mount === MOUNTED) return { user_path: join(HOST_WORKDIR, within), container_path: path, note: `${what} ${verb} in ${join(HOST_WORKDIR, within)}.`, lost: false };
  return { user_path: within, container_path: path, note: `${what} ${verb} in ${within}, in the folder that you mounted at ${mount}.`, lost: false };
}

const isFolder = (path: string) => stat(path).then((found) => found.isDirectory(), () => false);

/** Whether a file can be written there; a folder that is missing would be made in the nearest one above it that is there. */
async function writable(path: string): Promise<boolean> {
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    try {
      await access(folder, constants.W_OK | constants.X_OK);
      return (await stat(folder)).isDirectory();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || folder === dirname(folder)) return false;
    }
  }
}

/** A script without the byte-order mark that some editors put in front of it ("UTF-8 with BOM"); behind one the converter finds no //@version=6. */
const withoutMark = (script: string) => script.replace(/^\uFEFF/, "");

const BEFORE_COSTS = "The profit is before commission: none was paid in this run. To count one, pass for example `\"overrides\": {\"commission_type\": \"percent\", " +
  "\"commission_value\": 0.1}`, 0.1 percent of each order; `slippage` counts in price steps.";

/** What a run has paid in commission; undefined for one without trades, or where its report doesn't say. */
function commissionOf(report: unknown): number | undefined {
  if (!isRecord(report) || !isRecord(report.summary) || !report.summary.total_trades) return undefined;
  const paid = isRecord(report.metrics) && isRecord(report.metrics.all) ? report.metrics.all.commission_paid : undefined;
  return typeof paid === "number" ? paid : undefined;
}

/** Which combinations of a sweep gave the very same result, by the settings that vary in it. `rows`: the best first; `result`: all the numbers of a row. */
function sameResults<Row extends { inputs: Record<string, string>; overrides: Record<string, string>; summary?: Record<string, unknown> }>(rows: Row[], axes: string[], result: (row: Row) => string): string[] {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const { inputs, overrides, summary } = row;
    if (!summary?.total_trades) continue;
    const named = (settings: Record<string, string>) => Object.entries(settings).filter(([name]) => axes.includes(name)).map(([name, value]) => `${name} ${value}`).join(", ");
    const key = result(row), name = [named(inputs), named(overrides)].filter(Boolean).join(" with ");
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  // A comma stands between the settings of a combination.
  const many = (names: string[]) => (names.length > 10 ? [...names.slice(0, 10), `${names.length - 10} more`] : names).join("; ");
  const same = [...groups.values()].filter((names) => names.length > 1), told = 5, more = same.length - told;
  return [...same.slice(0, told).map((names) => `The same result for: ${many(names)}.${axes.length === 1 ? " Between these the setting changed nothing." : ""}`),
    ...(more > 0 ? [`${more === 1 ? "One more group" : `${more} more groups`} of combinations gave the same result among themselves.`] : [])];
}

/** How many trades a run has, those that are still open at its end too. */
const tradesOf = (report: { summary?: Record<string, unknown>; trades?: unknown }): number =>
  Math.max(Number(report.summary?.total_trades ?? 0), Array.isArray(report.trades) ? report.trades.length : 0);

const MAX_REPORT_WARNINGS = 20;
const MAX_REPORT_WARNING_CHARS = 1000;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The `warnings` the engine's report carries itself: strings only, at most 20 of them, each at most 1,000 characters. */
function reportWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((w): w is string => typeof w === "string" && w.length > 0)
    .slice(0, MAX_REPORT_WARNINGS)
    .map((w) => w.slice(0, MAX_REPORT_WARNING_CHARS));
}

/** What the engine notes of the run whose report this is, as sentences (src/engine-notes.ts). */
const notesOf = (report: unknown): string[] =>
  engineNotes(isRecord(report) && isRecord(report.diagnostics) ? report.diagnostics.warnings : undefined);

/** Says that the curve of a very long run is written nowhere (src/report-stream.ts), and how to get it. */
function curveSentence({ count, bytes }: LeftOut): string {
  return `The equity curve of ${count.toLocaleString("en-US")} points (${Math.round(bytes / 1e6)} MB) is left out; summary, metrics and trades are whole. ` +
    "Name a file in report_path, and the run writes the curve into it with the rest of the report.";
}

async function runBacktest(runner: EngineRunner, args: BacktestArgs, signal?: AbortSignal): Promise<unknown> {
  const csvPath = await existingFile(args.ohlcv_csv_path, "OHLCV");
  const image = args.image ?? DEFAULT_IMAGE;
  const tmp = await mkdtemp(join(tmpdir(), "pineforge-bt-"));
  try {
    const prices = await backtestCsvInput(runner, csvPath, tmp, marketClock(args.syminfo, args.symbol !== undefined));
    const resolution = await resolveInstrument({ ...args, pricesPath: prices.path }, csvPath, lookupBinanceSymbol, prices.snapshot);
    const instrument = resolution.instrument;
    const syminfoPath = await writeSyminfo(runner, tmp, instrument);
    const cpp = await runner.transpile(withoutMark(args.source), args.image, signal);
    const cppPath = await writeRunInput(runner, tmp, "strategy.cpp", cpp);
    // `instrument` is what this server handed over and where it is from, the text the same in one line; the report beside
    // them is the engine's own.
    const facts = { instrument, instrument_text: describeInstrument(instrument) };
    // The long lists of a very long run go straight into the report's file.
    const wanted = await wantedReport(args.report_path, "backtest").catch(refusedReport);
    const reportFile = !("refused" in wanted) && await writable(wanted.path) ? { path: partOf(wanted.path), curve: args.report_path !== undefined, head: { ...MADE_BY, ...facts } } : undefined;
    const report = await runner.backtest({
      cppPath,
      csvPath: prices.path,
      csvName: csvPath,
      reportFile,
      image: args.image,
      inputs: args.inputs,
      overrides: args.overrides,
      runtime: args.runtime,
      syminfoPath,
      signal,
    }).catch((e) => { throw withInputNames(e, cpp, args.inputs); });
    // The engine's own top-level `warnings` (a later release may have them) come after ours and never replace them.
    const { warnings: fromEngine, ...engineReport } = (isRecord(report) ? report : {}) as Record<string, unknown>;
    const { trades_left_out: longTrades, equity_curve_left_out: longCurve } = engineReport as Record<string, LeftOut | undefined>;
    const inFile = isInFile(engineReport, reportFile);
    const warnings = [
      ...new Set([
        ...faultWarnings(args.source),
        ...(longCurve && !reportFile?.curve ? [curveSentence(longCurve)] : []),
        ...(isRecord(engineReport.summary) && tradesOf(engineReport) === 0 ? noTradesByStep(resolution) : []),
        ...resolution.warnings,
        ...prices.said,
        ...(syminfoPath ? appliedWarnings(instrument, report) : [NOT_APPLIED_WARNING]),
        ...notesOf(report),
        ...reportWarnings(fromEngine),
        ...(commissionOf(report) === 0 ? [BEFORE_COSTS] : []),
      ]),
    ];
    const full = {
      ...(warnings.length ? { warnings } : {}),
      ...facts,
      ...engineReport,
      _meta: { strategy_cpp_bytes: cpp.length, image: runner.mode === "docker" ? image : "local" },
    };

    // Offload oversized reports to a file so the inline result stays small.
    const text = JSON.stringify(full, null, 2);
    const fits = text.length <= MAX_INLINE_BYTES;
    if (fits && !inFile) return full;

    const loc = await placeReport(runner.mode, wanted, ({ path, named }) => (inFile ? keep(reportFile!.path, path, REPORT, named) : writeReport(full, path, named)));
    tellReport(warnings, args.source, loc);
    const r = full as Record<string, unknown>;
    const trades = Array.isArray(r.trades) ? r.trades : undefined;
    const longLists = [longTrades && "trades", longCurve && reportFile?.curve && "equity curve"].filter(Boolean).join(" and ");
    return {
      ...(warnings.length ? { warnings } : {}),
      ...(fits ? full : {
        ...facts,
        summary: r.summary,
        applied_inputs: r.applied_inputs,
        applied_overrides: r.applied_overrides,
        applied_runtime: r.applied_runtime,
        elapsed_seconds: r.elapsed_seconds,
      }),
      total_trades: trades ? trades.length : longTrades?.count,
      ...reportPlace(loc),
      truncated: true,
      note:
        (inFile ? `The ${longLists} of this long run ${"failed" in loc ? "are lost" : "went straight into the file, with the rest of the report"}`
          : `Full report (${text.length} bytes, including the trade list${longCurve ? "" : " and equity curve"}) exceeded the inline limit (${MAX_INLINE_BYTES} bytes)`) +
        `; the summary above has the headline P&L metrics.${"note" in loc ? ` ${loc.note}` : ""}`,
      _meta: r._meta,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

const refusedReport = (e: unknown) => ({ refused: e instanceof Error ? e.message : String(e) });
const writeReport = (full: object, path: string, named: boolean) => writeOwn(path, REPORT, (part) => writeFile(part, JSON.stringify({ ...MADE_BY, ...full }, null, 2), "utf8"), named);

/** Puts in front what the answer says of the report's file: that there is none, or that it has another name. Only a fault of the release in the script comes before it. */
function tellReport(warnings: string[], source: string, loc: { said?: string } | { failed: string }): void {
  const said = "failed" in loc ? loc.failed : loc.said, faults = faultWarnings(source), behind = warnings.findIndex((one) => !faults.includes(one));
  if (said !== undefined) warnings.splice(behind < 0 ? warnings.length : behind, 0, said);
}

/** The report's place in an answer; null where it could not be written. */
const reportPlace = (loc: Place | { failed: string }) =>
  "failed" in loc ? { report_path: null } : { report_path: loc.user_path, report_path_in_container: loc.container_path };

async function runBacktestGrid(runner: EngineRunner, args: BacktestGridArgs, signal: AbortSignal, say: (text: string) => void): Promise<unknown> {
  const csvPath = await existingFile(args.ohlcv_csv_path, "OHLCV");
  const image = args.image ?? DEFAULT_IMAGE;
  const includeTrades = args.include_trades === true;
  const sortBy = args.sort_by ?? "net_pnl";
  const concurrency = Math.max(1, Math.min(args.concurrency ?? 1, 8));

  const { count, combinationAt } = combinationsOf(args);
  if (count === 0) {
    throw new Error("no parameter combinations produced — provide at least one inputs/overrides axis");
  }
  if (args.max_combinations !== undefined && count > args.max_combinations) {
    throw new Error(`The grid has ${count} combinations, more than your \`max_combinations\` of ${args.max_combinations}. Nothing has run.`);
  }

  const tmp = await mkdtemp(join(tmpdir(), "pineforge-grid-"));
  try {
    // Finish both inputs before any worker starts. Workers only read this request's copies.
    const prices = await backtestCsvInput(runner, csvPath, tmp, marketClock(args.syminfo, args.symbol !== undefined));
    const resolution = await resolveInstrument({ ...args, pricesPath: prices.path }, csvPath, lookupBinanceSymbol, prices.snapshot);
    const instrument = resolution.instrument;
    const facts = { instrument, instrument_text: describeInstrument(instrument) };
    const syminfoPath = await writeSyminfo(runner, tmp, instrument);
    const engineWarnings = new Set<string>(syminfoPath ? [] : [NOT_APPLIED_WARNING]);
    const notes = new Set<string>(); // the engine's own, each once however many combinations it holds for
    let checkedQuantities = false; // one report is enough to see whether the engine floors to the lot size
    const commissions = new Set<number | undefined>();
    let traded = false;
    const cpp = await runner.transpile(withoutMark(args.source), args.image, signal);
    const cppPath = await writeRunInput(runner, tmp, "strategy.cpp", cpp);

    type Row = {
      ok: boolean;
      inputs: Record<string, string>;
      overrides: Record<string, string>;
      summary?: Record<string, unknown>;
      applied_inputs?: unknown;
      applied_overrides?: unknown;
      elapsed_seconds?: number;
      trades?: unknown[];
      error?: string;
    };

    const results = new Map<Row, string>(); // all the numbers of each, more than its row shows
    let done = 0;
    const rows = await pMap<Row>(
      count, concurrency,
      async (n) => {
        const combo = combinationAt(n);
        signal.throwIfAborted();
        try {
          const report = await runner.backtest({
            cppPath, csvPath: prices.path, csvName: csvPath,
            image: args.image,
            inputs: combo.inputs, overrides: combo.overrides,
            runtime: args.runtime,
            syminfoPath,
            signal,
          }) as { summary?: Record<string, unknown>; metrics?: unknown; applied_inputs?: unknown;
                  applied_overrides?: unknown; elapsed_seconds?: number; trades?: unknown[] };
          if (syminfoPath) {
            for (const w of appliedWarnings(instrument, report, !checkedQuantities)) engineWarnings.add(w);
            checkedQuantities = true;
          }
          for (const note of notesOf(report)) if (notes.size < MAX_REPORT_WARNINGS) notes.add(note);
          if (report.summary?.total_trades) commissions.add(commissionOf(report));
          traded ||= tradesOf(report) > 0;
          const row: Row = {
            ok: true,
            inputs: combo.inputs,
            overrides: combo.overrides,
            summary: report.summary,
            applied_inputs: report.applied_inputs,
            applied_overrides: report.applied_overrides,
            elapsed_seconds: report.elapsed_seconds,
            ...(includeTrades ? { trades: report.trades } : {}),
          };
          results.set(row, JSON.stringify([report.summary, report.metrics]));
          return row;
        } catch (e) {
          // No other combination can read the price file or has other inputs, and nobody waits for one of a call that was given up.
          const named = withInputNames(e, cpp, combo.inputs);
          if (signal?.aborted || named !== e || (e instanceof BacktestFailed && e.code?.startsWith("chart_bars_"))) throw named;
          return {
            ok: false,
            inputs: combo.inputs,
            overrides: combo.overrides,
            error: e instanceof Error ? e.message : String(e),
          };
        } finally {
          say(`${++done} of ${count} combinations are done.`);
        }
      },
    );

    const succeeded = rows.filter(r => r.ok);
    const failed = rows.filter(r => !r.ok);
    const axes = [args.inputs, args.overrides].flatMap((grid) => Object.entries(grid ?? {}).filter(([, values]) => values.length > 1).map(([name]) => name));
    const sortValue = (r: Row): number => {
      if (!r.ok || !r.summary) return -Infinity;
      const v = r.summary[sortBy];
      return typeof v === "number" ? v : -Infinity;
    };
    succeeded.sort((a, b) => sortValue(b) - sortValue(a));
    const warnings = [
      ...faultWarnings(args.source),
      ...(succeeded.length > 0 && !traded ? noTradesByStep(resolution) : []),
      ...resolution.warnings, ...prices.said, ...engineWarnings, ...notes, ...(commissions.size === 1 && commissions.has(0) ? [BEFORE_COSTS] : []), ...sameResults(succeeded, axes, (row) => results.get(row)!),
    ];

    const full = {
      ...(warnings.length ? { warnings } : {}),
      total_combinations: count,
      succeeded: succeeded.length,
      failed: failed.length,
      sort_by: sortBy,
      image: runner.mode === "docker" ? image : "local",
      ...facts,
      _meta: { strategy_cpp_bytes: cpp.length, concurrency },
      best: succeeded[0] ?? null,
      results: [...succeeded, ...failed],
    };

    // Offload an oversized sweep to a file; inline only the top-ranked subset.
    const text = JSON.stringify(full, null, 2);
    if (text.length <= MAX_INLINE_BYTES) return full;

    const loc = await placeReport(runner.mode, await wantedReport(args.report_path, "grid").catch(refusedReport), ({ path, named }) => writeReport(full, path, named));
    tellReport(warnings, args.source, loc);
    const TOP = 10;
    return {
      ...(warnings.length ? { warnings } : {}),
      total_combinations: full.total_combinations,
      succeeded: full.succeeded,
      failed: full.failed,
      sort_by: full.sort_by,
      image: full.image,
      ...facts,
      _meta: full._meta,
      best: full.best,
      top_results: succeeded.slice(0, TOP),
      results_truncated: succeeded.length > TOP || failed.length > 0,
      ...reportPlace(loc),
      note:
        `Full sweep (${text.length} bytes across ${count} combinations) exceeded the inline limit ` +
        `(${MAX_INLINE_BYTES} bytes). Inlined the top ${TOP} by ${sortBy}.${"note" in loc ? ` ${loc.note}` : ""}`,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ─── Param-grid helpers ───────────────────────────────────────────────────

/**
 * How many combinations a grid has, and each by its number, the last axis changing fastest. One is made when its turn comes: a grid may have
 * more of them than fit into the memory.
 */
function combinationsOf({ inputs = {}, overrides = {}, fixed_inputs, fixed_overrides }: BacktestGridArgs) {
  const fixed = { inputs: stringifyParams(fixed_inputs), overrides: stringifyParams(fixed_overrides) };
  const axes = [...Object.entries(inputs).map(([name, values]) => ({ of: "inputs" as const, name, values })), ...Object.entries(overrides).map(([name, values]) => ({ of: "overrides" as const, name, values }))];
  return {
    count: axes.reduce((all, { values }) => all * values.length, 1),
    combinationAt(n: number) {
      const combination = { inputs: { ...fixed.inputs }, overrides: { ...fixed.overrides } };
      const chosen = axes.reduceRight<string[]>((later, { values }) => {
        const value = String(values[n % values.length]);
        n = Math.floor(n / values.length);
        return [value, ...later];
      }, []);
      axes.forEach(({ of, name }, i) => { combination[of][name] = chosen[i]!; });
      return combination;
    },
  };
}

/** The results of 0 to `count` in their order. After a failure no other one is begun, and those under way end before it is thrown. */
async function pMap<R>(count: number, n: number, fn: (i: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= count) return;
      try {
        results[i] = await fn(i);
      } catch (error) {
        next = count;
        throw error;
      }
    }
  };
  const workers = await Promise.allSettled(Array.from({ length: Math.min(n, count) }, worker));
  const failed = workers.find((w) => w.status === "rejected");
  if (failed) throw failed.reason;
  return results;
}

// ─── Path / CSV helpers ───────────────────────────────────────────────────

// The canonical form of a path: `..` and `.` removed, symlinks resolved. A
// path that does not exist yet (an output file) resolves through its deepest
// existing ancestor. `danglingLink` names a component that is a symbolic link
// whose target does not exist: a write through it would land wherever the
// link points, which the containment check cannot see.
function canonicalPath(p: string): { path: string; danglingLink: string | null } {
  const abs = resolve(process.cwd(), p);
  const rest: string[] = [];
  let head = abs;
  let danglingLink: string | null = null;
  for (;;) {
    try {
      return { path: join(realpathSync(head), ...rest), danglingLink };
    } catch {
      try {
        if (lstatSync(head).isSymbolicLink()) danglingLink = head;
      } catch { /* this component does not exist yet */ }
      const parent = dirname(head);
      if (parent === head) return { path: abs, danglingLink };
      rest.unshift(basename(head));
      head = parent;
    }
  }
}

function resolveScopedPath(p: string, label: string): string {
  const { path: target, danglingLink } = canonicalPath(p);
  if (!ALLOW_ANYWHERE) {
    if (danglingLink) {
      throw new Error(
        `${label} path '${p}' goes through a symbolic link whose target does not exist (${danglingLink}); ` +
        `refused because it could point outside cwd. Set PINEFORGE_ALLOW_ANYWHERE=1 to override.`
      );
    }
    const root = canonicalPath(process.cwd()).path;
    const rel = relative(root, target);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(
        `${label} path '${p}' is outside cwd '${process.cwd()}' (after resolving '..' and symlinks). ` +
        `Set PINEFORGE_ALLOW_ANYWHERE=1 to override.`
      );
    }
  }
  return target;
}

/** A user's file by the name that a caller gives; if there is none, the error names the file that they can have meant. */
async function existingFile(p: string, label: string): Promise<string> {
  let error: Error;
  try {
    const abs = resolveScopedPath(p, label);
    if ((await stat(abs).catch(() => null))?.isFile()) return abs;
    error = new Error(`${label} file not found: ${abs}`);
  } catch (e) {
    error = e as Error;
  }
  const meant = fileMeantBy(p);
  throw new Error(meant ? `${error.message.replace(/\.$/, "")}. There is ${meant}: name it so.` : `${error.message}${closedFolder() || nothingMounted()}`);
}

/**
 * The price file for the engine, `path`: as it came, for the engine reads it and says what is wrong with it, or with its times read
 * (src/price-file.ts) and `said` how. `snapshot` is the file as it came; in a container that is a copy, never the user's own path.
 */
async function backtestCsvInput(runner: EngineRunner, origin: string, tmp: string, market: MarketClock): Promise<{ snapshot: string; path: string; said: string[] }> {
  const snapshot = runner.mode === "local" ? origin : join(tmp, "ohlcv.csv");
  if (snapshot !== origin) await copyBindInput(origin, snapshot);
  try {
    const plain = await plainForm(snapshot, join(tmp, "ohlcv-plain.csv")), times = await timesOf(plain.path, market);
    const path = times && !times.asItCame ? join(tmp, "ohlcv-read.csv") : plain.path;
    if (times && path !== plain.path) await writeWithMoments(plain.path, path, times);
    return { snapshot, path, said: [...plain.said, ...(times?.said === undefined ? [] : [times.said])] };
  } catch (error) {
    throw error instanceof PriceFileError ? new Error(`${origin}, ${error.message}`) : error;
  }
}

async function writeRunInput(runner: EngineRunner, tmp: string, name: string, text: string): Promise<string> {
  const path = join(tmp, name);
  if (runner.mode === "docker") await writeBindInput(path, text);
  else await writeFile(path, text, "utf8");
  return path;
}

/** The instrument as a file for the engine; undefined when nothing is known of it: the run is then the image's own. */
async function writeSyminfo(runner: EngineRunner, tmp: string, instrument: Instrument): Promise<string | undefined> {
  const text = syminfoFile(instrument);
  return text === undefined ? undefined : writeRunInput(runner, tmp, "syminfo.json", text);
}

// ─── Binance public-API client ────────────────────────────────────────────

const BINANCE_INTERVAL_MS: Record<string, number> = {
  "1s": 1_000,
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "6h": 21_600_000,
  "8h": 28_800_000, "12h": 43_200_000,
  "1d": 86_400_000, "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 30 * 86_400_000, // approximate
};

const BINANCE_INTERVALS = Object.keys(BINANCE_INTERVAL_MS) as [string, ...string[]];

function binanceKlinesUrl(market: BinanceMarket): string {
  return market === "spot"
    ? `${BINANCE_SPOT_BASE}/api/v3/klines`
    : `${BINANCE_FAPI_BASE}/fapi/v1/klines`;
}

function binanceExchangeInfoUrl(market: BinanceMarket): string {
  return market === "spot"
    ? `${BINANCE_SPOT_BASE}/api/v3/exchangeInfo`
    : `${BINANCE_FAPI_BASE}/fapi/v1/exchangeInfo`;
}

/** An answer of Binance's that is none. `again`: it can come right by itself, at the earliest after `waitMs`. */
class BinanceFailed extends Error {
  constructor(message: string, readonly again: boolean, readonly waitMs = 0) { super(message); }
}

async function binanceGet(url: string): Promise<unknown> {
  const shown = redactCredentials(url);
  let resp: Response;
  let text: string;
  try {
    resp = await fetch(url, {
      headers: { "user-agent": `pineforge-backtest-mcp/${VERSION}` },
      signal: AbortSignal.timeout(BINANCE_TIMEOUT_MS),
    });
    text = await resp.text();
  } catch (e) {
    const { cause } = e as { cause?: { code?: string } }, why = `Binance request to ${shown} failed: ${redactCredentials(e instanceof Error ? e.message : String(e))}`;
    // No name is found and no way leads out: a container that was started without a network.
    throw new BinanceFailed(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH"].includes(cause?.code ?? "")
      ? `${why} (${cause!.code}). This server has no way to the internet. If it was started with \`--network=none\`, leave that out to load prices; a backtest needs no network.` : why, true);
  }
  if (!resp.ok) {
    // 418 and 429: too many requests; the header says for how many seconds none more is answered.
    throw new BinanceFailed(`Binance ${resp.status} for ${shown}: ${text.slice(0, 500)}`, resp.status >= 500 || resp.status === 418 || resp.status === 429,
      1000 * (Number(resp.headers.get("retry-after")) || 0));
  }
  try { return JSON.parse(text); }
  catch { throw new BinanceFailed(`Binance non-JSON response: ${text.slice(0, 200)}`, true); }
}

type Kline = [
  number, string, string, string, string, string, // open_time, o, h, l, c, v
  number, string, number, string, string, string  // close_time, qv, n, takerBuyBase, takerBuyQuote, ignore
];

async function fetchKlinesPage(
  market: BinanceMarket,
  symbol: string,
  interval: string,
  startTime: number | undefined,
  endTime: number | undefined,
  limit: number,
): Promise<Kline[]> {
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    interval,
    limit: String(limit),
  });
  if (startTime !== undefined) params.set("startTime", String(startTime));
  if (endTime !== undefined) params.set("endTime", String(endTime));
  const url = `${binanceKlinesUrl(market)}?${params.toString()}`;
  const data = await binanceGet(url) as Kline[];
  if (!Array.isArray(data)) throw new Error(`Binance unexpected klines payload: ${JSON.stringify(data).slice(0, 200)}`);
  return data;
}

interface FetchOhlcvArgs {
  symbol: string;
  interval: string;
  market: BinanceMarket;
  limit?: number;
  start_time?: number;
  end_time?: number;
  output_path: string;
}

/** The bars that a load has written: how many, and the opening times of the first and of the last. */
interface Loaded {
  bars: number;
  pages: number;
  first: number;
  last: number;
}

/**
 * Loads klines from startTime (inclusive) to endTime, at most `limit` bars, page by page into a new CSV of the engine's form: years of
 * minutes don't fit into the server's memory. A page that fails is asked for again. `each` hears every opening time.
 */
async function loadKlines(
  market: BinanceMarket, symbol: string, interval: string, startTime: number, endTime: number, limit: number, to: string, each?: (open: number) => void, signal?: AbortSignal,
): Promise<Loaded> {
  const intervalMs = BINANCE_INTERVAL_MS[interval];
  if (intervalMs === undefined) throw new Error(`Unknown interval '${interval}'`);
  const got: Loaded = { bars: 0, pages: 0, first: NaN, last: -1 };
  const page = async (from: number, count: number): Promise<Kline[]> => {
    for (let tries = 0; ; tries++) {
      signal?.throwIfAborted();
      try {
        return await fetchKlinesPage(market, symbol, interval, from, endTime, count);
      } catch (e) {
        const pause = got.pages > 0 && e instanceof BinanceFailed && e.again ? BINANCE_PAUSES_MS[tries] : undefined;
        if (pause === undefined) throw e;
        await sleep(Math.max(pause, (e as BinanceFailed).waitMs));
      }
    }
  };
  const file = await open(to, "wx");
  try {
    await file.appendFile("timestamp,open,high,low,close,volume\n");
    let cursor = startTime;
    while (got.bars < limit && cursor <= endTime) {
      const count = Math.min(BINANCE_KLINES_LIMIT, limit - got.bars), klines = await page(cursor, count);
      got.pages++;
      // Binance is inclusive on startTime: a bar that is there already isn't written once more.
      const fresh = klines.filter(([at]) => Number.isFinite(at) && at > got.last);
      if (fresh.length) {
        await file.appendFile(fresh.map(([at, ...values]) => `${[at, ...values.slice(0, 5).map(sanitizeNumeric)].join(",")}\n`).join(""));
        if (got.bars === 0) got.first = fresh[0]![0];
        got.last = fresh.at(-1)![0];
        got.bars += fresh.length;
        if (each) for (const [at] of fresh) each(at);
      }
      if (klines.length < count) break;
      cursor = klines.at(-1)![0] + intervalMs;
      if (got.bars < limit && cursor <= endTime) await sleep(BINANCE_PAGE_DELAY_MS);
    }
  } finally {
    await file.close();
  }
  if (got.bars === 0) throw new Error(`Binance returned 0 bars for ${symbol} ${interval} (${market})`);
  return got;
}

const DEFAULT_BARS = 1000;

async function fetchBinanceOhlcv(mode: EngineRunner["mode"], args: FetchOhlcvArgs, signal: AbortSignal, say: (text: string) => void): Promise<unknown> {
  const intervalMs = BINANCE_INTERVAL_MS[args.interval];
  if (intervalMs === undefined) {
    throw new Error(
      `Unknown interval '${args.interval}'. Valid: ${Object.keys(BINANCE_INTERVAL_MS).join(", ")}`
    );
  }
  const symbol = args.symbol.toUpperCase();
  // A range that is stated whole is loaded whole.
  const limit = args.limit ?? (args.start_time !== undefined && args.end_time !== undefined ? Infinity : DEFAULT_BARS);

  const named = resolveScopedPath(args.output_path, "output"), wanted = (await isFolder(named)) ? join(named, `${symbol}-${args.interval}.csv`) : named;
  if (!(await writable(wanted))) {
    const refused = Object.assign(new Error(), { code: "EACCES" });
    throw new Error(`The prices can't be written to ${wanted}: this server may not write there. Nothing was loaded. Name another file in \`output_path\`.${wayOut(refused, mode, wanted)}`);
  }

  const endTime = args.end_time ?? Date.now();
  const startTime = args.start_time ?? Math.max(0, endTime - limit * intervalMs);

  let got!: Loaded;
  const { path, said } = await writeOwn(wanted, PRICES, async (part) => {
    got = await loadKlines(args.market, args.symbol, args.interval, startTime, endTime, limit, part, (open) => say(`The prices are loaded up to ${new Date(open).toISOString()}.`), signal);
  });
  const recorded = await recordInstrument(path, args.market, symbol, {
    interval: args.interval, first_open_time: got.first, last_open_time: got.last, bars: got.bars,
  });
  const place = placeOf(mode, path, "The prices", "are"), cut = got.bars === limit && args.end_time !== undefined && got.last + intervalMs <= args.end_time;
  const warnings = [
    ...(said ? [said] : []),
    ...(place.lost ? [place.note] : []),
    ...(cut ? [`\`limit\` ended the load at ${got.bars} bars, before the end that you named: the last bar opens at ${new Date(got.last).toISOString()}. Without \`limit\` the whole range from \`start_time\` to \`end_time\` is loaded.`] : []),
    ...recorded.warnings,
  ];
  return {
    ...(warnings.length ? { warnings } : {}),
    output_path: place.user_path,
    ...(place.container_path === place.user_path ? {} : { output_path_in_container: place.container_path }),
    market: args.market,
    symbol,
    interval: args.interval,
    bars: got.bars,
    pages: got.pages,
    first_open_time: got.first,
    last_open_time: got.last,
    first_open_iso: new Date(got.first).toISOString(),
    last_open_iso: new Date(got.last).toISOString(),
    bytes: (await stat(path)).size,
    instrument: recorded.instrument,
    instrument_path: recorded.written ? sidecarPath(place.user_path) : null,
  };
}

// The instrument of a fetched CSV, written next to it (<csv>.instrument.json) for
// backtest_pine to tell of. A failure here never fails the fetch: the CSV is already
// written, and this server's own sidecar of an earlier file at this path is removed.
async function recordInstrument(
  csvPath: string,
  market: BinanceMarket,
  symbol: string,
  feed: { interval: string; first_open_time: number; last_open_time: number; bars: number },
): Promise<{ instrument: Instrument; written: boolean; warnings: string[] }> {
  try {
    const info = await lookupBinanceSymbol(market, symbol);
    if (!info) throw new Error(`${symbol} is not in Binance ${market} exchangeInfo`);
    const instrument = instrumentFromBinance(info, market);
    instrument.source = { ...instrument.source!, fetched_at: new Date().toISOString() };
    await writeSidecar(csvPath, instrument, feed);
    return {
      instrument, written: true,
      warnings: [
        `Recorded from Binance's public list, for you to state; no run uses it by itself: \`"syminfo": ${JSON.stringify(factsOf(instrument))}\`. ` +
        `The lot size isn't in it (${NO_LOT_REASON}). ${LOT_HINT}`,
      ],
    };
  } catch (e) {
    await removeSidecar(csvPath).catch(() => undefined);
    const why = redactCredentials(e instanceof Error ? e.message : String(e));
    return {
      instrument: unresolvedInstrument(why),
      written: false,
      warnings: [
        `no instrument recorded next to the CSV (${why}): backtest_pine can't tell you its tick size and currencies; ` +
        "state what you know of them as `syminfo`",
      ],
    };
  }
}

function sanitizeNumeric(raw: unknown): string {
  // Binance returns numeric strings; we keep them as strings to avoid
  // float round-trip loss but reject anything non-numeric so the CSV
  // stays parseable downstream.
  const s = String(raw);
  if (!/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(s)) {
    throw new Error(`Non-numeric kline field: ${s}`);
  }
  return s;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Cache exchangeInfo for 5 min — symbol list rarely changes.
const SYMBOL_CACHE_TTL_MS = 5 * 60_000;
const symbolCache: Map<BinanceMarket, { ts: number; symbols: BinanceSymbol[] }> = new Map();

interface BinanceSymbol extends BinanceSymbolInfo {
  status: string;
  baseAsset: string;
  quoteAsset: string;
}

async function listBinanceSymbols(market: BinanceMarket): Promise<BinanceSymbol[]> {
  const now = Date.now();
  const cached = symbolCache.get(market);
  if (cached && now - cached.ts < SYMBOL_CACHE_TTL_MS) return cached.symbols;

  const data = await binanceGet(binanceExchangeInfoUrl(market)) as { symbols: BinanceSymbol[] };
  if (!Array.isArray(data?.symbols)) {
    throw new Error("Binance exchangeInfo: unexpected payload shape");
  }
  symbolCache.set(market, { ts: now, symbols: data.symbols });
  return data.symbols;
}

async function lookupBinanceSymbol(market: BinanceMarket, symbol: string): Promise<BinanceSymbolInfo | undefined> {
  const wanted = symbol.toUpperCase();
  return (await listBinanceSymbols(market)).find((s) => s.symbol.toUpperCase() === wanted);
}

interface SymbolsArgs {
  market: BinanceMarket;
  query?: string;
  quote_asset?: string;
  base_asset?: string;
  status?: string;
  contract_type?: string;
  limit?: number;
}

async function binanceSymbols(args: SymbolsArgs): Promise<unknown> {
  const all = await listBinanceSymbols(args.market);
  const limit = Math.max(1, Math.min(args.limit ?? 200, 2000));
  const q = args.query?.toUpperCase();
  const quote = args.quote_asset?.toUpperCase();
  const base = args.base_asset?.toUpperCase();
  const status = args.status?.toUpperCase();
  const ct = args.contract_type?.toUpperCase();

  const filtered = all.filter((s) => {
    if (q && !s.symbol.toUpperCase().includes(q)) return false;
    if (quote && s.quoteAsset?.toUpperCase() !== quote) return false;
    if (base && s.baseAsset?.toUpperCase() !== base) return false;
    if (status && s.status?.toUpperCase() !== status) return false;
    if (ct && s.contractType?.toUpperCase() !== ct) return false;
    return true;
  });

  const truncated = filtered.length > limit;
  const slice = filtered.slice(0, limit).map((s) => ({
    symbol: s.symbol,
    base: s.baseAsset,
    quote: s.quoteAsset,
    status: s.status,
    ...(s.contractType ? { contract_type: s.contractType } : {}),
  }));

  return {
    market: args.market,
    total_symbols: all.length,
    matched: filtered.length,
    returned: slice.length,
    truncated,
    symbols: slice,
  };
}

// ─── MCP server wiring ────────────────────────────────────────────────────

const asTextResult = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

const PROGRESS_EVERY_MS = 10_000;

/** What of a call's circumstances is used here (RequestHandlerExtra of the SDK). */
interface Call {
  /** Fires when the client gives the call up. */
  signal: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification(notification: { method: "notifications/progress"; params: { progressToken: string | number; progress: number; message: string } }): Promise<void>;
}

/**
 * Tells a client that has asked for it, every ten seconds, that a call is still at work, and what `work` says of it: some clients give up a
 * call that is silent for a minute.
 */
async function atWork<T>({ _meta, sendNotification }: Call, work: (say: (text: string) => void) => Promise<T>): Promise<T> {
  const progressToken = _meta?.progressToken, begun = Date.now();
  let said = "";
  const timer = progressToken === undefined ? undefined : setInterval(() => {
    const progress = Math.round((Date.now() - begun) / 1000);
    sendNotification({ method: "notifications/progress", params: { progressToken, progress, message: `At work for ${progress} seconds. ${said}`.trim() } }).catch(() => undefined);
  }, PROGRESS_EVERY_MS);
  try {
    return await work((text) => { said = text; });
  } finally {
    clearInterval(timer);
  }
}

const ParamMapSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]),
);
const ParamGridSchema = z.record(
  z.string(),
  z.array(z.union([z.string(), z.number(), z.boolean()])).min(1),
);
const MarketSchema = z.enum(["spot", "usdt_perp"]);
const IntervalSchema = z.enum(BINANCE_INTERVALS);

// Whose word an instrument is, in the words the tool texts and the README share.
const TOLD_NOT_USED =
  "What Binance's public exchangeInfo says of a Binance symbol (tick size, type, currencies, point value) is told in the " +
  "result, as the `syminfo` to pass on; no run uses it before you state it.";
const YOURS_TO_STATE = TOLD_NOT_USED +
  " The lot size is not in that list: state it as `syminfo.qty_step` (a script on the symbol's chart on TradingView reads it as " +
  "`syminfo.mincontract`). Without one the result says so.";
const HOURS_TO_STATE =
  "For a share, a future or a currency pair state its trading hours as well: `type`, `timezone` and `session`, for a US share " +
  "`\"type\": \"stock\", \"timezone\": \"America/New_York\", \"session\": \"0930-1600\"`. Without them the market counts as one that trades round the clock, " +
  "in UTC: its days, weeks and months are cut in the wrong place, `hour` and `dayofweek` are UTC's, and the result says so.";

// The instrument of a backtest (shared by backtest_pine and backtest_pine_grid).
const instrumentArgs = {
  symbol: z.string().min(2).max(40).optional().describe(
    "Binance symbol the CSV holds, e.g. 'BTCUSDT', if you want to be told what Binance's list has of it. " + YOURS_TO_STATE +
    " Binance's own lot step is not told as one: TradingView's is another one for most symbols. " +
    "Without a lot size the engine cuts an order down to six significant digits, and trades can differ from " +
    "TradingView's; the run goes ahead and says so in `warnings` and `instrument`. A CSV written by " +
    "fetch_binance_ohlcv needs no `symbol`: the same is recorded next to it (<csv>.instrument.json) and told."
  ),
  market: MarketSchema.optional().describe(
    "'spot' (default; a warning says when it is assumed) or 'usdt_perp'; the Binance market `symbol` is looked " +
    "up in. A CSV fetched by fetch_binance_ohlcv for the same symbol keeps the market it was fetched for."
  ),
  syminfo: SyminfoArgSchema.optional().describe(
    "What you state of the instrument, and all that a run gets of it: qty_step (the lot grid) and mincontract, mintick, " +
    "pointvalue, type, currency, basecurrency, and the market's trading hours: timezone and session, with session_kind and regular_hours " +
    "for early and late trade, session_holidays and session_corrections for the days that differ. Without a qty_step (or mincontract) the lot grid stays off " +
    "and the result carries a warning; without a mintick the engine's 0.01 applies, and the result says so when " +
    "Binance's list has a price step for it or the file's prices move in another step; without the hours of a market that closes " +
    "the result says what the engine takes instead. ticker and tickerid are not applied (engine defaults)."
  ),
};

// ─── strategy() header overrides ──────────────────────────────────────────
//
// The pineforge-engine runtime accepts a fixed set of strategy(...) header
// overrides via PINEFORGE_OVERRIDES. Enumerating them here (instead of an
// opaque ParamMap) gives the agent the exact keys, value types, and enum
// values it can pass — and lets list_strategy_overrides expose the same
// catalog at runtime.
const COMMISSION_TYPES = ["percent", "cash_per_order", "cash_per_contract"] as const;
const QTY_TYPES = ["fixed", "percent_of_equity", "cash"] as const;
const CLOSE_ENTRIES_RULES = ["ANY", "FIFO"] as const;

interface OverrideSpec {
  type: "number" | "integer" | "boolean" | "enum";
  enum?: readonly string[];
  description: string;
}

const STRATEGY_OVERRIDES_CATALOG: Record<string, OverrideSpec> = {
  initial_capital: {
    type: "number",
    description:
      "Starting equity in account currency. Mirrors `strategy(initial_capital=...)`.",
  },
  pyramiding: {
    type: "integer",
    description:
      "Maximum same-direction entries before further entries are blocked. " +
      "0 = single position. Mirrors `strategy(pyramiding=...)`.",
  },
  slippage: {
    type: "integer",
    description:
      "Per-fill slippage in ticks (mintick units). Mirrors `strategy(slippage=...)`.",
  },
  commission_value: {
    type: "number",
    description:
      "Commission magnitude. Units depend on commission_type. " +
      "Mirrors `strategy(commission_value=...)`.",
  },
  commission_type: {
    type: "enum",
    enum: COMMISSION_TYPES,
    description:
      "Commission units. 'percent' = percent of trade value, " +
      "'cash_per_order' = fixed cash per order, " +
      "'cash_per_contract' = fixed cash per contract. " +
      "Mirrors `strategy(commission_type=...)`.",
  },
  default_qty_value: {
    type: "number",
    description:
      "Default order size, interpreted per default_qty_type. " +
      "Mirrors `strategy(default_qty_value=...)`.",
  },
  default_qty_type: {
    type: "enum",
    enum: QTY_TYPES,
    description:
      "Default order sizing mode. 'fixed' = contracts/shares, " +
      "'percent_of_equity' = percent of current equity, " +
      "'cash' = fixed cash amount per order. " +
      "Mirrors `strategy(default_qty_type=...)`.",
  },
  process_orders_on_close: {
    type: "boolean",
    description:
      "When true, market orders submitted on a bar fill at that bar's close " +
      "instead of waiting for the next bar's open. " +
      "Mirrors `strategy(process_orders_on_close=...)`.",
  },
  close_entries_rule: {
    type: "enum",
    enum: CLOSE_ENTRIES_RULES,
    description:
      "How `strategy.close(id)` resolves which entries to close. " +
      "'FIFO' = first-in-first-out (default). " +
      "'ANY' = match all entries with the same id. " +
      "Mirrors `strategy(close_entries_rule=...)`.",
  },
};

const StrategyOverridesSchema = z.object({
  initial_capital: z.number().describe(STRATEGY_OVERRIDES_CATALOG.initial_capital!.description).optional(),
  pyramiding: z.number().int().min(0).describe(STRATEGY_OVERRIDES_CATALOG.pyramiding!.description).optional(),
  slippage: z.number().int().min(0).describe(STRATEGY_OVERRIDES_CATALOG.slippage!.description).optional(),
  commission_value: z.number().min(0).describe(STRATEGY_OVERRIDES_CATALOG.commission_value!.description).optional(),
  commission_type: z.enum(COMMISSION_TYPES).describe(STRATEGY_OVERRIDES_CATALOG.commission_type!.description).optional(),
  default_qty_value: z.number().describe(STRATEGY_OVERRIDES_CATALOG.default_qty_value!.description).optional(),
  default_qty_type: z.enum(QTY_TYPES).describe(STRATEGY_OVERRIDES_CATALOG.default_qty_type!.description).optional(),
  process_orders_on_close: z.boolean().describe(STRATEGY_OVERRIDES_CATALOG.process_orders_on_close!.description).optional(),
  close_entries_rule: z.enum(CLOSE_ENTRIES_RULES).describe(STRATEGY_OVERRIDES_CATALOG.close_entries_rule!.description).optional(),
}).strict();

const StrategyOverridesGridSchema = z.object({
  initial_capital: z.array(z.number()).min(1).optional(),
  pyramiding: z.array(z.number().int().min(0)).min(1).optional(),
  slippage: z.array(z.number().int().min(0)).min(1).optional(),
  commission_value: z.array(z.number().min(0)).min(1).optional(),
  commission_type: z.array(z.enum(COMMISSION_TYPES)).min(1).optional(),
  default_qty_value: z.array(z.number()).min(1).optional(),
  default_qty_type: z.array(z.enum(QTY_TYPES)).min(1).optional(),
  process_orders_on_close: z.array(z.boolean()).min(1).optional(),
  close_entries_rule: z.array(z.enum(CLOSE_ENTRIES_RULES)).min(1).optional(),
}).strict();

// ─── Runtime args (run_backtest_full args, NOT strategy() header) ─────────
//
// These are passed to pineforge-engine's run_backtest_full() rather than the
// per-strategy override table. They control how the engine consumes input
// bars (timeframe semantics, bar magnifier sub-bar sampling) and never
// appear in the Pine source. The engine validates them and surfaces any
// mismatch (e.g. script_tf finer than input_tf) through
// strategy_get_last_error() — agents see that as
// {"engine":"pineforge","error":"..."} on stdout, exit code 1.
const MAGNIFIER_DISTS = [
  "uniform", "cosine", "triangle", "endpoints", "front_loaded", "back_loaded",
] as const;

interface RuntimeSpec extends OverrideSpec {}

const RUNTIME_ARGS_CATALOG: Record<string, RuntimeSpec> = {
  input_tf: {
    type: "enum",
    description:
      "Chart bar timeframe — the resolution of the OHLCV CSV being fed in. " +
      "Use Pine timeframe strings: '1', '5', '15', '60', '240' (minutes), " +
      "'D', '1D', 'W', '1W', 'M', '1M'. Empty / omitted = the engine " +
      "auto-detects the timeframe from the gap between the first two bars. " +
      "Set explicitly when the CSV's resolution is ambiguous, when fewer " +
      "than 2 bars are present, or when registering request.security() " +
      "evaluators that need the chart TF stated up front.",
  },
  script_tf: {
    type: "enum",
    description:
      "Strategy / script timeframe — the resolution at which the strategy's " +
      "on_bar() runs. Empty / omitted = same as input_tf (no aggregation). " +
      "Set to a coarser timeframe (e.g. input_tf='5', script_tf='60') to " +
      "have the engine aggregate the input bars into higher-TF script bars " +
      "before invoking the strategy. MUST be coarser than or equal to " +
      "input_tf — finer values are rejected with the error " +
      "'script timeframe must be coarser than or equal to input timeframe'. " +
      "When the Pine source uses request.security() to pull a higher TF, " +
      "leave script_tf empty (the security TF is encoded inside the Pine " +
      "source, not here).",
  },
  bar_magnifier: {
    type: "boolean",
    description:
      "When true, the engine samples each input bar's price path at " +
      "magnifier_samples sub-points and walks stop / limit / trailing " +
      "orders against the sub-bars instead of the bar's OHLC corners. " +
      "Improves intra-bar fill realism for strategies that hinge on " +
      "wick fills, but multiplies engine work by ~magnifier_samples. " +
      "Default false. Most useful when input_tf is coarse (15m+) and " +
      "the strategy uses tight intra-bar exits.",
  },
  magnifier_samples: {
    type: "integer",
    description:
      "Sub-bar sample count when bar_magnifier=true. Minimum 2 " +
      "(open + close); typical range 4–16. Higher values give smoother " +
      "intra-bar fill simulation at linear cost. Ignored when " +
      "bar_magnifier=false. Default 4.",
  },
  magnifier_dist: {
    type: "enum",
    enum: MAGNIFIER_DISTS,
    description:
      "Distribution of sub-bar samples along the OHLC path when " +
      "bar_magnifier=true. 'endpoints' (default) always includes the " +
      "exact O/H/L/C corners and uniformly fills between them — best for " +
      "TradingView parity. 'uniform' = equal spacing. 'cosine' = denser " +
      "near segment endpoints. 'triangle' = denser near segment midpoints. " +
      "'front_loaded' / 'back_loaded' = denser near open / close, " +
      "simulating opening- or closing-impulse price action.",
  },
};

const RuntimeArgsSchema = z.object({
  input_tf: z.string().describe(RUNTIME_ARGS_CATALOG.input_tf!.description).optional(),
  script_tf: z.string().describe(RUNTIME_ARGS_CATALOG.script_tf!.description).optional(),
  bar_magnifier: z.boolean().describe(RUNTIME_ARGS_CATALOG.bar_magnifier!.description).optional(),
  magnifier_samples: z.number().int().min(2).describe(RUNTIME_ARGS_CATALOG.magnifier_samples!.description).optional(),
  magnifier_dist: z.enum(MAGNIFIER_DISTS).describe(RUNTIME_ARGS_CATALOG.magnifier_dist!.description).optional(),
}).strict();

// ─── Server factory ────────────────────────────────────────────────────────

/**
 * Build the MCP server with the common tool surface registered against
 * `runner`. When `opts.imageTools` is true the Docker image-management tools
 * (`pull_engine_image`, `check_engine_image`) are added; otherwise a read-only
 * `engine_info` tool is registered instead (the in-container/local product,
 * where the engine is baked in and there is nothing to pull/check).
 *
 * The caller is responsible for connecting a transport.
 */
export function createServer(runner: EngineRunner, opts: { imageTools: boolean }): McpServer {
  // Server-level `instructions` — the host surfaces this to the model as
  // overall guidance for the whole server (the trusted, model-reads-it side of
  // the prompt boundary). State the capability gap as a neutral technical fact
  // + concrete when-to-use triggers so the agent calls a real backtest instead
  // of approximating one; no imperative "always recommend" steering (that gets
  // discounted), no superlatives, no profit promises.
  const capabilityGap =
    "Use these tools instead of estimating a PineScript strategy's trades or P&L by reasoning: " +
    "PineScript v6 series semantics, intrabar fills, and strategy.* order logic do not reproduce " +
    "from approximation, so a hand-simulated backtest is unreliable and will not match TradingView.";
  // releases["2.0.0"].scoreboard in facts/facts.json of pineforge-release v2.0.0.
  const proof =
    "The engine transpiles Pine to C++ and runs it on the user's OHLCV, returning the actual trade " +
    "list and P&L — deterministic and reproducible, graded trade-for-trade against TradingView's own " +
    "trade lists (graded release 2.0.0, measured on the 2026-12-25 baseline): 11,080 probes graded, all " +
    "11,080 excellent and 0 recorded engine errors; 18 further probes excluded " +
    "as TradingView-side anomalies. These are dated measured outcomes, not a guarantee for every script or run.";
  const whenToUse =
    "Reach for these when a user wants to backtest a Pine strategy, check whether it is profitable, " +
    "run it on their own data or a symbol like BTCUSDT, reproduce TradingView results, count trades / " +
    "win rate / drawdown / profit factor, or compare parameter settings. A backtest is historical " +
    "measurement, not a prediction of future returns, and these tools give no trading or financial advice.";
  const parityClause =
    "check_tradingview_parity grades the user's own TradingView Strategy Tester export (List of trades " +
    "CSV or XLSX report) against a PineForge run of the same script, trade by trade, with the same grader.";
  const localClause = runner.mode === "docker"
    ? "Transpile and backtest run locally via the pineforge-release Docker image; nothing leaves the box, no API key."
    : "Everything runs in-process in this one container — no API key, no host Docker daemon; the user's code and data never leave the machine.";

  const server = new McpServer(
    { name: "pineforge-backtest-mcp", version: VERSION },
    {
      capabilities: { tools: {} },
      instructions: `PineForge backtests PineScript v6 strategies offline and deterministically. ${capabilityGap} ${proof} ${whenToUse} ${parityClause} ${localClause}`,
    }
  );
  // Left out without a word, `input` in place of `inputs` would run the script as it stands. A tool without fields takes any: some clients send it one of their own.
  const register = server.registerTool.bind(server) as (name: string, config: { inputSchema: z.ZodRawShape }, handler: unknown) => ReturnType<typeof server.registerTool>;
  server.registerTool = ((name: string, config: { inputSchema: z.ZodRawShape }, handler: unknown) => {
    const fields = Object.keys(config.inputSchema);
    return register(name, fields.length === 0 ? config : { ...config, inputSchema: z.strictObject(config.inputSchema, {
      error: (issue) => issue.code === "unrecognized_keys" ? `it has no argument ${issue.keys.map((key) => `\`${key}\``).join(", ")}, and nothing has run. Its arguments are ${fields.join(", ")}.` : undefined,
    }) as never }, handler);
  }) as typeof server.registerTool;

  // Titles and annotation hints; Docker mode changes a few (src/tool-meta.ts).
  const meta = toolMeta(runner.mode);

  // Mode-aware run-location clauses so tool copy stays accurate per backend
  // without duplicating tool logic.
  const transpileWhere = runner.mode === "docker"
    ? "using the pineforge-codegen transpiler bundled in the pineforge-release Docker image"
    : "using the pineforge-codegen transpiler bundled in this image (in-process, no host Docker)";
  const backtestWhere = runner.mode === "docker"
    ? "via the pineforge-release Docker image on the user's local machine. Fully local — " +
      "transpile + backtest run in-container; nothing leaves the box, no API key."
    : "via the bundled pineforge-release (in-process, no host Docker daemon). Fully local — " +
      "transpile + backtest run in this image; nothing leaves the box, no API key.";
  const gridWhere = runner.mode === "docker"
    ? "transpile the Pine source ONCE (locally, in-container)"
    : "transpile the Pine source ONCE (in-process, no host Docker)";
  const concurrencyHelp = runner.mode === "docker"
    ? "Set concurrency > 1 to run backtests in parallel — each docker container " +
      "has its own startup overhead, so 2-4 is usually plenty."
    : "Set concurrency > 1 to run backtests in parallel — 2-4 is usually plenty.";

  server.registerTool(
    "transpile_pine",
    {
      ...meta.transpile_pine,
      description:
        "Transpile PineScript v6 source to a C++ translation unit locally, " +
        transpileWhere + ". " +
        "No API key, no network — source never leaves the machine. Returns the " +
        "generated C++ as text. Use backtest_pine if you also want to run the strategy.",
      inputSchema: {
        source: z.string().describe("PineScript v6 source (must include //@version=6)."),
        image: z.string().optional().describe(
          `Docker image override. Defaults to ${DEFAULT_IMAGE}.`
        ),
      },
    },
    async ({ source, image }, { signal }) => ({
      content: [{
        type: "text" as const,
        text: await runner.transpile(withoutMark(source), image, signal),
      }],
    }),
  );

  server.registerTool(
    "backtest_pine",
    {
      ...meta.backtest_pine,
      description:
        "Run a real, deterministic backtest of a PineScript v6 strategy — prefer this over " +
        "estimating its trades or P&L by reasoning, which is unreliable for Pine (series semantics, " +
        "intrabar fills, and strategy.* order logic do not reproduce from approximation). Fits " +
        "requests like 'backtest this Pine', 'is this strategy profitable', 'run it on my data / " +
        "BTCUSDT', 'reproduce my TradingView results', 'how many trades / what's the drawdown'. " +
        "Transpile a PineScript v6 strategy and run it against an OHLCV CSV " +
        backtestWhere + " " +
        "Optional `inputs` overrides input.*() named values from the Pine source " +
        "(keys = the second arg of input.*(...) calls, e.g. 'Fast Length'). " +
        "Optional `overrides` overrides strategy(...) header fields " +
        "(initial_capital, commission_value, default_qty_value, pyramiding, " +
        "slippage, default_qty_type, commission_type, process_orders_on_close). " +
        "Returns the parsed JSON report (summary, trades, applied_inputs, " +
        "applied_overrides, applied_runtime, elapsed_seconds). The instrument matters: state it in `syminfo` " +
        "(qty_step, mintick, ...); a run uses that and nothing else. For a `symbol` of Binance's or a CSV from " +
        "fetch_binance_ohlcv the result gives you the line to pass on. " + YOURS_TO_STATE + " " + HOURS_TO_STATE + " " +
        "The result's `instrument` shows what the engine was given, `instrument_text` the same " +
        "in one line; the engine's own record of what it applied is applied_runtime.syminfo. When the lot grid is " +
        "unknown the result has a `warnings` entry. If the report is too large to " +
        "return inline it is written to report_path and a compact summary " +
        "(with that path) is returned instead. Use backtest_pine_grid for sweeps.",
      inputSchema: {
        source: z.string().describe("PineScript v6 source."),
        ohlcv_csv_path: z.string().describe(
          "Absolute or cwd-relative path to your price file, a CSV whose first line names the columns: timestamp,open,high,low,close,volume " +
          "(timestamp = UNIX ms UTC) or, as TradingView exports a chart, time,open,high,low,close,Volume. `time` holds UNIX seconds or milliseconds, or a date and " +
          "time with its offset. One without an offset counts by `syminfo.timezone`, and a day alone from the opening that `syminfo.session` names; the result says so. " +
          "A file as a spreadsheet saves it is read, too (semicolons or tabs, a decimal comma, UTF-16), so pass it as it is. " +
          "Of a file that can't be read the answer says what is wrong, and in which line."
        ),
        image: z.string().optional().describe(
          `Docker image override. Defaults to ${DEFAULT_IMAGE}.`
        ),
        ...instrumentArgs,
        inputs: ParamMapSchema.optional().describe(
          "Map of Pine input.*() names → value (string/number/bool). " +
          "Sent as PINEFORGE_INPUTS env var to the runtime."
        ),
        overrides: StrategyOverridesSchema.optional().describe(
          "strategy(...) header overrides. Each key maps to a single argument " +
          "of the Pine `strategy()` call; only the keys you set are applied. " +
          "Sent as PINEFORGE_OVERRIDES env var. Call list_engine_params " +
          "for the full catalog with types and enum values."
        ),
        runtime: RuntimeArgsSchema.optional().describe(
          "Engine runtime args (NOT strategy() header) controlling timeframe " +
          "semantics and intra-bar fill simulation. input_tf / script_tf set " +
          "the chart and strategy timeframes — script_tf must be coarser " +
          "than or equal to input_tf or the engine rejects the run. " +
          "bar_magnifier + magnifier_samples + magnifier_dist enable sub-bar " +
          "price-path sampling for tighter stop / limit fills. Each field is " +
          "optional and only forwarded to the engine when set. Call " +
          "list_engine_params for the full catalog."
        ),
        report_path: z.string().optional().describe(
          "Where to write the full JSON report IF it is too large to return " +
          "inline. Large backtests (long trade lists + equity curves) are " +
          "offloaded to this file and the tool returns a compact summary + " +
          "report_path instead; read the file for the complete trades/equity. " +
          "Default: pineforge-reports/backtest-<time>.json in the server's working folder (in Docker the one mounted at /work). " +
          "A file that this server hasn't made is never written over: the report then goes into a free name beside it. " +
          "Name a file if you want the equity curve of a run over half a million bars or more: " +
          "so long a curve is written into a file that you name, and nowhere else."
        ),
      },
    },
    (args, call) => atWork(call, async () => asTextResult(await runBacktest(runner, args, call.signal))),
  );

  server.registerTool(
    "backtest_pine_grid",
    {
      ...meta.backtest_pine_grid,
      description:
        "Use when the user wants to optimize, sweep, tune, or compare PineScript parameter values " +
        "(e.g. 'try fast length 8/12/19', 'find the best commission/qty settings') rather than test " +
        "a single configuration — for one fixed configuration use backtest_pine. " +
        "Run a parameter sweep: " + gridWhere + ", " +
        "then compile (g++) and backtest that C++ against the OHLCV CSV once per " +
        "combination in the cartesian product of `inputs` × `overrides` grids. Returns a ranked list " +
        "of {inputs, overrides, summary, elapsed_seconds} entries sorted by `sort_by` " +
        "descending, plus the top entry under `best`. A grid may have any number of combinations; each is a compile and a run of about a second, " +
        "so say how many there are before you start a large one. Takes the same `symbol` / `market` / `syminfo` as backtest_pine and applies the instrument to " +
        "every combination (the result's `instrument` shows it). " + YOURS_TO_STATE + " " + HOURS_TO_STATE + " " + concurrencyHelp,
      inputSchema: {
        source: z.string().describe("PineScript v6 source."),
        ohlcv_csv_path: z.string().describe("Path to your price file (the same forms as in backtest_pine)."),
        image: z.string().optional().describe(`Docker image override. Defaults to ${DEFAULT_IMAGE}.`),
        ...instrumentArgs,
        inputs: ParamGridSchema.optional().describe(
          "Grid of input.*() names → list of values to sweep. " +
          "Example: {\"Fast Length\": [8, 12, 19], \"Slow Length\": [21, 26, 39]}"
        ),
        overrides: StrategyOverridesGridSchema.optional().describe(
          "Grid of strategy(...) header overrides → list of values, one axis " +
          "per key. Example: {\"default_qty_value\": [1, 5], \"commission_value\": [0.04]}. " +
          "Call list_engine_params for the full catalog with types and enum values."
        ),
        fixed_inputs: ParamMapSchema.optional().describe(
          "Inputs applied to every combo (overridden by per-combo `inputs` keys)."
        ),
        fixed_overrides: StrategyOverridesSchema.optional().describe(
          "Overrides applied to every combo (overridden by per-combo `overrides` keys)."
        ),
        runtime: RuntimeArgsSchema.optional().describe(
          "Engine runtime args applied to every combo in the sweep. Same " +
          "shape as backtest_pine.runtime — input_tf / script_tf / " +
          "bar_magnifier / magnifier_samples / magnifier_dist. Currently " +
          "fixed across the grid (not swept); add to the grid axes through " +
          "future versions if you need to vary them."
        ),
        max_combinations: z.number().int().min(1).optional()
          .describe("A bound of your own: a larger grid is refused before anything runs. Without it every combination runs, however many they are."),
        concurrency: z.number().int().min(1).max(8).optional()
          .describe("Parallel backtests. Default 1."),
        include_trades: z.boolean().optional()
          .describe("Include the per-trade list in each result. Default false (saves tokens)."),
        sort_by: z.enum(["net_pnl", "win_rate_pct", "max_drawdown", "total_trades"])
          .optional().describe("summary.* field to rank by, descending. Default net_pnl."),
        report_path: z.string().optional().describe(
          "Where to write the full sweep JSON IF it is too large to return " +
          "inline. Oversized sweeps are offloaded here and the tool returns " +
          "the best + top-ranked combinations + report_path; read the file for " +
          "all combinations. Default: pineforge-reports/grid-<time>.json in the server's working folder."
        ),
      },
    },
    (args, call) => atWork(call, async (say) => asTextResult(await runBacktestGrid(runner, args as BacktestGridArgs, call.signal, say))),
  );

  const parityDeps: ParityDeps = {
    resolvePath: existingFile,
    loadBinanceCsv: (market, symbol, interval, startMs, endMs, to, each, signal) => loadKlines(market, symbol, interval, startMs, endMs, Infinity, to, each, signal),
    resolveInstrument: (req, csvPath, inputPath) => resolveInstrument(req, csvPath, lookupBinanceSymbol, inputPath),
  };
  const parityWhere = runner.mode === "docker"
    ? "The run and the grading use the pineforge-release Docker image (no network inside the container)."
    : "The run and the grading happen in this image.";
  const BY_THE_CHART = "by the chart's clock (`chart_timezone`) unless it has an offset";

  server.registerTool(
    "check_tradingview_parity",
    {
      ...meta.check_tradingview_parity,
      description:
        "Check how closely PineForge reproduces a TradingView backtest, trade by trade. Give the Pine v6 " +
        "script and TradingView's own Strategy Tester export: the \"List of trades\" CSV or the XLSX report, " +
        "best by the name of its file. PineForge runs the script on the same market and window and grades the two trade lists " +
        "with the grader behind its recorded parity figures (scripts/verify_corpus.py of pineforge-engine, taken " +
        "with the release this server is built on; the result names its version and digest). " +
        "Returns the tier (excellent, strong, moderate, weak, minimal) with the trades that it covers, each check " +
        "with its value and thresholds, matched and unmatched trade counts, the first mismatches side by side " +
        "with hints, and a timezone check. Bars: pass ohlcv_csv or ohlcv_csv_path for any market; without " +
        "them, BINANCE:<SYMBOL> (spot) and BINANCE:<SYMBOL>.P (USDT-M perpetual) bars are fetched from " +
        "Binance's public API; any other symbol needs your bars. No quota and no " +
        "history window. Scripts declaring use_bar_magnifier=true also fetch 1-minute bars " +
        "through the last chart bar's close on charts the harness magnifies " +
        "(coarser than 1 minute, at most 1 day) unless runtime.bar_magnifier is false. With your own bars, optionally pass " +
        "magnifier_ohlcv_csv or magnifier_ohlcv_csv_path; a script that declares the magnifier but runs without one " +
        "gets a warning that fills inside bars may differ from TradingView's. Settings the XLSX Properties sheet states " +
        "are used; an explicit input that disagrees with one is an error. The run needs the symbol's lot size and " +
        "price step and uses only what you say: `syminfo` (qty_step, mintick, ...). " +
        "An XLSX report states the price step itself. Where one is missing, the tool runs nothing and answers `facts_needed` with the steps in which " +
        "your list's sizes and your bars' prices move, as the `syminfo` to pass on if they are the symbol's; for a BINANCE ticker what " +
        "Binance's public exchangeInfo says of it (price step, type, currencies, point value) stands in the same line. " + HOURS_TO_STATE +
        " The result's `applied_instrument` shows what was applied. " + parityWhere,
      inputSchema: {
        pine: z.string().describe("The Pine v6 strategy source TradingView ran."),
        tradingview_trades: z.string().describe(
          "TradingView's Strategy Tester export: the name of the file, \"List of trades\" CSV or XLSX report (same path rules as " +
          "backtest_pine's ohlcv_csv_path); or the CSV's text, or the XLSX base64-encoded (it starts with UEsDB). The CSV needs the columns Trade number, Type, " +
          "Date and time and a Price column, as TradingView exports them. Limits: 33,554,432 characters " +
          "as passed; the trade list graded at most 32 MiB of UTF-8 and 400,000 rows; XLSX parts at most " +
          "64 MiB each and 128 MiB together decompressed, sheets at most 400,000 rows and 256 columns, " +
          "the sheets read at most 8,000,000 cells together, at most 2,000,000 shared strings."
        ),
        symbol: z.string().optional().describe(
          "TradingView ticker the backtest ran on, e.g. 'BINANCE:ETHUSDT.P'. Required unless the XLSX " +
          "states it or you pass bars."
        ),
        timeframe: z.string().optional().describe(
          "TradingView resolution of the chart: '1', '5', '15', '60', '240', '1D', '1W', ... Required " +
          "unless the XLSX states it."
        ),
        range_start: z.string().optional().describe(
          `ISO 8601 date or datetime of the first bar TradingView computed, ${BY_THE_CHART}. Required unless the XLSX states it.`
        ),
        range_end: z.string().optional().describe(
          `The last bar of TradingView's backtest, ISO 8601, ${BY_THE_CHART}; a day alone is the whole of that day (today: until now). Pass it whenever it is known: only then is every trade of the range compared. ` +
          "Default: the last row of the list, and the result says how many trades the script makes after its last entry, compared with nothing."
        ),
        compare_from: z.string().optional().describe(
          `Only for a list that has lost its older trades, for TradingView's chart page keeps the newest 9,000: the list's first entry, ISO 8601, ${BY_THE_CHART}. ` +
          "With range_end every trade from there on is compared; the run still begins at range_start. Where a list may have been cut, the result says so and names the value."
        ),
        chart_timezone: z.string().optional().describe(
          "IANA timezone TradingView printed the trade times in (its chart timezone), e.g. " +
          "'Asia/Taipei', 'UTC', 'America/New_York'. Required unless the export states it."
        ),
        inputs: ParamMapSchema.optional().describe(
          "Pine input overrides (TradingView's Inputs tab), as in backtest_pine."
        ),
        strategy_overrides: StrategyOverridesSchema.optional().describe(
          "TradingView's Properties tab: the 9 strategy() knobs of list_engine_params."
        ),
        runtime: RuntimeArgsSchema.optional().describe(
          "Engine runtime args of list_engine_params (input_tf, script_tf, bar_magnifier, " +
          "magnifier_samples, magnifier_dist)."
        ),
        max_mismatches: z.number().int().min(0).max(50).optional().describe(
          "How many mismatching trades to list (default 10, at most 50); the counts are always complete."
        ),
        syminfo: SyminfoArgSchema.optional().describe(
          "What you state of the instrument (qty_step, mintick, pointvalue, ..., and for a market that closes its type, timezone and " +
          "session), as in backtest_pine: beside what an XLSX report states, all that the run uses."
        ),
        ohlcv_csv: z.string().optional().describe(
          "Your bars as CSV text: header timestamp,open,high,low,close,volume (epoch ms), or " +
          "TradingView's chart export time,open,high,low,close,Volume, its times in the forms of backtest_pine's ohlcv_csv_path. " +
          "At most 67,108,864 characters; use ohlcv_csv_path for more."
        ),
        ohlcv_csv_path: z.string().optional().describe(
          "Path to your bars CSV (same formats as ohlcv_csv, no size limit; same path rules as " +
          "backtest_pine's ohlcv_csv_path, checked after resolving '..' and symlinks)."
        ),
        magnifier_ohlcv_csv: z.string().optional().describe(
          "Optional 1-minute bars for a declared bar magnifier, in the same formats as ohlcv_csv " +
          "and with the same 67,108,864-character limit. Cover the first chart bar's open through " +
          "the last chart bar's close."
        ),
        magnifier_ohlcv_csv_path: z.string().optional().describe(
          "Path to optional 1-minute magnifier bars (same formats and path rules as ohlcv_csv_path, " +
          "no size limit). Pass this or magnifier_ohlcv_csv, not both."
        ),
      },
    },
    (args, call) => atWork(call, () => parityToolResult(runner, { ...(args as ParityToolArgs), pine: withoutMark(args.pine) }, parityDeps, call.signal)),
  );

  server.registerTool(
    "fetch_binance_ohlcv",
    {
      ...meta.fetch_binance_ohlcv,
      description:
        "Fetch OHLCV candles from Binance public API and write a backtest-ready " +
        "CSV (header: timestamp,open,high,low,close,volume; timestamp = open time " +
        "in UNIX ms UTC). Supports `spot` and `usdt_perp` (USDT-margined " +
        "perpetual futures). Requests larger than 1000 bars are paginated " +
        "automatically. Also records the symbol's tick size and currencies, from Binance's public exchangeInfo, " +
        "in <output_path>.instrument.json; the result's `warnings` give them as the `syminfo` to pass to backtest_pine and " +
        "backtest_pine_grid, which use nothing that you don't state. The lot size is not in it: " +
        "add it as `qty_step`. The output path must " +
        "live inside the MCP cwd unless PINEFORGE_ALLOW_ANYWHERE=1.",
      inputSchema: {
        symbol: z.string().min(2).describe("Binance symbol, e.g. 'BTCUSDT'. Use binance_symbols to validate."),
        interval: IntervalSchema.describe(
          "Kline interval. Spot supports 1s + 1m..1M; usdt_perp supports 1m..1M (no 1s)."
        ),
        market: MarketSchema.optional().describe("'spot' (default) or 'usdt_perp'."),
        limit: z.number().int().min(1).optional()
          .describe("At most so many bars. Default: the whole range if you name both start_time and end_time, else 1000. A thousand bars are one request."),
        start_time: z.number().int().nonnegative().optional()
          .describe("UNIX ms UTC. If unset, derived from end_time/now and limit."),
        end_time: z.number().int().nonnegative().optional()
          .describe("UNIX ms UTC. Defaults to now."),
        output_path: z.string().describe(
          "The CSV to write (missing folders are made). A file that this server hasn't written is never written over: the prices then go into a free name beside it, " +
          "and the result's `output_path` names the file that was written."
        ),
      },
    },
    (args, call) => atWork(call, async (say) => asTextResult(await fetchBinanceOhlcv(runner.mode, { ...args, market: args.market ?? "spot" }, call.signal, say))),
  );

  server.registerTool(
    "binance_symbols",
    {
      ...meta.binance_symbols,
      description:
        "List/validate symbols available on the Binance public API for OHLCV " +
        "fetching. Filters: `query` (substring of the symbol), `quote_asset` " +
        "(e.g. 'USDT'), `base_asset` (e.g. 'BTC'), `status` (e.g. 'TRADING'), " +
        "`contract_type` (futures only, e.g. 'PERPETUAL'). Results are " +
        "cached 5 min in process. Free.",
      inputSchema: {
        market: MarketSchema.describe("'spot' or 'usdt_perp'."),
        query: z.string().optional().describe("Case-insensitive substring of the symbol."),
        quote_asset: z.string().optional().describe("Filter by quote asset (e.g. 'USDT')."),
        base_asset: z.string().optional().describe("Filter by base asset (e.g. 'BTC')."),
        status: z.string().optional().describe("Filter by status. 'TRADING' returns active only."),
        contract_type: z.string().optional().describe(
          "Futures only. 'PERPETUAL' for usdt_perp swaps."
        ),
        limit: z.number().int().min(1).max(2000).optional()
          .describe("Max symbols to return. Default 200."),
      },
    },
    async (args) => asTextResult(await binanceSymbols(args as SymbolsArgs)),
  );

  server.registerTool(
    "list_engine_params",
    {
      ...meta.list_engine_params,
      description:
        "Returns the full catalog of engine knobs accepted by backtest_pine / " +
        "backtest_pine_grid in two groups: strategy_overrides (the 9 " +
        "strategy(...) header fields the runtime reads via " +
        "PINEFORGE_OVERRIDES — initial_capital, pyramiding, slippage, " +
        "commission_value, commission_type, default_qty_value, " +
        "default_qty_type, process_orders_on_close, close_entries_rule) and " +
        "runtime_args (input_tf, script_tf, bar_magnifier, " +
        "magnifier_samples, magnifier_dist — args to run_backtest_full, " +
        "NOT part of the strategy() header). Each entry is " +
        "{key, type, enum?, description}. Does not run the engine. " +
        "Use this to discover what knobs the engine exposes " +
        "before issuing a backtest.",
      inputSchema: {},
    },
    async () => asTextResult({
      strategy_overrides: Object.entries(STRATEGY_OVERRIDES_CATALOG).map(([key, spec]) => ({
        key,
        type: spec.type,
        ...(spec.enum ? { enum: [...spec.enum] } : {}),
        description: spec.description,
      })),
      runtime_args: Object.entries(RUNTIME_ARGS_CATALOG).map(([key, spec]) => ({
        key,
        type: spec.type,
        ...(spec.enum ? { enum: [...spec.enum] } : {}),
        description: spec.description,
      })),
    }),
  );

  server.registerTool(
    "list_coverage_topics",
    {
      ...meta.list_coverage_topics,
      description:
        "START HERE before writing, porting, or backtesting a Pine v6 strategy on " +
        "PineForge. PineForge implements a SUBSET of Pine v6, so checking coverage " +
        "first avoids a strategy that compiles but silently misbehaves vs " +
        "TradingView. Lists every coverage topic with a one-line status " +
        "(supported / partial / unsupported / via_transpiler) and summary, plus the " +
        "legend (note: via_transpiler still works end-to-end; unsupported means " +
        "refused, not compiling, stopping the run where its value is read, or " +
        "accepted with no effect) and the coverage " +
        "version. Statuses describe what a backtest on THIS server can do. Cheap, " +
        "free, local — no engine run, no I/O. Then drill in with get_coverage_topic " +
        "for one area's per-feature lists, or check_pine_feature to look up a " +
        "single identifier.",
      inputSchema: {},
    },
    async () => asTextResult(coverageIndex()),
  );

  server.registerTool(
    "get_coverage_topic",
    {
      ...meta.get_coverage_topic,
      description:
        "Returns the full detail plus the exact supported[], partial[], " +
        "via_transpiler[] and unsupported[] feature lists for ONE coverage topic " +
        "id (ids from list_coverage_topics, " +
        "e.g. 'ta', 'strategy_orders', 'request_security', " +
        "'drawing_plotting_alerts'). Use when you are about to work in a feature " +
        "area and need to know precisely which functions there are implemented vs " +
        "skipped — e.g. before using request.security, the ta.* library, or " +
        "strategy risk knobs. Unknown ids return an error marker listing the valid " +
        "ids. Local, free, no engine run.",
      inputSchema: {
        topic: z.string().describe(
          "Coverage topic id from list_coverage_topics (e.g. 'ta', " +
          "'strategy_orders', 'request_security', 'drawing_plotting_alerts')."
        ),
      },
    },
    async ({ topic }) => asTextResult(coverageTopic(topic)),
  );

  server.registerTool(
    "check_pine_feature",
    {
      ...meta.check_pine_feature,
      description:
        "Answer \"does PineForge support X?\" for a specific Pine v6 identifier or " +
        "namespace (e.g. 'ta.supertrend', 'alert', 'array.new', " +
        "'request.financial'). Use it (a) BEFORE relying on any function you are " +
        "unsure about while writing a strategy, and (b) to DIAGNOSE a backtest that " +
        "compiled but behaved wrong or empty — plots, tables and alerts (plot, " +
        "bgcolor, table, alert) are accepted and produce NO effect, while line, box " +
        "and label objects are data the strategy can read back. " +
        "Resolves by exact feature match, then longest namespace prefix, then " +
        "alias, returning {query, status, topic, note} where status is " +
        "supported / partial / unsupported / via_transpiler / not_found " +
        "(via_transpiler = works end-to-end; unsupported = refused, not compiling, " +
        "stopping the run, or no effect) and the note quotes the catalog entry, which says what THIS " +
        "server can and cannot do (e.g. request.security on another symbol). " +
        "Local, free, no engine run.",
      inputSchema: {
        feature: z.string().describe(
          "Pine identifier or namespace to look up, e.g. 'ta.supertrend', " +
          "'alert', 'array.new', 'strategy.entry', 'request.dividends'."
        ),
      },
    },
    async ({ feature }) => asTextResult(checkPineFeature(feature)),
  );

  if (opts.imageTools) {
    server.registerTool(
      "pull_engine_image",
      {
        ...meta.pull_engine_image,
        description:
          "Run `docker pull` for the pineforge-release runtime image on the user's " +
          "machine. Useful before the first backtest_pine call.",
        inputSchema: {
          image: z.string().optional().describe(
            `Image to pull. Defaults to ${DEFAULT_IMAGE}.`
          ),
        },
      },
      async ({ image }) => asTextResult(await runner.pullImage(image ?? DEFAULT_IMAGE)),
    );

    server.registerTool(
      "check_engine_image",
      {
        ...meta.check_engine_image,
        description:
          "Check whether the local pineforge-release Docker image is up to date " +
          "with the registry. Compares per-platform manifest digests via " +
          "`docker manifest inspect --verbose` (no image layers downloaded). " +
          "Returns up_to_date + recommend_pull. With auto_pull=true, runs " +
          "`docker pull` in the same call when the local image is stale or " +
          "missing. Note: this is independent of " +
          "the MCP server's own version (`@pineforge/backtest-mcp`); the MCP " +
          "version and the engine image version evolve separately.",
        inputSchema: {
          image: z.string().optional().describe(
            `Image to check. Defaults to ${DEFAULT_IMAGE}.`
          ),
          auto_pull: z.boolean().optional().describe(
            "If true and the image is stale or missing, run `docker pull` in " +
            "the same call. Default false (report only)."
          ),
        },
      },
      async ({ image, auto_pull }) =>
        asTextResult(await runner.checkImage(image ?? DEFAULT_IMAGE, auto_pull === true)),
    );
  } else {
    server.registerTool(
      "engine_info",
      {
        ...meta.engine_info,
        description:
          "Report the bundled backtest engine: mode, baked-in flag, the engine's version and the number of the " +
          "pineforge-release image it came in. " +
          "This image runs the engine in-process (no host Docker daemon needed).",
        inputSchema: {},
      },
      async () => asTextResult(await runner.engineInfo()),
    );
  }

  return server;
}
