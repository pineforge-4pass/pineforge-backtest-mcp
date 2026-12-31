/**
 * What a check asks before it runs. It needs the symbol's lot size and price step: without them the sizes differ from
 * TradingView's in their last digits, and the grade would call that a difference. Both can be seen in what the user brought,
 * and are told; none is used before the user has said it, for a step worked out of the list under check could hide the
 * very difference that somebody looks for.
 */

/** What the engine takes for a price step where nobody says one. */
export const DEFAULT_PRICE_STEP = 0.01;

const FACTS = [
  { key: "qty_step", name: "lot size", pine: "`syminfo.mincontract`", seen: "the sizes in your trade list are multiples of" },
  { key: "mintick", name: "price step", pine: "`syminfo.mintick`", seen: "the prices of your bars are multiples of" },
] as const;

export type StepFacts = Partial<Record<(typeof FACTS)[number]["key"], number>>;

/** What the user's own data show. */
export type SeenFacts = StepFacts & { /** How many different sizes the list of trades has. */ sizes?: number };

export interface FactsQuestion {
  message: string;
  /** What to pass, if the steps seen are the symbol's: the caller's own values and these. */
  syminfo: Record<string, unknown>;
}

/** Null where nothing is missing that can be seen, or only a price step that the engine takes by itself. */
export function factsQuestion(known: StepFacts, seen: SeenFacts, given: Record<string, unknown> = {}): FactsQuestion | null {
  const asked = FACTS.filter(({ key }) => known[key] === undefined && seen[key] !== undefined);
  if (asked.every(({ key }) => key === "mintick" && seen.mintick === DEFAULT_PRICE_STEP)) return null;
  const all = (of: (fact: (typeof FACTS)[number]) => string) => asked.map(of).join(" and ");
  const syminfo = { ...given, ...Object.fromEntries(asked.map(({ key }) => [key, seen[key]])) };
  const steps = all((fact) => `${fact.seen} ${seen[fact.key]}${fact.key === "qty_step" && seen.sizes === 1 ? " (all trades have one size, so the lot size can be smaller)" : ""}`);
  return {
    message: `This check needs the symbol's ${all((fact) => fact.name)} and uses only what you say. ` +
      `${steps[0]!.toUpperCase()}${steps.slice(1)}. If that is the symbol's ${all((fact) => fact.name)}, call again with the same ` +
      `arguments and \`"syminfo": ${JSON.stringify(syminfo)}\`; if not, with the right ${asked.length > 1 ? "ones" : "one"}: a script ` +
      `on the symbol's chart on TradingView reads ${asked.length > 1 ? "them" : "it"} as ${all((fact) => fact.pine)}. Nothing has run.`,
    syminfo,
  };
}
