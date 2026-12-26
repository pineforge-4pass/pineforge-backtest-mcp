/**
 * The name that this server had until 0.9.18 still stands in the official MCP Registry. This marks all of its versions there as
 * deprecated, with a sentence that names the server of today, or takes the mark away again, and reads the registry back as anybody can.
 * Started by hand (.github/workflows/registry-status.yml), after `mcp-publisher login github-oidc`.
 *
 *   node scripts/registry-status.mjs deprecated     # or: active, the way back
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const OLD_NAME = "io.github.pineforge-4pass/pineforge-codegen-mcp";
const REGISTRY = "https://registry.modelcontextprotocol.io/v0.1/servers";
const OFFICIAL = "io.modelcontextprotocol.registry/official";

/** What the registry's own program is given. A server that is active has no message there. */
export function statusArgs(status, today) {
  assert.ok(["active", "deprecated"].includes(status), `the status is active or deprecated, not ${status}`);
  assert.notEqual(today, OLD_NAME, "the server of today is never marked");
  return ["status", "--status", status, ...(status === "deprecated" ? ["--message", `Renamed: use ${today}`] : []), "--all-versions", "--yes", OLD_NAME];
}

/** Every version of the old name, as the registry answers them, page by page. */
export async function versionsOf(name, ask = fetch) {
  const all = [];
  for (let cursor = ""; ;) {
    const answer = await ask(`${REGISTRY}/${encodeURIComponent(name)}/versions${cursor && `?cursor=${encodeURIComponent(cursor)}`}`);
    assert.equal(answer.status, 200, `MCP Registry HTTP ${answer.status}`);
    const { servers, metadata } = await answer.json();
    all.push(...servers);
    const next = metadata?.nextCursor ?? "";
    if (!next) return all;
    assert.notEqual(next, cursor, "the registry gives the same page again");
    cursor = next;
  }
}

/** Refuses unless every version has that status, and a deprecated one the sentence. */
export function verifyStatus(servers, status, today) {
  assert.ok(servers.length > 0, "the registry shows no version of the old name");
  for (const { server, _meta } of servers) {
    const official = _meta?.[OFFICIAL];
    assert.equal(server.name, OLD_NAME);
    assert.equal(official?.status, status, `version ${server.version} is ${official?.status}`);
    assert.equal(official.statusMessage ?? "", status === "deprecated" ? `Renamed: use ${today}` : "", `version ${server.version} has another message`);
  }
  return servers.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const status = process.argv[2], today = JSON.parse(readFileSync("server.json", "utf8")).name;
  execFileSync("./mcp-publisher", statusArgs(status, today), { stdio: "inherit" });
  console.log(`read back: ${verifyStatus(await versionsOf(OLD_NAME), status, today)} versions of ${OLD_NAME} are ${status}`);
}
