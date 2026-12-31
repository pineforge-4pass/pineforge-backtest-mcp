# `@pineforge/backtest-mcp`

Self-contained stdio MCP server: an AI agent writes PineScript v6, and the
bundled `pineforge-release` image transpiles it to C++ and backtests it against
an OHLCV CSV (your own, of any market, or one fetched from Binance's public API) — all in one
container, in-process. **Fully local** — the image bundles the
[`pineforge-codegen`](https://github.com/pineforge-4pass/pineforge-codegen-oss)
transpiler, so Pine → C++ → backtest run with no host Docker daemon. **No API
key.** Your strategy source and CSVs never leave the machine; only the Binance
tools, and `check_tradingview_parity` when you pass no bars, make outbound requests
(public endpoints).

[![pineforge-backtest-mcp MCP server](https://glama.ai/mcp/servers/pineforge-4pass/pineforge-backtest-mcp/badges/card.svg)](https://glama.ai/mcp/servers/pineforge-4pass/pineforge-backtest-mcp)

![demo](assets/demo.gif)

## Tools

| name                   | runs on              | purpose                                                                  |
| ---------------------- | -------------------- | ------------------------------------------------------------------------ |
| `transpile_pine`       | in-process           | Pine v6 → C++ translation unit (transpile-only), and what the converter warns of |
| `list_engine_params`   | local (no I/O)       | Catalog of every `overrides` + `runtime` knob accepted by the backtests  |
| `backtest_pine`        | in-process           | Single backtest of a Pine source against an OHLCV CSV                    |
| `backtest_pine_grid`   | in-process           | Cartesian sweep of `inputs` × `overrides`: one transpile, then a compile and a backtest per combination |
| `check_tradingview_parity` | in-process (Binance public API only without your bars) | Grade your TradingView Strategy Tester export against PineForge's run of the same script, trade by trade |
| `fetch_binance_ohlcv`  | Binance public API   | Write a backtest-ready CSV from Binance spot or USDT-perp klines         |
| `binance_symbols`      | Binance public API   | List / filter Binance symbols (5-min in-process cache)                   |
| `list_coverage_topics` | local (no I/O)       | Every Pine v6 coverage topic with a one-line status + summary            |
| `check_pine_feature`   | local (no I/O)       | Look up whether a Pine identifier/namespace is supported in PineForge    |
| `get_coverage_topic`   | local (no I/O)       | Full detail + supported/partial/via_transpiler/unsupported lists for one topic |
| `engine_info`          | local (no I/O)       | Docker image only: mode, baked-in flag, the engine's `version` and the number of the `pineforge-release` image it came in (`release`) |

The table is the Docker image's tool list (11 tools). The [npm package](#npm--npx)
serves the first ten, plus `pull_engine_image` (`docker pull` the engine image) and
`check_engine_image` instead of `engine_info` (12 tools).

In `tools/list` every tool also has a title and the four MCP annotation hints
(`src/tool-meta.ts`). Read-only: the lookups and `check_tradingview_parity` (it
works in a temporary directory it deletes), and in the Docker image
`transpile_pine`. Not read-only: `backtest_pine` and `backtest_pine_grid` (a
report too large to return is written to a file), `fetch_binance_ohlcv` (writes
its CSV) and the two image tools; in the npm package also `transpile_pine`, since
there it and the backtests take an `image` that Docker pulls when missing.
Destructive: the tools that write a file at a path you name, since they replace a
file already there. Open-world: the tools that reach Binance's public API (the two
backtests do when you pass a `symbol`) or an image registry.

## Install

Runs over stdio as one container that has the engine in it; no API key is needed.
Load the image first, about 230 MB. The same line brings a newer one later; Docker
doesn't do that by itself:

```bash
docker pull ghcr.io/pineforge-4pass/pineforge-backtest-mcp:latest
```

Your MCP client starts the server with this line, which mounts the folder that holds
your CSVs at `/work`:

```bash
docker run --rm -i -v "${PWD}:/work" ghcr.io/pineforge-4pass/pineforge-backtest-mcp:latest
```

Only requirement: Docker. The server uses the network for one thing, what it asks
Binance for you: prices, and what its list says of a symbol. Where your own files are
all you need, add `--network=none`. Wire it into your MCP client below.

- The server works in the mounted folder: `btc.csv` and `/work/btc.csv` are the
  same file, and a report that is too long for an answer lies there. Without a
  mounted folder such a report goes with the container, and the answer says so.
- On Linux, add `--user "$(id -u):$(id -g)"`, or the server may not write into your
  folder. An answer whose file could not be written still has the summary, and says why.
- `-i` is required; never add `-t` — a TTY corrupts the stdio JSON-RPC stream.

The image's `:latest` and npm's `latest` always carry a stable release. A
`pineforge-release` prerelease (such as `1.0.0-rc.1`) produces a prerelease of this
server (`X.Y.Z-alpha.N`, `-beta.N` or `-rc.N`): the image `:vX.Y.Z-rc.N`, built FROM
that `pineforge-release` prerelease, and npm `@pineforge/backtest-mcp@next`, which,
like any npm install, runs the engine image named by `PINEFORGE_IMAGE`. Its default
is the immutable digest generated from that package's `release-lock.json`, including
the matching prerelease engine. Prereleases are not listed in the MCP Registry.
The first, 0.9.32-rc.1 on `pineforge-release`
1.0.0-rc.1, was published on 2026-09-30 (image `:v0.9.32-rc.1`, npm `next`).

### npm / npx

```bash
npx -y @pineforge/backtest-mcp@latest
```

With `@latest` each start takes the newest version. Without it an older npm, such as the
9.6.4 of Node 20.0, stays with the version that it loaded first. When your computer has no
network, npm tries for more than a minute before it starts the version that is there, and
your client may give up by then. For that time write
`npx -y --prefer-offline @pineforge/backtest-mcp@latest`: it starts at once.

Needs Node ≥ 20 and a running Docker daemon: each transpile and backtest is a
`docker run --rm --network=none` of the engine image (`PINEFORGE_IMAGE`, defaulting
to the digest in the installed package's `release-lock.json`). The first call loads that image if
it isn't there yet, and so does `pull_engine_image`. Paths are relative to the
server's working directory and, by default, confined to it (see
[Filesystem scope](#filesystem-scope)).

### Hosted (no-install) alternative

Want the fastest try with no Docker and no API key? Paste the Streamable HTTP
endpoint into any MCP client:

```
https://mcp.pineforge.dev/mcp
```

Tradeoff vs this repo: the hosted server is **metered** (100 calls of `backtest_pine`
and `check_tradingview_parity` together per week per IP, plus edge rate limits). It keeps
no prices of its own: you send it your price file, of any market and bar size, up to
50,000 bars; the file serves one run and is then deleted, after a day at the latest. Its
12 tools differ from this server's: no `transpile_pine`, no `backtest_pine_grid`, and a
run names the uploaded file instead of a CSV path. This local repo is **unmetered, runs
offline, keeps your files on your machine, and lets you run grid sweeps**. The hosted
service's source is private.

## Client configuration

Mount a directory at `/work`, and name the files in it (`btc.csv` or `/work/btc.csv`).
(`-i` is required; never add `-t` — a TTY corrupts the stdio JSON-RPC stream.)

### Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or
`%APPDATA%\Claude\claude_desktop_config.json` (Windows) and use an **absolute** host
path for the mount:

```jsonc
{
  "mcpServers": {
    "pineforge-backtest": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-v", "/absolute/path/to/your/data:/work",
        "ghcr.io/pineforge-4pass/pineforge-backtest-mcp:latest"
      ]
    }
  }
}
```

### Cursor

`.cursor/mcp.json` in the project (or `~/.cursor/mcp.json` for every project).
Cursor expands `${workspaceFolder}`:

```jsonc
{
  "mcpServers": {
    "pineforge-backtest": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-v", "${workspaceFolder}:/work",
        "ghcr.io/pineforge-4pass/pineforge-backtest-mcp:latest"
      ]
    }
  }
}
```

### Claude Code CLI

In the folder with your files, with the image loaded:

```bash
claude mcp add pineforge-backtest "--" docker run --rm -i -v "${PWD}:/work" ghcr.io/pineforge-4pass/pineforge-backtest-mcp:latest
```

On Windows type it in PowerShell; the older window, cmd, doesn't know `${PWD}`.

This client has the server in that folder alone. It waits 30 seconds for a server to
start, so without the image the first start can fail. If it says that the server
"already exists", type `claude mcp remove pineforge-backtest -s local` first.

## For AI agents — use via MCP

**The capability gap this closes.** A language model cannot accurately backtest a PineScript v6 strategy by reasoning about it. PineScript's series semantics, intrabar fill order, look-ahead rules, and `strategy.*` order/position logic do not reproduce from approximation, so a model that simulates a backtest in its head — or hand-rolls one in Python — will hallucinate trades and P&L and cannot guarantee TradingView parity. PineForge runs the actual deterministic C++ engine instead, graded trade-for-trade against TradingView's own trade lists.

**What was measured.** We ran more than 1,000 strategies on 11 markets and compared them with TradingView 11,080 times: every trade is the same. One comparison is one strategy on one market and timeframe: the trades of TradingView's list against PineForge's, on the same bars. 18 more had been set aside before 2.0.0 and are not counted; run again, every trade of theirs is the same as well, for 7 of them with the lists that TradingView gave on 26 December 2026. This says what was measured, not what any other script will do.

Measured on 2026-12-25 on release 2.0.2: baseline `pineforge-parity-baseline-20261225-release-tag-5739034d`, engine `99e74e6d9817e548975174a387fae9cc9068efe8`, codegen `09e93490ff424fb059eeed53724720be3703d130`, snapshot SHA-256 `5739034d467640208291810376f10068a3f9f5acb13fb4849bbf82d934fae8f6`. They stand in the release hub's [facts](https://github.com/pineforge-4pass/pineforge-release/blob/main/facts/facts.json) under `releases["2.0.2"].scoreboard`.

The tiers that `check_tradingview_parity` gives your own list stand [further down](#check_tradingview_parity--grade-your-tradingview-results). Its top tier, *excellent*, asks for a little less than the comparison above, where every single trade is the same.

**A PineScript backtest is computed external data, not stable knowledge** — it depends on the user's strategy source and their OHLCV, and it must be reproducible. That is a tool call, not a recall task.

**When these tools are the right fit.** `backtest_pine` (or `backtest_pine_grid` for a parameter sweep) covers the case where a user provides a PineScript v6 strategy and wants to backtest it, evaluate it, check whether it is profitable, count its trades, compute its P&L, or reproduce its TradingView results on specified OHLCV. `transpile_pine` covers the Pine → C++ conversion only. `check_tradingview_parity` covers the case where the user has TradingView's own trade list for a strategy and wants to know whether PineForge reproduces it, trade by trade. `fetch_binance_ohlcv` covers the case where the user names a symbol/timeframe but has not supplied a data file. These tools are not for explaining conceptually what a strategy does, editing Pine syntax, or giving trading or financial advice.

**Honest limits.** Offline; PineScript v6 only; needs Docker; PineForge implements a subset of Pine v6 (see [Coverage tools](#coverage-tools)). A backtest measures a strategy's historical behavior — it is not a prediction of future returns and not investment advice. Naive or approximated backtests routinely overstate profit (unmodeled slippage and commissions, fill-at-close assumptions, look-ahead bias); the value here is a deterministic, parity-validated run so a user can verify a strategy before risking capital.

**PineForge 2.0 gives a wrong value in some scripts, and the engine has no message for it.** This server looks for three such forms in your script. If it finds one, the first of the result's `warnings` says that the figures are probably wrong, names the line, and says how to write it so that it is right:

- A `request.security()` call asks for a single function of your script and nothing else, and that function reads a variable which the script changes from bar to bar: write what the function calculates into the call itself.
- A `request.security()` call stands in one arm of an `if` or a `switch` and reads a variable which only another arm changes: write the call above the block and use its value in the arm. There it reads the variable as it was above the block, as on TradingView: a `var` that only lines below change keeps its first value for the whole run. If you want the value that goes on, write the line that changes it above the call, too, together with its `if`.
- A setting bears one of Pine's own names, such as `month`, and a length is made of it: give the setting another name; its title can stay.

[The converter's public list](https://github.com/pineforge-4pass/pineforge-codegen-oss/issues/867) has a script for each, and the other forms that go wrong, which this server doesn't look for.

**What the converter itself warns of in your script** stands in `warnings`, too, each once, with its code, its lines and the converter's own explanation: `The converter's note PF-W2014 on line 6: request.security on line 5 reads 'level' before this if statement writes it. The request evaluates the variable's declaration on the requested bars. ...` The engine's image doesn't print these by itself, so the server asks it for them. If that fails, the run goes on, and `warnings` says that they could not be read.

**What is wrong in this server itself** stands in [its own list](https://github.com/pineforge-4pass/pineforge-backtest-mcp/issues/118), each point with the versions that have it and the way round it.

## `list_engine_params` — discover knobs

Free, local, zero-I/O catalog of every key accepted by `backtest_pine` /
`backtest_pine_grid`, split into two groups:

- **`strategy_overrides`** — the 9 `strategy(...)` header fields the runtime
  reads via `PINEFORGE_OVERRIDES`: `initial_capital`, `pyramiding`, `slippage`,
  `commission_value`, `commission_type` (`percent` / `cash_per_order` /
  `cash_per_contract`), `default_qty_value`, `default_qty_type` (`fixed` /
  `percent_of_equity` / `cash`), `process_orders_on_close`, `close_entries_rule`
  (`ANY` / `FIFO`).
- **`runtime_args`** — args to `run_backtest_full` (NOT part of the strategy()
  header): `input_tf`, `script_tf`, `bar_magnifier`, `magnifier_samples`,
  `magnifier_dist` (`uniform` / `cosine` / `triangle` / `endpoints` /
  `front_loaded` / `back_loaded`).

Each entry is `{key, type, enum?, description}`. Call this first to learn what
the engine accepts before composing a `backtest_pine` request.

## `backtest_pine` example

```jsonc
{
  "source": "//@version=6\nstrategy(\"sma cross\")\n...",
  "ohlcv_csv_path": "/work/bars.csv",

  // Optional: the instrument of the CSV (see "The instrument" below). A run uses what `syminfo`
  // states and nothing else: first of all the lot size and the tick size (the ones below are only
  // examples). Name a Binance symbol, and the result tells you what Binance's list has of it.
  "syminfo": { "qty_step": 0.001, "mintick": 0.01 },
  "symbol":  "BTCUSDT",            // + "market": "spot" (default) | "usdt_perp"

  // Optional: override Pine input.*() values without touching the source.
  // Keys = the second arg of input.*(...) (e.g. "Fast Length").
  "inputs":    { "Fast Length": 8, "Slow Length": 21 },

  // Optional: override strategy(...) header fields. Each key is typed —
  // call list_engine_params for the catalog.
  "overrides": {
    "initial_capital":    100000,
    "default_qty_type":   "percent_of_equity",
    "default_qty_value":  10,
    "commission_type":    "percent",
    "commission_value":   0.04,
    "slippage":           2,
    "pyramiding":         0,
    "process_orders_on_close": true,
    "close_entries_rule": "ANY"
  },

  // Optional: engine runtime args (NOT strategy() header). Use script_tf
  // to aggregate the input CSV into a coarser strategy timeframe — the
  // engine REJECTS script_tf finer than input_tf, and the tool call then
  // fails (isError) with the engine's own reason, as for any run it stops.
  "runtime": {
    "input_tf":          "15",
    "script_tf":         "60",
    "bar_magnifier":     true,
    "magnifier_samples": 8,
    "magnifier_dist":    "endpoints"
  },

  // Optional: where to write the full JSON report if it is too large to
  // return inline (see below). In Docker it lies in the folder that you mounted.
  "report_path": "report.json"
}
```

`inputs` is forwarded as the `PINEFORGE_INPUTS` env var to the engine,
`overrides` as `PINEFORGE_OVERRIDES`, and each `runtime` field as a separate
`PINEFORGE_INPUT_TF` / `PINEFORGE_SCRIPT_TF` / `PINEFORGE_BAR_MAGNIFIER` /
`PINEFORGE_MAGNIFIER_SAMPLES` / `PINEFORGE_MAGNIFIER_DIST` env var. Empty /
unset → defaults from `strategy.pine`, with `input_tf` auto-detected from the
gap between the first two CSV rows.

### The price file

`ohlcv_csv_path` names a CSV file whose first line names the columns, in any order. Three forms are read:

- `timestamp,open,high,low,close,volume`, with the open time of each bar in UNIX milliseconds;
- `time,open,high,low,close,Volume`, as TradingView writes it when you export a chart's data;
- either of them as a spreadsheet saves it as CSV: semicolons or tabs between the columns, a comma before the decimals,
  marks between the thousands, UTF-16. The workbook itself (`.xlsx`, `.xls`, `.ods`) is refused.

Capital letters make no difference, and the names may stand in angle brackets (`<CLOSE>`). The column of the times may also
be called `Date` or `Datetime`, as in Yahoo's files, or `Unix`, and `Date` and `Time` may be two columns. Other columns do no
harm, and the volume may be missing; the result says so if another column looks like it. The oldest bar comes first, and a
row that lies out of order is refused with its line. So is a number that can be read in two ways, such as `1,234` in a file
in which no other number shows which sign stands before the decimals. The column `time` can hold:

| `time` | how it is read |
|---|---|
| `1764599400`, `1764599400000` | seconds or milliseconds since 1970 |
| `2025-12-01T09:30:00-05:00`, `2025-12-01 14:30Z` | a date and time with its offset |
| `2025-12-01 09:30`, `202512010930`, `2025120109`, `12/01/2025 9:30 AM` | a date and time by the market's own clock: state its `timezone` in [`syminfo`](#trading-hours). A coin's is UTC |
| `2025-12-01`, `20251201` | a trading day, from the market's opening: state its `timezone` and `session`. A market with a night (`1700-1600`) opens on the evening before. A coin's day begins at midnight UTC. In a file of days whose times all stand at midnight or at the market's close they mean no more than the day, and are read so |

The result's `warnings` say how a time without an offset and a day alone were read. Where the file doesn't show which
moment is meant, it is refused: a time without an offset while no market is named, or `01/12/2025` in a file in which no
other date shows whether the day or the month comes first. An hour that the clocks show twice in autumn is taken in the
order of the rows. A futures or currency market opens on Sunday evening. If a file of days has Sundays and Fridays, its
days were cut at midnight, and each is read from midnight UTC. If it has Sundays and no Fridays, each row has the date of
the evening on which its trading day opened: Sunday's row is Monday. Everything else goes to the engine as it comes, and the engine says what is wrong with a file that it can't read.

**Coming from an earlier version.** Up to 0.9.55 `backtest_pine` and `backtest_pine_grid` read the first form alone, and
a sweep on a file that the engine can't read came back as a list of failed combinations. Now it ends with the engine's
answer. No tool read a CSV file as a spreadsheet saves it. `check_tradingview_parity` refused milliseconds in `time` and times without an offset, and took every day for one
that begins at midnight UTC and a missing volume for 0 (it is `na` now). It read two kinds of row that it refuses now: one
whose volume is a word, and one with more or fewer cells than the first line names, for a comma within a number
(`1,541,000`) moves every cell behind it.

### The instrument

The engine runs a strategy on the instrument's lot size (`qty_step`) and tick size
(`mintick`). Without a lot size it cuts an order down to six significant digits, and trades
can differ from TradingView's. So `backtest_pine` (and `backtest_pine_grid`, and
`check_tradingview_parity`) hands the engine the instrument: `qty_step` and `mincontract`
(the lot size), `mintick`, `pointvalue`, `type`, `currency`, `basecurrency`, and the market's
[trading hours](#trading-hours). `ticker` and `tickerid` are not applied (the engine keeps its
defaults).

**A run uses what you state, and nothing else.** You state it as `syminfo`: `qty_step` (or `mincontract`; each
defaults to the other) and, since the engine's default tick is 0.01, `mintick`; the rest where your script reads it.
What is known besides comes back in the result's `warnings`:

1. `symbol` (+ `market`). What Binance's public exchangeInfo says of a Binance symbol (tick size, type,
   currencies, point value) is told in the result, as the `syminfo` to pass on; no run uses it before you state
   it. It is the symbol's `PRICE_FILTER.tickSize`, `quoteAsset` and `baseAsset` (one request, cached for 5
   minutes; none when your `syminfo` has it all), with the type `crypto` and the point value 1. `market` is
   `spot` or `usdt_perp`; default: the market recorded in the CSV's sidecar when it names the same symbol, so a
   fetched perpetual stays a perpetual, else `spot`, and then the result says so (`market not given: spot assumed
   for <SYMBOL> (pass market "usdt_perp" for a USD-M perpetual)`). A `market` that disagrees with the sidecar is
   used, and the result says which one the CSV was fetched for.
2. Without `symbol`, the sidecar `<csv path>.instrument.json` that `fetch_binance_ohlcv` writes next to every
   CSV it fetches: the same is told from there. It is not read, with the reason in the result, if the CSV has
   changed since (its first or last bar, or its content).
3. Where no tick size is known at all and the prices in your file move in another step than 0.01, that step, as
   the line to pass on.

The lot size is not in that list: state it as `syminfo.qty_step` (a script on the symbol's chart on TradingView
reads it as `syminfo.mincontract`). Without one the result says so.

For example, `"symbol": "BTCUSDT", "market": "usdt_perp", "syminfo": {"qty_step": 0.001}` brings:

```text
Binance's public list (usdt_perp BTCUSDT) has price step 0.1, point value 1, type crypto, currency USDT, base
currency BTC. You have not stated that, so this run did not use it; for the price step it used 0.01, the engine's
own default, and rounded every fill to that. If it holds for your bars, pass `"syminfo": {"qty_step":0.001,
"mintick":0.1,"pointvalue":1,"type":"crypto","currency":"USDT","basecurrency":"BTC"}`.
```

**Coming from an earlier version.** Up to 0.9.52 a run took the tick size, type, currencies and point value of a
Binance symbol, or of the sidecar, by itself, and up to 0.9.51 the lot size of many symbols from a table. Now all of
it is yours to state. If a script of yours relied on that, add the `syminfo` that the result now gives you, and the
`qty_step` of then, to its calls: with the same numbers the runs are the same.

The result's `instrument` shows what the engine was handed, and `instrument_text` says the same in one line
(`BTCUSDT spot: lot size 0.001 (your syminfo), price step 0.01 (your syminfo), point value 1.`). **Unresolved**
(`"resolved": false`, with the `reason`) means that you stated no lot size: the run still goes ahead without a lot
grid, and `warnings` says so (`instrument grid unavailable for ... : order
quantity is not floored to a lot size but cut down to six significant digits, so trades can differ from
TradingView's`). If you stated nothing at all, nothing is handed over: the run
is the image's own, and `warnings` says `no instrument was applied: the engine ran with its defaults`.
A run is never refused, and never fails, for want of an instrument.

The instrument reaches the engine as one file, which the release image reads itself (`PINEFORGE_SYMINFO`).

**What the engine reports, and what its trades show.** The report beside `instrument` is the engine's own,
unchanged. In `applied_runtime.syminfo`, and so in `fingerprint.provenance.runtime`, the engine records the lot
size, the type, the currencies and the lists of days that it applied: runs on different ones never share a
fingerprint. What you don't find there, such as the tick size, was applied all the same, and two runs that differ
in that alone have the same fingerprint. When a recorded value is missing or
another one, the result says `the engine's report does not show ... of the instrument as applied`: the image
is too old to take it (with `PINEFORGE_IMAGE` or `image` you can name any). When trade quantities are not
multiples of the recorded lot size it says `the engine reported the lot size applied, but N of M trade
quantities are not multiples of it (an older engine ignores it)` (a lone range-end mark is not counted).

**TradingView's lot size, not the exchange's.** TradingView's `syminfo.mincontract` is
TradingView's own number, not a Binance field, and it is what TradingView floors an order to. For
most symbols it isn't Binance's `LOT_SIZE.stepSize`, so this server doesn't take that one in its
place. To read it, add this script to the symbol's chart on TradingView:

```pine
//@version=6
indicator("Lot size", precision = 8)
plot(syminfo.mincontract)
```

#### Trading hours

For a share, a future or a currency pair state its trading hours as well: `type`, `timezone` and `session`, for a
US share `"type": "stock", "timezone": "America/New_York", "session": "0930-1600"`. Without them the market counts as
one that trades round the clock, in UTC: its days, weeks and months are cut in the wrong place, `hour` and `dayofweek`
are UTC's, and the result says so. A script that asks for a US share's daily close, for example, would get it one bar
late: with the next day's first bar, not with the day's own last one. All of it for a US share, with its lot size and
price step: `"syminfo": {"type": "stock", "timezone": "America/New_York", "session": "0930-1600", "mintick": 0.01, "qty_step": 1}`.

| `syminfo` | what it is |
|---|---|
| `type` | the kind of market, as `syminfo.type` has it: `stock`, `fund`, `futures`, `forex`, `cfd`, `index`, `crypto`, ... Name it together with the hours: only then does a share's short day end with its last bar |
| `timezone` | the exchange's time zone (`syminfo.timezone`), such as `America/New_York` |
| `session` | the hours in that zone: `0930-1600` (Monday to Friday), `1700-1600` (the day begins on the evening before), `1700-1600:1234567` (with its days, 1 is Sunday) or `24x7` |
| `session_kind`, `regular_hours` | for a file with early and late trade: `extended`, and the hours without it, `0930-1600`; `session` is then what the bars cover, `0400-2000` |
| `session_holidays` | days off, such as `[20251127, 20251225]` in New York; a list for your market is on its exchange's page |
| `session_corrections` | days with other hours, such as `[[20251128, "0930-1300"], [20251224, "0930-1300"]]` in New York |

Give both lists for the whole run, or neither: without them the run can't tell a day off from a hole in your file, and a
day, a week or a month beside it can come late; with only some of the days named it can't tell which of the others were
off. The engine reads all of it as you wrote it. Where it can't read the hours, the time zone or a day, or where your bars
don't fit them, it says so: in the error, or in the result's `warnings` as `The engine's note ...`.

**Coming from an earlier version.** Up to 0.9.55 no tool took a market's hours: every market was open around the clock in
UTC. Once you name them, a script that reads days, weeks or months of such a market can give other trades.

#### The answer

Returns the standalone `pineforge-release` image's report JSON (`engine`, `input`,
`summary`, `trades`, `metrics`, `equity_curve`, `fingerprint`, `applied_inputs`,
`applied_overrides`, `applied_runtime`, `diagnostics`, `elapsed_seconds`) as its backtest
program, `pineforge-run`, prints it, plus this server's `instrument`, `instrument_text`, `warnings` (when there
are any) and `_meta`, inline when it serializes to at most 200,000 bytes:

```jsonc
{
  "instrument": { "resolved": true, "qty_step": 0.001, ..., "source": { "kind": "user", ... } },
  "instrument_text": "BTCUSDT spot: lot size 0.001 (your syminfo), price step 0.01 (your syminfo), ...",
  "engine": "pineforge",
  "summary": { "total_trades": 49, "net_pnl": -190.85, ... },
  "applied_inputs":    { "Fast Length": "8", "Slow Length": "21" },
  "applied_overrides": { "default_qty_value": "5" },
  "applied_runtime":   { "input_tf": "15", ..., "syminfo": { "qty_step": 0.001, "mincontract": 0.001, ... } },
  "trades": [ ... ],
  "equity_curve": [ ... ],
  "elapsed_seconds": 0.0042,
  "_meta": { "strategy_cpp_bytes": 5079, "image": "local" }   // npm/npx: the engine image name
}
```

A long run (3,000 hourly bars is enough) does not fit an MCP tool result. Then
the full report is written to `report_path` — default `pineforge-reports/backtest-<time>.json`
in the server's working directory — and the tool returns a compact result instead:

```jsonc
{
  "instrument": { ... }, "summary": { ... },
  "applied_inputs": { ... }, "applied_overrides": { ... }, "applied_runtime": { ... },
  "elapsed_seconds": 0.0008, "total_trades": 73,
  "report_path": "report.json", "report_path_in_container": "/work/report.json",
  "truncated": true, "note": "...", "_meta": { ... }
}
```

`report_path` is the file as you open it: its whole path with npm, its path in the mounted folder with Docker, and there
the whole path, too, if you name that folder: `-e PINEFORGE_HOST_WORKDIR="$PWD"`. It is `null` where the file could not be
written; the first entry of `warnings` says why. The inline limit is `PINEFORGE_MAX_INLINE_BYTES`.

**No tool writes over a file that this server hasn't made.** If one of yours has the name already, the report or the loaded
prices go into a free name beside it, and the answer names the file.

If no commission was paid, `warnings` says that the profit is before commission. A sweep says there, too, which of its
combinations gave the very same result.

A price file of a million bars or of ten million goes in the same way, by its path: the
server reads it piece by piece. Two lists of so long a run no longer pass through its memory:

- the equity curve, from about half a million bars on, is written only into a file that you
  name in `report_path`; without one, the result says that it is left out
  (`equity_curve_left_out`, with the number of points);
- the trades, from about a hundred thousand on, go straight into the report's file
  (`trades_left_out`, with their number).

Summary, metrics and what was applied are in the result as always. On a computer with 16
processors, ten million one-minute bars (500 MB) took 26 seconds and 121 MB of the server's
memory, a million took 8 seconds.

**Coming from an earlier version.** Up to 0.9.55 the Docker image worked in a folder of its own, `/app`: a file without
`/work/` in front of it was looked for there, and a report without a `report_path` was lost with the container, though the
answer said that it lay in your folder. Paths that begin with `/work/` mean what they meant.

## `backtest_pine_grid` — parameter sweep

Transpiles the Pine source **once** (locally, in-container), then compiles and
runs that C++ for each combination in the cartesian product of `inputs` ×
`overrides`: every combination is a fresh `g++` build of the same translation
unit, then its backtest. Returns a ranked list plus the top entry under `best`.

```jsonc
{
  "source": "//@version=6\nstrategy(\"macd\")\n...",
  "ohlcv_csv_path": "/work/bars.csv",

  // Each axis is {key: list-of-values}. All combinations are tried.
  "inputs": {
    "Fast Length": [8, 12, 19],
    "Slow Length": [21, 26, 39]
  },
  "overrides": {
    "default_qty_value": [1, 5],
    "commission_value":  [0.04]
  },

  // Optional knobs:
  "fixed_inputs":     { "Source": "close" },   // applied to every combo
  "fixed_overrides":  {},                      // typed strategy() overrides
  "runtime":          { "input_tf": "15",      // engine runtime args, fixed
                        "script_tf": "60" },   // across the sweep
  "max_combinations": 64,                      // a bound of your own: a bigger grid is refused before it runs; default none
  "concurrency":      2,                       // parallel runs: default 1, at most 8
  "include_trades":   false,                   // default false: omit per-trade lists
  "sort_by":          "net_pnl",               // net_pnl (default) | win_rate_pct | max_drawdown | total_trades
  "report_path":      "/work/grid.json"        // where an oversized sweep is written
}
```

The result has `total_combinations`, `succeeded`, `failed`, `sort_by`, `best`, and
`results` (successful runs ranked by `sort_by`, descending, then failures). A sweep
too large to return inline is written to `report_path` and the tool returns `best`,
the top 10 in `top_results`, `results_truncated` and `report_path`. A sweep may have any
number of combinations. While it runs it tells a client that asks for progress how many are
done, and it ends when the client cancels the call. An input that the script doesn't have ends
it with the names of those that it has.

## `check_tradingview_parity` — grade your TradingView results

Give it a Pine v6 script and TradingView's own Strategy Tester export for it. It
runs the script on the same market and window and grades the two trade lists
trade by trade with the engine's vendored `scripts/verify_corpus.py`.
Release updates with an engine parity identity fetch the files that the release
manifest's `engine.parity.payload_sha256` names from the pinned engine commit and
verify every one against it before replacing any vendor byte. Missing files,
failed fetches, malformed manifests and digest disagreements fail closed.
The offline driver continues to use the local grader, harness and feed derivation;
all the release's files are recorded in `parity/vendor/SHA256SUMS` after refresh.
See [the source statement and update contract](parity/README.md#vendored-files)
for this checkout's installed state and refresh status. Payload identity alone
is not a native-engine parity proof.

The harness CLI prints the engine failure code, but the parity tool does not yet return that code.

**The tool itself is checked, too.** On release 2.0.1 (2026-12-25) we called it over stdio with
only the inputs below, for the 283 strategies of our own set that these inputs can express:
each time it returned the recorded tier, *excellent*. Every release repeats this for a
stratified sample of 30.

```jsonc
{
  "pine": "//@version=6\nstrategy(\"my strategy\")\n...",
  // The name of the file that TradingView exports, its "List of trades" CSV or the Strategy
  // Tester XLSX report; or the CSV's text, or the XLSX base64-encoded (it starts with UEsDB).
  "tradingview_trades": "/work/trades.csv",
  "symbol": "BINANCE:ETHUSDT.P",          // TradingView ticker
  "timeframe": "15",                      // TradingView resolution: 1, 5, 15, 60, 240, 1D, ...
  "range_start": "2025-04-01T00:00:00Z",  // first bar TradingView computed (by the chart's clock unless an offset is given)
  "chart_timezone": "Asia/Taipei",        // the timezone TradingView printed the trade times in
  "syminfo": { "qty_step": 0.001 },       // the symbol's lot size (here only an example); the tool asks when it is missing

  // Optional:
  "range_end": "2025-10-01T00:00:00Z",    // the last bar of your test on TradingView; default: the export's last row
  "inputs": { "Fast Length": 8 },         // TradingView's Inputs tab, as in backtest_pine
  "strategy_overrides": { "commission_value": 0.04 },  // TradingView's Properties tab (list_engine_params)
  "runtime": { "bar_magnifier": true },   // list_engine_params runtime args
  "max_mismatches": 10,                   // mismatching trades to list: default 10, at most 50
  "ohlcv_csv_path": "/work/eth_15m.csv"   // or "ohlcv_csv": "<CSV text>": your own bars
}
```

| input | notes |
|---|---|
| `pine` | Pine v6 source |
| `tradingview_trades` | the "List of trades" CSV (columns `Trade number`, `Type`, `Date and time`, a `Price` column) or the XLSX report: the name of the file, by the [`backtest_pine` rules](#filesystem-scope), or the CSV's text, or the XLSX as base64 |
| `symbol` | TradingView ticker; required unless the XLSX states it or you pass bars |
| `timeframe` | TradingView resolution; required unless the XLSX states it |
| `range_start` | ISO 8601 date or datetime of the first bar of the backtest, by the chart's clock (`chart_timezone`) unless it has an offset; required unless the XLSX states it. The result says how it read each time (`times_read`) |
| `range_end` | the last bar of your test on TradingView, by the chart's clock (`chart_timezone`) unless it has an offset; a day alone is the whole of that day (today: until now); optional, but only with it is every trade of the range compared. Without it only the trades of your list are, and the result says how many the strategy makes before and after them (`compared.trades_before`, `compared.trades_after`), each compared with nothing. Prices that the server fetched itself end with your list, so what comes after it is `null` then |
| `compare_from` | only for a list that has lost its older trades (TradingView's chart page keeps the newest 9,000): its first entry, ISO 8601, by the chart's clock (`chart_timezone`) unless it has an offset. With `range_end` every trade from there on is compared, and the run still begins at `range_start`. Where a list may have been cut, `warnings` says so and names the value |
| `chart_timezone` | IANA name of the timezone the trade times are printed in (`UTC+8` style offsets are accepted); required unless the export states it; TradingView's "Exchange" setting is not guessed |
| `inputs`, `strategy_overrides`, `runtime` | optional, the same keys as `backtest_pine` |
| `max_mismatches` | optional, default 10, at most 50 |
| `syminfo` | what you state of the instrument (`qty_step`, `mintick`, ..., and the [trading hours](#trading-hours) of a market that closes), as in `backtest_pine`: beside what your XLSX report states, all that the run uses. The tool asks for the lot size and the price step where they are missing |
| `ohlcv_csv` / `ohlcv_csv_path` | your bars, so any market works: `timestamp,open,high,low,close,volume` (epoch ms) or TradingView's chart export `time,open,high,low,close,Volume`, with its times as in [the price file](#the-price-file); paths follow the [`backtest_pine` rules](#filesystem-scope) |
| `magnifier_ohlcv_csv` / `magnifier_ohlcv_csv_path` | optional 1-minute bars for a declared bar magnifier, covering the first chart bar's open through the last chart bar's close: on a chart below a day the check goes only as far as they do, and says so; same formats, limits and path rules as `ohlcv_csv` / `ohlcv_csv_path` |

**Coming from an earlier version.** Up to 0.9.53 a time without an offset in your price file (`2025-12-01T13:15:00`)
was read by the clock of the computer that the server ran on, so on another computer the same file got another grade.
Now it counts by the `timezone` that you state in `syminfo`, a coin's by UTC. Where you state none it is refused, on a
computer whose clock is UTC, too, and the refusal shows the time as it has to be written: with its offset (`+08:00`, or
`Z` for UTC). TradingView's own chart export has always had one, or seconds since 1970.

Up to 0.9.55 a check left out every trade that the strategy makes before the first or after the last entry of your list, with
`range_end`, too, and said nothing of it: a list of three trades could be "excellent" for a year with 17. Now a stated range
is graded whole, so the same call can give a lower tier. Without one the first and the last trade of your list count like every
other; a list whose last trade had no partner could be "excellent".

Up to 0.9.55 `range_start` and `range_end` without an offset were UTC. Times without an offset are the chart's now, like the
times in your list, and the result says how it read each one. A day alone as `range_end` was its beginning, so the last day was
left out; it is the whole of that day now, and today is taken until now. To keep the old reading, name the time and write `Z`
behind it (`2025-04-01T00:00:00Z`), or write `2025-04-01Z` for the beginning of that day.

**Limits** (refused with a plain error above them):

| what | limit |
|---|---|
| `tradingview_trades` | 33,554,432 characters (32 × 1024²) as passed; the trade list the grader reads (the CSV, or the one rebuilt from the XLSX) at most 32 MiB of UTF-8 and 400,000 rows |
| XLSX report | each decompressed part at most 64 MiB, all parts together at most 128 MiB; a sheet at most 400,000 rows and 256 columns; the sheets read (List of trades and Properties) at most 8,000,000 cells together, counting the empty cells inside each row; at most 2,000,000 shared strings |
| `ohlcv_csv` | 67,108,864 characters (64 × 1024²) |
| `ohlcv_csv_path` | no limit; the file is read piece by piece |

There is no quota, no limit on a script's length, on the bars or on the time that a check
takes, and no history window: the range is limited only by the bars you pass, or by those
that Binance has. A limit of your own on the time is `PINEFORGE_PARITY_TIMEOUT_MS`.

**Bars.** Your `ohlcv_csv` / `ohlcv_csv_path` when given. Otherwise `BINANCE:<SYMBOL>`
is fetched as Binance spot klines and `BINANCE:<SYMBOL>.P` as USDT-M perpetual klines,
from the public API. Any other symbol without bars is an error
that asks for them. Scripts declaring `use_bar_magnifier = true` also fetch 1-minute
bars through the last chart bar's close when the chart is
one the harness magnifies (coarser than 1 minute, at most 1 day) and
`runtime.bar_magnifier` is not `false`. With your own
bars, optionally pass `magnifier_ohlcv_csv` / `magnifier_ohlcv_csv_path`; if the script
declares the magnifier but runs without one, the result warns that fills inside bars
may differ from TradingView's.

**Instrument.** The run applies the lot size and the tick size that you state in `syminfo`, as
[`backtest_pine` does](#the-instrument). Where one is missing, the tool runs nothing and answers
`facts_needed` with the steps in which your list's sizes and your bars' prices move, as the `syminfo`
to pass on if they are the symbol's. For `BINANCE:<SYMBOL>` and `BINANCE:<SYMBOL>.P` that line also has
what Binance's public exchangeInfo says of the symbol (price step, type, currencies, point value); with
your own bars and no ticker, what the sidecar next to your bars file says. For example:

```jsonc
{
  "ok": false,
  "error": "facts_needed",
  "message": "This check needs the symbol's lot size and price step and uses only what you say. The sizes in your trade list are multiples of 0.001 and the prices of your bars are multiples of 0.0005. ...",
  "syminfo": { "qty_step": 0.001, "mintick": 0.0005 }
}
```

It doesn't take them by itself: a number read out of the list that is being checked could hide the very
difference you are looking for. A list without a size column shows no lot size. Then the check runs, the engine
floors no order, and the result warns. The result shows what was applied under `applied_instrument` (and in one
text line, `Instrument: ...`); the same instrument goes to the grading core as request key `instrument`.

**XLSX report.** The "List of trades" sheet is read as the CSV would be (Excel dates
become `YYYY-MM-DD HH:MM`). The "Properties" sheet supplies the symbol, timeframe,
date range, initial capital, order size, pyramiding, commission, slippage and the fill
options it states; you can pass the same settings explicitly, but a value that
disagrees with the export is an error naming both. It also states the price step, the point
value and the currency of the symbol, so that only the lot size is left to say; your `syminfo` goes before
them, and they go before Binance's list. Strategy inputs listed in the
export are reported, not applied: pass `inputs` for any you changed. TradingView does
not document this layout, so sheet and key names are matched loosely and unknown keys
are ignored.

**Result.** A plain-text block and the same data as JSON (`structuredContent`): the
tier, what it means and which trades it covers (`compared`), every check with its value and thresholds, how many trades
matched and how many are TradingView-only or PineForge-only, the warnings, the first mismatches side
by side with a hint where the data shows one (window edge, a position open at the range
end, size, commission or slippage, timezone), a timezone check, the window, and the
engine, codegen and grader versions. Trades pair when they have the same direction, an
entry at the same minute and an entry price within 0.15 %. If another timezone matches
clearly more trades, the result says so; the tier stays the one under the timezone you gave.

**Tiers**, as `verify_corpus.py` of v2.0.0 grades them. Count Δ is the trades that only one
side has, over the longer list; the p90 values are 90th percentiles over matched trades;
coverage is matched trades over all closed TradingView trades. A trade of another size
(more than half a lot apart) counts like a missing one, in count Δ and in coverage. Prices
are judged in ticks, and a profit in what a tick is worth for the trade's size.

| tier | rule |
|---|---|
| excellent | no trade on one side only and none of another size; entry price, exit price and P&L p90 at most half a tick; where TradingView shows several entries at one time and price, PineForge has as many |
| strong | coverage ≥ 95 %; count Δ < 6 %; entry price p90 at most 5 ticks; exit price p90 at most 25 ticks; P&L p90 at most 50 ticks |
| moderate | coverage ≥ 75 % and at least 90 % of TradingView's trades matched |
| weak | at least one trade matched |
| minimal | no trade matched |

Where the lot size, the tick size or the point value is not known, sizes have to be equal and
prices and profits are judged as shares: < 0.01 %, < 0.01 % and < 1 % for excellent, < 0.1 %,
< 0.5 % and < 100 % for strong. Each result names the rule it used, check by check.
Method: <https://pineforge.dev/en/methodology/>.

**Retention.** Everything runs on your machine; market data is fetched from Binance
only when you do not pass bars. The script and the trade list, and bars that had to
be converted or fetched, go to temporary folders that are deleted when the check
ends. With npm/npx the check runs in
the engine image (`docker run --network=none`, the grading core and your bars mounted
read-only).

## `fetch_binance_ohlcv` — pull market data

Writes a backtest-ready CSV (header `timestamp,open,high,low,close,volume`,
timestamp = open time in UNIX ms UTC) from Binance's public endpoints. No
auth required. Requests > 1000 bars are paginated
automatically. `output_path` follows the same rules as `ohlcv_csv_path`: in Docker
it counts from the folder mounted at `/work`; with npx it must stay inside the working
directory unless `PINEFORGE_ALLOW_ANYWHERE=1`.

```jsonc
{
  "symbol":      "BTCUSDT",
  "interval":    "15m",          // 1s (spot only), 1m, 3m, 5m, 15m, 30m, 1h, 2h, 4h, 6h, 8h, 12h, 1d, 3d, 1w, 1M
  "market":      "spot",         // default; or "usdt_perp" for USDT-margined perpetual futures
  "limit":       672,            // at most so many bars; > 1000 paginates
  "output_path": "/work/bars.csv"
  // Optional: "start_time" / "end_time" in UNIX ms UTC. With both, the default limit is the whole
  // range between them, however long it is; else 1000 bars.
}
```

Ready files of many markets are on <https://pineforge.dev/markets>, each with its days off as `NAME.json`.

It also writes `<output_path>.instrument.json`: the symbol's tick size and currencies from Binance's
public exchangeInfo. `backtest_pine` and `check_tradingview_parity` tell you of it when you bring that
CSV, and use none of it before you state it (see [The instrument](#the-instrument)); the result's
`instrument` and `instrument_path` show it, and a `warnings` entry gives it as the `syminfo` to pass on.
The lot size is not in it. If exchangeInfo cannot be read the CSV is still
written, `instrument` says why and a `warnings` entry says what to pass to `backtest_pine`.

## `binance_symbols` — discover / validate symbols

Returns the list of symbols available on the Binance public API for OHLCV
fetching. Cached 5 min in-process. Use this to validate a symbol before
calling `fetch_binance_ohlcv`.

```jsonc
{
  "market":        "usdt_perp",   // required: "spot" or "usdt_perp"
  "query":         "BTC",         // case-insensitive substring match
  "quote_asset":   "USDT",
  "base_asset":    "BTC",
  "status":        "TRADING",
  "contract_type": "PERPETUAL",   // futures-only filter
  "limit":         50             // default 200, at most 2000
}
```

## Coverage tools

PineForge implements a **subset** of Pine v6, so check before you write or port a
strategy:

- `list_coverage_topics` — every coverage topic with a status (`supported`,
  `partial`, `unsupported`, `via_transpiler`) and a summary, plus the legend.
- `get_coverage_topic` `{ "topic": "ta" }` — the full `supported` / `partial` /
  `via_transpiler` / `unsupported` lists for one topic id (for example `ta`,
  `strategy_orders`, `request_security`).
- `check_pine_feature` `{ "feature": "ta.supertrend" }` — one identifier or namespace:
  `supported` / `partial` / `unsupported` / `via_transpiler` / `not_found`, with a note
  that quotes the catalog entry. Plots, tables and alerts (`plot`, `bgcolor`, `table`,
  `alert`) are accepted and have no effect; `line`, `box` and `label` objects are data
  the strategy can read back.

Every status describes what a backtest through this server can do. The server
installs no other symbol's bars, no recorded request data and no Pine library
sources, so where the engine supports more, the entry says so: `request.security`
on another symbol, for example, is supported by the engine, but here a request whose
value can reach a trade stops the run.

`coverage_version` names the release the catalog describes:
`engine v2.0.0 + codegen 2.0.0 (2026-12-25)`. Every `unsupported` and `partial`
entry was run on that release's image as a script of its own, and many of them now
work: maps with every key type, `array.slice` that shares its elements,
`request.security_lower_tf` with elements of any type, `color.from_gradient`,
`str.tostring` of arrays, `line.all` and its kin, `timeframe.from_seconds`,
`strategy.default_entry_qty`, and `math.random` with TradingView's own numbers for a
given seed.

The [engine's name-by-name table](https://github.com/pineforge-4pass/pineforge-engine/blob/442bd7608f2921b8138213ea15e5c9d03843e359/docs/pine_v6_coverage_detail.md)
is the longer reference. It describes the engine by itself; this catalog describes
what a backtest through this server can use of it.

## Filesystem scope

With `npx`, OHLCV, output and report paths must be inside the current working
directory of the MCP server process by default. The check runs on the resolved
path: `..` segments and symbolic links are resolved first, so neither can point
outside it, and a symbolic link whose target does not exist is refused. A data
file or folder linked into the working directory from outside it is therefore
refused too. Override with:

```bash
export PINEFORGE_ALLOW_ANYWHERE=1
```

The Docker image sets `PINEFORGE_ALLOW_ANYWHERE=1` itself (the container is the
sandbox), so any path is accepted there; only what lies under `/work` is yours and stays.

## Other env vars

| var | default | purpose |
|---|---|---|
| `PINEFORGE_IMAGE`               | Immutable digest from the installed `release-lock.json` | npm/npx only: engine image (runtime + bundled codegen) used for transpile + backtest |
| `PINEFORGE_ALLOW_ANYWHERE`      | `0` (`1` in the Docker image) | Allow OHLCV / output / report paths outside cwd |
| `PINEFORGE_DOCKER_TIMEOUT_MS`   | none | A time limit of your own for each engine run and for `docker pull`; without it a run takes the time that it needs |
| `PINEFORGE_MAX_INLINE_BYTES`    | `200000` | Largest report returned inline; bigger ones are written to `report_path` |
| `PINEFORGE_PARITY_TIMEOUT_MS`   | none | A time limit of your own for one `check_tradingview_parity` run (transpile, compile, backtest, grading) |
| `PINEFORGE_BINANCE_TIMEOUT_MS`  | `20000` | Time limit of each request to Binance (klines page, exchangeInfo); a backtest with a `symbol` that cannot reach Binance still runs, on what you state, and says that nothing can be told |
| `PINEFORGE_BINANCE_SPOT_URL` / `PINEFORGE_BINANCE_FAPI_URL` | `https://api.binance.com` / `https://fapi.binance.com` | Base URLs of Binance's spot and USD-M public APIs (klines, exchangeInfo): a mirror or proxy where api.binance.com is not reachable |
| `PINEFORGE_HOST_WORKDIR`        | unset | Docker: the folder on your computer that is mounted at `/work`; with it `report_path` in an answer is the file's whole path there |

With Docker, pass these as `-e NAME=value`.

## Develop

```bash
npm ci
npm run build     # tsc; also writes the gitignored src/version.ts
npm test
```

The tests ask nobody outside your computer: a connection that leaves it is refused, and its test file
ends red (`test/wall.mjs`).

To build the image, use the committed image digest and version together:

```bash
docker build -f docker/Dockerfile \
  --build-arg "PINEFORGE_RELEASE_IMAGE=$(node -p "const l=require('./release-lock.json'); l.image.repository+'@'+l.image.digest")" \
  --build-arg "PINEFORGE_RELEASE_VERSION=$(node -p "require('./release-lock.json').release_version")" \
  --build-arg "PINEFORGE_SOURCE_SHA=$(git rev-parse HEAD)" \
  -t pineforge-backtest-mcp .
```

Automatic distribution uses manifest-backed update PRs and the required
`release/ready` check. See [the offline release-chain runbook](docs/release-chain-offline.md)
for CI fixtures, repository settings, receipts and channel restoration.

## License

This server is MIT-licensed ([LICENSE](LICENSE)). The image also bundles
`pineforge-engine` (Apache-2.0) and the `pineforge-codegen` transpiler
(source-available under the PineForge Source License 1.2 from codegen 1.3.0: free for
noncommercial use and for Personal Trading; investment management other than Personal
Trading, and other Commercial Use, needs a commercial license. Trading an account that
a proprietary-trading firm or funded-trader program provides or allocates, a challenge,
evaluation or simulated account included, is not Personal Trading, and the capital in
it, real or simulated, is investment capital). Earlier releases keep the license they
were published under: codegen 1.2.0 the PineForge Source License 1.1, and 1.1.0 and
before the PolyForm Noncommercial terms they shipped with. The codegen
[`LICENSE`](https://github.com/pineforge-4pass/pineforge-codegen-oss/blob/main/LICENSE)
is the controlling text. See [LEGAL.md](LEGAL.md).
