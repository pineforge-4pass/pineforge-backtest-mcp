/**
 * Binance's public API as the plays need it, on this machine: a hand-made exchangeInfo (test/fixtures/binance), and `bars`
 * (engine CSV) as the klines of every symbol: one file of 4 hours each for whatever is asked, or a file for each interval.
 */

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface BinanceStub {
  /** What the server under test is told instead of api.binance.com and fapi.binance.com. */
  env: Record<string, string>;
  /** The path of every request so far. */
  hits: string[];
  close(): Promise<void>;
}

const LENGTH: Record<string, number> = { "1m": 60_000, "15m": 900_000 };

export async function binanceStub(bars: string | Record<string, string>, port = 0): Promise<BinanceStub> {
  const info = (market: string) => readFileSync(new URL(`../fixtures/binance/${market}-exchangeinfo.json`, import.meta.url), "utf8");
  const rowsOf = (interval: string) => (typeof bars === "string" ? bars : bars[interval] ?? "").trim().split("\n").slice(1).map((line) => line.split(","));
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://stub");
    const number = (name: string, missing: number) => Number(searchParams.get(name) ?? missing);
    hits.push(pathname);
    res.setHeader("content-type", "application/json");
    if (pathname === "/api/v3/exchangeInfo") res.end(info("spot"));
    else if (pathname === "/fapi/v1/exchangeInfo") res.end(info("fapi"));
    else if (pathname === "/api/v3/klines" || pathname === "/fapi/v1/klines") {
      const interval = searchParams.get("interval") ?? "";
      res.end(JSON.stringify(rowsOf(interval)
        .filter(([t]) => Number(t) >= number("startTime", 0) && Number(t) <= number("endTime", Infinity))
        .slice(0, number("limit", 1000))
        .map(([t, o, h, l, c, v]) => [Number(t), o, h, l, c, v, Number(t) + (LENGTH[interval] ?? 14_400_000) - 1, "0", 0, "0", "0", "0"])));
    } else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    env: { PINEFORGE_BINANCE_SPOT_URL: url, PINEFORGE_BINANCE_FAPI_URL: url },
    hits,
    close: () => new Promise((ok) => server.close(() => ok())),
  };
}
