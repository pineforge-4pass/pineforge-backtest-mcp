/**
 * MCP stdio client helpers for the check_tradingview_parity E2E files.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const TOOL = "check_tradingview_parity";
const CALL_TIMEOUT_MS = Number(process.env.PF_E2E_CALL_TIMEOUT_MS ?? 1_200_000);

/** The server under test asks nobody for symbols or prices unless whoever starts it names an address: the stand-in's (binance-stub.ts), or a mirror's. */
const NOBODY = { PINEFORGE_BINANCE_SPOT_URL: "http://127.0.0.1:9", PINEFORGE_BINANCE_FAPI_URL: "http://127.0.0.1:9" };

export async function connect(opts: { env?: Record<string, string>; cwd?: string; argv?: string[] } = {}): Promise<Client> {
  const argv = opts.argv ?? (JSON.parse(process.env.PF_E2E_SERVER ?? '["node","dist/index.js"]') as string[]);
  const transport = new StdioClientTransport({
    command: argv[0]!,
    args: argv.slice(1),
    env: { ...NOBODY, ...(process.env as Record<string, string>), ...(opts.env ?? {}) },
    cwd: opts.cwd,
    stderr: "inherit",
  });
  const client = new Client({ name: "parity-e2e", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

export function pathMapper(): (s: string) => string {
  const spec = process.env.PF_E2E_PATH_MAP;
  if (!spec) return (s) => s;
  const [from, to] = spec.split("=") as [string, string];
  return (s) => (s.startsWith(from) ? to + s.slice(from.length) : s);
}

export interface CallOutcome {
  isError: boolean;
  /** Every text block joined. */
  text: string;
  /** The first text block: the plain-text result. */
  formatted: string;
  data: Record<string, unknown> | undefined;
}

/** As an assistant does it: where the tool asks for the lot size and the price step, its own line is passed on. */
export async function callParity(client: Client, args: Record<string, unknown>): Promise<CallOutcome> {
  const out = await callOnce(client, args);
  return out.data?.error === "facts_needed" ? callOnce(client, { ...args, syminfo: out.data.syminfo }) : out;
}

export async function callOnce(client: Client, args: Record<string, unknown>): Promise<CallOutcome> {
  const r = await client.callTool({ name: TOOL, arguments: args }, undefined, {
    timeout: CALL_TIMEOUT_MS,
  });
  const content = (r.content ?? []) as Array<{ type: string; text?: string }>;
  if (process.env.PF_RELEASE_GATE === "1" && (r.structuredContent as any)?.ok === true) {
    const lock = JSON.parse(readFileSync("release-lock.json", "utf8"));
    const versions = (r.structuredContent as any).versions;
    const normalize = (s: string) => s?.replace(/^v/, "").replace(/(\d)(a|b|rc)(\d+)$/, (_, n, k, i) => `${n}-${({ a: "alpha", b: "beta", rc: "rc" } as Record<string, string>)[k]}.${i}`);
    for (const name of ["engine", "codegen"]) {
      assert.equal(normalize(versions?.[name]), lock.versions?.[name]?.version ?? lock.release_version, `actual ${name} provenance differs from lock`);
    }
  }
  const text = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
  return {
    isError: r.isError === true,
    text,
    formatted: content.find((c) => c.type === "text")?.text ?? "",
    data: r.structuredContent as Record<string, unknown> | undefined,
  };
}
