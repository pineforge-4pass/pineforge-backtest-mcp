/**
 * What the engine notes of a run beside its numbers: `diagnostics.warnings` of its report, each `{"code": ..., "args": {...}}` and as a
 * rule with a `hint` among the args. The run goes on where the engine could not take a value or where the bars don't fit the stated
 * hours, and only these notes say so. They stand deep in a report, and a sweep, the short answer of a long run and a check carry no
 * report at all, so every tool hands them up into its `warnings`.
 */

const MOST = 20;
const LONGEST = 1000;

/** What the caller has not stated. This server says it in words of its own, with the names of its own arguments. */
const SAID_ALREADY: ReadonlySet<string> = new Set(["symbol_facts_by_default", "quantity_step_missing"]);

/** The notes as sentences: "The engine's note <code>: <hint> (<the other args>)". Whatever is no note is left out. */
export function engineNotes(notes: unknown): string[] {
  if (!Array.isArray(notes)) return [];
  return notes.flatMap((note: unknown) => {
    const { code, args } = (note ?? {}) as { code?: unknown; args?: unknown };
    if (typeof code !== "string" || typeof args !== "object" || args === null || SAID_ALREADY.has(code)) return [];
    const { hint, ...more } = args as Record<string, unknown>;
    const rest = Object.entries(more).map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join(", ");
    const words = typeof hint !== "string" ? rest : rest ? `${hint} (${rest})` : hint;
    return [`The engine's note ${code}${words && ": "}${words}`.slice(0, LONGEST)];
  }).slice(0, MOST);
}
