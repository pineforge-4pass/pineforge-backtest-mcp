/**
 * The times of a user's price file. The engine reads such a file itself, the names, the times and the numbers, and says in its own words
 * what is wrong; so a file goes to it as it came. A first line in other capitals and some kinds of time it refuses, though they say which
 * moment is meant, the last two together with the market that the caller has named:
 *
 *   1764566100000      milliseconds; seconds where they are fewer digits, also in the engine's own column
 *   2025-12-01 05:15Z  a date and time with its offset, in another spelling than the engine's
 *   2025-12-01 13:15   a time without an offset, by the clock of the market
 *   2025-12-01         a day alone, as a trading day, from the moment at which the market opens
 *
 * They are read here, for every tool in the same way, and the engine gets the moments in its own column, `timestamp`. Where the file
 * doesn't show which moment is meant it is refused.
 */

import { cellsOf, firstLine, linesOf, rewrite } from "./csv-lines.js";
import { canonicalTimezone, csvCell, momentsOf, tzOffsetMs, writtenTime as written } from "./parity/index.js";

/** Why a file can't be read, and the row of it, counted from 1. Each tool puts its own name for the file and the row in front. */
export class PriceFileError extends Error {
  constructor(readonly why: string, readonly row: number) { super(`line ${row}: ${why}`); }
}

/** What the caller has named of the market, as far as the times of a file hang on it. */
export interface MarketClock {
  timezone?: string;
  session?: string;
  regular_hours?: string;
  session_corrections?: ReadonlyArray<ReadonlyArray<number | string>>;
  /** A coin's: open round the clock in UTC. */
  coin?: boolean;
}

export interface PriceTimes {
  /** Where the column `time` stands in a line. */
  place: number;
  /** The first row has a form that the engine reads itself. */
  asItCame: boolean;
  /** The moment of a cell in ms; to be asked row by row, in the file's order. */
  read(cell: string, row: number): number;
  /** The result's sentence on how the times were read, where the file alone doesn't say it; to be asked behind the last row. */
  readonly said?: string;
}

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const pad = (n: number) => String(n).padStart(2, "0");
const clockTime = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
const dayText = (day: number) => new Date(day).toISOString().slice(0, 10);
const numberOf = (day: number) => Number(dayText(day).replaceAll("-", ""));

/** Where a column stands, by the names in the first line, as the engine finds it: its own spelling before other capitals, and of equals the last. */
export function placeOf(head: string, name: string): number {
  const names = cellsOf(head.replace(/^\uFEFF/, "")).map((one) => one.trim());
  return (names.includes(name) ? names : names.map((one) => one.toLowerCase())).lastIndexOf(name);
}

/** The cells of a row under `columns` names. With more or fewer of them no cell is sure to stand under its own name. */
export function rowOf(line: string, columns: number, row: number): string[] {
  const cells = cellsOf(line);
  if (cells.length === columns) return cells;
  throw new PriceFileError(`it has ${cells.length} cells, and the first line names ${columns} columns. ` + (cells.length > columns
    ? "There is a comma too many, as in 1,234.50, or a column has no name." : "The file ends in the middle of a row, or a comma is missing."), row);
}

// ─── one cell ─────────────────────────────────────────────────────────────

/** What a cell says: a moment, with an offset also as the clock there shows it, or a day (its midnight, taken as UTC) with or without a time by some clock. */
type Said = { ms: number; shown?: number } | { day: number; time?: number };

const DATE = String.raw`(\d{4})([-/.])(\d{1,2})\2(\d{1,2})`, TURNED = String.raw`(\d{1,2})([-/.])(\d{1,2})\2(\d{4})`;
const TIME = String.raw`(?:[T ,] *(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?: *([AP])\.?M\.?)?`;
const YEAR_FIRST = new RegExp(`^${DATE}${TIME} *(Z|[+-]\\d{2}(?::?\\d{2})?)?)?$`, "i");
const YEAR_LAST = new RegExp(`^${TURNED}${TIME})?$`, "i");

function dayOf(year: string, month: string, day: string): number | undefined {
  const at = Date.UTC(Number(year), Number(month) - 1, Number(day)), date = new Date(at);
  return date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day) ? at : undefined;
}
/** The milliseconds behind midnight that a clock shows, in which the engine counts; NaN where none shows such a time. */
function timeOf([hours, minutes = "0", seconds = "0", fraction = "", half]: Array<string | undefined>): number | undefined {
  if (hours === undefined) return undefined;
  const hour = half === undefined ? Number(hours) : Number(hours) >= 1 && Number(hours) <= 12 ? (Number(hours) % 12) + (half.toUpperCase() === "P" ? 12 : 0) : NaN;
  if (!(hour < 24 && Number(minutes) < 60 && Number(seconds) < 60)) return NaN;
  return (hour * 60 + Number(minutes)) * MINUTE + Number(seconds) * 1000 + Number(`${fraction}000`.slice(0, 3));
}

/** Some programs leave the marks out, or a part of them: 20251201 0930 is 2025-12-01 09:30. */
const withMarks = (cell: string) => cell.replace(/^((?:19|20)\d{2})(\d{2})(\d{2})(?=[T ,])/, "$1-$2-$3")
  .replace(/(?<=\d[T ,] *)(\d{2})(\d{2})(\d{2})?(?=$| *[AP]| *Z| *[+-])/i, (_, hours: string, minutes: string, seconds?: string) => `${hours}:${minutes}${seconds ? `:${seconds}` : ""}`);

/**
 * `dayFirst`: how the file writes dates with their year behind; undefined where it isn't known, and then such a date says nothing.
 * `from1970`: a small number can be the seconds of the years up to 1973, for the column is TradingView's own.
 */
function whatItSays(written: string, dayFirst: boolean | undefined, from1970: boolean): Said | undefined {
  const cell = withMarks(written);
  const digits = /^((?:19|20)\d{2})(0[1-9]|1[0-2])(\d{2})(?:([01]\d|2[0-3])([0-5]\d)([0-5]\d)?)?$/.exec(cell)
    // Ten digits in this form are the hour of a day. As seconds they begin in 2030, and no market has prices of a day to come.
    ?? (Number(cell) * 1000 > Date.now() ? /^((?:19|20)\d{2})(0[1-9]|1[0-2])(\d{2})(\d{2})$/.exec(cell) : null);
  if (/^\d+(\.\d+)?$/.test(cell) && !digits) {
    const number = Number(cell);
    // Twelve to fourteen digits are the milliseconds of the years 1973 to 5138, and no market has the seconds of that size. A small number
    // is a day as Excel counts it, or a time of day without its date.
    if (number >= 1e14 || (number < 1e8 && !(from1970 && number % 60 === 0))) return undefined;
    return { ms: Math.round(number < 1e11 ? number * 1000 : number) };
  }
  const first = YEAR_FIRST.exec(cell), last = first ? null : YEAR_LAST.exec(cell);
  const inFront = last?.[2] === "." || dayFirst; // nobody writes the month first with dots
  const [day, time, offset] = digits ? [dayOf(digits[1]!, digits[2]!, digits[3]!), timeOf(digits.slice(4, 7))]
    : first ? [dayOf(first[1]!, first[3]!, first[4]!), timeOf(first.slice(5, 10)), first[10]]
      : last && inFront !== undefined ? [inFront ? dayOf(last[4]!, last[3]!, last[1]!) : dayOf(last[4]!, last[1]!, last[3]!), timeOf(last.slice(5, 10))] : [];
  if (day === undefined || Number.isNaN(time)) return undefined;
  if (offset === undefined) return { day, time };
  const [, sign, hours = "0", minutes = "0"] = /^([+-])(\d{2}):?(\d{2})?$/.exec(offset) ?? [];
  const ahead = (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
  if (Number(minutes) > 59 || ahead < -12 * 60 || ahead > 14 * 60) return undefined; // no place on earth has such a clock
  return { ms: day + time! - ahead * MINUTE, shown: day + time! };
}

/** Whether dates such as 13/12/2025 have the day in front: in some row one of the two numbers goes beyond 12, and the whole file is written alike. */
async function dayComesFirst(path: string, place: number): Promise<boolean> {
  const turned = new RegExp(`^${TURNED}(?!\\d)`);
  let row = 0, either: { date: RegExpExecArray; row: number } | undefined;
  for await (const lines of linesOf(path)) for (const line of lines) {
    const date = ++row === 1 ? null : turned.exec((cellsOf(line)[place] ?? "").trim());
    if (!date) continue;
    if (Number(date[1]) > 12) return true;
    if (Number(date[3]) > 12) return false;
    if (Number(date[1]) !== Number(date[3])) either ??= { date, row };
  }
  if (!either) return true; // the 1st of January is that in both readings
  const [date, one, , other, year] = either.date;
  const month = (m: string) => new Date(Date.UTC(2025, Number(m) - 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  const nth = (d: string) => `${Number(d)}${["th", "st", "nd", "rd"][Number(d) % 10 < 4 && Math.floor(Number(d) / 10) !== 1 ? Number(d) % 10 : 0]}`;
  throw new PriceFileError(`${date} can be the ${nth(one!)} of ${month(other!)} or the ${nth(other!)} of ${month(one!)}, and no date in the file says which. ` +
    `Write the year first: ${year}-${pad(Number(other))}-${pad(Number(one))} or ${year}-${pad(Number(one))}-${pad(Number(other))}.`, either.row);
}

// ─── the market's clock ───────────────────────────────────────────────────

/** The moment at which the clocks of a zone show a time of a day, for times that come in their order; undefined for one that they skip. */
function clockOf(zone: string): (day: number, time: number) => number | undefined {
  const offsets = new Map<number, number | undefined>(); // of a day; undefined where the clocks change around it
  let before = -Infinity;
  return (day, time) => {
    if (!offsets.has(day)) {
      const [first, last] = [tzOffsetMs(day - DAY, zone), tzOffsetMs(day + 2 * DAY, zone)];
      offsets.set(day, first === last ? first : undefined);
    }
    const wall = day + time, offset = offsets.get(day);
    // An hour that the clocks show twice: the second time comes behind the first in the file, too.
    const moments = offset !== undefined ? [wall - offset] : momentsOf(wall, zone);
    const ms = moments.find((one) => one > before) ?? moments[0];
    before = ms ?? before;
    return ms;
  };
}

// ─── the market's days ────────────────────────────────────────────────────

/**
 * The hours of a market: groups of parts, each group with the weekdays on which it holds (1 is Sunday), as in 0930-1600:2|1000-1600:3456.
 * A part goes from `start` to `end`, in minutes behind midnight. `night`: it begins on an evening before the date, for it runs over midnight, or it ends before that
 * and stands in front of the day. TradingView's long form says itself how many days `before`: 1500F3-0500F2. No part at all: round the clock.
 * Behind a part can stand the time of its auction and the same part with its early and late hours, as in 0930-1200A0900E0920-1211: neither opens the day.
 */
function hoursOf(text: string) {
  // 9:30 is 0930; the weekdays behind the hours have a colon, too: 9:30-16:00:23456.
  return text.replace(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/g, (_, hours: string, minutes: string) => hours.padStart(2, "0") + minutes)
    .replace(/A\d{4}|E\d{4} *- *\d{4}/g, "").split("|").map((group) => {
    const parts = [...group.matchAll(/(\d{2})(\d{2})(?:F(\d*))? *- *(\d{2})(\d{2})/g)].map(([, h1, m1, before, h2, m2]) =>
      ({ start: Number(h1) * 60 + Number(m1), end: Number(h2) * 60 + Number(m2), before: before === undefined ? undefined : Number(before || 1) }));
    return {
      days: /:([1-7]+)/.exec(group)?.[1] ?? "23456",
      parts: parts.map(({ start, end, before }, i) =>
        ({ start, end, before, night: before !== undefined || (end !== 0 && end <= start) || parts.slice(i + 1).some((later) => later.start < start) })),
    };
  });
}

/**
 * From when a trading day counts, as TradingView dates the bars of a daily chart: a calendar day, and the minutes behind its midnight.
 * A market with a night opens on the evening before. West of Greenwich that is the calendar day before, a Monday's Sunday. East of it
 * the night of the last trading day belongs to the next one, over a weekend and over days off: that is the `last` day in the file, or
 * without one less than a week away the last weekday.
 */
function openingOf(day: number, hours: ReturnType<typeof hoursOf>, west: boolean, last?: number) {
  const holds = (one: number) => hours.find(({ days }) => days.includes(String(new Date(one).getUTCDay() + 1)));
  const { parts } = holds(day) ?? hours[0]!;
  let evening = day - DAY;
  if (parts.length > 1 && !west) {
    if (last !== undefined && last < day && day - last < 7 * DAY) evening = last;
    else while (day - evening < 7 * DAY && !holds(evening)) evening -= DAY;
  }
  return parts.map(({ start, before, night }) => ({ day: before !== undefined ? day - before * DAY : night ? evening : day, minutes: start }))
    .sort((a, b) => a.day - b.day || a.minutes - b.minutes)[0] ?? { day, minutes: 0 };
}

/**
 * What rows on Sundays say of a file of days, where the market has no trading day then. Beside Fridays the days are cut at midnight, and
 * the few hours of Sunday evening have a row of their own. Without Fridays each day is dated by the evening on which it opens. Few Fridays
 * for its Sundays, or no row before its only Sunday, and the file shows neither.
 */
async function sundaysOf(path: string, dayIn: (line: string) => number | undefined): Promise<"midnight" | "evening" | "doubt" | undefined> {
  let [rows, sundays, fridays, shown, daily] = [0, 0, 0, false, false], before = -Infinity;
  for await (const lines of linesOf(path)) for (const line of lines) {
    const day = dayIn(line);
    if (day === undefined) continue;
    const weekday = new Date(day).getUTCDay();
    if (weekday === 5) fridays++;
    if (weekday === 0) { sundays++; shown ||= rows > 0; }
    daily ||= day - before < 7 * DAY; // the first days of months fall on any weekday
    before = day;
    rows++;
  }
  return sundays === 0 ? undefined : fridays > 0 && (fridays * 2 >= sundays || !daily) ? "midnight" : fridays === 0 && shown ? "evening" : "doubt";
}

/** The hours of a chart of days, which has no early and no late trade, and those of single dates. */
const dayHours = (market: MarketClock) => ({
  text: market.regular_hours ?? market.session ?? "24x7", usual: hoursOf(market.regular_hours ?? market.session ?? "24x7"),
  own: new Map((market.session_corrections ?? []).map(([date, hours]) => [Number(date), hoursOf(String(hours))])),
});

/**
 * Many programs write an hour beside a day that says no more than the day does: midnight, on whichever clock, the last minute of the day, or the
 * close of the market. The engine takes every time for the moment at which a bar opens. `dayOf`: the day that a cell means then. Without it the
 * file is one of days that all stand at one hour, neither of these nor the opening: they stay as they are, and the result says so. Undefined:
 * the times are times.
 */
async function hourBesideDays(path: string, saidIn: (line: string) => Said | undefined, market: MarketClock, zone: string): Promise<{ dayOf?: (said: Said) => number; said: string } | undefined> {
  const { text, usual, own } = dayHours(market), always = text === "24x7";
  if (!always && usual.some(({ parts }) => parts.length === 0)) return undefined;
  const dateOf = (at: number) => Math.floor(at / DAY) * DAY, minuteOf = (at: number) => (at - dateOf(at)) / MINUTE;
  const local = (said: Said) => ("ms" in said ? said.ms + tzOffsetMs(said.ms, zone) : said.day + (said.time ?? 0));
  const all: Said[] = [];
  let before = -Infinity;
  for await (const lines of linesOf(path)) for (const line of lines) {
    const said = saidIn(line);
    if (said === undefined) continue;
    const at = local(said);
    if (Math.abs(at - before) <= DAY / 2) return undefined;
    before = at;
    all.push(said);
  }
  if (all.length < 2) return undefined;

  const hoursOn = (day: number) => own.get(numberOf(day)) ?? usual.filter(({ days }) => days.includes(String(new Date(day).getUTCDay() + 1)));
  const west = tzOffsetMs(Date.UTC(2025, 0, 6), zone) < 0, every = "Every bar in your price file", marks = "which only marks its day";
  // As it is written, by the market's own clock, and in UTC. A coin trades at every hour, and one that is written with its offset says which.
  const clocks = [
    { on: "", at: (said: Said) => ("ms" in said ? said.shown ?? said.ms : local(said)) }, { on: ` in ${zone}`, at: local },
    { on: " UTC", at: (said: Said) => ("ms" in said ? said.ms : local(said) - tzOffsetMs(local(said), zone)) },
  ].slice(always ? 1 : 0);
  // The newest bar of a file that was made before that bar was over can stand at any hour: that at which the file was made.
  const older = all.length > 2 ? all.slice(0, -1) : all, newest = all.at(-1)!;
  for (const [hour, stands, least] of [["midnight", (minute: number) => minute === 0, 2], ["the last minute of the day", (minute: number) => minute >= 1439, 4]] as const) {
    for (const { on, at } of older.length < least ? [] : clocks) {
      if (!older.every((said) => stands(minuteOf(at(said))) && (always || hoursOn(dateOf(at(said))).length > 0))) continue;
      const isOver = stands(minuteOf(at(newest)));
      if (always && isOver && hour === "midnight") return undefined;
      let day = dateOf(isOver ? at(newest) : local(newest));
      const next = openingOf(day + DAY, usual, west); // an evening can belong to the next trading day
      if (!isOver && !always && next.day + next.minutes * MINUTE <= local(newest)) day += DAY;
      if (day <= dateOf(at(older.at(-1)!)) && !isOver) return undefined;
      return { dayOf: (said) => (stands(minuteOf(at(said))) ? dateOf(at(said)) : day), said: `${every}${isOver ? "" : " but the newest"} stands at ${hour}${on}, ${marks}` };
    }
  }
  if (always) return undefined;
  /** How many minutes ahead of the close a bar stands: 0 for most of them, more where the market closed early. With a night the close can be the turn to the next day as well. */
  const ahead = all.map((said) => Math.max(...hoursOn(dateOf(local(said))).flatMap(({ parts }) => parts.map(({ end, night }) => (night ? NaN : end)))) - minuteOf(local(said)));
  if (ahead.every((minutes) => minutes >= 0) && ahead.filter((minutes) => minutes === 0).length * 2 > all.length) return { dayOf: (said) => dateOf(local(said)), said: `${every} stands at the close of the market, ${marks}` };
  const sharedBy = (list: Said[]) => clocks.slice(1).find(({ at }) => list.every((said) => minuteOf(at(said)) === minuteOf(at(all[0]!)))), shared = sharedBy(all) ?? sharedBy(older);
  if (!shared) return undefined;
  const hour = minuteOf(shared.at(all[0]!)), { minutes } = openingOf(dateOf(before), usual, west), isAlone = minuteOf(shared.at(newest)) !== hour;
  if (shared.at === local && usual.some(({ parts }) => parts.some(({ start }) => start === hour))) return undefined;
  return { said: `${every}${isAlone ? " but the newest" : ""} stands at ${clockTime(Math.floor(hour))}${shared.on}, and the market opens at ${clockTime(minutes)}${shared.at === local ? "" : ` in ${zone}`}. ` +
    "A time counts as the moment at which a bar opens. If yours only marks the day, write the dates alone." };
}

/** Reads the dates of a file of days, row by row: from when each counts, and behind the last one what the result says of it. */
async function daysOf(path: string, dayIn: (line: string) => number | undefined, market: MarketClock, zone: string, firstRow: number, begins = "The days in your price file have no time") {
  const { text, usual, own } = dayHours(market);
  if (text !== "24x7" && usual.some(({ parts }) => parts.length === 0)) {
    throw new PriceFileError(`a day without a time counts from the opening of the market, and the hours "${text.slice(0, 80)}" can't be read. Write them as 0930-1600.`, firstRow);
  }
  const west = tzOffsetMs(Date.UTC(2025, 0, 6), zone) < 0;
  // A Sunday tells something where a Monday can open on Sunday, by the market's clock or in UTC: with a night, or in Sydney's summer.
  const opensBefore = [Date.UTC(2025, 0, 6), Date.UTC(2025, 6, 7)].some((monday) => {
    const { day, minutes } = openingOf(monday, usual, west);
    return day < monday || minutes * MINUTE < tzOffsetMs(monday, zone);
  });
  const cut = !opensBefore || usual.some(({ days, parts }) => days.includes("1") || parts.length === 0) ? undefined : await sundaysOf(path, dayIn);
  let last: number | undefined, example: { date: number; day: number; minutes: number; ms: number } | undefined;
  return {
    read(date: number, clock: ReturnType<typeof clockOf>, row: number): number {
      if (cut === "midnight") return date;
      const named = own.get(numberOf(date)), hours = named?.some(({ parts }) => parts.length > 0) ? named : usual;
      const { day, minutes } = cut ? openingOf(date + DAY, usual, west, date) : openingOf(date, hours, west, last);
      const wall = day + minutes * MINUTE;
      if (cut === "doubt") {
        throw new PriceFileError(`the file has Sundays, on which this market (${text}) has no trading day, and doesn't show whether it dates a day by the evening on which it ` +
          `opens or cuts it at midnight. Write the moment at which each bar opens, such as ${written(wall, tzOffsetMs(wall, zone))}.`, row);
      }
      const ms = clock(day, minutes * MINUTE) ?? wall - tzOffsetMs(day - DAY, zone); // the first moment behind an opening that the clocks skip
      last = date;
      if (example === undefined || (day < date && example.day === example.date)) example = { date, day, minutes, ms };
      return ms;
    },
    said(): string | undefined {
      if (cut === "midnight") return `${begins}. There are Sundays and Fridays among them, so they are cut at midnight, and each counts from midnight UTC.`;
      if (example === undefined || (example.day === example.date && example.minutes === 0 && zone === "UTC")) return undefined;
      const { date, day, minutes, ms } = example, wall = day + minutes * MINUTE, from = `${clockTime(minutes)} in ${market.timezone ?? zone}`;
      if (cut) return `${begins}. There are Sundays and no Fridays among them, so each stands for the trading day behind its date: ${dayText(date)} from ${dayText(day)} ${from}.`;
      if (day === date) return `${begins}, so each counts from the opening of the market: ${dayText(date)} from ${from}.`;
      return `${begins}, so each counts as a trading day from the opening of the market: ${dayText(date)} from ${dayText(day)} ${from}. ` +
        `If your file dates a day by the evening on which it opens, write the moment at which each bar opens, such as ${written(wall, wall - ms)}.`;
    },
  };
}

// ─── a whole file ─────────────────────────────────────────────────────────

/** The two spellings of a moment that the engine takes in a column `time`. */
const ENGINES_OWN = /^(\d{1,11}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2}))$/;
/** The columns that hold a time: the engine's in other capitals, TradingView's, a count since 1970 beside a date for people, and those of Yahoo's files. */
export const TIME_NAMES = ["timestamp", "time", "unix", "datetime", "date"];
/** The columns with a number. A volume may be missing. */
export const PRICE_NAMES = ["open", "high", "low", "close", "volume"];

/**
 * Whether the engine's own column holds what the engine takes it for. A number of twelve digits and more is one of milliseconds. A smaller one
 * is a moment of the years up to 1973, or one of today in seconds, and the steps from bar to bar tell which: in milliseconds each is whole minutes.
 */
function holdsMilliseconds(cells: string[]): boolean {
  const [first, ...more] = cells.map((cell) => (/^\d{1,15}$/.test(cell) ? Number(cell) : NaN));
  if (first === undefined || Number.isNaN(first)) return false;
  return first >= 1e11 || first < 1e8 || (more.length > 0 && [first, ...more].every((at, i, all) => i === 0 || (at - all[i - 1]!) % MINUTE === 0));
}
const FIRST_ROWS = 50;

/** Refuses a bar that doesn't come behind the one in front of it: the engine counts bars, and a person has lines. */
function inOrder(read: PriceTimes["read"]): PriceTimes["read"] {
  let before = -Infinity, shown = "";
  return (cell, row) => {
    const ms = read(cell, row);
    if (ms <= before) throw new PriceFileError(`the time "${cell.trim()}" doesn't come behind "${shown}" in the row in front of it. Sort the file by time, the oldest bar first and each bar once.`, row);
    [before, shown] = [ms, cell.trim()];
    return ms;
  };
}

/** A cell of the engine's own column. */
function milliseconds(cell: string, row: number): number {
  if (/^\d{1,15}$/.test(cell)) return Number(cell);
  throw new PriceFileError(`"${cell.slice(0, 40)}" in the column timestamp is no whole number of milliseconds since 1970.`, row);
}

/**
 * How the times of a file are read, by the form of its first row; undefined for a file without a column for them. The engine's own
 * `timestamp` goes before the others. Each cell is read as it is written.
 */
export async function timesOf(path: string, market: MarketClock): Promise<PriceTimes | undefined> {
  const head = await firstLine(path), names = cellsOf(head.replace(/^\uFEFF/, "")).map((one) => one.trim());
  const spelledAs = (time: string) => [time, "open", "high", "low", "close"].every((name) => names.includes(name)); // a release of the engine takes small letters alone
  const own = names.lastIndexOf("timestamp"), places = own >= 0 ? [own] : TIME_NAMES.map((name) => placeOf(head, name)).filter((at) => at >= 0), place = places[0];
  if (place === undefined) return undefined;
  const says = (cell: string): Said | undefined => (inMilliseconds && /^\d{1,15}$/.test(cell) ? { ms: Number(cell) } : whatItSays(cell, dayFirst, places.length === 1 && names.includes("time")));
  const cellAt = (line: string) => (cellsOf(line)[place] ?? "").trim();
  const cells: string[] = [];
  let row = 0, at = 0;
  search: for await (const lines of linesOf(path)) for (const line of lines) if (++at > 1 && line.trim() !== "") {
    if (cells.push(cellAt(line)) === 1) row = at;
    if (cells.length === (own >= 0 ? FIRST_ROWS : 1)) break search;
  }
  const first = cells[0] ?? "", inMilliseconds = own >= 0 && holdsMilliseconds(cells);

  const dayFirst = /^\d{1,2}([-/])\d{1,2}\1\d{4}/.test(first) ? await dayComesFirst(path, place) : undefined;
  const begins = says(first), inDays = begins !== undefined && "day" in begins && begins.time === undefined;
  const named = market.timezone ?? (market.coin ? "UTC" : undefined);
  const zoneFor = (row: number): string => {
    try {
      return canonicalTimezone(named ?? "UTC");
    } catch {
      throw new PriceFileError(`\`syminfo.timezone\` "${named}" is no time zone that is known, so its clock can't be read. Give its IANA name, such as America/New_York.`, row);
    }
  };
  const beside = inDays || named === undefined || begins === undefined ? undefined : await hourBesideDays(path, (line) => says(cellAt(line)), market, zoneFor(row));
  /** The day that a cell stands for, in a file of days. */
  const dayOf = beside?.dayOf ?? (inDays ? (said: Said) => ("day" in said && said.time === undefined ? said.day : undefined) : undefined);
  const days = dayOf && await daysOf(path, (line) => { const said = says(cellAt(line)); return said && dayOf(said); }, market, zoneFor(row), row, beside?.said);
  if (inMilliseconds && !days) return { place, asItCame: spelledAs("timestamp"), read: inOrder(milliseconds), said: beside?.said };
  let clock: ReturnType<typeof clockOf> | undefined;

  const withoutOffset = (cell: string, wall: number) => {
    const here = canonicalTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone), other = here === "UTC" ? "Asia/Taipei" : here;
    return `the time "${cell}" has no offset, so it doesn't say which moment is meant. Name the market's time zone in \`syminfo\`, such as \`"timezone": "America/New_York"\`, for a coin \`"timezone": "UTC"\`, ` +
      `and the times of the file count by its clock. Or write each with its offset: ${written(wall, 0)} if it is UTC, ${written(wall, tzOffsetMs(wall, other))} if it is the time of ${other}.`;
  };
  const read = (cell: string, row: number): number => {
    const said = says(cell.trim());
    if (said === undefined) {
      throw new PriceFileError(`the time "${cell.trim().slice(0, 40)}" can't be read. Write it as year, month, day, time and offset, such as 2025-12-01T13:15:00+08:00, or in seconds since 1970.`, row);
    }
    const day = dayOf?.(said);
    if (day !== undefined) return days!.read(day, clock ??= clockOf(zoneFor(row)), row);
    if ("ms" in said) return said.ms;
    if (said.time !== undefined && named === undefined) throw new PriceFileError(withoutOffset(cell.trim(), said.day + said.time), row);
    const zone = zoneFor(row), ms = (clock ??= clockOf(zone))(said.day, said.time ?? 0); // a day alone among times is its midnight
    if (ms !== undefined) return ms;
    throw new PriceFileError(`the clocks of ${zone} never show ${dayText(said.day)} ${clockTime((said.time ?? 0) / MINUTE)}: they are put forward in that night. So this file follows ` +
      `another clock than the market's. Write each time with its offset, such as ${written(said.day + (said.time ?? 0), 0)} if it is UTC.`, row);
  };
  return {
    // A file without rows goes on, too: the engine says so. In its own column it takes every number for milliseconds.
    place, asItCame: cells.length === 0 || (!days && own < 0 && spelledAs("time") && begins !== undefined && "ms" in begins && ENGINES_OWN.test(first)), read: inOrder(read),
    get said() {
      const all = [days?.said() ?? beside?.said];
      if (own >= 0 && !inMilliseconds && /^\d+$/.test(first) && begins !== undefined && "ms" in begins) {
        all.unshift(`The column timestamp of your price file holds seconds and not milliseconds, and was read so: ${first} is ${new Date(begins.ms).toISOString()}.`);
      }
      if (!days && begins !== undefined && "day" in begins && named !== undefined) {
        all.unshift(`The times in your price file have no offset, so they count by the market's own clock, ${named}. If the file follows another clock, write each time with its offset.`);
      }
      return all.filter((one) => one !== undefined).join(" ") || undefined;
    },
  };
}

/** Writes the file for the engine: the moments in its own column, the prices and the volume as they stand there, and every line in its place. */
export async function writeWithMoments(from: string, to: string, times: PriceTimes): Promise<void> {
  const head = await firstLine(from);
  const columns = PRICE_NAMES.map((name) => ({ name, place: placeOf(head, name) })).filter(({ place }) => place >= 0);
  const names = cellsOf(head).length;
  await rewrite(from, to, (line, row) => {
    if (row === 1) return ["timestamp", ...columns.map(({ name }) => name)].join(",");
    if (line.trim() === "") return "";
    const cells = rowOf(line, names, row);
    return [times.read(cells[times.place]!, row), ...columns.map(({ place }) => csvCell(cells[place]!.trim()))].join(",");
  });
}
