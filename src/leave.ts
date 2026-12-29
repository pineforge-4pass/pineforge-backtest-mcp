import { endAll } from "./engine.js";

const LEFT_MS = 10 * 60_000, LOOKS_EVERY_MS = 2_000;
/** Each side of the protocol may ask the other whether it is there. */
const PING = `${JSON.stringify({ jsonrpc: "2.0", id: "still-there", method: "ping" })}\n`;

/**
 * Runs have no time limit, so what is still at work when the client goes is ended by the server: a container goes on by itself when the program
 * that has started it is gone, and an endless script for ever. A client goes by a signal, or it stops to read. That it has closed the server's
 * input doesn't say it, for whoever pipes one request in waits for the answer: so the server looks then whether anybody still reads. In a
 * container nobody can see that, and there the run has ten more minutes.
 */
export function endWithTheServer(leftMs = LEFT_MS): void {
  const leave = () => { void endAll().finally(() => process.exit(0)); };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, leave);
  process.stdout.on("error", leave);
  process.stdin.once("end", () => { // with nothing at work the server ends by itself
    setInterval(() => process.stdout.write(PING), LOOKS_EVERY_MS).unref();
    setTimeout(leave, leftMs).unref();
  });
}
