// The name that this server had until 0.9.18 is marked in the MCP Registry by a job that somebody starts (scripts/registry-status.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { OLD_NAME, statusArgs, verifyStatus, versionsOf } from "../scripts/registry-status.mjs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const TODAY = JSON.parse(read("server.json")).name as string;
const SENTENCE = `Renamed: use ${TODAY}`;
const entry = (version: string, status: string, statusMessage?: string, name = OLD_NAME) =>
  ({ server: { name, version }, _meta: { "io.modelcontextprotocol.registry/official": { status, ...(statusMessage === undefined ? {} : { statusMessage }) } } });

test("the old name is marked with the name of today, in all versions; the way back has no message", () => {
  assert.notEqual(OLD_NAME, TODAY);
  assert.deepEqual(statusArgs("deprecated", TODAY), ["status", "--status", "deprecated", "--message", SENTENCE, "--all-versions", "--yes", OLD_NAME]);
  assert.deepEqual(statusArgs("active", TODAY), ["status", "--status", "active", "--all-versions", "--yes", OLD_NAME]);
});

test("nothing else can be asked for: no deleting, and never the server of today", () => {
  for (const status of ["deleted", "", undefined]) assert.throws(() => statusArgs(status, TODAY), /active or deprecated/);
  assert.throws(() => statusArgs("deprecated", OLD_NAME), /server of today/);
});

test("the look behind it refuses a version that was left out, another message, another name and an empty answer", () => {
  assert.equal(verifyStatus([entry("0.9.18", "deprecated", SENTENCE), entry("0.9.17", "deprecated", SENTENCE)], "deprecated", TODAY), 2);
  assert.equal(verifyStatus([entry("0.9.18", "active")], "active", TODAY), 1);
  assert.throws(() => verifyStatus([entry("0.9.18", "deprecated", SENTENCE), entry("0.9.17", "active")], "deprecated", TODAY), /0\.9\.17 is active/);
  assert.throws(() => verifyStatus([entry("0.9.18", "deprecated")], "deprecated", TODAY), /another message/);
  assert.throws(() => verifyStatus([entry("0.9.18", "active", SENTENCE)], "active", TODAY), /another message/);
  assert.throws(() => verifyStatus([entry("0.9.51", "deprecated", SENTENCE, TODAY)], "deprecated", TODAY));
  assert.throws(() => verifyStatus([], "deprecated", TODAY), /no version/);
});

test("all pages of the registry's answer are read, and an error isn't taken for an empty one", async () => {
  const asked: string[] = [];
  const pages = async (url: string) => {
    asked.push(url);
    const second = url.includes("cursor=");
    return { status: 200, json: async () => ({ servers: [entry(second ? "0.9.1" : "0.9.18", "active")], metadata: second ? {} : { nextCursor: "a:0.9.18" } }) };
  };
  assert.deepEqual((await versionsOf(OLD_NAME, pages)).map((s: any) => s.server.version), ["0.9.18", "0.9.1"]);
  assert.deepEqual(asked, ["", "?cursor=a%3A0.9.18"].map((q) => `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(OLD_NAME)}/versions${q}`));
  await assert.rejects(versionsOf(OLD_NAME, async () => ({ status: 503, json: async () => ({}) })), /HTTP 503/);
});

test("the job is started by hand, from main, with this repository's own login and no secret", () => {
  const text = read(".github/workflows/registry-status.yml"), job = parse(text);
  assert.deepEqual(Object.keys(job.on), ["workflow_dispatch"]);
  assert.deepEqual(job.on.workflow_dispatch.inputs.status.options, ["deprecated", "active"]);
  assert.deepEqual(job.permissions, {});
  assert.deepEqual(Object.keys(job.jobs), ["status"]);
  assert.equal(job.jobs.status.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(job.jobs.status.permissions, { contents: "read", "id-token": "write" });
  assert.doesNotMatch(text, /secrets\./);
  const last = job.jobs.status.steps.at(-1);
  assert.deepEqual([last.env, last.run], [{ STATUS: "${{ inputs.status }}" }, './mcp-publisher login github-oidc\nnode scripts/registry-status.mjs "$STATUS"\n']);
});
