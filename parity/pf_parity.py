#!/usr/bin/env python3
"""Grade a TradingView "List of trades" export against PineForge's run of the
same Pine script, with the grader behind the published corpus figures.

Reads one JSON request on stdin and writes one JSON response on stdout. Exit 0
for every answer, including user errors ({"ok": false, ...}); non-zero only
when the driver itself fails.

The run is the corpus gate's: the script is transpiled and compiled the way
the release image's entrypoint.sh does it, then driven by the vendored
run_strategy.py (ctypes runner) in a subprocess, which windows the run on the
TradingView tape. vendor/verify_corpus.py analyze_strategy() grades it.
See README.md.
"""
from __future__ import annotations

import csv
import io
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from array import array
from bisect import bisect_right
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
VENDOR = HERE / "vendor"
sys.path.insert(0, str(VENDOR))

import verify_corpus as vc  # noqa: E402
from run_strategy import _VALIDATION_META_KEYS, _tf_seconds  # noqa: E402

GRADER_SHA256 = "f10f4f3cb0015313c19459e6e05be7c85cedb00bdba81c830cce888d26e9f276"
GRADER_SOURCE = "pineforge-engine v2.0.2 commit 99e74e6d9817e548975174a387fae9cc9068efe8 scripts/verify_corpus.py"

PREFIX = Path(os.environ.get("PINEFORGE_PREFIX", "/opt/pineforge"))
OUTPUT_CAP = 64 * 1024
MAX_TRADES_CSV_BYTES = 32 * 1024 * 1024
MAX_MISMATCHES = 50
TV_TIME_FORMAT = "%Y-%m-%d %H:%M"

# Keys of inputs.json that the harness or the grader reads. A Pine input with
# one of these titles would set a tier, a trim, a profile, a feed or a window
# there, so it stays out of that file (RUN hands it to the strategy).
RESERVED_INPUTS = frozenset(_VALIDATION_META_KEYS) | {
    "expected_tier", "validation_overrides", "parity_profile", "trim_bars",
    "warmup_bars", "notes", "tv_metrics_json", "ohlcv_end_ms",
    "runtime_overrides", "syminfo_overrides", "strategy_overrides",
    "engine_chart_timezone", "bar_ms", "_comment", "mintick", "point_value", "qty_step",
    "aux_security_finer_ohlcv_csv", "aux_security_finer_input_tf",
}
RUNTIME_KEYS = {"input_tf", "script_tf", "bar_magnifier", "magnifier_samples", "magnifier_dist"}
# The instrument spec the Worker resolves from the data API's catalog
# (pineforge-instrument/v1) and where each field goes in runtime_overrides; the
# harness (vendor/run_strategy.py inputs_run_kwargs) applies them in its own order.
# The response echoes the spec as applied_instrument: the image build checks that
# the engine library has every setter the harness applies it with.
INSTRUMENT_SCHEMA = "pineforge-instrument/v1"
INSTRUMENT_NUMBERS = ("qty_step", "mincontract", "mintick", "pointvalue")
INSTRUMENT_HOURS = ("session", "regular_hours")
INSTRUMENT_STRINGS = ("type", "currency", "basecurrency", "reason", "timezone", "session_kind", *INSTRUMENT_HOURS)
# Days off and days with other hours, in the engine's own form: the harness reads them as the release image does.
INSTRUMENT_DAYS = ("session_holidays", "session_corrections")
INSTRUMENT_SOURCE_STRINGS = ("kind", "venue", "symbol", "manifest_version", "syminfo_schema")
MAGNIFIER_DISTS = {"uniform", "cosine", "triangle", "endpoints", "front_loaded", "back_loaded"}
TIMEFRAME = re.compile(r"^(?:[1-9][0-9]{0,4}|[1-9][0-9]{0,3}[SDWM]|[SDWM])$")
# Environment the harness reads; the caller's values never reach the run.
HARNESS_ENV = ("PINEFORGE_RUN_MAGNIFIER_FEED", "PINEFORGE_RUN_MAGNIFIER_FEED_SHA256",
               "PINEFORGE_VERIFY_QTY_STEP", "PINEFORGE_RUN_SESSION_CALENDAR",
               "PINEFORGE_RUN_SESSION_CALENDAR_SHA256", "PINEFORGE_REQUESTS_ROOT",
               "PINEFORGE_RUN_REPORT_CHART_QUOTE", "PINEFORGE_RUN_REPORT_CHART_QUOTE_SHA256")

TIER_MEANING = {
    "excellent": "PineForge reproduces TradingView's trades: every check passes.",
    "strong": "Close to TradingView: small differences in count or prices.",
    "moderate": "Most trades reproduce, with real differences in some.",
    "weak": "Some trades reproduce; many differ or are missing.",
    "minimal": "Almost nothing lines up with TradingView's trades.",
    "anomaly": "A declared TradingView-side anomaly (test data only).",
    "engine_only": "Declared engine-only (test data only).",
    "missing": "A trade list was missing, so nothing was graded.",
}

# Zones tried by the timezone check: cities first, then whole-hour fixed offsets.
CANDIDATE_ZONES = (
    "UTC", "Europe/London", "Europe/Berlin", "Europe/Athens", "Europe/Moscow",
    "Asia/Dubai", "Asia/Tehran", "Asia/Kabul", "Asia/Karachi", "Asia/Kolkata",
    "Asia/Kathmandu", "Asia/Dhaka", "Asia/Yangon", "Asia/Bangkok", "Asia/Taipei",
    "Asia/Shanghai", "Asia/Hong_Kong", "Asia/Singapore", "Asia/Tokyo", "Asia/Seoul",
    "Australia/Darwin", "Australia/Adelaide", "Australia/Brisbane", "Australia/Sydney",
    "Pacific/Auckland", "America/St_Johns", "America/Halifax", "America/Sao_Paulo",
    "America/Argentina/Buenos_Aires", "America/New_York", "America/Chicago",
    "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage",
    "Pacific/Honolulu", "Pacific/Marquesas",
) + tuple(f"Etc/GMT{'+' if h > 0 else '-'}{abs(h)}" for h in range(-14, 13) if h)


class UserError(Exception):
    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind
        self.message = message


# --- request ------------------------------------------------------------

def _int(value, name: str, *, minimum: int | None = None) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) \
            or int(value) != value:
        raise UserError("bad_request", f"{name} must be an integer.")
    if minimum is not None and value < minimum:
        raise UserError("bad_request", f"{name} must be at least {minimum}.")
    return int(value)


def _fmt_ms(ms: int | None, tz=timezone.utc) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=tz).strftime(TV_TIME_FORMAT)


def resolve_timezone(name) -> tuple[str, object]:
    """The zone the grader is handed for `name`, and zoneinfo's own reading.

    Every release's grader understands UTC and names holding a "/". Some read
    anything else as Asia/Taipei without a word, so other spellings are mapped
    here or refused."""
    from zoneinfo import ZoneInfo
    if not isinstance(name, str) or not name.strip():
        raise UserError("bad_timezone", "chart_timezone is required: the IANA name of the "
                        "timezone TradingView printed the trade times in, e.g. Asia/Taipei.")
    name = name.strip()
    try:
        zone = ZoneInfo(name)
    except Exception:
        raise UserError("bad_timezone", f"'{name}' is not an IANA timezone name "
                        "(for example UTC, Asia/Taipei, America/New_York).")
    if name.lower() == "utc" or "/" in name:
        return name, zone
    probe = datetime(2024, 1, 1, tzinfo=timezone.utc)
    if all(zone.utcoffset(probe + timedelta(days=d)) == timedelta(0) for d in (0, 91, 182, 273)):
        return "utc", zone
    raise UserError("bad_timezone", f"Give '{name}' as an Area/City name "
                    "(for example Asia/Tokyo rather than Japan).")


def check_grader_zone(form: str, zone, instants: list[int]) -> None:
    """The grader's reading of `form` must have zoneinfo's UTC offsets at every
    row of the tape and every day of its span."""
    graded = vc.tv_tzinfo({"tv_trades_csv_tz": form})
    lo, hi = min(instants) - 86400, max(instants) + 86400
    for ts in sorted(set(instants) | set(range(lo - lo % 86400, hi + 86400, 86400))):
        at = datetime.fromtimestamp(ts, tz=timezone.utc)
        if graded.utcoffset(at) != zone.utcoffset(at):
            raise UserError("bad_timezone", f"The grader would read '{form}' with a different "
                            f"UTC offset than the timezone database at {at:%Y-%m-%d %H:%M} UTC.")


def grader_numeric_columns(header: list[str]) -> list[str]:
    """The columns verify_corpus.parse_trades reads with float(): size, P&L,
    P&L %, favorable and adverse excursion, in every spelling it accepts."""
    exact = {"Position size (qty)", "Size (qty)", "Qty", "Net P&L %", "Net PnL %", "MFE", "MAE"}
    prefixes = ("Net P&L", "Net PnL", "Favorable excursion", "Adverse excursion")
    return [h for h in header if h in exact or (
        not h.endswith(" %") and any(h == p or h.startswith(p + " ") for p in prefixes))]


def read_trades_csv(text) -> list[dict]:
    """Rows of a TradingView List of trades CSV, checked for what the grader reads."""
    if not isinstance(text, str) or not text.strip():
        raise UserError("bad_trades_csv", "tradingview_trades_csv is empty.")
    if len(text.encode("utf-8")) > MAX_TRADES_CSV_BYTES:
        raise UserError("bad_trades_csv", "The trade list is larger than 32 MiB.")
    reader = csv.DictReader(io.StringIO(text.lstrip("﻿")))
    header = [h for h in (reader.fieldnames or []) if h is not None]
    missing = []
    if "Trade #" not in header and "Trade number" not in header:
        missing.append("'Trade #' (or 'Trade number')")
    for col in ("Type", "Date and time"):
        if col not in header:
            missing.append(f"'{col}'")
    if not any(h == "Price" or h.startswith("Price ") for h in header):
        missing.append("'Price'")
    if missing:
        raise UserError("bad_trades_csv", "The trade list is missing these columns: " + ", ".join(missing)
                        + ". Export it from TradingView's Strategy Tester, List of trades, as CSV.")
    price_col = next(h for h in header if h == "Price" or h.startswith("Price "))
    numeric_cols = grader_numeric_columns(header)
    rows = []
    for line, row in enumerate(reader, start=2):
        if None in row or any(v is None for v in row.values()):
            raise UserError("bad_trades_csv", f"Row {line} does not have one cell per column.")
        number = row.get("Trade #") or row.get("Trade number")
        kind = str(row.get("Type") or "")
        try:
            n = int(number)
        except (TypeError, ValueError):
            raise UserError("bad_trades_csv", f"Row {line}: trade number '{number}' is not a whole number.")
        if not (kind.startswith("Entry") or kind.startswith("Exit")):
            raise UserError("bad_trades_csv", f"Row {line}: type '{kind}' is neither an Entry nor an Exit.")
        stamp = str(row.get("Date and time") or "")
        try:
            when = datetime.strptime(stamp, TV_TIME_FORMAT)
        except ValueError:
            raise UserError("bad_trades_csv", f"Row {line}: time '{stamp}' is not YYYY-MM-DD HH:MM.")
        if not 1900 <= when.year <= 2200:
            raise UserError("bad_trades_csv", f"Row {line}: time '{stamp}' is outside 1900-2200.")
        try:
            price = float(row[price_col])
        except (TypeError, ValueError):
            raise UserError("bad_trades_csv", f"Row {line}: price '{row[price_col]}' is not a number.")
        if not math.isfinite(price):
            raise UserError("bad_trades_csv", f"Row {line}: price '{row[price_col]}' is not a number.")
        for col in numeric_cols:
            raw = row.get(col)
            if raw is None or str(raw).strip() == "":
                continue
            try:
                value = float(raw)
            except (TypeError, ValueError):
                raise UserError("bad_trades_csv", f"Row {line}: {col} '{raw}' is not a number.")
            if not math.isfinite(value):
                raise UserError("bad_trades_csv", f"Row {line}: {col} '{raw}' is not a finite number.")
        rows.append({"n": n, "entry": kind.startswith("Entry"), "time": stamp})
    entries = {r["n"] for r in rows if r["entry"]}
    exits = {r["n"] for r in rows if not r["entry"]}
    if not entries & exits:
        raise UserError("no_closed_trades", "The trade list has no trade with both an entry and an exit row.")
    return rows


def bar_times(path):
    """The time of every bar in an OHLCV CSV, one by one; its header and the width of each row are checked on the way."""
    if not isinstance(path, str) or not path:
        raise UserError("no_bars", "ohlcv_csv_path is required.")
    p = Path(path)
    if not p.is_file():
        raise UserError("no_bars", f"No OHLCV file at {path}.")
    with p.open(encoding="utf-8", newline="") as f:
        header = f.readline().strip().split(",")
        need = ("timestamp", "open", "high", "low", "close", "volume")
        if any(c not in header for c in need):
            raise UserError("no_bars", "The OHLCV CSV header must hold "
                            "timestamp,open,high,low,close,volume (timestamp in epoch ms).")
        ti = header.index("timestamp")
        for number, line in enumerate(f, 2):
            if not line.strip():
                continue
            cells = next(csv.reader([line])) if '"' in line else line.split(",")
            if len(cells) != len(header):  # no cell is sure to stand under its own name
                why = ("There is a comma too many, as in 1,234.50, or a column has no name." if len(cells) > len(header)
                       else "The file ends in the middle of a row, or a comma is missing.")
                raise UserError("no_bars", f"Bars row {number}: it has {len(cells)} cells, and the first line names "
                                f"{len(header)} columns. {why}")
            try:
                ts = int(cells[ti])
            except ValueError:
                raise UserError("no_bars", f"OHLCV timestamp '{line.strip()[:40]}' is not epoch ms.")
            yield ts


def bar_ms(timeframe: str) -> int:
    """How long a bar of this timeframe is, 0 where that is unknown. It isn't measured: between any two bars of a file there can
    lie a night, closed days, a short first bar of the day or a change of the clock. A month has 28 days at least, and the
    harness takes it so."""
    seconds = _tf_seconds(timeframe)
    return (seconds if seconds >= 0 else int(timeframe.strip()[:-1] or 1) * 28 * 86_400) * 1000


def read_bars(path, start_ms: int | None, end_ms: int | None, timeframe: str) -> dict:
    """The bars inside [start, end] of the OHLCV CSV the run reads; `timeframe` is the one of this file."""
    first = last = None
    count = 0
    for ts in bar_times(path):
        if (start_ms is not None and ts < start_ms) or (end_ms is not None and ts > end_ms):
            continue
        first, last = ts if first is None else first, ts
        count += 1
    if not count:
        raise UserError("no_bars", "The OHLCV file has no bar inside the requested range.")
    return {"first_ms": first, "last_ms": last, "count": count, "interval_ms": bar_ms(timeframe)}


# --- how far a grade goes -------------------------------------------------

NEWEST_TRADES = 9000  # as many TradingView's chart page keeps of a strategy, the newest ones
COUNTED_BY_S = 45  # when the trades outside of a list have to be counted, from the start of the check
BEGAN_LATER = ("TradingView's backtest probably began later than the range start. Set the range start to its first bar; "
               "earlier trades change the position sizes.")


def may_be_cut(numbers: list[int]) -> str | None:
    """What in a trade list's own numbers says that its older trades may be missing; None where nothing does.
    It is a guess, so it makes a note and never moves a grade."""
    if min(numbers) > 1:
        return f"begins with trade {min(numbers):,}"
    trades = len(set(numbers))
    if trades in (NEWEST_TRADES, NEWEST_TRADES + 1):  # the one more is still open
        return f"has {trades:,} trades, as many as TradingView's chart page keeps"
    return None


def graded_range(rows: list[tuple], start_ms: int, end_ms: int | None, front_ms: int | None,
                 zone_name: str) -> tuple[int | None, dict, list]:
    """The range's end for the run (None: the list's last row), the stretch in which every trade of both sides counts, and
    what the user has to know of it. With a stated end that is the whole range, which never ends within the list; else it
    goes from the list's first entry to its last. `front_ms`: from when on trades count, where the user names it for a list
    that TradingView has cut. `rows`: number, entry or exit, and time (ms) of each row of TradingView's list."""
    from zoneinfo import ZoneInfo
    tz, entered = ZoneInfo(zone_name), [ms for _, entry, ms in rows if entry]
    if front_ms is not None and front_ms > max(entered):
        raise UserError("bad_range", f"compare_from ({_fmt_ms(front_ms, tz)}) leaves no trade of your list, whose last entry is at {_fmt_ms(max(entered), tz)}.")
    if end_ms is None:
        return None, {"from": max(min(entered), front_ms or 0), "to": max(entered)}, []
    last, said = max(ms for _, _, ms in rows), []
    if last > end_ms:
        said = [f"Your list goes on after the range end that you gave ({_fmt_ms(end_ms, tz)}), until {_fmt_ms(last, tz)}; so the comparison does, too."]
    return max(end_ms, last), {"from": max(start_ms, front_ms or 0), "to": max(end_ms, last)}, said


def without_trades(text: str, numbers: set[int]) -> str:
    """A trade list without the trades of these numbers."""
    if not numbers:
        return text
    head, *rows = csv.reader(io.StringIO(text.lstrip("\ufeff")))
    at = next(i for i, name in enumerate(head) if name in ("Trade #", "Trade number"))
    out = io.StringIO()
    csv.writer(out, lineterminator="\n").writerows([head, *(row for row in rows if row and int(row[at]) not in numbers)])
    return out.getvalue()


def entries(jail: Path) -> list[int]:
    """When the trades in the engine's list enter, in ms."""
    return [t.entry_time * 1000 for t in vc.parse_trades(jail / "engine_trades.csv", tz=timezone.utc)]


def keep_stretch(jail: Path, meta: dict, stretch: dict) -> None:
    """Leaves in the engine's list the trades that enter in the stretch that is graded, and tells the grader of it, so that
    every trade there counts on both sides, also before the first pair and after the last. The run has made the others, so
    the ones that stay have the sizes that they give."""
    path = jail / "engine_trades.csv"
    outside = {t.trade_num for t in vc.parse_trades(path, tz=timezone.utc) if not stretch["from"] <= t.entry_time * 1000 <= stretch["to"]}
    path.write_text(without_trades(path.read_text(encoding="utf-8-sig"), outside), encoding="utf-8")
    (jail / "inputs.json").write_text(json.dumps({**meta, "tv_served_range_ms": stretch}, indent=1), encoding="utf-8")


def entries_on_all_bars(jail: Path, meta: dict, command: list[str], last_ms: int, timeout_s: float, env: dict) -> list[int] | None:
    """When every trade enters that the strategy makes: one more run, for the harness writes only the trades that it
    compares. None where it takes too long or fails; the grade stands without it. It writes over the jail."""
    whole = {**meta, "tv_served_range_ms": {"from": meta["ohlcv_start_ms"], "to": last_ms}}
    (jail / "inputs.json").write_text(json.dumps(whole, indent=1), encoding="utf-8")
    code, _ = run_capped(command, timeout_s=timeout_s, cwd=jail, env=env)
    return entries(jail) if code == 0 else None


def end_of(bars: dict) -> int:
    """When the last of these bars is over."""
    return bars["last_ms"] + max(1, bars.get("interval_ms") or 0)


def beyond(rows: list[tuple], bars: dict) -> tuple[int, int]:
    """How many trades of TradingView's list begin before the first of these bars, and how many after the last. One that begins
    within them has its partner, also where its second row lies behind them: an exit, or the mark of a trade that is still open."""
    begin = [(n, ms) for n, entry, ms in rows if entry]
    return len({n for n, ms in begin if ms < bars["first_ms"]}), len({n for n, ms in begin if ms >= end_of(bars)})


def _no_match(count: int, which: str, where: str) -> str:
    return (f"the {which} trade of your list, which begins {where}, can't match" if count == 1 else
            f"the {which} {count:,} trades of your list, which begin {where}, can't match")


def seen_with_minutes(rows: list[tuple], bars: dict, bars_path, fine_path, start_ms: int, timeframe: str, zone_name: str) -> tuple[dict, list]:
    """The chart's bars that a run with the bar magnifier has computed, and what the user has to know of the others. On a
    chart below a day the run reads the minute bars in place of the chart's, so a bar without any isn't there for it. A bar
    of a day or longer without minute bars follows its own high and low."""
    from zoneinfo import ZoneInfo
    tz, length = ZoneInfo(zone_name), bar_ms(timeframe)
    days, opens = length >= 86_400_000, array("q", (ms for ms in bar_times(bars_path) if start_ms <= ms <= bars["last_ms"]))
    has_minutes = bytearray(len(opens))
    first = last = begins = ends = None  # of the file, and of its minutes that lie in a bar
    for ms in bar_times(fine_path):
        first, last = ms if first is None else first, ms
        bar = bisect_right(opens, ms) - 1
        if bar >= 0 and (ms < opens[bar] + length or (days and bar + 1 < len(opens))):
            has_minutes[bar] = 1
            begins, ends = ms if begins is None else begins, ms

    def at(ms: int) -> str:
        return _fmt_ms(ms, tz)

    if begins is None:
        raise UserError("no_bars", ("Your file of minute bars has no rows." if first is None else
                                    f"None of your minute bars lies in a bar of your chart: they go from {at(first)} to {at(last)}, and your chart from "
                                    f"{at(bars['first_ms'])} to {at(bars['last_ms'])}.") + " Pass minute bars from your first bar up to the end of your last bar.")
    computed = [bar for bar, has in enumerate(has_minutes) if has]
    left_out = [opens[bar] for bar in range(computed[0], computed[-1]) if not has_minutes[bar]]
    late_start, early_end = computed[0] > 0, computed[-1] < len(opens) - 1
    gap = left_out and (f"leave out the bar of your chart at {at(left_out[0])}" if len(left_out) == 1 else
                        f"leave out {len(left_out):,} bars of your chart between {at(left_out[0])} and {at(left_out[-1])}")
    seen = dict(bars) if days else {"first_ms": opens[computed[0]], "last_ms": opens[computed[-1]], "count": len(computed), "interval_ms": bars["interval_ms"]}
    if opens[computed[-1]] == seen["last_ms"] and ends + 60_000 < seen["last_ms"] + length:
        seen["minutes_end"] = at(ends)  # for the hints beside trades in this bar; a market's last bar of the day can be a short one, so by itself it says nothing
    if days:
        parts = [part for part in (late_start and f"begin at {at(begins)}", early_end and f"end at {at(ends)}", gap) if part]
        listed = " and ".join(filter(None, [", ".join(parts[:-1]), *parts[-1:]]))
        return seen, [f"Your minute bars {listed}. The bars of your chart that have none were filled by their own high and low, so fills inside them can "
                      "differ from TradingView's."] if parts else []
    early, late = beyond(rows, seen)
    said = []
    if late_start:
        said.append(f"Your minute bars begin at {at(begins)}, and your first bar at {at(bars['first_ms'])}. With the bar magnifier a run begins with the minute bars, so "
                    f"{_no_match(early, 'first', 'before them') if early else 'nothing before them was compared'}. "
                    "Pass minute bars from your first bar on to compare all of it.")
    if early_end:
        seen["lacks"] = "minute bars"  # what a trade needs that leaves behind the run's last bar: the prices go on there
        said.append(f"Your minute bars end at {at(ends)}, and your last bar begins at {at(bars['last_ms'])}. With the bar magnifier a run goes as far as the minute bars, so "
                    f"{_no_match(late, 'last', 'after them') if late else 'nothing after them was compared'}. "
                    "Pass minute bars up to the end of your last bar to compare all of it.")
    if gap:
        said.append(f"Your minute bars {gap}. With the bar magnifier a run leaves {'it' if len(left_out) == 1 else 'them'} out, too, so trades from there on can differ. "
                    "Pass minute bars without a gap to compare all of it.")
    return seen, said


def outside_the_prices(rows: list[tuple], bars: dict, zone_name: str) -> list[str]:
    """What the user has to know where the list begins before the prices or goes on after them."""
    from zoneinfo import ZoneInfo
    tz, (early, late) = ZoneInfo(zone_name), beyond(rows, bars)
    return ([f"The prices begin at {_fmt_ms(bars['first_ms'], tz)}, so {_no_match(early, 'first', 'before them')}. "
             "Give prices from the beginning of your test on TradingView."] if early else []) + (
            [f"The prices end at {_fmt_ms(bars['last_ms'], tz)}, so {_no_match(late, 'last', 'after them')}. "
             "Give prices up to the end of your test on TradingView."] if late else [])


def compared(rows: list[tuple], ours: list[int] | None, bars: dict, stretch: dict, *, whole: bool, zone_name: str, named: bool = False,
             left_out: int = 0, fetched: bool = False) -> tuple[dict, str, list]:
    """How far a grade goes: the facts, the words beside the tier, and the warnings. `rows`: the trades of TradingView's list
    that count, as in graded_range; `stretch`: where every trade counts, all of a stated range if `whole`; `ours`: when our
    trades enter on all the bars (ms), None where nobody could count them. `named`: the user has said from when on trades
    count, and `left_out` trades of the list lie before that. `fetched`: this server fetched the prices as far as the list
    goes, so nobody knows what the strategy does after it."""
    from zoneinfo import ZoneInfo
    tz, numbers = ZoneInfo(zone_name), [n for n, _, _ in rows]
    entered, times, trades = [ms for _, entry, ms in rows if entry], [ms for _, _, ms in rows], len(set(numbers))
    first, last = min(entered), max(entered)
    before = None if ours is None else sum(ms < first for ms in ours)
    after = None if ours is None or fetched else sum(ms > last for ms in ours)
    # A list that goes beyond the prices counts there, too.
    start, end = (max(stretch["from"], min(bars["first_ms"], first)), max(bars["last_ms"], *times)) if whole else (min(times), max(times))
    facts = {"from": _fmt_ms(start, tz), "to": _fmt_ms(end, tz), "timezone": zone_name, "whole_range": whole, "trades": trades,
             "trades_before": before, "trades_after": after, "last_bar": _fmt_ms(bars["last_ms"], tz)}

    def makes(count: int, where: str) -> list[str]:
        return [f"the {'one' if count == 1 else f'{count:,}'} that the strategy makes {where}"] if count else []

    long, them = f"from {facts['from']} to {facts['to']}", "it" if trades == 1 else "them"
    if whole:
        said, others = f"Compared: every trade {long}; your list has {trades:,}.", makes(sum(ms < stretch["from"] for ms in ours or []), "before that")
    else:
        said, others = f"Compared: the {'one trade' if trades == 1 else f'{trades:,} trades'} of your list, {long}.", makes(before or 0, f"before {them}") + makes(after or 0, f"after {them}")
    if left_out:
        others.append(f"the first {'one' if left_out == 1 else f'{left_out:,}'} of your list")
    if ours is None:
        others.append(f"what else the strategy does on these bars, which end on {facts['last_bar']}")
    elif fetched and not whole:
        others.append(f"what {'it' if before else 'the strategy'} does after {them}, for the prices that were fetched end there")
    if others:
        said += f" Not compared: {' and '.join(others)}."
    elif not whole:
        said += f" The strategy makes no other trade on these bars, which end on {facts['last_bar']}."

    warnings, cut = [], may_be_cut(numbers)
    if before and not named and cut:
        which, count, trade, were = ("The one trade", "counts", "a trade", "was") if before == 1 else (f"The {before:,} trades", "count", "trades", "were")
        # Where the cut went through the trades of one entry, the comparison can begin with the next one only.
        begins = first if ours.count(first) <= entered.count(first) else min((ms for ms in entered if ms > first), default=first)
        value = datetime.fromtimestamp(begins // 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        where, entry = ("", "that") if begins == first else (" in the middle of that trade", "the next")
        warnings.append(f"Your list {cut}, so its older trades may be missing. {which} that the strategy makes before the first entry in "
                        f"your list ({_fmt_ms(first, tz)}) " + (
                            f"{count} as {trade} that only PineForge has. If the list was cut{where}, compare from {entry} entry on: "
                            f'`"compare_from": "{value}"`.'
                            if whole else f"{were} compared with nothing."))
    elif before and not named:
        warnings.append(f"PineForge's run entered at {_fmt_ms(min(ours))} UTC, before TradingView's first entry at "
                        f"{_fmt_ms(first)} UTC: {BEGAN_LATER}")
    place, pass_end = f"after the last entry in your list ({_fmt_ms(last, tz)})", "Pass the last bar of your test on TradingView as " \
        "`range_end`: then every trade up to there counts."
    more = f"The strategy makes {'one more trade' if after == 1 else f'{after:,} more trades'} {place}" if after else None
    if whole and more:
        warnings.append(f"{more}. If your test on TradingView ended before the range end, pass its last bar as `range_end`.")
    elif more:
        warnings.append(f"{more}, and {'it was' if after == 1 else 'they were'} compared with nothing. {pass_end}")
    elif after is None and not whole:
        warnings.append(f"What the strategy does {place} was compared with nothing. {pass_end}")
    return facts, said, warnings


def _instrument_string(value, field: str, allow_empty: bool = False, limit: int = 64) -> None:
    if (not isinstance(value, str) or len(value) > limit or (not value and not allow_empty)
            or any(not 0x20 <= ord(c) <= 0x7E for c in value)):
        raise UserError("bad_request", f"instrument.{field} must be 1-{limit} printable ASCII characters.")


def check_instrument(spec) -> dict | None:
    """Validate the request's instrument spec; None when there is none."""
    if spec is None:
        return None
    if not isinstance(spec, dict) or spec.get("schema") != INSTRUMENT_SCHEMA \
            or not isinstance(spec.get("resolved"), bool):
        raise UserError("bad_request", f"instrument must be a {INSTRUMENT_SCHEMA} object.")
    for key, value in spec.items():
        if key in ("schema", "resolved"):
            continue
        if key in INSTRUMENT_NUMBERS:
            if (isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value)
                    or not 1e-12 <= value <= 1e12):
                raise UserError("bad_request", f"instrument.{key} must be a finite number within 1e-12..1e12.")
        elif key in INSTRUMENT_STRINGS:
            _instrument_string(value, key, limit=1024 if key in INSTRUMENT_HOURS else 64)  # hours may name each weekday's own
        elif key in INSTRUMENT_DAYS:
            if not isinstance(value, list):
                raise UserError("bad_request", f"instrument.{key} must be a list of days.")
        elif key == "source":
            if not isinstance(value, dict):
                raise UserError("bad_request", "instrument.source must be an object.")
            for sk, sv in value.items():
                if sk in INSTRUMENT_SOURCE_STRINGS:
                    _instrument_string(sv, f"source.{sk}", allow_empty=sk == "manifest_version")
                elif sk == "dropped":
                    if not isinstance(sv, list) or len(sv) > 16:
                        raise UserError("bad_request", "instrument.source.dropped must be a list of field names.")
                    for d in sv:
                        _instrument_string(d, "source.dropped[]")
                else:
                    raise UserError("bad_request", f"instrument.source.{sk} is not a known field.")
        else:
            raise UserError("bad_request", f"instrument.{key} is not a known field.")
    if spec["resolved"] and "qty_step" not in spec:
        raise UserError("bad_request", "instrument.qty_step is required when resolved.")
    return spec


def instrument_overrides(spec: dict | None) -> dict:
    """runtime_overrides entries for the instrument's grid, tick, point value, type, currencies and
    trading hours (no ticker / tickerid: the engine keeps its own defaults for them)."""
    if not spec:
        return {}
    ro = {k: spec[k] for k in ("qty_step", "mintick", "pointvalue", "type", "currency", "basecurrency",
                               "timezone", "session_kind", *INSTRUMENT_HOURS, *INSTRUMENT_DAYS) if k in spec}
    if "mincontract" in spec:
        ro["syminfo_metadata"] = {"mincontract": spec["mincontract"]}
    return ro


def harness_env(meta: dict) -> dict:
    """Where the harness finds the release image's run_json.py, with which it reads the lists of days. A run
    without such a list needs nothing of it."""
    named = meta.get("runtime_overrides") or {}
    return {"PINEFORGE_PARITY_HARNESS_DIR": str(PREFIX / "bin")} if any(key in named for key in INSTRUMENT_DAYS) else {}


def given_inputs(req: dict) -> dict:
    inputs = req.get("inputs") or {}
    if not isinstance(inputs, dict):
        raise UserError("bad_request", "inputs must be an object of Pine input title -> value.")
    for key, value in inputs.items():
        if isinstance(value, (dict, list)) or value is None:
            raise UserError("bad_request", f"Input '{key}' must be a string, number or boolean.")
    return inputs


def build_meta(req: dict, grader_tz: str) -> dict:
    inputs = given_inputs(req)
    overrides = req.get("strategy_overrides") or {}
    if not isinstance(overrides, dict):
        raise UserError("bad_request", "strategy_overrides must be an object.")
    runtime = req.get("runtime") or {}
    if not isinstance(runtime, dict):
        raise UserError("bad_request", "runtime must be an object.")
    unknown = sorted(set(runtime) - RUNTIME_KEYS)
    if unknown:
        raise UserError("bad_request", f"Unknown runtime setting(s): {', '.join(unknown)}.")
    timeframe = req.get("timeframe")
    if not isinstance(timeframe, str) or not TIMEFRAME.match(timeframe.strip()):
        raise UserError("bad_request", "timeframe must be a TradingView resolution such as 15, 60 or 1D.")
    meta = {key: value for key, value in inputs.items() if not key.startswith("tv_") and key not in RESERVED_INPUTS}
    meta["tv_trades_csv"] = "tv_trades.csv"
    meta["tv_trades_csv_tz"] = grader_tz
    meta["input_tf"] = str(runtime.get("input_tf") or timeframe.strip())
    meta["script_tf"] = str(runtime.get("script_tf") or timeframe.strip())
    meta["ohlcv_start_ms"] = req["range_start_ms"]
    if overrides:
        meta["strategy_overrides"] = dict(overrides)
    ro = {}
    if "bar_magnifier" in runtime:
        ro["bar_magnifier"] = bool(runtime["bar_magnifier"])
    if "magnifier_samples" in runtime:
        ro["magnifier_samples"] = _int(runtime["magnifier_samples"], "runtime.magnifier_samples", minimum=2)
    if "magnifier_dist" in runtime:
        dist = str(runtime["magnifier_dist"]).lower()
        if dist not in MAGNIFIER_DISTS:
            raise UserError("bad_request", f"runtime.magnifier_dist must be one of {', '.join(sorted(MAGNIFIER_DISTS))}.")
        ro["magnifier_distribution"] = dist.upper()
    ro.update(instrument_overrides(check_instrument(req.get("instrument"))))
    if ro:
        meta["runtime_overrides"] = ro
    return meta


# --- subprocess ---------------------------------------------------------

# Every child runs in its own session, so its whole subtree (g++ and its
# compilers, the harness and the user's .so inside it) is one process group the
# driver can kill. The driver kills and reaps those groups when it is told to
# stop (SIGTERM, SIGINT, SIGHUP) and on every exit path; on Linux each child also
# gets SIGKILL if the driver dies without doing so (PR_SET_PDEATHSIG).
_CHILDREN: set = set()
_PR_SET_PDEATHSIG = 1


def _prctl_pdeathsig(sig: int) -> None:
    if not sys.platform.startswith("linux"):
        return
    try:
        import ctypes
        ctypes.CDLL(None, use_errno=True).prctl(_PR_SET_PDEATHSIG, int(sig), 0, 0, 0)
    except Exception:
        pass


def _child_setup() -> None:
    _prctl_pdeathsig(signal.SIGKILL)


def kill_children() -> None:
    for proc in list(_CHILDREN):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    for proc in list(_CHILDREN):
        try:
            proc.wait(timeout=10)
        except Exception:
            pass
        _CHILDREN.discard(proc)


def _stop(signum, _frame) -> None:
    kill_children()
    raise SystemExit(128 + signum)


def run_capped(cmd: list[str], *, timeout_s: float, cwd: Path, env: dict | None = None,
               stdin_text: str | None = None) -> tuple[int | None, str]:
    """Run `cmd` in its own process group; keep the last OUTPUT_CAP bytes of its
    output; SIGKILL the group past `timeout_s`. Returns (exit code or None on timeout, output)."""
    proc = subprocess.Popen(cmd, cwd=str(cwd), env=env, start_new_session=True,
                            preexec_fn=_child_setup,
                            stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    _CHILDREN.add(proc)
    try:
        return _capture(proc, timeout_s, stdin_text)
    finally:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        proc.wait()
        _CHILDREN.discard(proc)


def _capture(proc, timeout_s: float, stdin_text: str | None) -> tuple[int | None, str]:
    tail = bytearray()

    def pump():
        while True:
            chunk = proc.stdout.read(65536)
            if not chunk:
                return
            tail.extend(chunk)
            if len(tail) > OUTPUT_CAP:
                del tail[:len(tail) - OUTPUT_CAP]

    reader = threading.Thread(target=pump, daemon=True)
    reader.start()
    if stdin_text is not None:
        try:
            proc.stdin.write(stdin_text.encode("utf-8"))
            proc.stdin.close()
        except BrokenPipeError:
            pass
    try:
        code = proc.wait(timeout=max(1.0, timeout_s))
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
        code = None
    reader.join(timeout=5)
    return code, tail.decode("utf-8", "replace")


# The transpile step of the release image's entrypoint.sh, verbatim.
TRANSPILE = """\
import sys
from pineforge_codegen import transpile
from pineforge_codegen.errors import CompileError

pine, out = sys.argv[1], sys.argv[2]
try:
    cpp = transpile(open(pine).read(), filename="strategy.pine")
except CompileError as e:
    sys.stderr.write(f"[pineforge] transpile error: {e}\\n"); sys.exit(5)
except Exception as e:  # syntax / unexpected — still a transpile failure
    sys.stderr.write(f"[pineforge] transpile error: {e}\\n"); sys.exit(5)
if out == "-":
    sys.stdout.write(cpp)
else:
    open(out, "w").write(cpp)
"""


# The harness, with the inputs of the request and no others: from inputs.json alone it would take one of its own keys, such as
# ohlcv_csv, for the script's input of that name.
RUN = """\
import json, os, sys

sys.path.insert(0, os.path.dirname(sys.argv.pop(1)))
import run_strategy as rs

with open(os.path.join(sys.argv[1], "given_inputs.json"), encoding="utf-8") as file:
    given = json.load(file)
rs.Strategy.corpus_inputs = lambda self, params, state=None: rs.corpus_input_values(given, declared_input_names=given)
sys.exit(rs.main())
"""


def compile_command(src: Path, so: Path) -> list[str]:
    """The compile line of the release image's entrypoint.sh."""
    return ["g++", "-std=c++17", "-O2", "-ffp-contract=off", "-fPIC", "-shared",
            f"-I{PREFIX}/include", "-I/usr/include/eigen3", str(src),
            "-Wl,--whole-archive", str(PREFIX / "lib" / "libpineforge.a"), "-Wl,--no-whole-archive",
            "-o", str(so)]


def last_lines(text: str, n: int = 12) -> str:
    return "\n".join(text.strip().splitlines()[-n:])


def refuse_unknown_inputs(given: dict, cpp: str) -> None:
    """The harness leaves out an input that the script doesn't have, and says nothing: the grade would be that of another run.
    The converter's C++ lists those that there are."""
    found = re.search(r"_pf_settings_inputs\(\) const \{\s*return \{(.*?)\n? *\};", cpp, re.S)
    try:
        own = [json.loads(title) for title in re.findall(r'^ *\{("(?:[^"\\]|\\.)*"), "', found[1], re.M)] if found else None
    except ValueError:
        own = None  # an escape that only C++ knows
    unknown = [name for name in given if own is not None and name not in own]
    if unknown:
        named = lambda names: ", ".join(f'"{name}"' for name in names)
        raise UserError("bad_request", f"The script has no input named {named(unknown)}, so nothing was compared. "
                        + (f"Its inputs are {named(own)}." if own else "It has no inputs."))


# --- mismatches -----------------------------------------------------------

def replay(jail: Path, meta: dict, tz, eng_raw_all=None) -> dict:
    """analyze_strategy's pairing steps, with its own functions."""
    tv_raw_all = vc.parse_trades(jail / str(meta.get("tv_trades_csv", "tv_trades.csv")), tz=tz)
    if eng_raw_all is None:
        eng_raw_all = vc.parse_trades(jail / "engine_trades.csv", tz=timezone.utc)
    distinct = vc.distinct_entry_fill_keys(tv_raw_all)
    marks, tv_raw, eng_raw = vc.pair_range_end_marks(tv_raw_all, eng_raw_all)
    tv = vc.consolidate_fragments(list(tv_raw), preserve_entry_keys=distinct)
    eng = vc.consolidate_fragments(list(eng_raw), preserve_entry_keys=distinct,
                                   identity_field="entry_identity")
    matched = vc.align_by_time(tv, eng)
    tv_cmp, eng_cmp = vc.trim_to_common_match_window(tv, eng, matched + marks)
    matched = vc.align_by_time(tv_cmp, eng_cmp)
    return {"tv": tv, "eng": eng, "matched": matched, "marks": marks,
            "tv_raw_all": tv_raw_all}


def matched_count_under(jail: Path, meta: dict, tz, eng_raw_all) -> tuple[int, int]:
    """Trades matched with the tape read in `tz`, and how many of them enter at
    the same minute on both sides (the match window absorbs a 1-hour error)."""
    r = replay(jail, meta, tz, list(eng_raw_all))
    pairs = r["matched"] + r["marks"]
    return len(pairs), sum(1 for t, e in pairs if t.entry_time == e.entry_time)


def trade_view(t, tz) -> dict:
    return {
        "trade": t.trade_num, "side": t.direction,
        "entry_time": datetime.fromtimestamp(t.entry_time, tz=tz).strftime(TV_TIME_FORMAT),
        "entry_price": t.entry_price,
        "exit_time": datetime.fromtimestamp(t.exit_time, tz=tz).strftime(TV_TIME_FORMAT),
        "exit_price": t.exit_price, "qty": t.qty, "pnl": t.pnl,
        "signal": t.entry_signal or None,
        "open_at_range_end": bool(t.open_mark),
    }


def pair_deltas(t, e, pnl_delta) -> dict:
    return {
        "entry": vc.relative_max(t.entry_price, e.entry_price),
        "exit": vc.relative_max(t.exit_price, e.exit_price),
        "pnl": pnl_delta,
        "qty": vc.relative_max(t.qty, e.qty),
        "entry_seconds": e.entry_time - t.entry_time,
        "exit_abs": e.exit_price - t.exit_price,
        "pnl_abs": e.pnl - t.pnl,
    }


def build_mismatches(result, rep: dict, thresh: dict, display_tz, edges: dict, better: dict | None,
                     eng_by_better: list | None, money_tick: float | None = None) -> tuple[list, dict, list]:
    warnings = []
    matched = rep["matched"]
    expected = result.matched_count - result.open_mark_pairs
    if len(matched) != expected:
        return [], {}, [f"The mismatch listing is left out: replaying the grader matched "
                        f"{len(matched)} trades, the grade matched {expected}."]
    tv_ids = {id(t) for t, _ in matched}
    eng_ids = {id(e) for _, e in matched}

    def key(t, e):
        return (t.trade_num, t.entry_time, e.trade_num, e.entry_time)

    # The grader's own per-pair P&L deltas (qty-normalized, exit-coupled), keyed
    # by trade: result.matched holds the grader's objects, not the replay's.
    pnl_by_pair = {}
    eligible = [(t, e) for t, e in result.matched if abs(t.pnl) >= vc.PNL_NEAR_ZERO_USD]
    if len(eligible) == len(result.pnl_deltas):
        pnl_by_pair = {key(t, e): d for (t, e), d in zip(eligible, result.pnl_deltas)}
    other_size = {key(*result.matched[m["pair_index"]]) for m in result.qty_mismatches
                  if m["pair_index"] < len(result.matched)}
    limits, money = price_limits(result), (result.grading_policy or {}).get("pnl_ticks")

    def off(name: str, tv_price: float, eng_price: float, share: float) -> bool:
        return abs(tv_price - eng_price) > limits[name] if name in limits else share >= thresh[name]

    def pnl_off(t, e, share: float) -> bool:
        if money and money_tick:
            return share * abs(t.pnl) > money["limit"] * money_tick * abs(e.qty)
        return share >= thresh["pnl"]

    items = []
    for t in rep["tv"]:
        if id(t) not in tv_ids:
            items.append({"kind": "unmatched_tradingview", "at": t.entry_time,
                          "tradingview": trade_view(t, display_tz), "pineforge": None,
                          "deltas": None, "hint": hint_unmatched(t, "tradingview", edges, better, eng_by_better)})
    for e in rep["eng"]:
        if id(e) not in eng_ids:
            items.append({"kind": "unmatched_pineforge", "at": e.entry_time,
                          "tradingview": None, "pineforge": trade_view(e, display_tz),
                          "deltas": None, "hint": hint_unmatched(e, "pineforge", edges, None, None)})
    deviating = 0
    for t, e in matched:
        pd = pnl_by_pair.get(key(t, e))
        if pd is None and abs(t.pnl) >= vc.PNL_NEAR_ZERO_USD:
            pd = abs(t.pnl - e.pnl) / abs(t.pnl)
        d = pair_deltas(t, e, pd)
        price_off = (off("entry", t.entry_price, e.entry_price, d["entry"])
                     or off("exit", t.exit_price, e.exit_price, d["exit"]))
        size_off = key(t, e) in other_size
        if price_off or size_off or pnl_off(t, e, pd or 0.0):
            deviating += 1
            hint = None
            if size_off:
                hint = (f"Position size differs by {vc.relative_max(t.qty, e.qty) * 100:.2g}%: check the order size, "
                        "initial capital, pyramiding settings and the range start.")
            elif not price_off:
                hint = "Same prices and size but the P&L differs: check commission and slippage."
            elif edges.get("last_ms") is not None and t.exit_time * 1000 >= end_of(edges):
                hint = f"TradingView's exit is after PineForge's last bar. Give {edges.get('lacks') or 'prices'} up to there."
            else:
                hint = minutes_end_in(t, edges)
            items.append({"kind": "deviating_pair", "at": t.entry_time,
                          "tradingview": trade_view(t, display_tz), "pineforge": trade_view(e, display_tz),
                          "deltas": d, "hint": hint})
    items.sort(key=lambda m: m["at"])
    for m in items:
        del m["at"]
    counts = {
        "unmatched_tradingview": sum(1 for m in items if m["kind"] == "unmatched_tradingview"),
        "unmatched_pineforge": sum(1 for m in items if m["kind"] == "unmatched_pineforge"),
        "deviating_pairs": deviating,
    }
    return items, counts, warnings


def minutes_end_in(t, edges: dict) -> str | None:
    """The hint beside a trade of TradingView's that begins or ends in the bar in which the minute bars stop."""
    if edges.get("minutes_end") and edges["last_ms"] in (t.entry_time * 1000, t.exit_time * 1000):
        return f"Your minute bars end at {edges['minutes_end']}, in a bar of this trade."
    return None


def hint_unmatched(t, side: str, edges: dict, better: dict | None, eng_by_better: list | None) -> str | None:
    ms = t.entry_time * 1000
    bar = edges.get("interval_ms") or 0
    if t.open_mark:
        return ("Still open at the range end on TradingView; PineForge has no open position "
                "to pair it with." if side == "tradingview" else
                "Still open at PineForge's last bar; TradingView has no open position to pair it with.")
    if edges.get("first_ms") is not None and ms < edges["first_ms"]:
        return "Entered before PineForge's first bar."
    if bar and edges.get("first_ms") is not None and ms <= edges["first_ms"] + 3 * bar:
        return "Entered within three bars of the range start: more history before the range may be needed."
    if edges.get("last_ms") is not None and ms >= end_of(edges):
        return "Entered after PineForge's last bar."
    if side == "tradingview" and (hint := minutes_end_in(t, edges)):
        return hint
    if better and eng_by_better is not None:
        shift = better["shift_seconds"]
        for e in eng_by_better:
            if (e.direction == t.direction and abs(e.entry_time - (t.entry_time + shift)) <= vc.MATCH_WINDOW_SECONDS
                    and abs(e.entry_price - t.entry_price) <= vc.entry_price_gate(t.entry_price)):
                return f"Lines up with a PineForge trade when the times are read in {better['zone']}."
    return None


# --- timezone -------------------------------------------------------------

def timezone_check(jail: Path, meta: dict, given_name: str, rep: dict, tv_count: int) -> tuple[dict, list]:
    warnings = []
    offsets = Counter(t.entry_time - e.entry_time for t, e in rep["matched"])
    out = {"given": given_name, "offset_mode_seconds": 0, "offset_mode_share": None,
           "better": None, "note": None}
    given_matched = len(rep["matched"]) + len(rep["marks"])
    if offsets:
        mode, n = offsets.most_common(1)[0]
        share = n / sum(offsets.values())
        out["offset_mode_seconds"] = mode
        out["offset_mode_share"] = share
        if mode != 0 and share > 0.5 and given_matched >= tv_count / 2:
            hours = mode / 3600
            out["note"] = (f"{'Every' if share == 1 else f'{share:.0%} of the'} matched trade"
                           f"{'' if share == 1 else 's'} sit{'s' if share == 1 else ''} "
                           f"{abs(hours):g} h {'later' if mode > 0 else 'earlier'} on TradingView than on "
                           f"PineForge: the chart timezone is probably off by {abs(hours):g} h.")
    # A candidate counts only when it matches `margin` more trades than the
    # given zone; when fewer than that are unmatched no zone can.
    margin = max(2, math.ceil(0.05 * tv_count))
    if tv_count - given_matched < margin and out["offset_mode_seconds"] == 0:
        return out, warnings
    from zoneinfo import ZoneInfo
    eng_raw_all = vc.parse_trades(jail / "engine_trades.csv", tz=timezone.utc)
    best = None
    for zone_name in CANDIDATE_ZONES:
        if zone_name == given_name:
            continue
        try:
            n, exact = matched_count_under(jail, meta, ZoneInfo(zone_name), eng_raw_all)
        except Exception:
            continue
        if best is None or (n, exact) > (best[1], best[2]):
            best = (zone_name, n, exact)
    if out["note"] and best and best[1] >= given_matched and best[2] > offsets.get(0, 0):
        out["note"] += f" Read in {best[0]}, {best[2]} trades enter at the same minute on both sides."
    if out["note"]:
        warnings.append(out["note"])
    if best and best[1] >= given_matched + margin:
        # Seconds to add to a time read in the given zone to read it in the better one.
        wall = datetime.fromtimestamp(rep["tv_raw_all"][0].entry_time, tz=timezone.utc).replace(tzinfo=None) \
            if rep["tv_raw_all"] else datetime.now(timezone.utc).replace(tzinfo=None)
        shift = int((vc.tv_tzinfo(meta).utcoffset(wall) - ZoneInfo(best[0]).utcoffset(wall)).total_seconds())
        out["better"] = {"zone": best[0], "matched": best[1], "matched_given": given_matched,
                         "shift_seconds": shift}
        warnings.append(f"Read in {best[0]}, {best[1]} trades match instead of {given_matched}: "
                        f"TradingView may have printed the times in {best[0]}. The tier above uses {given_name}.")
    return out, warnings


# --- checks ---------------------------------------------------------------

def pct(x: float) -> str:
    return f"{x * 100:g}%"


def price_limits(r) -> dict:
    """What the grader held the price gaps against, in price units; empty where it knew no tick size and judged shares."""
    return (r.grading_policy or {}).get("price_limits") or {}


def tick_check(name: str, share: float, ticks: float, excellent, strong, passed: bool) -> dict:
    """A check the grader made in ticks (of price, or of money for the trade's size); `value` stays the relative difference."""
    return {"name": name, "value": share, "ticks": ticks,
            "excellent": f"<= {float(excellent):g} ticks", "strong": f"<= {float(strong):g} ticks",
            "pass_excellent": passed, "pass_strong": ticks <= strong}


# Statistics the grader computes only when at least one trade lines up; its
# no-alignment return leaves them at their zero defaults, which are not measurements.
UNMEASURED_WITHOUT_ALIGNMENT = (
    "entry_p90", "exit_p90", "pnl_p90", "coverage", "unmatched_total", "coverage_tv_count",
    "gating_matched_count", "tv_gate_count", "eng_gate_count", "unmatched_in_window",
    "open_mark_pairs", "open_mark_pnl_cent_exact", "open_mark_pnl_max_abs_usd", "entry_p100",
    "exit_p100", "pnl_p100", "qty_p100", "pnlpct_p100", "mfe_p90", "mae_p90",
    "distinct_entry_mismatches",
)
NOT_MEASURED = "not measured: no trade lined up"


def every_trade_check(r) -> list[dict]:
    """Both lists trade by trade, which decides "excellent" since engine 2.1.0. `value` is the grader's own sentence: how
    many trades differ, and the first of them. No row from a grader that doesn't compare so."""
    compared = getattr(r, "every_trade", None)
    if compared is None:
        return []
    return [{"name": "every trade", "value": compared.said(), "different": len(compared.differences), "of": compared.tv_rows,
             "excellent": "the same trades", "pass_excellent": not compared.differences}]


def build_checks(r, thresh: dict) -> list[dict]:
    if r.no_aligned_trades:
        # The grader's no-alignment branch fills tv_count / eng_count (its common
        # window), count_delta and count_abs_delta, and nothing else.
        count = {"name": "trade count", "tradingview": r.tv_count, "pineforge": r.eng_count,
                 "value": r.count_delta, "abs": r.count_abs_delta,
                 "excellent": "exact (0)", "strong": f"< {pct(vc.STRONG_COUNT_DELTA)}",
                 "pass_excellent": r.count_ok, "pass_strong": r.count_delta < vc.STRONG_COUNT_DELTA}
        return [count] + [{"name": name, "value": None, "note": NOT_MEASURED}
                          for name in ("coverage", "entry price p90", "exit price p90", "P&L p90")]
    limits, money = price_limits(r), (r.grading_policy or {}).get("pnl_ticks")

    def price_check(name: str, key: str, share: float, tight, wide, wide_share: float, passed: bool) -> dict:
        if key in limits:
            ticks = limits[f"{key}_p90"] / limits[key] * float(tight)
            return tick_check(name, share, ticks, tight, wide, passed)
        return {"name": name, "value": share,
                "excellent": f"< {pct(thresh[key])}", "strong": f"< {pct(wide_share)}",
                "pass_excellent": passed, "pass_strong": share < wide_share}

    other_size = len(r.qty_mismatches)
    return [
        *every_trade_check(r),
        {"name": "trade count", "tradingview": r.tv_gate_count, "pineforge": r.eng_gate_count,
         "value": r.count_delta, "abs": r.count_abs_delta,
         "excellent": "exact (0)", "strong": f"< {pct(vc.STRONG_COUNT_DELTA)}",
         "pass_excellent": r.count_ok, "pass_strong": r.count_delta < vc.STRONG_COUNT_DELTA},
        {"name": "coverage", "value": r.coverage, "unmatched": r.unmatched_total,
         "of": r.coverage_tv_count,
         "excellent": f">= {pct(vc.COVERAGE_EXCELLENT)}",
         "strong": f">= {pct(vc.COVERAGE_STRONG)}",
         "moderate": f">= {pct(vc.COVERAGE_MODERATE)}",
         "pass_excellent": r.coverage_ok,
         "pass_strong": r.coverage >= vc.COVERAGE_STRONG},
        price_check("entry price p90", "entry", r.entry_p90, vc.STRICT_ENTRY_TICKS, vc.STRONG_ENTRY_TICKS,
                    vc.STRONG_ENTRY_DELTA, r.entry_ok),
        price_check("exit price p90", "exit", r.exit_p90, vc.STRICT_EXIT_TICKS, vc.STRONG_EXIT_TICKS,
                    vc.STRONG_EXIT_DELTA, r.exit_ok),
        tick_check("P&L p90", r.pnl_p90, money["p90"], money["limit"], vc.STRONG_PNL_TICKS, r.pnl_ok) if money else
        {"name": "P&L p90", "value": r.pnl_p90,
         "excellent": f"< {pct(thresh['pnl'])}", "strong": f"< {pct(vc.STRONG_PNL_DELTA)}",
         "pass_excellent": r.pnl_ok, "pass_strong": r.pnl_p90 < vc.STRONG_PNL_DELTA},
        # The grader counts a trade of another size like a missing one.
        {"name": "position size", "value": other_size,
         "excellent": "0 mismatches", "strong": f"< {pct(vc.STRONG_COUNT_DELTA)} of the trades",
         "pass_excellent": r.qty_ok,
         "pass_strong": other_size / max(r.tv_gate_count, r.eng_gate_count, 1) < vc.STRONG_COUNT_DELTA},
        {"name": "distinct entries", "value": r.distinct_entry_mismatches,
         "excellent": "0 mismatches", "pass_excellent": r.distinct_entry_identity_ok},
    ]


def build_metrics(r) -> dict:
    row = r.report_row()
    out = {k: v for k, v in row.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
    for k in ("coverage", "unmatched_total", "coverage_tv_count", "gating_matched_count",
              "tv_gate_count", "eng_gate_count", "tv_raw_count", "eng_raw_count",
              "unmatched_in_window", "open_mark_pairs", "open_mark_pnl_cent_exact",
              "open_mark_pnl_max_abs_usd", "entry_p100", "exit_p100", "pnl_p100", "qty_p100",
              "pnlpct_p100", "mfe_p90", "mae_p90"):
        out[k] = getattr(r, k)
    if r.no_aligned_trades:
        for k in UNMEASURED_WITHOUT_ALIGNMENT:
            if k in out:
                out[k] = None
    return out


def versions() -> dict:
    try:
        from importlib import metadata
        codegen = metadata.version("pineforge-codegen")
    except Exception:
        codegen = os.environ.get("PINEFORGE_CODEGEN_VERSION") or "unknown"
    return {"engine": os.environ.get("PINEFORGE_ENGINE_VERSION") or "unknown",
            "codegen": codegen, "grader": GRADER_SOURCE, "grader_sha256": GRADER_SHA256}


def engine_warnings(run_log: str) -> list:
    """What the engine noted of the run, as in a report's diagnostics.warnings: the harness prints it on one line."""
    lines = [ln for ln in run_log.splitlines() if ln.startswith("diagnostics.warnings: ")]
    try:
        notes = json.loads(lines[-1].partition(": ")[2]) if lines else []
    except ValueError:  # cut by the cap on the harness's print
        return []
    return notes if isinstance(notes, list) else []


def early_start_warnings(window_log: list[str]) -> list[str]:
    """The harness's word that its run traded before TradingView's did, as a warning on the range start."""
    return [f"PineForge's{line.removeprefix('emit-window: the').split(';')[0]}: {BEGAN_LATER}"
            for line in window_log if line.startswith("emit-window: the run entered at")]


def grader_hints(result) -> list[str]:
    """Why whole parts of the lists differ, in the grader's own words, for somebody who gives arguments and has no inputs.json."""
    hints = [h.replace('the "tv_trades_csv_tz" of inputs.json', "the `chart_timezone` that you gave") for h in getattr(result, "range_hints", [])]
    return [h for h in hints if "inputs.json" not in h]  # what the others say of the range, compared() says with this tool's arguments


# --- main -----------------------------------------------------------------

def grade(req: dict) -> dict:
    if not isinstance(req, dict):
        raise UserError("bad_request", "The request must be a JSON object.")
    called = time.monotonic()
    # Only a limit that somebody has set ends a check.
    deadline = called + (int(os.environ.get("PF_PARITY_TIMEOUT_MS") or 0) / 1000 or math.inf)
    pine = req.get("pine")
    if not isinstance(pine, str) or not pine.strip():
        raise UserError("bad_request", "pine is required: the Pine v6 source.")
    tv_text = req.get("tradingview_trades_csv")
    rows = read_trades_csv(tv_text)
    given_name, zone = resolve_timezone(req.get("chart_timezone"))
    passthrough = req.get("meta_passthrough")
    if passthrough is not None and not isinstance(passthrough, dict):
        raise UserError("bad_request", "meta_passthrough must be an object or null.")
    max_mm = req.get("max_mismatches", 10)
    max_mm = 10 if max_mm is None else min(MAX_MISMATCHES, _int(max_mm, "max_mismatches", minimum=0))
    range_end = req.get("range_end_ms")
    range_end = None if range_end is None else _int(range_end, "range_end_ms", minimum=1)
    front = req.get("compare_from_ms")
    front = None if front is None else _int(front, "compare_from_ms", minimum=1)
    warnings: list[str] = []

    if passthrough is None:
        if req.get("range_start_ms") is None:
            raise UserError("bad_request", "range_start_ms is required: the first bar of the backtest.")
        req = dict(req, range_start_ms=_int(req["range_start_ms"], "range_start_ms", minimum=1))
        meta = build_meta(req, given_name)
    else:
        meta = dict(passthrough)
        for key in ("aux_security_ohlcv_csv", "native_security_feeds", "tv_metrics_json"):
            if meta.get(key):
                raise UserError("bad_request", f"meta_passthrough key {key} is not supported.")
        meta["tv_trades_csv"] = "tv_trades.csv"
    grader_tz = vc.tv_tzinfo(meta)
    span_rows = [int(datetime.strptime(r["time"], TV_TIME_FORMAT).replace(tzinfo=grader_tz).timestamp())
                 for r in rows]
    check_grader_zone(meta["tv_trades_csv_tz"] if passthrough is None else
                      str(meta.get("tv_trades_csv_tz", "")) or "asia_taipei",
                      zone if passthrough is None else grader_tz, span_rows)
    first_entry_ms = min(int(datetime.strptime(r["time"], TV_TIME_FORMAT)
                             .replace(tzinfo=grader_tz).timestamp()) * 1000 for r in rows if r["entry"])
    start_ms = meta.get("ohlcv_start_ms")
    start_ms = None if start_ms is None else int(start_ms)
    if range_end is not None and start_ms is not None and range_end <= start_ms:
        raise UserError("bad_request", "range_end_ms must be after range_start_ms.")
    if start_ms is not None and first_entry_ms < start_ms:
        message = (f"TradingView's first entry ({_fmt_ms(first_entry_ms, grader_tz)} {given_name}) is before "
                   f"the range start ({_fmt_ms(start_ms, grader_tz)} {given_name}): set the range start to the first "
                   "bar of the TradingView backtest.")
        if passthrough is None:
            raise UserError("trades_before_range_start", message)
        warnings.append(message)
    listed, stretch, left_out = [(r["n"], r["entry"], ts * 1000) for r, ts in zip(rows, span_rows)], None, set()
    whole, fetched = range_end is not None, bool(req.get("bars_end_with_list"))
    if passthrough is None:
        range_end, stretch, said = graded_range(listed, start_ms, range_end, front, zone.key)
        warnings += said
        if whole:
            meta["tv_served_range_ms"] = {"from": start_ms, "to": range_end}  # of the run; the grade can begin later
        if front is not None:
            left_out = {n for n, entry, ms in listed if entry and ms < front}
            listed, rows = [row for row in listed if row[0] not in left_out], [r for r in rows if r["n"] not in left_out]
            tv_text, first_entry_ms = without_trades(tv_text, left_out), min(ms for _, entry, ms in listed if entry)
    bars_path = req.get("ohlcv_csv_path")
    bars = read_bars(bars_path, start_ms, max(ms for _, _, ms in listed) if fetched and not whole else range_end,
                     str(meta.get("input_tf") or req.get("timeframe") or ""))
    magnifier = req.get("magnifier_ohlcv_csv_path")
    if magnifier is not None and (not isinstance(magnifier, str) or not Path(magnifier).is_file()):
        raise UserError("no_bars", "magnifier_ohlcv_csv_path names no file.")

    workdir = req.get("workdir")
    jail = Path(tempfile.mkdtemp(prefix="pf-parity-", dir=workdir or None))
    try:
        meta["ohlcv_csv"] = str(Path(bars_path).resolve())
        (jail / "strategy.pine").write_text(pine, encoding="utf-8")
        (jail / "tv_trades.csv").write_text(tv_text.lstrip("﻿"), encoding="utf-8")
        (jail / "inputs.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
        if range_end is not None:
            (jail / "metrics.json").write_text(json.dumps(
                {"wsProvenance": {"requestedRange": {"to": range_end}}}), encoding="utf-8")
        try:
            vc.parse_trades(jail / "tv_trades.csv", tz=grader_tz)
        except Exception as e:
            raise UserError("bad_trades_csv", f"The grader cannot read the trade list: {e}.")

        env = {k: v for k, v in os.environ.items() if k not in HARNESS_ENV}
        code, out = run_capped([sys.executable, "-c", TRANSPILE, str(jail / "strategy.pine"),
                                str(jail / "generated.cpp")], timeout_s=deadline - time.monotonic(),
                               cwd=jail, env=env)
        if code is None:
            raise UserError("timeout", "Transpiling the script ran out of time.")
        if code != 0:
            raise UserError("transpile", last_lines(out).replace("[pineforge] ", "") or "Transpile failed.")
        if passthrough is None:
            refuse_unknown_inputs(given_inputs(req), (jail / "generated.cpp").read_text(encoding="utf-8"))
        code, out = run_capped(compile_command(jail / "generated.cpp", jail / "strategy.so"),
                               timeout_s=deadline - time.monotonic(), cwd=jail, env=env)
        if code is None:
            raise UserError("timeout", "Compiling the script ran out of time.")
        if code != 0:
            raise UserError("compile", "The generated C++ did not compile: " + last_lines(out, 8))
        if magnifier is not None:
            env["PINEFORGE_RUN_MAGNIFIER_FEED"] = str(Path(magnifier).resolve())
        env.update(harness_env(meta))
        if passthrough is None:
            (jail / "given_inputs.json").write_text(json.dumps(given_inputs(req)), encoding="utf-8")
        command = [sys.executable, *(["-c", RUN] if passthrough is None else []), str(VENDOR / "run_strategy.py"), str(jail),
                   "--so-name", "strategy.so", "--ohlcv", meta["ohlcv_csv"]]
        begun = time.monotonic()
        code, run_log = run_capped(command, timeout_s=deadline - begun, cwd=jail, env=env)
        took = time.monotonic() - begun
        if code is None:
            raise UserError("timeout", "The backtest ran out of time.")
        if code != 0:
            if "loop time limit exceeded" in run_log:
                raise UserError("timeout", "The backtest ran out of time: " + last_lines(run_log, 1))
            raise UserError("backtest", "The backtest failed: " + last_lines(run_log, 8))

        window_log = [ln.strip() for ln in run_log.splitlines()
                      if ln.strip().startswith(("range-end:", "emit-window:", "magnifier:"))]
        ours = None
        if passthrough is None:
            own = bars
            if magnifier is not None and any(ln.startswith("magnifier: declared: ") for ln in window_log):
                bars, said = seen_with_minutes(listed, bars, bars_path, magnifier, start_ms, meta["script_tf"], zone.key)
                warnings += said
            warnings += outside_the_prices(listed, own, zone.key)
            ours = entries(jail) if whole else None
            keep_stretch(jail, meta, stretch)
        result = vc.analyze_strategy(jail)
        thresh = vc.parity_for_profile(result.profile)
        display_tz = zone
        rep = replay(jail, meta, grader_tz)
        tz_info, tz_warnings = timezone_check(jail, meta, given_name, rep, len(rep["tv"]) + len(rep["marks"]))
        warnings += tz_warnings
        import run_strategy as rs
        range_end_found = rs._load_tv_range_end(jail, meta)
        eng_shifted = rep["eng"] if tz_info["better"] else None
        last_ms = bars["last_ms"] if range_end_found is None else min(bars["last_ms"], range_end_found[0])
        edges = {"first_ms": bars["first_ms"], "last_ms": last_ms, "interval_ms": bars["interval_ms"], "minutes_end": bars.get("minutes_end"), "lacks": bars.get("lacks")}
        ro = meta.get("runtime_overrides") or {}
        money_tick = ro["mintick"] * ro["pointvalue"] if "mintick" in ro and "pointvalue" in ro else None
        items, counts, mm_warnings = build_mismatches(result, rep, thresh, display_tz, edges,
                                                      tz_info["better"], eng_shifted, money_tick)
        warnings += mm_warnings
        if passthrough is not None:
            warnings.append("meta_passthrough: graded with the given inputs.json (test only).")
        early = [] if front is not None or may_be_cut([n for n, _, _ in listed]) else early_start_warnings(window_log)
        warnings += early
        warnings += grader_hints(result)
        scope = said = None
        if passthrough is None:
            # The second run counts trades and grades nothing, so it may not cost the answer: many assistants wait a minute for one.
            left = min((deadline - time.monotonic()) / 2, called + COUNTED_BY_S - time.monotonic())
            if not whole and took < left:
                ours = entries_on_all_bars(jail, meta, command, bars["last_ms"], left, env)
            scope, said, more = compared(listed, ours, bars, stretch, whole=whole, zone_name=zone.key, named=front is not None, left_out=len(left_out), fetched=fetched)
            warnings += [w for w in more if w not in early]
        report_start = first_entry_ms - (bars["interval_ms"] or 0)
        last_entry_ms = max(int(datetime.strptime(r["time"], TV_TIME_FORMAT)
                                .replace(tzinfo=grader_tz).timestamp()) * 1000 for r in rows if r["entry"])
        return {
            "ok": True,
            "tier": result.label,
            "tier_meaning": " ".join(filter(None, [TIER_MEANING.get(result.label), said])),
            "compared": scope,
            "profile": result.profile,
            "checks": build_checks(result, thresh),
            "metrics": build_metrics(result),
            "matched": result.matched_count,
            "unmatched_tradingview": counts.get("unmatched_tradingview"),
            "unmatched_pineforge": counts.get("unmatched_pineforge"),
            "deviating_pairs": counts.get("deviating_pairs"),
            "mismatches": items[:max_mm],
            "timezone": tz_info,
            "window": {
                "range_start": _fmt_ms(bars["first_ms"]),
                "range_end": _fmt_ms(range_end_found[0]) if range_end_found else None,
                "range_end_source": range_end_found[1] if range_end_found else None,
                "report_window": [_fmt_ms(bars["first_ms"]), _fmt_ms(bars["last_ms"])] if whole and passthrough is None else
                                 [_fmt_ms(report_start), _fmt_ms(last_entry_ms)],
                "timezone_of_times": "UTC",
                "harness_log": window_log,
            },
            "versions": versions(),
            "applied_instrument": check_instrument(req.get("instrument")) if passthrough is None else None,
            "engine_warnings": engine_warnings(run_log),
            "warnings": warnings,
        }
    finally:
        shutil.rmtree(jail, ignore_errors=True)


def main() -> int:
    import hashlib
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, _stop)
    # Linux: if whoever started the driver dies, the driver is told to stop.
    _prctl_pdeathsig(signal.SIGTERM)
    actual = hashlib.sha256((VENDOR / "verify_corpus.py").read_bytes()).hexdigest()
    if actual != GRADER_SHA256:
        sys.stderr.write(f"pf_parity: vendor/verify_corpus.py sha256 {actual} is not {GRADER_SHA256}\n")
        return 2
    try:
        req = json.loads(sys.stdin.read())
    except ValueError as e:
        print(json.dumps({"ok": False, "error": "bad_request", "message": f"The request is not JSON: {e}."}))
        return 0
    try:
        response = grade(req)
    except UserError as e:
        response = {"ok": False, "error": e.kind, "message": e.message}
    finally:
        kill_children()
    try:
        text = json.dumps(response, allow_nan=False)
    except ValueError:
        # A non-finite number reached the response: report it, never print NaN.
        text = json.dumps({"ok": False, "error": "internal",
                           "message": "The grade holds a value that is not a finite number."})
    sys.stdout.write(text + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
