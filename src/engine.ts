/**
 * @pineforge/backtest-mcp — docker engine primitives.
 *
 * Low-level Docker plumbing for the engine image: Pine → C++ transpile,
 * backtest invocation, image freshness/pull. Extracted from index.ts so a
 * second backend can live alongside it. No behavior change.
 */

import { spawn as begin, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, mkdir, writeFile, rm, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeBindInput } from "./bind-input.js";
import { readNotes, type ConverterNote } from "./converter-notes.js";
import { HUB_IMAGE } from "./release.generated.js";
import { readReport, type ReportFile } from "./report-stream.js";

// ─── Config ───────────────────────────────────────────────────────────────

export const DEFAULT_IMAGE = process.env.PINEFORGE_IMAGE ?? HUB_IMAGE;
/** A time limit that the user has set; without one a run takes as long as it takes. */
const ownLimit = (name: string): number | undefined => Number(process.env[name]) || undefined;
/** Of one engine run, and of `docker pull`. */
export const DOCKER_TIMEOUT_MS = ownLimit("PINEFORGE_DOCKER_TIMEOUT_MS");
/** Of a question to docker that runs nothing. */
const ASK_TIMEOUT_MS = 120_000;
// Of one parity check (transpile + compile + run + grade) inside the grading core.
// The core's own deadline is PARITY_TIMEOUT_MS; the runner stops the driver only
// PARITY_GRACE_MS later (SIGTERM, then SIGKILL after PARITY_KILL_GRACE_MS), so
// the core reports its own timeout first and, when stopped, kills its children.
export const PARITY_TIMEOUT_MS = ownLimit("PINEFORGE_PARITY_TIMEOUT_MS");
const PARITY_GRACE_MS = 30_000;
const PARITY_KILL_GRACE_MS = 5_000;
const PARITY_STDOUT_CAP = 64 * 1024 * 1024;

// ─── What is under way ────────────────────────────────────────────────────

const underWay = new Set<() => Promise<void>>();
let isEnding = false;

/** Starts a program as long as the server isn't ending: a sweep would go on with its next run while those under way are being ended. */
const spawn = ((...call: Parameters<typeof begin>) => {
  if (isEnding) throw new Error("The server is ending.");
  return begin(...call);
}) as typeof begin;

/** Ends all that still runs, and nothing new begins: the server is told to go, and nobody will hear the answers. */
export async function endAll(): Promise<void> {
  isEnding = true;
  while (underWay.size > 0) {
    await Promise.all([...underWay].map((end) => end()));
    await new Promise((done) => { setTimeout(done, 20); }); // what has ended goes off the list by itself
  }
}

/** A container's name, by which it can be ended: killing the docker client alone leaves it at work. */
const containerName = (kind: string) => `pineforge-${kind}-${randomBytes(6).toString("hex")}`;
const endContainer = (name: string, client: ReturnType<typeof spawn>) => async () => {
  // The client can have been called and its container not be there yet.
  for (let tries = 0; tries < 40 && client.exitCode === null && client.signalCode === null; tries++) {
    const code = await new Promise((done) => { begin("docker", ["kill", name], { stdio: "ignore" }).on("error", done).on("close", done); });
    if (code === 0) return;
    await new Promise((done) => { setTimeout(done, 250); });
  }
  client.kill("SIGKILL");
};

/** Ends a process that leads a group of its own, with all that it has started. */
const endGroup = (child: ReturnType<typeof spawn>) => async () => {
  try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone already, or it never began */ }
};

// ─── Local transpile (Pine → C++ via the engine container) ──────────────────

// Runs the engine image in transpile-only mode: writes the Pine source to a
// temp file, mounts it read-only, and returns the generated C++ on stdout.
// No network (`--network=none`), no API key — codegen is bundled in the image.
export async function dockerTranspile(source: string, image: string, signal?: AbortSignal): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), "pineforge-tr-"));
  const pinePath = join(tmp, "strategy.pine");
  try {
    await writeBindInput(pinePath, source);
    const name = containerName("transpile"), dockerArgs = [
      "run", "--rm", "--name", name, "--network=none",
      "-e", "PINEFORGE_TRANSPILE_ONLY=1",
      "-v", `${pinePath}:/in/strategy.pine:ro`,
      image,
    ];
    signal?.throwIfAborted();
    const child = spawn("docker", dockerArgs, { stdio: ["ignore", "pipe", "pipe"] });
    const { stdout, stderr, code } = await collectChild(child, { end: endContainer(name, child), signal, limitMs: DOCKER_TIMEOUT_MS });
    if (code !== 0) {
      throw new Error(
        `transpile failed (docker exit ${code}):\n${stderr.slice(-2048)}`
      );
    }
    return stdout;
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ─── Shared param types ───────────────────────────────────────────────────

export type ParamMap = Record<string, string | number | boolean>;
export type ParamGrid = Record<string, Array<string | number | boolean>>;

export interface RuntimeArgsLike {
  input_tf?: string;
  script_tf?: string;
  bar_magnifier?: boolean;
  magnifier_samples?: number;
  magnifier_dist?: string;
}

export async function pullImage(image: string): Promise<{ image: string; pulled: boolean; output: string }> {
  const child = spawn("docker", ["pull", image], { stdio: ["ignore", "pipe", "pipe"] });
  const { stdout, stderr, code } = await collectChild(child, { limitMs: DOCKER_TIMEOUT_MS });
  if (code !== 0) throw new Error(`docker pull failed (${code}): ${stderr.slice(-1024)}`);
  return { image, pulled: true, output: (stdout + stderr).trim().slice(-2048) };
}

export interface ImageFreshness {
  image: string;
  local_present: boolean;
  local_digest: string | null;
  remote_digest: string | null;
  remote_digests_all: string[];
  up_to_date: boolean;
  recommend_pull: boolean;
  notes: string[];
  pulled?: boolean;
  pull_output?: string;
  error?: string;
}

// Compare local image manifest digest vs registry per-platform digest without
// downloading layers. `docker manifest inspect --verbose` returns either a
// single object (single-arch tag) or an array (multi-arch / manifest list);
// each entry exposes `.Descriptor.digest`, which is exactly the digest format
// stored in the local image's RepoDigests. Up-to-date iff local digest is in
// the remote per-platform set.
export async function checkEngineImage(image: string, autoPull: boolean): Promise<ImageFreshness> {
  const notes: string[] = [];
  let local_present = false;
  let local_digest: string | null = null;
  let remote_digest: string | null = null;
  let remote_digests_all: string[] = [];
  let error: string | undefined;

  {
    const child = spawn(
      "docker",
      ["image", "inspect", "--format", "{{json .RepoDigests}}", image],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const { stdout, stderr, code } = await collectChild(child, { limitMs: ASK_TIMEOUT_MS });
    if (code === 0) {
      try {
        const arr = JSON.parse(stdout.trim()) as string[];
        const digests = arr
          .map((r) => r.split("@")[1])
          .filter((s): s is string => !!s && s.startsWith("sha256:"));
        if (digests.length > 0) {
          local_present = true;
          local_digest = digests[0] ?? null;
        } else {
          local_present = true;
          notes.push("local image present but has no RepoDigest (likely built locally, not pulled)");
        }
      } catch (e) {
        notes.push(`failed to parse local RepoDigests: ${(e as Error).message}`);
      }
    } else {
      const msg = (stderr || stdout).toLowerCase();
      if (msg.includes("no such image") || msg.includes("no such object")) {
        notes.push("local image absent");
      } else {
        notes.push(`docker image inspect failed (${code}): ${(stderr || stdout).trim().slice(-512)}`);
      }
    }
  }

  {
    const child = spawn(
      "docker",
      ["manifest", "inspect", "--verbose", image],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const { stdout, stderr, code } = await collectChild(child, { limitMs: ASK_TIMEOUT_MS });
    if (code === 0) {
      try {
        const parsed = JSON.parse(stdout.trim());
        const items = Array.isArray(parsed) ? parsed : [parsed];
        remote_digests_all = items
          .map((it: any) => it?.Descriptor?.digest as string | undefined)
          .filter((s): s is string => !!s && s.startsWith("sha256:"));
        if (remote_digests_all.length === 0) {
          error = "remote manifest contained no Descriptor.digest entries";
        }
      } catch (e) {
        error = `failed to parse manifest inspect output: ${(e as Error).message}`;
      }
    } else {
      error = `docker manifest inspect failed (${code}): ${(stderr || stdout).trim().slice(-512)}`;
    }
  }

  let up_to_date = false;
  if (local_digest && remote_digests_all.length > 0) {
    up_to_date = remote_digests_all.includes(local_digest);
    remote_digest = up_to_date ? local_digest : (remote_digests_all[0] ?? null);
  } else if (remote_digests_all.length > 0) {
    remote_digest = remote_digests_all[0] ?? null;
  }

  // recommend_pull defaults to "not up-to-date". When remote query failed,
  // only recommend pulling if the local image is missing — otherwise we
  // can't actually tell whether a pull is needed.
  let recommend_pull = !up_to_date;
  if (error && local_present) recommend_pull = false;

  const result: ImageFreshness = {
    image,
    local_present,
    local_digest,
    remote_digest,
    remote_digests_all,
    up_to_date,
    recommend_pull,
    notes,
    ...(error ? { error } : {}),
  };

  if (autoPull && recommend_pull) {
    try {
      const pulled = await pullImage(image);
      result.pulled = true;
      result.pull_output = pulled.output;
    } catch (e) {
      result.pulled = false;
      result.notes.push(`auto_pull failed: ${(e as Error).message}`);
    }
  }

  return result;
}

// ─── Param stringify helper ───────────────────────────────────────────────

export function stringifyParams(p?: ParamMap): Record<string, string> {
  if (!p) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) out[k] = String(v);
  return out;
}

// ─── Docker backtest invocation ───────────────────────────────────────────

interface DockerResult { stdout: string; stderr: string; code: number; }

export interface DockerBacktestArgs {
  image: string;
  cppPath: string;
  csvPath: string;
  csvName?: string;
  inputs?: ParamMap | Record<string, string>;
  overrides?: ParamMap | Record<string, string>;
  runtime?: RuntimeArgsLike;
  syminfoPath?: string;
  reportFile?: ReportFile;
  signal?: AbortSignal;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function strategyCppSha256(cppPath: string): string {
  return sha256(readFileSync(cppPath));
}

/**
 * What the engine says of a run it stopped or refused: one JSON line on stdout, {"engine":"pineforge","error":…,"code":…}.
 * `said` is undefined when there is none; a compile or transpile failure speaks on stderr.
 */
function engineError(stdout: string): { said?: string; code?: string } {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const { engine, error, code, args } = JSON.parse(line), input = args?.input === undefined ? "" : ` for the input "${args.input}"`;
      if (engine === "pineforge" && typeof error === "string") return { said: `The engine ended the run: ${error}${input}${code ? ` (${code})` : ""}`, code };
    } catch { /* not a line of the engine's */ }
  }
  return {};
}

/** A backtest that ended without a report. `code` is the engine's own word for the reason, where it gave one. */
export class BacktestFailed extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

/** The `docker run` arguments of one backtest. */
export function dockerBacktestArgs(args: DockerBacktestArgs): string[] {
  const dockerArgs: string[] = [
    "run", "--rm",
    "--network=none",
  ];
  const inputsObj = stringifyParams(args.inputs as ParamMap | undefined);
  const overridesObj = stringifyParams(args.overrides as ParamMap | undefined);
  if (Object.keys(inputsObj).length) {
    dockerArgs.push("-e", `PINEFORGE_INPUTS=${JSON.stringify(inputsObj)}`);
  }
  if (Object.keys(overridesObj).length) {
    dockerArgs.push("-e", `PINEFORGE_OVERRIDES=${JSON.stringify(overridesObj)}`);
  }
  const r = args.runtime ?? {};
  if (r.input_tf !== undefined && r.input_tf !== "") {
    dockerArgs.push("-e", `PINEFORGE_INPUT_TF=${r.input_tf}`);
  }
  if (r.script_tf !== undefined && r.script_tf !== "") {
    dockerArgs.push("-e", `PINEFORGE_SCRIPT_TF=${r.script_tf}`);
  }
  if (r.bar_magnifier !== undefined) {
    dockerArgs.push("-e", `PINEFORGE_BAR_MAGNIFIER=${r.bar_magnifier ? "true" : "false"}`);
  }
  if (r.magnifier_samples !== undefined) {
    dockerArgs.push("-e", `PINEFORGE_MAGNIFIER_SAMPLES=${r.magnifier_samples}`);
  }
  if (r.magnifier_dist !== undefined) {
    dockerArgs.push("-e", `PINEFORGE_MAGNIFIER_DIST=${r.magnifier_dist}`);
  }
  if (args.syminfoPath) {
    dockerArgs.push("-e", "PINEFORGE_SYMINFO=/in/syminfo.json", "-v", `${args.syminfoPath}:/in/syminfo.json:ro`);
  }
  dockerArgs.push(
    "-e", `PINEFORGE_STRATEGY_CPP_SHA256=${strategyCppSha256(args.cppPath)}`,
    "-v", `${args.cppPath}:/in/strategy.cpp:ro`,
    "-v", `${args.csvPath}:/in/ohlcv.csv:ro`,
    args.image,
  );
  return dockerArgs;
}

/** One backtest in a container. */
export async function dockerBacktest(args: DockerBacktestArgs): Promise<unknown> {
  const name = containerName("run"), [run, ...rest] = dockerBacktestArgs(args);
  args.signal?.throwIfAborted();
  const child = spawn("docker", [run!, "--name", name, ...rest], { stdio: ["ignore", "pipe", "pipe"] });
  return collectReport(child, endContainer(name, child), args, "/in/ohlcv.csv", (code, stdout, stderr) =>
    engineError(stdout).said ?? `docker exited ${code}\nstderr (last 2KB):\n${stderr.slice(-2048)}`);
}

/**
 * The report of one backtest's process, read as it comes (src/report-stream.ts). Of a run that fails no file is left. `place` is where
 * the engine found the price file; what it says of the file names it so, and the user knows it by another name.
 */
async function collectReport(
  child: ReturnType<typeof spawn>, end: () => Promise<void>, { csvPath, csvName, reportFile, signal }: Pick<BacktestCall, "csvPath" | "csvName" | "reportFile" | "signal">, place: string,
  failed: (code: number, stdout: string, stderr: string) => string,
): Promise<unknown> {
  const reading = readReport(child.stdout!, reportFile);
  reading.catch(() => end()); // nobody reads the rest
  try {
    const [text, { stderr, code }] = await Promise.all([reading, collectChild(child, { end, signal, limitMs: DOCKER_TIMEOUT_MS }, false)]);
    if (code !== 0) throw new BacktestFailed(failed(code, text, stderr).replaceAll(place, () => csvName ?? csvPath), engineError(text).code);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`backtest produced non-JSON output (first 500B):\n${text.slice(0, 500)}`);
    }
  } catch (error) {
    if (reportFile) {
      await Promise.race([reading.catch(() => undefined), new Promise((done) => { setTimeout(done, 10_000).unref(); })]); // it can still be writing
      await rm(reportFile.path, { force: true }).catch(() => undefined);
    }
    throw error;
  }
}

interface Bounds {
  /** Ends the process and all that belongs to it; else the process alone is killed. */
  end?: () => Promise<void>;
  /** The caller's: it fires when they give the call up. */
  signal?: AbortSignal;
  /** Somebody's own time limit. */
  limitMs?: number;
}

/** What a process says, when it has ended. With `withStdout` false somebody else reads the output. */
export function collectChild(child: ReturnType<typeof spawn>, { end = async () => { child.kill("SIGKILL"); }, signal, limitMs }: Bounds, withStdout = true): Promise<DockerResult> {
  return new Promise<DockerResult>((resolveP, rejectP) => {
    let stdout = "", stderr = "";
    if (withStdout) child.stdout?.on("data", (d) => { stdout += d.toString(); });
    child.stderr?.on("data", (d) => { stderr += d.toString(); });

    const stop = (why: string) => { void end(); rejectP(new Error(why)); };
    const giveUp = () => stop("The call was given up, so its run was ended.");
    const timer = limitMs === undefined ? undefined : setTimeout(() => stop(`The run was ended: it took longer than the limit of ${limitMs} ms.`), limitMs);
    underWay.add(end);
    if (signal?.aborted) giveUp();
    signal?.addEventListener("abort", giveUp, { once: true });
    const over = () => {
      clearTimeout(timer);
      underWay.delete(end);
      signal?.removeEventListener("abort", giveUp);
    };
    child.on("error", (e) => { over(); rejectP(e); });
    child.on("close", (code) => { over(); resolveP({ stdout, stderr, code: code ?? 1 }); });
  });
}

// ─── What the converter warns of ───────────────────────────────────────────

/**
 * Python's arguments for it. The program goes along as one of them and the script on stdin: so nothing of this computer has to be mounted for
 * it. Isolated (-I): a json.py in the user's folder, where the server runs, isn't Python's own.
 */
const notesProgram = (): string[] => ["-I", "-B", "-c", readFileSync(join(parityCoreDir(), "converter_notes.py"), "utf8")];

async function notesFrom(child: ReturnType<typeof spawn>, source: string, end: () => Promise<void>, signal?: AbortSignal): Promise<ConverterNote[]> {
  child.stdin!.on("error", () => undefined); // it can have ended before it has read the script
  child.stdin!.end(source, "utf8");
  const { stdout, stderr, code } = await collectChild(child, { end, signal, limitMs: DOCKER_TIMEOUT_MS });
  if (code !== 0) throw new Error(`the converter's list could not be read (exit ${code}):\n${stderr.slice(-1024)}`);
  return readNotes(JSON.parse(stdout));
}

// ─── Engine runner abstraction ─────────────────────────────────────────────

export interface EngineInfo {
  mode: "docker" | "local";
  baked_in: boolean;
  version: string | null;
  release?: string | null;
  image?: string;
}

export interface BacktestCall {
  // In Docker mode both paths are prepared in the request's private staging dir.
  cppPath: string;                 // pre-transpiled TU (grid reuses one)
  csvPath: string;                 // OHLCV csv
  /** What the user calls the price file (default: csvPath). What the engine says of the file names it so. */
  csvName?: string;
  /** Where the long lists of a very long run go (src/report-stream.ts); without it their trades come back whole. */
  reportFile?: ReportFile;
  image?: string;                  // per-call docker image override; ignored by LocalRunner
  inputs?: ParamMap;
  overrides?: ParamMap;
  runtime?: RuntimeArgsLike;
  /** The instrument as the engine reads it (syminfoFile in src/instrument.ts); omitted: the engine's own defaults. */
  syminfoPath?: string;
  /** Fires when the caller gives the run up; it is ended then. */
  signal?: AbortSignal;
}

export interface ParityCall {
  /** The grading core's request (parity/pf_parity.py) without file paths. */
  request: Record<string, unknown>;
  /** The bars CSV (header timestamp,open,high,low,close,volume), staged for Docker. */
  barsPath: string;
  /** Optional 1-minute magnifier feed, staged for Docker. */
  magnifierBarsPath?: string;
  signal?: AbortSignal;
}

export interface EngineRunner {
  readonly mode: "docker" | "local";
  transpile(source: string, image?: string, signal?: AbortSignal): Promise<string>;
  /** What the converter warns of in a script that it takes; the image itself prints none of it. */
  converterNotes?(source: string, image?: string, signal?: AbortSignal): Promise<ConverterNote[]>;
  backtest(call: BacktestCall): Promise<unknown>;
  /** Run the grading core once; resolves to its JSON response. */
  parity(call: ParityCall): Promise<Record<string, unknown>>;
  engineInfo(): Promise<EngineInfo>;
  // Image freshness — meaningful only for docker; local returns a static note.
  checkImage(image: string, autoPull: boolean): Promise<ImageFreshness | EngineInfo>;
  pullImage(image: string): Promise<{ image: string; pulled: boolean; output: string }>;
}

export class DockerRunner implements EngineRunner {
  readonly mode = "docker" as const;
  constructor(private image: string = DEFAULT_IMAGE) {}

  transpile(source: string, image?: string, signal?: AbortSignal): Promise<string> {
    return dockerTranspile(source, image ?? this.image, signal);
  }
  async converterNotes(source: string, image?: string, signal?: AbortSignal): Promise<ConverterNote[]> {
    const name = containerName("notes"), args = ["run", "--rm", "-i", "--network=none", "--name", name, "--entrypoint", "python3", image ?? this.image, ...notesProgram()];
    signal?.throwIfAborted();
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    return notesFrom(child, source, endContainer(name, child), signal);
  }
  backtest(call: BacktestCall): Promise<unknown> {
    return dockerBacktest({ ...call, image: call.image ?? this.image });
  }
  // The engine image runs the grading core: no network, the core read-only,
  // the bars read-only, a per-call jail for the core's work, the request on stdin.
  async parity(call: ParityCall): Promise<Record<string, unknown>> {
    const jail = await mkdtemp(join(tmpdir(), "pineforge-parity-"));
    const name = containerName("parity");
    try {
      await mkdir(join(jail, "work"));
      const args = [
        "run", "--rm", "-i", "--network=none", "--name", name,
        "--entrypoint", "python3",
        ...(PARITY_TIMEOUT_MS === undefined ? [] : ["-e", `PF_PARITY_TIMEOUT_MS=${PARITY_TIMEOUT_MS}`]),
        "-e", "PYTHONDONTWRITEBYTECODE=1",
        "-v", `${parityCoreDir()}:/opt/pf-parity:ro`,
        "-v", `${jail}:/jail`,
        "-v", `${call.barsPath}:/in/ohlcv.csv:ro`,
      ];
      if (call.magnifierBarsPath) args.push("-v", `${call.magnifierBarsPath}:/in/magnifier.csv:ro`);
      // Run as the caller so the 0700 writable jail is accessible.
      if (typeof process.getuid === "function" && typeof process.getgid === "function") {
        args.push("--user", `${process.getuid()}:${process.getgid()}`);
      }
      args.push(this.image, "/opt/pf-parity/pf_parity.py");
      const request = { ...call.request, ohlcv_csv_path: "/in/ohlcv.csv", workdir: "/jail/work",
        magnifier_ohlcv_csv_path: call.magnifierBarsPath ? "/in/magnifier.csv" : null };
      call.signal?.throwIfAborted();
      return await runParityCore("docker", args, request, { end: (client) => endContainer(name, client)(), signal: call.signal });
    } finally {
      await rm(jail, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  async engineInfo(): Promise<EngineInfo> {
    return { mode: "docker", baked_in: false, version: null, image: this.image };
  }
  checkImage(image: string, autoPull: boolean) {
    return checkEngineImage(image, autoPull);
  }
  pullImage(image: string) {
    return pullImage(image);
  }
}

// ─── Local backend (in-process entrypoint.sh) ──────────────────────────────

// Builds the PINEFORGE_* env the entrypoint reads. Shared contract with the
// docker backend's -e flags so both speak identically.
function engineEnv(call: { inputs?: ParamMap; overrides?: ParamMap; runtime?: RuntimeArgsLike }): Record<string, string> {
  const env: Record<string, string> = {};
  const inputs = stringifyParams(call.inputs);
  const overrides = stringifyParams(call.overrides);
  if (Object.keys(inputs).length) env.PINEFORGE_INPUTS = JSON.stringify(inputs);
  if (Object.keys(overrides).length) env.PINEFORGE_OVERRIDES = JSON.stringify(overrides);
  const r = call.runtime ?? {};
  if (r.input_tf !== undefined && r.input_tf !== "") env.PINEFORGE_INPUT_TF = r.input_tf;
  if (r.script_tf !== undefined && r.script_tf !== "") env.PINEFORGE_SCRIPT_TF = r.script_tf;
  if (r.bar_magnifier !== undefined) env.PINEFORGE_BAR_MAGNIFIER = r.bar_magnifier ? "true" : "false";
  if (r.magnifier_samples !== undefined) env.PINEFORGE_MAGNIFIER_SAMPLES = String(r.magnifier_samples);
  if (r.magnifier_dist !== undefined) env.PINEFORGE_MAGNIFIER_DIST = r.magnifier_dist;
  return env;
}

export class LocalRunner implements EngineRunner {
  readonly mode = "local" as const;
  constructor(private prefix: string = process.env.PINEFORGE_PREFIX ?? "/opt/pineforge") {}

  private entrypoint(): string {
    return join(this.prefix, "bin", "entrypoint.sh");
  }

  private start(inDir: string, extraEnv: Record<string, string>) {
    return spawn("bash", [this.entrypoint()], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // a group of its own, so that it can be ended with the compiler and the strategy that it starts
      env: { ...process.env, PINEFORGE_PREFIX: this.prefix, PINEFORGE_IN_DIR: inDir, ...extraEnv },
    });
  }

  private failure(code: number, stdout: string, stderr: string): string {
    const map: Record<number, string> = { 2: "missing input", 3: "compile failure", 4: "backtest failure", 5: "transpile failure" };
    return engineError(stdout).said ?? `engine ${map[code] ?? "error"} (exit ${code})\n${stderr.slice(-2048)}`;
  }

  private async run(inDir: string, extraEnv: Record<string, string>, signal?: AbortSignal): Promise<string> {
    const child = this.start(inDir, extraEnv), { stdout, stderr, code } = await collectChild(child, { end: endGroup(child), signal, limitMs: DOCKER_TIMEOUT_MS });
    if (code !== 0) throw new Error(this.failure(code, stdout, stderr));
    return stdout;
  }

  async transpile(source: string, _image?: string, signal?: AbortSignal): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "pineforge-lr-tr-"));
    try {
      await writeFile(join(dir, "strategy.pine"), source, "utf8");
      return await this.run(dir, { PINEFORGE_TRANSPILE_ONLY: "1" }, signal);
    } finally {
      rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async converterNotes(source: string, _image?: string, signal?: AbortSignal): Promise<ConverterNote[]> {
    signal?.throwIfAborted();
    const child = spawn("python3", notesProgram(), { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, PINEFORGE_PREFIX: this.prefix } });
    return notesFrom(child, source, endGroup(child), signal);
  }

  async backtest(call: BacktestCall): Promise<unknown> {
    const dir = await mkdtemp(join(tmpdir(), "pineforge-lr-bt-"));
    try {
      const cpp = await readFile(call.cppPath, "utf8");
      const strategyPath = join(dir, "strategy.cpp");
      await writeFile(strategyPath, cpp, "utf8");
      const cppSha256 = strategyCppSha256(strategyPath);
      const prices = join(dir, "ohlcv.csv");
      await copyFile(call.csvPath, prices);
      const env = engineEnv(call);
      env.PINEFORGE_STRATEGY_CPP_SHA256 = cppSha256;
      if (call.syminfoPath) env.PINEFORGE_SYMINFO = call.syminfoPath;
      const child = this.start(dir, env);
      return await collectReport(child, endGroup(child), call, prices, this.failure);
    } finally {
      rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // The grading core copied into this image, on the baked-in engine.
  // Every process of the request inherits PF_PARITY_REQUEST=<id> and starts in
  // the jail; once the driver has exited (normally, by signal or by SIGKILL) the
  // request is swept, compiler grandchildren included, before cleanup returns.
  async parity(call: ParityCall): Promise<Record<string, unknown>> {
    const jail = await mkdtemp(join(tmpdir(), "pineforge-parity-"));
    const jailReal = await realpath(jail);
    const id = randomUUID();
    const marker = `PF_PARITY_REQUEST=${id}`;
    try {
      const request = { ...call.request, ohlcv_csv_path: call.barsPath, workdir: jail,
        magnifier_ohlcv_csv_path: call.magnifierBarsPath ?? null };
      return await runParityCore("python3", [join(parityCoreDir(), "pf_parity.py")], request, {
        env: {
          ...process.env,
          PINEFORGE_PREFIX: this.prefix,
          ...(PARITY_TIMEOUT_MS === undefined ? {} : { PF_PARITY_TIMEOUT_MS: String(PARITY_TIMEOUT_MS) }),
          PYTHONDONTWRITEBYTECODE: "1",
          PF_PARITY_REQUEST: id,
        },
        detached: true,
        signal: call.signal,
        sweep: (driverPid) => sweepRequest(marker, jailReal, driverPid),
      });
    } finally {
      await sweepRequest(marker, jailReal).catch(() => undefined);
      await rm(jail, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async engineInfo(): Promise<EngineInfo> {
    // Both are the release image's own; the engine's version and the release's number can differ from 2.0.1 on.
    const release = process.env.PINEFORGE_VERSION ?? null;
    return { mode: "local", baked_in: true, version: process.env.PINEFORGE_ENGINE_VERSION ?? release, release };
  }

  async checkImage(): Promise<EngineInfo> {
    return this.engineInfo();
  }

  async pullImage(image: string) {
    return { image, pulled: false, output: "engine is baked into the image (local mode); nothing to pull" };
  }
}

// ─── Grading core process ─────────────────────────────────────────────────

/** parity/ at the package root (npm `files` and the Docker image ship it). */
export function parityCoreDir(): string {
  return process.env.PINEFORGE_PARITY_DIR ?? fileURLToPath(new URL("../parity", import.meta.url));
}

/**
 * Run the grading core with `request` on stdin. Exit 0 = a JSON answer (also
 * for user errors); anything else is an internal failure. Past the user's own
 * time limit (plus grace), or when the caller gives the check up, the process,
 * or its whole group when detached, is killed; the answer is a plain timeout error.
 */
export function runParityCore(
  cmd: string,
  args: string[],
  request: Record<string, unknown>,
  opts: {
    env?: NodeJS.ProcessEnv;
    detached?: boolean;
    /** Ends the container in which the core runs; `client` is the docker client that has started it. */
    end?: (client: ReturnType<typeof spawn>) => Promise<void>;
    signal?: AbortSignal;
    /** Kills what is left of the request; run once the driver exits and awaited before settling. */
    sweep?: (driverPid: number | undefined) => Promise<unknown>;
  } = {},
): Promise<Record<string, unknown>> {
  return new Promise((resolveSettled, rejectSettled) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: opts.env, detached: opts.detached });
    let sweeping: Promise<unknown> = Promise.resolve();
    const sweep = () => {
      if (opts.sweep) sweeping = sweeping.then(() => opts.sweep!(child.pid)).catch(() => undefined);
    };
    child.on("exit", () => sweep());
    const resolveP = (v: Record<string, unknown>) => { void sweeping.then(() => resolveSettled(v)); };
    const rejectP = (e: unknown) => { void sweeping.then(() => rejectSettled(e)); };
    const out: Buffer[] = [];
    let outBytes = 0;
    let overflow = false;
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > PARITY_STDOUT_CAP) overflow = true;
      else out.push(d);
    });
    child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-8192); });
    const signal = (sig: NodeJS.Signals) => {
      try {
        if (opts.detached && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { /* already gone */ }
    };
    // SIGTERM lets the driver kill and reap its children (they run in their own
    // sessions); SIGKILL follows if it has not exited after the kill grace.
    let hardKill: NodeJS.Timeout | undefined;
    const stop = async () => {
      signal("SIGTERM");
      hardKill ??= setTimeout(() => {
        signal("SIGKILL");
        sweep();
      }, PARITY_KILL_GRACE_MS);
      await opts.end?.(child);
    };
    const giveUp = () => { void stop(); rejectP(new Error("The call was given up, so its check was ended.")); };
    const timer = PARITY_TIMEOUT_MS === undefined ? undefined : setTimeout(() => { timedOut = true; void stop(); }, PARITY_TIMEOUT_MS + PARITY_GRACE_MS);
    underWay.add(stop);
    if (opts.signal?.aborted) giveUp();
    opts.signal?.addEventListener("abort", giveUp, { once: true });
    const over = () => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      underWay.delete(stop);
      opts.signal?.removeEventListener("abort", giveUp);
    };
    child.on("error", (e) => { over(); rejectP(e); });
    child.on("close", (code) => {
      over();
      if (timedOut) {
        resolveP({
          ok: false,
          error: "timeout",
          message: `The parity check did not finish within ${Math.round(PARITY_TIMEOUT_MS! / 1000)} s ` +
            "(PINEFORGE_PARITY_TIMEOUT_MS) and was stopped.",
        });
        return;
      }
      if (overflow) {
        rejectP(new Error(`grading core output exceeded ${PARITY_STDOUT_CAP} bytes`));
        return;
      }
      const text = Buffer.concat(out).toString("utf8");
      if (code !== 0) {
        rejectP(new Error(`grading core failed (exit ${code}):\n${stderr.slice(-2048)}`));
        return;
      }
      try {
        resolveP(JSON.parse(text) as Record<string, unknown>);
      } catch {
        rejectP(new Error(`grading core printed non-JSON output (first 500 B):\n${text.slice(0, 500)}`));
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(request));
  });
}

// ─── Request sweep (LocalRunner) ──────────────────────────────────────────

/**
 * PIDs of one request, other than this process: those whose environment holds
 * `marker` (NAME=value) or whose working directory is inside the request's jail.
 * Linux reads /proc; elsewhere (macOS, the unit tests) lsof lists working
 * directories, since process environments are not readable there.
 */
async function requestPids(marker: string, jailReal: string): Promise<number[]> {
  const found: number[] = [];
  const inJail = (p: string) => p === jailReal || p.startsWith(`${jailReal}/`);
  if (process.platform === "linux") {
    const needle = Buffer.from(`${marker}\0`);
    for (const name of await readdir("/proc")) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
      try {
        if ((await readFile(`/proc/${name}/environ`)).includes(needle)) {
          found.push(Number(name));
          continue;
        }
      } catch { /* exited, or not ours to read */ }
      try {
        if (inJail(await readlink(`/proc/${name}/cwd`))) found.push(Number(name));
      } catch { /* exited, or not ours to read */ }
    }
    return found;
  }
  const lsof = spawnSync("lsof", ["-a", "-d", "cwd", "-u", String(process.getuid?.() ?? ""), "-F", "pn"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  let pid = 0;
  for (const line of (lsof.stdout ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid && pid !== process.pid && inJail(line.slice(1))) found.push(pid);
  }
  return found;
}

/**
 * SIGKILL every process of one request: the driver's group, then anything still
 * marked as the request's (children in their own sessions, their compilers,
 * orphans). Repeats until none is left; throws if some will not go.
 */
export async function sweepRequest(marker: string, jailReal: string, driverPid?: number): Promise<number> {
  let killed = 0;
  if (driverPid) {
    try { process.kill(-driverPid, "SIGKILL"); } catch { /* the group is already empty */ }
  }
  for (let round = 0; round < 100; round++) {
    const pids = await requestPids(marker, jailReal);
    if (pids.length === 0) return killed;
    for (const pid of pids) {
      for (const target of [-pid, pid]) {
        try { process.kill(target, "SIGKILL"); } catch { /* not a group leader, or gone */ }
      }
      killed++;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("processes of the parity check did not stop");
}
