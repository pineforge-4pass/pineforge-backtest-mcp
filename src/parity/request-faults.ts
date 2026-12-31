/**
 * What the converter of the running release turns into a wrong value without a message, found in the script itself: so a result can say of its
 * own figures that they are wrong, and where. These are the first kinds of the converter's public list. It reads lines and names and no more
 * than that, and where it isn't sure it says "looks like": a warning too many costs a look, one too few a decision on wrong figures.
 */

export interface RequestFault {
  /** Of the script, counted from 1. */
  line: number;
  what: string;
  instead: string;
  /** What to know of that way out, in whole sentences. */
  besides?: string;
}

interface Statement { line: number; indent: number; text: string }

/** The script's statements: without comments, with empty texts, and each on one line, on however many it was written. */
function statementsOf(source: string): Statement[] {
  const out: Statement[] = [];
  let depth = 0;
  source.replace(/^\uFEFF/, "").split(/\r?\n/).forEach((written, i) => {
    let text = "", quote = "";
    for (let at = 0; at < written.length; at++) {
      const char = written[at]!;
      if (quote) {
        if (char === "\\") at++;
        else if (char === quote) { quote = ""; text += '"'; }
      } else if (char === '"' || char === "'") { quote = char; text += '"'; }
      else if (char === "/" && written[at + 1] === "/") break;
      else text += char === "\t" ? "    " : char;
    }
    if (text.trim() === "") return;
    const indent = text.length - text.trimStart().length, last = out.at(-1);
    if (last && (depth > 0 || indent % 4 !== 0)) last.text += ` ${text.trim()}`;
    else out.push({ line: i + 1, indent, text: text.trim() });
    for (const char of text) depth += "([".includes(char) ? 1 : ")]".includes(char) ? -1 : 0;
    depth = Math.max(0, depth);
  });
  return out;
}

/** The names that a piece reads: no field of something else, and no name that is given a value there. */
const namesIn = (text: string): string[] => [...text.matchAll(/(?<![\w.])[A-Za-z_]\w*(?!\w)(?!\s*(?:=(?!=)|:=|\())/g)].map(([name]) => name);
const callsIn = (text: string): string[] => [...text.matchAll(/(?<![\w.])([A-Za-z_]\w*)\s*\(/g)].map(([, name]) => name!);
/** The variables that a piece writes again, and the lists that it changes. */
const writtenIn = (text: string): string[] => [
  ...text.matchAll(/(?<![\w.])([A-Za-z_]\w*)\s*(?::=|[-+*/%]=)/g), ...text.matchAll(/(?<![\w.])([A-Za-z_]\w*)\.(?:push|unshift|insert|set|pop|shift|remove|clear|fill)\s*\(/g),
  ...text.matchAll(/(?<![\w.])array\.(?:push|unshift|insert|set|pop|shift|remove|clear|fill)\s*\(\s*([A-Za-z_]\w*)/g),
].map(([, name]) => name!).filter((name) => name !== "array");
const declaredIn = (text: string): string[] => [...text.matchAll(/(?<![\w.])([A-Za-z_]\w*)\s*=(?![=>])/g)].map(([, name]) => name!)
  .concat([...text.matchAll(/^\[([^\]]*)\]\s*=/g)].flatMap(([, names]) => names!.split(",").map((name) => name.trim())));

/** The arguments of a call whose bracket opens at `from`, and where it closes. */
function argumentsAt(text: string, from: number): { list: string[]; end: number } {
  const list = [""];
  let depth = 0, at = from;
  for (; at < text.length; at++) {
    const char = text[at]!;
    if ("([".includes(char) && depth++ === 0) continue;
    if (")]".includes(char) && --depth === 0) break;
    if (char === "," && depth === 1) list.push("");
    else list[list.length - 1] += char;
  }
  return { list: list.map((one) => one.trim()), end: at };
}

/** What the script's request.security calls in this statement ask for. */
function requestsIn(text: string): string[] {
  return [...text.matchAll(/(?<![\w.])request\.security\s*\(/g)].flatMap((call) => {
    const { list } = argumentsAt(text, call.index + call[0].length - 1), named = list.map((one) => /^expression\s*=(?!=)\s*(.*)$/.exec(one)?.[1]).find((one) => one !== undefined);
    const third = list.filter((one) => !/^[a-z_]\w*\s*=(?!=)/.test(one))[2];
    return named ?? third ?? [];
  });
}

interface Own {
  line: number;
  /** Its only line; undefined for a function of several. */
  only?: string;
  takes: boolean;
  reads: string[];
  calls: string[];
}

/** The functions of the script, and which of its statements stand in one. */
function functionsOf(statements: Statement[]): { own: Map<string, Own>; inside: Set<Statement> } {
  const own = new Map<string, Own>(), inside = new Set<Statement>();
  statements.forEach((head, i) => {
    const [, name, params, first] = head.indent === 0 ? /^(?:export\s+)?(?:method\s+)?([A-Za-z_]\w*)\s*\((.*?)\)\s*=>\s*(.*)$/.exec(head.text) ?? [] : [];
    if (name === undefined) return;
    const next = statements.findIndex((one, k) => k > i && one.indent === 0), body = statements.slice(i + 1, next < 0 ? undefined : next);
    [head, ...body].forEach((one) => inside.add(one));
    const lines = [first!, ...body.map(({ text }) => text)].filter((text) => text !== ""), local = new Set([...namesIn(params!), ...declaredIn(params!), ...lines.flatMap(declaredIn)]);
    own.set(name, { line: head.line, ...(lines.length === 1 ? { only: lines[0]! } : {}), takes: params!.trim() !== "", reads: lines.flatMap(namesIn).filter((one) => !local.has(one)), calls: lines.flatMap(callsIn) });
  });
  return { own, inside };
}

/** The converter takes these names for Pine's own wherever a length is made of them, also where the script has given them to a setting. */
const PINES_OWN = "month|year|dayofmonth|weekofyear|hour|minute|second|time|timenow|time_close|time_tradingday|bar_index|last_bar_index|last_bar_time";

export function requestFaults(source: string): RequestFault[] {
  const statements = statementsOf(source), { own, inside } = functionsOf(statements), faults: RequestFault[] = [];
  const kept = new Set(statements.flatMap(({ text }) => (/^(?:var|varip)\b/.test(text) ? declaredIn(text) : [])));
  const writes = new Map<string, number[]>();
  for (const one of statements) if (!inside.has(one)) for (const name of writtenIn(one.text)) writes.set(name, [...writes.get(name) ?? [], one.line]);

  /**
   * A variable that the script writes again and this function reads, or one that it calls. The converter takes functions of one line for the
   * chart's own value, and those of several for the requested timeframe's. In Pine the requested timeframe's is right, but for a function
   * without a parameter that stands above every line which writes a variable without `var`: there it is the chart's.
   */
  const changedIn = (name: string, takes: boolean, seen = new Set<string>()): { name: string; line: number; chart: boolean } | undefined => {
    const it = own.get(name);
    if (!it || seen.has(name)) return undefined;
    seen.add(name);
    for (const read of it.reads.filter((one) => writes.has(one))) {
      const chart = !takes && !kept.has(read) && writes.get(read)!.every((line) => line > it.line);
      if (chart === (it.only === undefined)) return { name: read, line: writes.get(read)![0]!, chart };
    }
    return it.only === undefined ? undefined : it.calls.map((one) => changedIn(one, takes, seen)).find((one) => one !== undefined);
  };

  statements.forEach((one, i) => {
    for (const asked of requestsIn(one.text)) {
      const [, name] = /^([A-Za-z_]\w*)\s*\(/.exec(asked) ?? [], isAll = name !== undefined && argumentsAt(asked, asked.indexOf("(")).end === asked.length - 1;
      const changed = isAll && own.has(name) ? changedIn(name, own.get(name)!.takes) : undefined;
      if (changed) {
        const { only, takes } = own.get(name!)!, isPlain = only !== undefined && !takes && callsIn(only).length === 0;
        faults.push({
          line: one.line, what: `the request.security call asks for ${name}() and nothing else, and ${name}() reads ${changed.name}, which line ${changed.line} changes: ` + (changed.chart
            ? "in Pine it has the value of the chart's own bar there, and here it has that of the requested timeframe" : "it has the value of the chart's own bar and not that of the requested timeframe"),
          instead: changed.chart ? `write ${name}() in one line, or use ${changed.name} without a request` : isPlain ? `write \`${only}\` into the call in place of \`${asked}\`` : `write what ${name}() calculates into the call itself`,
        });
        continue;
      }
      // The arms of the blocks around it: an `if` with its `else`s, or a `switch`. An arm of a switch can stand on the line of its own head.
      let inner = one, at = i;
      for (let k = /=>/.test(one.text) ? i : i - 1; k >= 0 && inner.indent > 0; k--) {
        const head = statements[k]!;
        if (k < i && head.indent >= inner.indent) continue;
        const arms = armsAround(statements, k), mine = arms.find(({ from, to }) => at >= from && at < to);
        const above = new Set(mine ? statements.slice(mine.from, i).flatMap(({ text }) => writtenIn(text)) : []);
        const other = arms.filter((arm) => arm !== mine).flatMap(({ from, to }) => statements.slice(from, to)).map((statement) => ({ line: statement.line, names: writtenIn(statement.text) }))
          .map(({ line, names }) => ({ line, name: names.find((name) => namesIn(asked).includes(name) && !above.has(name)) })).find(({ name }) => name !== undefined);
        if (mine && other) {
          faults.push({
            line: one.line, what: `the request.security call stands in one arm of a block and reads ${other.name}, which line ${other.line} changes in another arm: it looks like it has that arm's value`,
            instead: "write the call above the block and use its value in the arm",
            besides: "There it reads the variable as it was above the block, as on TradingView: a `var` that only lines below change keeps its first value for the whole run. " +
              "If you want the value that goes on, write the line that changes it above the call, too, together with its `if`.",
          });
          break;
        }
        [inner, at] = [head, k];
      }
    }
    const [, setting] = new RegExp(`^(?:(?:const|simple|series|input|int|float|var|varip)\\s+)*(${PINES_OWN})\\s*=\\s*(?:input\\b|[A-Za-z_]\\w*\\s*$)`).exec(one.text) ?? [];
    if (setting !== undefined) {
      faults.push({
        line: one.line, what: `the script calls a setting ${setting}, which is also a name of Pine's own: where a length is made of it, as in ta.sma(close, ${setting}), it looks like Pine's ${setting} of the first bar is taken and not your setting`,
        instead: `give the setting another name, such as ${setting}Setting; its title can stay`,
      });
    }
  });
  return faults;
}

/** The arms of the block to which the head at `k` belongs, each from its head on; none for a loop. */
function armsAround(statements: Statement[], k: number): Array<{ from: number; to: number }> {
  const head = statements[k]!, until = (from: number) => { const next = statements.findIndex((one, i) => i > from && one.indent <= head.indent); return next < 0 ? statements.length : next; };
  if (/=>/.test(head.text)) { // an arm of a switch: its neighbours stand beside it
    let from = k;
    while (from > 0 && statements[from - 1]!.indent >= head.indent) from--;
    if (!/\bswitch\b/.test(statements[from - 1]?.text ?? "")) return [];
    const arms: Array<{ from: number; to: number }> = [];
    for (let i = from; i < statements.length && statements[i]!.indent >= head.indent; i++) if (statements[i]!.indent === head.indent) arms.push({ from: i, to: until(i) });
    return arms;
  }
  if (!/^(?:.*=\s*)?if\b|^else\b/.test(head.text)) return [];
  let first = k;
  for (let i = k; i >= 0 && statements[i]!.indent >= head.indent; i--) if (statements[i]!.indent === head.indent) { first = i; if (!/^else\b/.test(statements[i]!.text)) break; }
  const arms = [{ from: first, to: until(first) }];
  while (/^else\b/.test(statements[arms.at(-1)!.to]?.text ?? "") && statements[arms.at(-1)!.to]!.indent === head.indent) arms.push({ from: arms.at(-1)!.to, to: until(arms.at(-1)!.to) });
  return arms;
}
