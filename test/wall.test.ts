// The wall around the tests (test/wall.mjs): what becomes of a test file that leaves this machine, though it swallows the refusal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const { NODE_TEST_CONTEXT: _outer, ...env } = process.env; // with it, node runs no test file inside a test file
const run = (file: string) => spawnSync(process.execPath,
  ["--import", "./test/wall.mjs", "--test", "--test-reporter=tap", `test/fixtures/wall/${file}`], { env, encoding: "utf8" });

test("a test file that leaves this machine, by name or by number, ends red, though each of its tests is green", () => {
  const { status, stdout } = run("leaves.mjs");
  assert.match(stdout, /^\s*ok 1 - a refusal is taken for an answer$/m);
  assert.match(stdout, /tried to leave this machine \(test\/wall\.mjs\): example\.com, 192\.0\.2\.1$/m);
  assert.match(stdout, /^# fail 1$/m);
  assert.equal(status, 1);
});

test("a test file that talks to a server of its own stays green", () => {
  const { status, stdout } = run("stays.mjs");
  assert.match(stdout, /^\s*ok 1 - a server of its own answers$/m);
  assert.doesNotMatch(stdout, /leave this machine/);
  assert.equal(status, 0, stdout);
});

test("npm test puts every test file behind the wall", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(scripts.test, "node --import tsx --import ./test/wall.mjs --test 'test/**/*.test.ts'");
});
