/**
 * The entry of the hosted server in the official MCP Registry: registry/hosted-server.json. It has an address and no package, so no
 * release of this repository touches it. Started by hand (.github/workflows/registry-hosted.yml), after `mcp-publisher login github-oidc`:
 *
 *   node scripts/registry-hosted.mjs
 *
 * First the address has to offer what the entry's words promise; then the entry is published; then it is read back as anybody can.
 * Other words need another `version` in the file: a published one can't be changed.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FILE = "registry/hosted-server.json";
const REGISTRY = "https://registry.modelcontextprotocol.io/v0.1/servers";
/** The tools behind the entry's words: a run on the user's own file, and the check against an export. */
export const PROMISED = ["upload_bars", "backtest_pine", "check_tradingview_parity"];

/** Refuses unless the address answers and has these tools. */
export async function offers(url, ask = fetch) {
  const answer = await ask(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(answer.status, 200, `${url} answers HTTP ${answer.status}`);
  const names = (await answer.json()).result.tools.map((tool) => tool.name);
  for (const tool of PROMISED) assert.ok(names.includes(tool), `${url} has no ${tool}`);
  return names.length;
}

/** The registry's entry of that version, or null. */
export async function published(entry, ask = fetch) {
  const answer = await ask(`${REGISTRY}/${encodeURIComponent(entry.name)}/versions/${encodeURIComponent(entry.version)}`);
  if (answer.status === 404) return null;
  assert.equal(answer.status, 200, `MCP Registry HTTP ${answer.status}`);
  return (await answer.json()).server;
}

/** Refuses unless the registry shows the file's words and address, and no package. */
export function verifyEntry(server, entry) {
  assert.ok(server, `the registry has no version ${entry.version} of ${entry.name}`);
  for (const key of ["name", "title", "description", "version", "websiteUrl", "remotes"]) assert.deepEqual(server[key], entry[key], `the registry shows another ${key}`);
  assert.equal(server.packages?.length ?? 0, 0, "the registry shows a package");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const entry = JSON.parse(readFileSync(FILE, "utf8")), url = entry.remotes[0].url;
  console.log(`${url} answers with ${await offers(url)} tools`);
  if (await published(entry)) console.log(`version ${entry.version} is in the registry already`);
  else execFileSync("./mcp-publisher", ["publish", FILE], { stdio: "inherit" });
  verifyEntry(await published(entry), entry);
  console.log(`read back: ${entry.name} ${entry.version}, ${url}`);
}
