/**
 * The converter's own warnings on a script that it takes, such as PF-W2014: a request reads a variable before the line that changes it. The
 * release image prints none of them, so the server asks the converter there for its list (parity/converter_notes.py), beside the transpile,
 * and a result says each once, in the converter's words.
 */

import type { EngineRunner } from "./engine.js";

export interface ConverterNote {
  /** PF-W and four digits: the converter's name for this warning. */
  code: string;
  line?: number;
  message: string;
  /** What it means or what to do about it, where the converter says it. */
  hint?: string;
}

const NOTES_MAX = 10;
const TEXT_MAX = 1000;
/** So long the list may still take behind the work beside it, which has read the same script. No result waits longer for it. */
const GRACE_MS = 10_000;
/** "bar_index counts from the first bar of the file": true of every second script, so it stands behind what is said of few. */
const COMMON = new Set(["PF-W1067", "PF-W1070"]);
const NOT_READ = "The converter's own warnings on this script could not be read, so there may be some.";

/** The warnings in what came of the list; an answer in another form is an error. */
export function readNotes(value: unknown): ConverterNote[] {
  const text = (one: unknown): one is string => typeof one === "string" && one !== "";
  if (!Array.isArray(value)) throw new Error("the converter's list is not a list");
  return value.map((one: Record<string, unknown> | null) => {
    const { code, line, message, hint } = one ?? {};
    if (!text(code) || !text(message)) throw new Error("the converter's list has another form");
    return { code: code.slice(0, 32), message: message.slice(0, TEXT_MAX), ...(Number.isInteger(line) ? { line: line as number } : {}), ...(text(hint) ? { hint: hint.slice(0, TEXT_MAX) } : {}) };
  });
}

function linesText(lines: number[]): string {
  if (lines.length === 0) return "";
  if (lines.length === 1) return ` on line ${lines[0]}`;
  const shown = lines.length > 4 ? lines.slice(0, 3) : lines.slice(0, -1);
  return ` on lines ${shown.join(", ")} and ${lines.length > 4 ? `${lines.length - 3} more` : lines.at(-1)}`;
}

/** The warnings as sentences: one for each that says something else, with all the lines of which it is said. */
export function noteSentences(notes: ConverterNote[]): string[] {
  const said = new Map<string, { note: ConverterNote; lines: number[] }>();
  for (const note of notes) {
    const key = `${note.code} ${note.message}`, one = said.get(key) ?? { note, lines: [] };
    if (note.line !== undefined && !one.lines.includes(note.line)) one.lines.push(note.line);
    said.set(key, one);
  }
  const all = [...said.values()].sort((a, b) => Number(COMMON.has(a.note.code)) - Number(COMMON.has(b.note.code)))
    .map(({ note: { code, message, hint }, lines }) => `The converter's note ${code}${linesText(lines)}: ${message}${hint ? ` ${hint}` : ""}`);
  return all.length <= NOTES_MAX ? all : [...all.slice(0, NOTES_MAX), `The converter has ${all.length - NOTES_MAX} more notes on this script.`];
}

/**
 * Does the work on a script, and asks meanwhile what the converter warns of in it. The asking ends with the work: when that fails, or the
 * call is given up. Where the list can't be had, the result goes on without it and says so.
 */
export async function withNotes<T>(runner: EngineRunner, script: string, image: string | undefined, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<{ result: T; notes: string[] }> {
  const asking = new AbortController(), stop = () => asking.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  const asked = runner.converterNotes?.(script, image, asking.signal).then(noteSentences, () => [NOT_READ]) ?? Promise.resolve([]);
  let late: NodeJS.Timeout | undefined;
  try {
    const result = await work();
    late = setTimeout(stop, GRACE_MS);
    return { result, notes: await asked };
  } catch (error) {
    stop();
    throw error;
  } finally {
    clearTimeout(late);
    signal?.removeEventListener("abort", stop);
  }
}
