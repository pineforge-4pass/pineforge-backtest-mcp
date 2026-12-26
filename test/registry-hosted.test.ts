// The hosted server's entry in the MCP Registry is published by a job that somebody starts (scripts/registry-hosted.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { FILE, PROMISED, offers, published, verifyEntry } from "../scripts/registry-hosted.mjs";
import { OLD_NAME } from "../scripts/registry-status.mjs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const entry = JSON.parse(read(FILE));
const answers = (status: number, body: unknown) => async () => ({ status, json: async () => body });

test("the entry: an address of ours, no package, words within the registry's bounds, a name of its own", () => {
  assert.deepEqual(entry.remotes, [{ type: "streamable-http", url: "https://mcp.pineforge.dev/mcp" }]);
  assert.equal(entry.websiteUrl, "https://mcp.pineforge.dev/");
  assert.ok(!("packages" in entry));
  for (const text of [entry.title, entry.description]) assert.ok(text.length > 0 && text.length <= 100, `${text.length} characters: ${text}`);
  assert.match(entry.name, /^io\.github\.pineforge-4pass\/[a-z0-9-]+$/);
  assert.ok(![OLD_NAME, JSON.parse(read("server.json")).name].includes(entry.name));
  assert.match(entry.version, /^\d+\.\d+\.\d+$/);
  assert.equal(entry.$schema, JSON.parse(read("server.json")).$schema);
});

test("nothing is published before the address offers what the words promise", async () => {
  const tools = (names: string[]) => ({ result: { tools: names.map((name) => ({ name })) } });
  assert.equal(await offers("https://x/mcp", answers(200, tools([...PROMISED, "check_quota"]))), 4);
  for (const missing of PROMISED) await assert.rejects(offers("https://x/mcp", answers(200, tools(PROMISED.filter((name: string) => name !== missing)))), new RegExp(`has no ${missing}`));
  await assert.rejects(offers("https://x/mcp", answers(503, {})), /HTTP 503/);
});

test("the look behind it refuses other words, another address, a package and a missing entry", async () => {
  verifyEntry({ ...entry }, entry);
  for (const [key, value] of Object.entries({ description: "Other words", remotes: [{ type: "sse", url: "https://x/sse" }], version: "0.9.0" })) {
    assert.throws(() => verifyEntry({ ...entry, [key]: value }, entry), new RegExp(`another ${key}`));
  }
  assert.throws(() => verifyEntry({ ...entry, packages: [{}] }, entry), /shows a package/);
  assert.throws(() => verifyEntry(null, entry), /has no version/);
  assert.equal(await published(entry, answers(404, {})), null);
  assert.deepEqual(await published(entry, answers(200, { server: entry })), entry);
  await assert.rejects(published(entry, answers(500, {})), /HTTP 500/);
});

test("the job is started by hand, from main, with this repository's own login and no secret; no release touches the entry", () => {
  const text = read(".github/workflows/registry-hosted.yml"), job = parse(text);
  assert.deepEqual(Object.keys(job.on), ["workflow_dispatch"]);
  assert.deepEqual([job.permissions, Object.keys(job.jobs)], [{}, ["publish"]]);
  assert.equal(job.jobs.publish.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(job.jobs.publish.permissions, { contents: "read", "id-token": "write" });
  assert.doesNotMatch(text, /secrets\./);
  for (const name of ["publish", "release-pr", "pineforge-release"]) assert.doesNotMatch(read(`.github/workflows/${name}.yml`), /hosted-server|registry-hosted/);
});
