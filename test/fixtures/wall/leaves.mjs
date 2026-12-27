// Run by test/wall.test.ts, behind the wall: it asks by name and by number (one that belongs to nobody) and takes what comes.
import { connect } from "node:net";
import { test } from "node:test";

test("a refusal is taken for an answer", async () => {
  await fetch("https://example.com/").catch(() => "no answer");
  await new Promise((done) => { connect(443, "192.0.2.1").on("error", done); });
});
