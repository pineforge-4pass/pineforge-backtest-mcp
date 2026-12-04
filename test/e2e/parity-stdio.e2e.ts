/**
 * stdio E2E for check_tradingview_parity: a real MCP client spawns the server
 * and grades each corpus strategy through the public inputs only. The tier must
 * match the published one (validation_report.md, corpus a35c7c4) or, for a
 * corpus strategy whose pinned snapshot predates a later corpus fix, meet that
 * entry's recorded bounds.
 *
 *   PF_E2E_SERVER       JSON argv of the server, default ["node","dist/index.js"]
 *   PF_E2E_PATH_MAP     "<host prefix>=<server prefix>" for paths in tool args (Docker image)
 *   PF_E2E_SAMPLE       probes to draw (default 30); PF_E2E_SEED (default 20261002)
 *   PF_E2E_PROBES       comma-separated slugs instead of the draw
 *   PF_E2E_CONCURRENCY  parallel calls (default 3)
 *   PF_E2E_OUT          write the result table (markdown) here
 *   + PF_E2E_CORPUS, PF_E2E_FEED_15M, PF_E2E_FEED_1M (see corpus.ts)
 *
 * Run: node --import tsx --test test/e2e/parity-stdio.e2e.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { TOOL, callParity, connect, pathMapper } from "./client.js";
import { env, exclusionReason, listProbes, probeCall, stratifiedSample, type Probe } from "./corpus.js";

// Temporary: each entry goes when the corpus pin moves past the fix it names.
const PINNED_SNAPSHOT_GAPS = new Map([
  ["composite-4emarsi-quad-ema-stack-01", {
    publishedTier: "excellent",
    acceptedTier: "strong",
    minMatched: 220,
    maxTradingViewOnly: 4,
    maxPineForgeOnly: 1,
    reason: "pinned corpus snapshot predates the 11-03 series-origin fix",
    issue: "pineforge-4pass/pineforge-backtest-mcp#86",
  }],
]);

function isTradeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

test(`${TOOL} over stdio reproduces the published corpus tiers`, async () => {
  const corpus = env("PF_E2E_CORPUS");
  const feed15 = env("PF_E2E_FEED_15M");
  const feed1 = env("PF_E2E_FEED_1M");
  const all = listProbes(corpus);
  const excluded = all.filter((p) => exclusionReason(p) !== null);
  const eligible = all.filter((p) => exclusionReason(p) === null);
  console.log(`probes ${all.length}; eligible ${eligible.length}; excluded ${excluded.length}:`);
  for (const p of excluded) console.log(`  excluded ${p.slug}: ${exclusionReason(p)}`);

  const wanted = process.env.PF_E2E_PROBES?.split(",").map((s) => s.trim()).filter(Boolean);
  const sample: Probe[] = wanted
    ? wanted.map((s) => {
        const p = eligible.find((q) => q.slug === s);
        assert.ok(p, `${s} is not an eligible probe`);
        return p;
      })
    : stratifiedSample(eligible, Number(process.env.PF_E2E_SAMPLE ?? 30), Number(process.env.PF_E2E_SEED ?? 20261002));
  // An empty or short sample must fail, not pass as AGREEMENT 0/0.
  const requested = wanted ? wanted.length : Number(process.env.PF_E2E_SAMPLE ?? 30);
  assert.ok(Number.isInteger(requested) && requested > 0, `bad sample size ${requested}`);
  assert.ok(eligible.length >= requested, `only ${eligible.length} eligible probes for a sample of ${requested}`);
  assert.equal(sample.length, requested, `sample of ${sample.length}, ${requested} requested`);
  assert.equal(new Set(sample.map((p) => p.slug)).size, sample.length, "a probe was drawn twice");
  console.log(`sample (${sample.length}): ${sample.map((p) => p.slug).join(", ")}`);

  const client = await connect();
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === TOOL), `server does not list ${TOOL}`);

    const rows: { mark: "yes" | "known" | "NO"; text: string }[] = [];
    const failures: string[] = [];
    const map = pathMapper();
    await pool(sample, Number(process.env.PF_E2E_CONCURRENCY ?? 3), async (p) => {
      const { args } = probeCall(p, feed15, feed1, map);
      const known = PINNED_SNAPSHOT_GAPS.get(p.slug);
      const t0 = Date.now();
      let tier = "error";
      let detail = "";
      let acceptedKnown = false;
      try {
        const out = await callParity(client, args);
        if (out.isError || !out.data || out.data.ok !== true) {
          detail = out.text.split("\n")[0]?.slice(0, 200) ?? "";
        } else {
          tier = String(out.data.tier);
          const { matched, unmatched_tradingview: tvOnly, unmatched_pineforge: pfOnly } = out.data;
          detail = `matched ${matched}, TV-only ${tvOnly}, PF-only ${pfOnly}`;
          acceptedKnown = known !== undefined
            && p.expectedTier === known.publishedTier && out.data.tier === known.acceptedTier
            && isTradeCount(matched) && matched >= known.minMatched
            && isTradeCount(tvOnly) && tvOnly <= known.maxTradingViewOnly
            && isTradeCount(pfOnly) && pfOnly <= known.maxPineForgeOnly;
        }
      } catch (e) {
        detail = e instanceof Error ? e.message.slice(0, 200) : String(e);
      }
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const ok = tier === p.expectedTier;
      const mark = ok ? "yes" : acceptedKnown ? "known" : "NO";
      rows.push({ mark, text: `| ${p.slug} | ${p.category} | ${p.expectedTier} | ${tier} | ${mark} | ${secs} | ${detail} |` });
      if (known) {
        const note = ok ? "; published tier matches; this entry can be removed" : mark === "NO" ? "; unexpected result" : "";
        console.log(`PINNED SNAPSHOT ${p.slug}: published ${p.expectedTier} (2026-10-02 tier), tool ${tier}, ${detail.split("\n", 1)[0]}; ${known.reason}; tracked in ${known.issue}${note}`);
      } else {
        console.log(`${ok ? "AGREE" : "DIFFER"} ${p.slug}: published ${p.expectedTier}, tool ${tier} (${secs}s) ${detail}`);
      }
      if (mark === "NO") failures.push(`${p.slug}: published ${p.expectedTier}, tool ${tier} (${detail})`);
    });
    const table = [
      "| probe | category | published | tool | agree | seconds | detail |",
      "|---|---|---|---|---|---:|---|",
      ...rows.map(({ text }) => text).sort(),
      "",
      `AGREEMENT ${sample.length - failures.length}/${sample.length}`,
    ].join("\n");
    console.log(table);
    if (process.env.PF_E2E_OUT) writeFileSync(process.env.PF_E2E_OUT, table + "\n");
    assert.deepEqual(failures, []);
    // Every drawn corpus strategy must be graded, with either a match or an accepted pinned-snapshot entry.
    assert.equal(rows.length, requested, `${rows.length} probes graded of ${requested}`);
    assert.equal(rows.filter(({ mark }) => mark === "yes" || mark === "known").length, requested);
  } finally {
    await client.close();
  }
});
