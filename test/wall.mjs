/**
 * The wall around the tests: `npm test` loads this file into the process of every test file. A connection that leaves this machine is
 * refused, by name or by number, and the file that has tried it ends red, even where the code under test takes the refusal for an answer
 * and goes on. A test that needs somebody from outside brings a stand-in on 127.0.0.1, as test/e2e/binance-stub.ts is one.
 */
import { Socket } from "node:net";

const OWN = /^(localhost|::1|(::ffff:)?127(\.\d{1,3}){3})$/i;
const tried = new Set();
const { connect } = Socket.prototype;

/** The host of a connection, from the arguments of Socket.connect (net.connect hands its own on in one array); undefined for a socket file. */
function hostOf([first, second]) {
  if (Array.isArray(first)) return hostOf(first);
  if (first !== null && typeof first === "object") return first.path ? undefined : first.host || "localhost";
  if (typeof first === "string" && !/^\d+$/.test(first)) return undefined;
  return typeof second === "string" ? second : "localhost";
}

Socket.prototype.connect = function (...args) {
  const host = hostOf(args);
  if (host === undefined || OWN.test(host)) return connect.apply(this, args);
  tried.add(host);
  // A real refusal comes later, too: whoever asks has to be able to listen for it first.
  process.nextTick(() => this.destroy(Object.assign(new Error(`a test may not leave this machine: ${host}`), { code: "ECONNREFUSED", syscall: "connect" })));
  return this;
};

process.on("exit", () => {
  if (tried.size === 0) return;
  console.error(`This test file tried to leave this machine (test/wall.mjs): ${[...tried].join(", ")}`);
  process.exitCode = 1;
});
