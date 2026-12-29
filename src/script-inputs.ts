/** The engine refuses an input that a script doesn't have, and names neither it nor those that there are. The converter's C++ has the list. */

import { BacktestFailed } from "./engine.js";

/** The titles of a script's inputs, or where one has none the name of its variable; undefined where the list isn't found. */
export function inputsOf(cpp: string): string[] | undefined {
  const list = /_pf_settings_inputs\(\) const \{\s*return \{([\s\S]*?)\n? *\};/.exec(cpp)?.[1];
  if (list === undefined) return undefined;
  try {
    return [...list.matchAll(/^ *\{("(?:[^"\\]|\\.)*"), "/gm)].map(([, title]) => JSON.parse(title!) as string);
  } catch {
    return undefined; // an escape that only C++ knows
  }
}

const named = (names: string[]) => names.map((name) => `"${name}"`).join(", ");

/** The same failure with the names in it, if it was one of an unknown input. */
export function withInputNames(error: unknown, cpp: string, given: Record<string, unknown> | undefined): unknown {
  if (!(error instanceof BacktestFailed) || !error.message.includes("unknown input key")) return error;
  const own = inputsOf(cpp), unknown = own && Object.keys(given ?? {}).filter((name) => !own.includes(name));
  if (!own || !unknown?.length) return error;
  return new BacktestFailed(`The script has no input named ${named(unknown)}, so nothing has run. ${own.length > 0 ? `Its inputs are ${named(own)}.` : "It has no inputs."}`, error.code);
}
