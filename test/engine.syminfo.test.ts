// What both runners hand the engine and what they hand back when it refuses: the docker arguments, the environment
// the local runner gives the entrypoint, and the engine's own words of a run it stopped. DockerRunner runs against a
// fake `docker` first on PATH; LocalRunner against a prefix whose entrypoint is a few lines of the test's own.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DockerRunner, LocalRunner, dockerBacktestArgs } from "../src/engine.js";

let workRoot: string;
let savedPath: string | undefined;

before(() => {
  workRoot = mkdtempSync(join(tmpdir(), "pf-runner-test-"));
  savedPath = process.env.PATH;
});
after(() => {
  process.env.PATH = savedPath;
  rmSync(workRoot, { recursive: true, force: true });
});

function fakeDocker(body: string): void {
  const bin = mkdtempSync(join(workRoot, "bin-"));
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, "docker"), 0o755);
  process.env.PATH = `${bin}:${savedPath}`;
}

function prefixWith(body: string): string {
  const prefix = mkdtempSync(join(workRoot, "prefix-"));
  mkdirSync(join(prefix, "bin"));
  writeFileSync(join(prefix, "bin", "entrypoint.sh"), `#!/usr/bin/env bash\n${body}\n`);
  return prefix;
}

function inputs(cpp = "int main(){}") {
  const dir = mkdtempSync(join(workRoot, "in-"));
  writeFileSync(join(dir, "strategy.cpp"), cpp);
  writeFileSync(join(dir, "bars.csv"), "timestamp,open,high,low,close,volume\n");
  return { cppPath: join(dir, "strategy.cpp"), csvPath: join(dir, "bars.csv") };
}

const base = {
  image: "img:1",
  cppPath: resolve("test/fixtures/fake-prefix/bin/entrypoint.sh"),
  csvPath: resolve("package.json"),
};
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const cppVouches = (args: string[]) => args.filter((arg) => arg.startsWith("PINEFORGE_STRATEGY_CPP_SHA256="));
const vouch = (path: string) => `PINEFORGE_STRATEGY_CPP_SHA256=${sha256(readFileSync(path))}`;

// ─── docker arguments ─────────────────────────────────────────────────────

test("docker arguments without an instrument are the ones they always were", () => {
  assert.deepEqual(dockerBacktestArgs({ ...base, inputs: { a: 1 }, runtime: { input_tf: "240" } }), [
    "run", "--rm", "--network=none",
    "-e", 'PINEFORGE_INPUTS={"a":"1"}',
    "-e", "PINEFORGE_INPUT_TF=240",
    "-e", vouch(base.cppPath),
    "-v", `${base.cppPath}:/in/strategy.cpp:ro`,
    "-v", `${base.csvPath}:/in/ohlcv.csv:ro`,
    "img:1",
  ]);
});

test("an instrument is one more read-only file, named to the image's own entrypoint", () => {
  assert.deepEqual(dockerBacktestArgs({ ...base, syminfoPath: "/host/syminfo.json" }), [
    "run", "--rm", "--network=none",
    "-e", "PINEFORGE_SYMINFO=/in/syminfo.json",
    "-v", "/host/syminfo.json:/in/syminfo.json:ro",
    "-e", vouch(base.cppPath),
    "-v", `${base.cppPath}:/in/strategy.cpp:ro`,
    "-v", `${base.csvPath}:/in/ohlcv.csv:ro`,
    "img:1",
  ]);
});

test("the Docker vouch matches the independently hashed strategy.cpp mount", () => {
  const first = inputs("int main() { return 1; }\n"), second = inputs("int main() { return 2; }\n");
  assert.deepEqual(cppVouches(dockerBacktestArgs({ ...base, ...first })), [vouch(first.cppPath)]);
  assert.deepEqual(cppVouches(dockerBacktestArgs({ ...base, ...second })), [vouch(second.cppPath)]);
  assert.notEqual(vouch(first.cppPath), vouch(second.cppPath));
});

test("a missing C++ source fails hashing before Docker can spawn", async () => {
  const log = join(workRoot, "missing-cpp-docker.log");
  fakeDocker(`echo spawned >> '${log}'`);
  await assert.rejects(
    new DockerRunner("img:9").backtest({ cppPath: join(workRoot, "does-not-exist.cpp"), csvPath: join(workRoot, "does-not-exist.csv") }),
    /ENOENT/,
  );
  assert.equal(existsSync(log), false);
});

// ─── the local runner ─────────────────────────────────────────────────────

const REPORTS = `python3 - <<'PY'
import json, os
path = os.environ.get("PINEFORGE_SYMINFO")
print(json.dumps({"prefix": os.environ["PINEFORGE_PREFIX"], "path": path, "handed": json.load(open(path)) if path else None}))
PY`;

test("LocalRunner runs the prefix itself and names the instrument's file to its entrypoint", async () => {
  const prefix = prefixWith(REPORTS);
  const syminfoPath = join(workRoot, "syminfo.json");
  writeFileSync(syminfoPath, '{"qty_step":0.00001}\n');
  assert.deepEqual(await new LocalRunner(prefix).backtest({ ...inputs(), syminfoPath }), { prefix, path: syminfoPath, handed: { qty_step: 0.00001 } });
  assert.deepEqual(await new LocalRunner(prefix).backtest(inputs()), { prefix, path: null, handed: null });
});

test("LocalRunner vouches the final private strategy.cpp bytes over inherited input", async () => {
  const prefix = prefixWith('printf \'{"digest":"%s"}\\n\' "$PINEFORGE_STRATEGY_CPP_SHA256"');
  const inherited = process.env.PINEFORGE_STRATEGY_CPP_SHA256;
  try {
    for (const [value, cpp] of [["0".repeat(64), "int main() { return 1; }\n"], ["f".repeat(64), "int main() { return 2; }\n"]] as const) {
      process.env.PINEFORGE_STRATEGY_CPP_SHA256 = value;
      assert.deepEqual(await new LocalRunner(prefix).backtest(inputs(cpp)), { digest: sha256(cpp) });
    }
  } finally {
    if (inherited === undefined) delete process.env.PINEFORGE_STRATEGY_CPP_SHA256;
    else process.env.PINEFORGE_STRATEGY_CPP_SHA256 = inherited;
  }
});

// ─── a run the engine stops ───────────────────────────────────────────────

// What release 2.0.0 prints for runtime.error("the script stops here on purpose"): the words on stdout, the exit code beside them.
const STOPPED = `echo "[pineforge] running backtest ..." >&2
echo '{"engine":"pineforge","error":"the script stops here on purpose","code":"run_script_error","args":{}}'
echo "[pineforge] backtest failed" >&2
exit 4`;

test("the engine's own words of a stopped run reach the user, with its code", async () => {
  fakeDocker(STOPPED);
  await assert.rejects(new DockerRunner("img:9").backtest(inputs()), (e: Error) => {
    assert.match(e.message, /^docker exited 4: the script stops here on purpose \(run_script_error\)\nstderr \(last 2KB\):\n/);
    assert.match(e.message, /\[pineforge\] backtest failed/);
    return true;
  });
  await assert.rejects(new LocalRunner(prefixWith(STOPPED)).backtest(inputs()),
    /^Error: engine backtest failure \(exit 4\): the script stops here on purpose \(run_script_error\)\n\[pineforge\] running/);
});

test("a failure that says nothing on stdout, or something that is not the engine's, stays its stderr", async () => {
  for (const said of ["", "echo '{\"error\":\"not the engine\"}'", "echo '{broken'", "echo 7"]) {
    const compile = `${said}\necho "strategy.cpp:3:1: error: expected ';'" >&2\nexit 3`;
    fakeDocker(compile);
    await assert.rejects(new DockerRunner("img:9").backtest(inputs()),
      /^Error: docker exited 3\nstderr \(last 2KB\):\nstrategy\.cpp:3:1: error: expected ';'\n$/);
    await assert.rejects(new LocalRunner(prefixWith(compile)).backtest(inputs()),
      /^Error: engine compile failure \(exit 3\)\nstrategy\.cpp:3:1: error: expected ';'\n$/);
  }
});
