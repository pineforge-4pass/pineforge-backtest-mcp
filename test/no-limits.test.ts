// No limit of the server's own ends a run: a sweep has as many combinations as somebody asks for, and a run takes as long as it takes. What ends
// one is the caller who gives it up, a limit that the user has set, or the end of the server; then nothing of it goes on in the background.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LocalRunner, type BacktestCall, type EngineRunner } from "../src/engine.js";
import { createServer } from "../src/server.js";

let dir: string, prices: string;
const open: Client[] = [];
before(() => {
  dir = mkdtempSync(join(process.cwd(), "test", ".tmp-pf-limits-"));
  prices = join(dir, "prices.csv");
  writeFileSync(prices, "timestamp,open,high,low,close,volume\n1764566100000,1,2,0.5,1.5,10\n1764567000000,1,2,0.5,1.5,10\n");
});
afterEach(async () => { for (const client of open.splice(0)) await client.close(); });
after(() => rmSync(dir, { recursive: true, force: true }));

async function connect(engine: EngineRunner): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "no-limits-test", version: "0.0.0" });
  await createServer(engine, { imageTools: false }).connect(b);
  await client.connect(a);
  open.push(client);
  return client;
}
/** An engine that answers at once, or as `backtest` has it. Its profit is the input Length. */
const engine = (backtest?: (call: BacktestCall) => Promise<void>) => ({
  mode: "docker",
  transpile: async () => "// cpp",
  async backtest(call: BacktestCall) {
    await backtest?.(call);
    return {
      engine: "pineforge", applied_runtime: { syminfo: { mincontract: 1, qty_step: 1, type: "stock" } }, summary: { total_trades: 1, net_pnl: Number(call.inputs?.Length ?? 0) },
      metrics: { all: { commission_paid: 1 } }, trades: [{ n: 1, qty: 1 }],
    };
  },
} as unknown as EngineRunner);
const SYMINFO = { qty_step: 1, mintick: 0.01, type: "stock" };
const args = (more: object = {}) => ({ source: "//@version=6\nstrategy(\"x\")\n", ohlcv_csv_path: prices, syminfo: SYMINFO, ...more });
const said = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as Array<{ text?: string }>)[0]!.text!;
const from = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

async function until(what: () => boolean, why: string): Promise<void> {
  for (let tries = 0; tries < 400; tries++) {
    if (what()) return;
    await new Promise((done) => { setTimeout(done, 25); });
  }
  assert.fail(why);
}

test("a sweep runs every combination, however many they are, in the order of the grid, and ends early only at a bound that the caller sets", async () => {
  const seen: string[] = [], client = await connect(engine(async ({ inputs, overrides }) => { seen.push(`${inputs!.Length} ${inputs!.Side} ${inputs!.Fixed} ${overrides!.pyramiding}`); }));
  const grid = { inputs: { Length: from(300), Side: ["long", "short"] }, overrides: { pyramiding: [0, 1, 2] }, fixed_inputs: { Fixed: true } };
  const path = join(dir, "sweep.json"), r = await client.callTool({ name: "backtest_pine_grid", arguments: args({ ...grid, report_path: path }) });
  assert.equal(r.isError ?? false, false, said(r));
  assert.deepEqual(seen, from(300).flatMap((length) => ["long", "short"].flatMap((side) => [0, 1, 2].map((pyramiding) => `${length} ${side} true ${pyramiding}`))));
  const answer = JSON.parse(said(r)), report = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual([answer.total_combinations, answer.succeeded, answer.best.inputs, answer.top_results.length], [1800, 1800, { Fixed: "true", Length: "300", Side: "long" }, 10]);
  assert.equal(report.results.length, 1800);

  seen.length = 0;
  const bound = await client.callTool({ name: "backtest_pine_grid", arguments: args({ ...grid, max_combinations: 1799 }) });
  assert.deepEqual([bound.isError, said(bound), seen.length], [true, "The grid has 1800 combinations, more than your `max_combinations` of 1799. Nothing has run.", 0]);
});

test("a grid with more combinations than fit into the memory begins with the first ones, and ends when the caller gives it up", async () => {
  let runs = 0;
  const client = await connect(engine(async () => { runs++; await new Promise(setImmediate); })), axis = from(1000), giveUp = new AbortController();
  const call = client.callTool({ name: "backtest_pine_grid", arguments: args({ inputs: { A: axis, B: axis, C: axis, D: axis, E: axis } }) }, undefined, { signal: giveUp.signal });
  await until(() => runs > 50, "the sweep has not begun");
  giveUp.abort("enough");
  await assert.rejects(call);
  await new Promise((done) => { setTimeout(done, 100); });
  const then = runs;
  await new Promise((done) => { setTimeout(done, 100); });
  assert.equal(runs, then, "no other combination is begun");
});

test("a client that asks for it hears every ten seconds that a call is still at work, and how far a sweep is", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_800_000_000_000 });
  const runs: Array<() => void> = [], heard: string[] = [], client = await connect(engine(() => new Promise<void>((done) => { runs.push(done); })));
  const call = client.callTool({ name: "backtest_pine_grid", arguments: args({ inputs: { Length: [1, 2] } }) }, undefined, { onprogress: ({ message }) => { heard.push(message!); } });
  for (const n of [1, 2]) {
    await until(() => runs.length === n, `run ${n} has not begun`);
    t.mock.timers.tick(10_000);
    await until(() => heard.length === n, "nothing is heard");
    runs[n - 1]!();
  }
  assert.equal((await call).isError ?? false, false);
  assert.deepEqual(heard, ["At work for 10 seconds.", "At work for 20 seconds. 1 of 2 combinations are done."]);
});

test("in the image a run that is given up ends with everything that it has started", async () => {
  const prefix = join(dir, "prefix"), pid = join(dir, "grandchild");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  writeFileSync(join(prefix, "bin", "entrypoint.sh"), `#!/usr/bin/env bash
if [ "$PINEFORGE_TRANSPILE_ONLY" = 1 ]; then echo "// cpp"; exit 0; fi
sleep 300 &
echo $! > '${pid}'
wait
`);
  chmodSync(join(prefix, "bin", "entrypoint.sh"), 0o755);
  const client = await connect(new LocalRunner(prefix)), giveUp = new AbortController();
  const call = client.callTool({ name: "backtest_pine", arguments: args() }, undefined, { signal: giveUp.signal });
  await until(() => existsSync(pid) && readFileSync(pid, "utf8").trim() !== "", "the run has not begun");
  const grandchild = Number(readFileSync(pid, "utf8"));
  assert.doesNotThrow(() => process.kill(grandchild, 0));
  giveUp.abort("enough");
  await assert.rejects(call);
  await until(() => !isAlive(grandchild), "what the run had started goes on");
});

const isAlive = (pid: number) => { try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };

/** A docker of a few lines: a backtest's container goes on until it is ended by its name, or for SECONDS_OF_A_RUN. */
function stubDocker(name: string) {
  const home = join(dir, name), log = join(home, "log");
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(home, "containers"));
  writeFileSync(log, "");
  writeFileSync(join(home, "bin", "docker"), `#!/usr/bin/env bash
echo "$1" >> '${log}'
case "$1" in
  kill) kill -9 "$(cat '${join(home, "containers")}'/"$2")" 2>/dev/null && rm -f '${join(home, "containers")}'/"$2"; ended=$?
    sleep 0.3; exit $ended ;; # a real one answers when the client of the run has long heard of its end
  run) if [[ "$*" == *PINEFORGE_TRANSPILE_ONLY=1* ]]; then echo "// cpp"; exit 0; fi
    while [ "$1" != --name ]; do shift; done
    echo $$ > '${join(home, "containers")}'/"$2"; [ -z "$SECONDS_OF_A_RUN" ] || { sleep "$SECONDS_OF_A_RUN" > /dev/null 2>&1; rm -f '${join(home, "containers")}'/"$2"; exit 1; }; exec sleep 300 ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(home, "bin", "docker"), 0o755);
  return {
    env: { ...process.env as Record<string, string>, PATH: `${join(home, "bin")}:${process.env.PATH}` },
    containers: () => readdirSync(join(home, "containers")).filter((one) => readFileSync(join(home, "containers", one), "utf8").trim() !== ""),
    begun: () => readFileSync(log, "utf8").split("\n").filter((line) => line === "run").length,
  };
}

/** The published program itself. */
async function program(name: string, more: Record<string, string> = {}) {
  const { env, containers, begun } = stubDocker(name);
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", resolve("src/index.ts")], cwd: process.cwd(), stderr: "ignore", env: { ...env, ...more } });
  const client = new Client({ name: "no-limits-test", version: "0.0.0" });
  await client.connect(transport);
  open.push(client);
  return { client, transport, containers, begun };
}

test("a container ends when its call is given up, when the user's own time limit is over, and when the server is told to end", async () => {
  const [one, two, three] = await Promise.all([program("given-up"), program("limit", { PINEFORGE_DOCKER_TIMEOUT_MS: "1500" }), program("ended")]);

  const giveUp = new AbortController(), call = one.client.callTool({ name: "backtest_pine", arguments: args() }, undefined, { signal: giveUp.signal });
  const rejected = assert.rejects(call);
  await until(() => one.containers().length === 1, "the container has not begun");
  giveUp.abort("enough");
  await rejected;
  await until(() => one.containers().length === 0, "the container of a call that was given up goes on");

  const late = await two.client.callTool({ name: "backtest_pine", arguments: args() });
  assert.deepEqual([late.isError, said(late)], [true, "The run was ended: it took longer than the limit of 1500 ms."]);
  await until(() => two.containers().length === 0, "the container goes on behind the time limit");

  const last = three.client.callTool({ name: "backtest_pine", arguments: args() }).catch(() => undefined);
  await until(() => three.containers().length === 1, "the container has not begun");
  process.kill(three.transport.pid!, "SIGTERM");
  await until(() => three.containers().length === 0, "the container goes on without its server");
  await last;
});

test("a sweep whose server is told to end begins no other combination while the runs under way are being ended", async () => {
  const { client, transport, containers, begun } = await program("sweep", { SECONDS_OF_A_RUN: "2" }), pid = transport.pid!;
  const sweep = client.callTool({ name: "backtest_pine_grid", arguments: args({ inputs: { Length: from(500) }, concurrency: 4 }) }).catch(() => undefined);
  await until(() => containers().length === 4, "the sweep has not begun");
  process.kill(pid, "SIGTERM");
  await until(() => !isAlive(pid), "the server goes on");
  const then = begun();
  assert.deepEqual(containers(), [], "a run has begun behind the server's end");
  await new Promise((done) => { setTimeout(done, 300); });
  assert.deepEqual([begun(), containers()], [then, []]);
  await sweep;
});

test("when the client is gone nothing goes on, and one who pipes a request in and waits gets the answer", async () => {
  const messages = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a-pipe", version: "0.0.0" } } }, { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name: "backtest_pine", arguments: args() } },
  ].map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join("");
  /** The input is closed behind the request, as a pipe does it. */
  const piped = (name: string, code: string[], more: Record<string, string> = {}) => {
    const { env, containers } = stubDocker(name), child = spawn(process.execPath, ["--import", "tsx", ...code], { cwd: process.cwd(), env: { ...env, ...more }, stdio: ["pipe", "pipe", "ignore"] });
    let text = "", ended = false;
    child.stdout.on("data", (part) => { text += part; });
    child.on("close", () => { ended = true; });
    child.stdin.end(messages);
    return { child, containers, text: () => text, ended: () => ended };
  };
  const published = [resolve("src/index.ts")], src = (file: string) => JSON.stringify(resolve("src", file));
  // In a container nobody can see whether the client still reads; here the ten minutes are a second and a half.
  const short = ["--input-type=module", "-e", `import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"; import { DockerRunner } from ${src("engine.ts")}; ` +
    `import { endWithTheServer } from ${src("leave.ts")}; import { createServer } from ${src("server.ts")}; await createServer(new DockerRunner(), { imageTools: true }).connect(new StdioServerTransport()); endWithTheServer(1500);`];
  const waits = piped("waits", published, { SECONDS_OF_A_RUN: "5" }), gone = piped("gone", published), blind = piped("blind", short);
  await until(() => [gone, blind].every(({ containers }) => containers().length === 1), "a container has not begun");
  gone.child.stdout.destroy();
  await until(() => gone.containers().length === 0 && gone.ended(), "the run of a client that is gone goes on");
  await until(() => blind.containers().length === 0 && blind.ended(), "the run goes on behind the time that it has left");
  await until(waits.ended, "the server goes on behind its answer");
  // Nothing but messages goes out, each on a line of its own: the two answers, and in between the question whether anybody is there.
  const lines = waits.text().trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.filter(({ method }) => method !== "ping").map(({ id }) => id), [1, 2]);
  assert.ok(lines.length > 2, "nobody was asked");
});
