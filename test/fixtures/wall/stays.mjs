// Run by test/wall.test.ts, behind the wall: a server of its own, asked by number and by name.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

test("a server of its own answers", async () => {
  const server = createServer((_question, answer) => { answer.end("here"); });
  await new Promise((ready) => { server.listen(0, "127.0.0.1", ready); });
  for (const host of ["127.0.0.1", "localhost"]) {
    assert.equal(await (await fetch(`http://${host}:${server.address().port}/`)).text(), "here", host);
  }
  await new Promise((closed) => { server.close(closed); });
});
