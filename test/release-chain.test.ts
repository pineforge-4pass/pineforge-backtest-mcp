import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
// @ts-ignore CI fixture module.
import {
  gateState, packageState, run, gate, jobs, otherHead, head, oci, todayGitHead, todayImageRevision,
} from "./fixtures/release/chain-inputs.mjs";

function invoke(name: string, make: (root: string) => any) {
  const root = mkdtempSync(join(tmpdir(), "pf-chain-test-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const state = make(root);
  const file = join(root, "mock.json");
  writeFileSync(file, JSON.stringify(state));
  const cli = readFileSync(new URL("./fixtures/release/mock-cli.mjs", import.meta.url));
  for (const tool of ["gh", "docker"]) writeFileSync(join(bin, tool), cli, { mode: 0o755 });
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./fixtures/release/invoke-chain.mjs", import.meta.url)), name], {
    cwd: root, encoding: "utf8", env: {
      ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, PF_MOCK_STATE: file,
      GITHUB_REPOSITORY: "pineforge-4pass/pineforge-backtest-mcp",
      NODE_OPTIONS: `--import=${new URL("./fixtures/release/mock-registry.mjs", import.meta.url).href}`,
    },
  });
  assert.ok(result.stdout.trim(), result.stderr);
  return { result, output: JSON.parse(result.stdout), state: JSON.parse(readFileSync(file, "utf8")) };
}
function found(s = gateState()) {
  const actual = invoke("latestGate", () => s);
  assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
  assert.equal(actual.output.value.run_id, 101);
  return actual;
}
function previous(options = {}) {
  const actual = invoke("previousIdentity", (root) => packageState(root, options));
  assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
  return actual;
}

const inspectedImage = `${oci}:v0.9.43-amd64`;
function inspectImage(ref: string, response: Record<string, string>) {
  const actual = invoke("existingImage", () => ({ calls: [], image_ref: ref, ...response }));
  assert.deepEqual(actual.state.calls, [{
    tool: "docker", args: ["buildx", "imagetools", "inspect", ref, "--raw"],
  }]);
  return actual;
}
for (const tag of ["v0.9.43-amd64", "v0.9.43-arm64", "v0.9.43"]) {
  test(`RED: existingImage accepts real buildx absence for ${tag}`, () => {
    const ref = `${oci}:${tag}`;
    const actual = inspectImage(ref, { image_inspect_stderr: `ERROR: ${ref}: not found\n` });
    assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
    assert.equal(actual.output.value, null);
  });
}
test("existingImage accepts blank lines and trailing whitespace/CR around exact buildx absence", () => {
  const actual = inspectImage(inspectedImage, {
    image_inspect_stderr: ` \t\r\nERROR: ${inspectedImage}: not found \t\r\n\n`,
  });
  assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
  assert.equal(actual.output.value, null);
});
for (const [label, stderr] of [
  ["different architecture", `ERROR: ${oci}:v0.9.43-arm64: not found\n`],
  ["different tag", `ERROR: ${oci}:v0.9.44-amd64: not found\n`],
  ["different repository", "ERROR: ghcr.io/pineforge-4pass/other:v0.9.43-amd64: not found\n"],
  ["ref prefix", `ERROR: prefix-${inspectedImage}: not found\n`],
  ["ref suffix", `ERROR: ${inspectedImage}-extra: not found\n`],
  ["extra unauthorized line", `ERROR: ${inspectedImage}: not found\nERROR: ${inspectedImage}: unauthorized\n`],
  ["extra transport line", `ERROR: ${inspectedImage}: not found\nERROR: connection reset by peer\n`],
  ["duplicate absence lines", `ERROR: ${inspectedImage}: not found\nERROR: ${inspectedImage}: not found\n`],
  ["denied", `ERROR: ${inspectedImage}: denied: not found\n`],
  ["token", `ERROR: ${inspectedImage}: token: not found\n`],
  ["missing ERROR prefix", `${inspectedImage}: not found\n`],
  ["prefix text", `diagnostic ERROR: ${inspectedImage}: not found\n`],
  ["leading whitespace", ` ERROR: ${inspectedImage}: not found\n`],
  ["trailing text", `ERROR: ${inspectedImage}: not found.\n`],
  ["ref inside a sentence", `ERROR: unable to inspect ${inspectedImage}: not found\n`],
  ["missing docker executable", "docker: command not found\n"],
  ["missing executable file", "exec: docker: executable file not found in PATH\n"],
  ["missing local file", "open /tmp/docker-config.json: no such file or directory\n"],
  ["another repository not found", "repository ghcr.io/pineforge-4pass/other not found\n"],
  ["empty stderr", ""],
  ["failed source resolution", "ERROR: failed to resolve source metadata for docker.io/library/missing:latest: docker.io/library/missing:latest: not found\n"],
  ["legacy unauthorized", "manifest unknown: unauthorized\n"],
  ["legacy denied", "manifest not found: denied\n"],
  ["legacy authenticate", "404 Not Found: authenticate\n"],
  ["legacy token", "manifest unknown: token exchange failed\n"],
] as Array<[string, string]>) {
  test(`existingImage throws for ${label}`, () => {
    const actual = inspectImage(inspectedImage, { image_inspect_stderr: stderr });
    assert.equal(actual.result.status, 1);
    assert.match(actual.output.error, /Command failed: docker buildx imagetools inspect/);
    if (stderr) assert.ok(actual.output.error.includes(stderr));
    assert.ok(!Object.hasOwn(actual.output, "value"));
  });
}
test("existingImage returns the parsed manifest for an existing tag", () => {
  const manifest = { schemaVersion: 2, config: { digest: `sha256:${"a".repeat(64)}` } };
  const actual = inspectImage(inspectedImage, { image_inspect_stdout: JSON.stringify(manifest) });
  assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
  assert.deepEqual(actual.output.value, manifest);
});
test("existingImage throws a parse error for successful non-JSON inspection", () => {
  const actual = inspectImage(inspectedImage, { image_inspect_stdout: "not-json" });
  assert.equal(actual.result.status, 1);
  assert.match(actual.output.error, /JSON|Unexpected token/i);
  assert.ok(!Object.hasOwn(actual.output, "value"));
});
for (const stderr of ["manifest unknown\n", "manifest tag not found\n", "404 Not Found\n"]) {
  test(`existingImage preserves legacy absence: ${stderr.trim()}`, () => {
    const actual = inspectImage(inspectedImage, { image_inspect_stderr: stderr });
    assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
    assert.equal(actual.output.value, null);
  });
}
test("existingImage matches a ref with regex metacharacters only literally", () => {
  const ref = "repo.name:v1+2";
  const exact = inspectImage(ref, { image_inspect_stderr: `ERROR: ${ref}: not found\n` });
  assert.equal(exact.result.status, 0, exact.output.error ?? exact.result.stderr);
  assert.equal(exact.output.value, null);
  for (const other of ["repoXname:v1+2", "repo.name:v12", "repoXname:v112"]) {
    const actual = inspectImage(ref, { image_inspect_stderr: `ERROR: ${other}: not found\n` });
    assert.equal(actual.result.status, 1);
    assert.match(actual.output.error, /Command failed: docker buildx imagetools inspect/);
    assert.ok(!Object.hasOwn(actual.output, "value"));
  }
});

test("D1: merged PR with empty pull_requests selects its gate receipt", () => {
  const { output, state } = found();
  assert.equal(output.value.pr, 38);
  assert.equal(output.value.head_sha, head);
  assert.equal(state.calls.filter((c: any) => c.tool === "gh" && c.args[0] === "run").length, 1);
});
for (const [title, receipt] of [
  ["D1: another PR in the gate is refused", { ...gate, pr: 39 }],
  ["D1: another head in the gate is refused", { ...gate, head_sha: otherHead }],
] as Array<[string, any]>) {
  test(title, () => {
    found();
    const actual = invoke("latestGate", () => gateState([run], { 101: receipt }));
    assert.equal(actual.result.status, 0, actual.output.error);
    assert.equal(actual.output.value, null);
  });
}
test("D1: no run returns null", () => {
  found();
  const actual = invoke("latestGate", () => gateState([]));
  assert.equal(actual.result.status, 0, actual.output.error);
  assert.equal(actual.output.value, null);
  assert.equal(actual.state.calls.filter((c: any) => c.args[0] === "run").length, 0);
});
for (const [title, invalid] of [
  ["D1: failed run is never selected", { ...run, conclusion: "failure" }],
  ["D1: incomplete run is never selected", { ...run, status: "in_progress" }],
  ["D1: another run head is never selected", { ...run, head_sha: otherHead }],
] as Array<[string, any]>) {
  test(title, () => {
    found();
    const actual = invoke("latestGate", () => gateState([invalid]));
    assert.equal(actual.result.status, 0, actual.output.error);
    assert.equal(actual.output.value, null);
    assert.equal(actual.state.calls.filter((c: any) => c.args[0] === "run").length, 0);
  });
}
test("D1: newest wrong PR is skipped for the older matching gate", () => {
  const newest = { ...run, id: 102, created_at: "2026-10-21T01:00:00Z" };
  // Deliberately oldest first: the helper must order candidates itself.
  const { state } = found(gateState([run, newest], { 101: gate, 102: { ...gate, run_id: 102, pr: 39 } }));
  assert.deepEqual(state.calls.filter((c: any) => c.args[0] === "run").map((c: any) => c.args[2]), ["102", "101"]);
});
test("D1: two matching gates select the newest run and download only its artifact", () => {
  const newest = { ...run, id: 102, created_at: "2026-10-21T01:00:00Z" };
  // Both receipts match; oldest-first input must still select run 102.
  const actual = invoke("latestGate", () => gateState([run, newest], { 101: gate, 102: { ...gate, run_id: 102 } }));
  assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
  assert.equal(actual.output.value.run_id, 102);
  assert.equal(actual.output.value.attempt, 1);
  assert.equal(actual.output.value.pr, 38);
  assert.equal(actual.output.value.head_sha, head);
  assert.equal(actual.output.value.checks.run_id, 102);
  assert.equal(actual.output.value.checks.run_attempt, 1);
  assert.deepEqual(actual.state.calls
    .filter((c: any) => c.tool === "gh" && c.args[0] === "run" && c.args[1] === "download")
    .map((c: any) => c.args[2]), ["102"]);
});
for (const [label, patch] of [
  ["state", { state: "failed" }], ["expected jobs", { expected_jobs: ["test"] }],
  ["approved skips", { approved_skips: ["test"] }], ["run ID", { run_id: 102 }],
  ["attempt", { attempt: 2 }],
] as Array<[string, any]>) {
  test(`D1: matching receipt still enforces ${label}`, () => {
    found();
    const actual = invoke("latestGate", () => gateState([run], { 101: { ...gate, ...patch } }));
    assert.equal(actual.result.status, 1);
    assert.ok(actual.output.error);
  });
}
test("D1: matching receipt still enforces required job success", () => {
  found();
  const actual = invoke("latestGate", () => gateState([run], { 101: gate }, jobs.map((j: any) => j.name === "test" ? { ...j, conclusion: "skipped" } : j)));
  assert.equal(actual.result.status, 1);
  assert.match(actual.output.error, /unsuccessful required job/);
});
for (const name of ["runtime-npm (amd64)", "runtime-npm (arm64)", "runtime-image (amd64)", "runtime-image (arm64)"]) {
  test(`a successful workflow and ready job cannot conceal missing/unsuccessful ${name}`, () => {
    found();
    for (const conclusion of ["missing", "failure", "cancelled", "skipped", "duplicate"]) {
      const changed = conclusion === "missing" ? jobs.filter((job: any) => job.name !== name)
        : conclusion === "duplicate" ? [...jobs, jobs.find((job: any) => job.name === name)]
          : jobs.map((job: any) => job.name === name ? { ...job, conclusion } : job);
      const actual = invoke("latestGate", () => gateState([run], { 101: gate }, changed));
      assert.equal(actual.result.status, 1, `${name}: ${conclusion}`);
      assert.match(actual.output.error, /missing\/duplicate required job|unsuccessful required job/);
      assert.ok(actual.output.error.includes(name));
    }
  });
}
test("the former broad runtime job inventory cannot replace all four required mode jobs", () => {
  found();
  const actual = invoke("latestGate", () => gateState([run], {
    101: { ...gate, expected_jobs: ["test", "runtime (amd64)", "runtime (arm64)"] },
  }));
  assert.equal(actual.result.status, 1);
  assert.ok(actual.output.error);
});
test("D1: matching receipt still binds both merge-candidate parents", () => {
  found();
  const actual = invoke("latestGate", () => {
    const s = gateState([run], { 101: { ...gate, source_sha: otherHead } });
    s.api[`repos/pineforge-4pass/pineforge-backtest-mcp/commits/${otherHead}`] = { parents: [{ sha: gate.base_sha }, { sha: otherHead }] };
    return s;
  });
  assert.equal(actual.result.status, 1);
  assert.ok(actual.output.error);
});

function runtimeGate(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pf-runtime-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockBytes = readFileSync(new URL("./fixtures/release/release-ready-v1.json", import.meta.url));
  const lock = JSON.parse(lockBytes.toString());
  const inventoryBytes = readFileSync(new URL("./fixtures/release/runtime-inventory.json", import.meta.url));
  const inventory = JSON.parse(inventoryBytes.toString());
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const tar = Buffer.from("packed npm bytes for the runtime gate\n");
  const pkg = {
    tar: "candidate.tgz", version: "0.9.41", source_sha: head, run_id: "17", attempt: "1",
    event_id: lock.event_id, integrity: `sha512-${createHash("sha512").update(tar).digest("base64")}`, sha256: hash(tar),
  };
  const save = (path: string, value: any) => writeFileSync(join(root, path), JSON.stringify(value));
  writeFileSync(join(root, "release-lock.json"), lockBytes);
  mkdirSync(join(root, "test/fixtures/release"), { recursive: true });
  writeFileSync(join(root, "test/fixtures/release/runtime-inventory.json"), inventoryBytes);
  mkdirSync(join(root, ".release-ci/offline-package"), { recursive: true });
  writeFileSync(join(root, ".release-ci/offline-package/candidate.tgz"), tar);
  save(".release-ci/offline-package/package.json", pkg);
  const rows = [];
  for (const arch of ["amd64", "arm64"]) for (const mode of ["npm", "image"]) {
    const dir = `.release-ci/offline-runtime-${mode}-${arch}`;
    mkdirSync(join(root, dir));
    const row = {
      arch, mode, source_sha: head, run_id: "17", artifact_attempt: mode === "npm" ? "1" : "2",
      event_id: lock.event_id, package_integrity: pkg.integrity,
      fixture_inventory_sha256: hash(inventoryBytes),
      hub_image: `${lock.image.repository}@${lock.image.digest}`,
      image_id: mode === "image" ? `sha256:${"7".repeat(64)}` : null,
      suites: Object.entries(inventory.suites).map(([suite, expected]) => ({
        suite, expected, passed: expected, skipped: 0, result: "success",
      })),
    };
    const file = `${dir}/runtime-${arch}-${mode}.json`;
    save(file, row);
    rows.push({ dir, file, row });
  }
  const needs: Record<string, { result: string }> = {
    changes: { result: "success" }, test: { result: "success" },
    "runtime-npm": { result: "success" }, "runtime-image": { result: "success" },
  };
  const receipt = join(root, ".release-ci/gate-receipt.json");
  const invoke = (results = needs) => {
    rmSync(receipt, { force: true });
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../scripts/release-evidence.mjs", import.meta.url)), "gate",
    ], {
      cwd: root, encoding: "utf8",
      env: {
        ...process.env, NEEDS_JSON: JSON.stringify(results), GITHUB_SHA: head,
        GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2", PR_HEAD_SHA: head, PR_BASE_SHA: gate.base_sha, PR_NUMBER: "38",
      },
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
  };
  return { root, rows, needs, pkg, receipt, save, invoke };
}

test("the real gate retains every mode/architecture row and its independent rerun attempt", (t) => {
  const fixture = runtimeGate(t);
  const result = fixture.invoke();
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(readFileSync(fixture.receipt, "utf8"));
  assert.deepEqual(receipt.expected_jobs, [
    "test", "runtime-npm (amd64)", "runtime-npm (arm64)", "runtime-image (amd64)", "runtime-image (arm64)",
  ]);
  assert.deepEqual(receipt.approved_skips, []);
  assert.deepEqual(receipt.runtime, fixture.rows.map(({ row }) => row));
  assert.equal(receipt.package.integrity, fixture.pkg.integrity);
});

test("leftover successful evidence cannot authorize a missing, failed, cancelled or skipped dependency", (t) => {
  const fixture = runtimeGate(t);
  assert.equal(fixture.invoke().status, 0);
  for (const name of ["changes", "test", "runtime-npm", "runtime-image"]) {
    for (const result of ["missing", "failure", "cancelled", "skipped"]) {
      const needs: Record<string, { result: string }> = { ...fixture.needs, [name]: { result } };
      if (result === "missing") delete needs[name];
      const actual = fixture.invoke(needs);
      assert.equal(actual.status, 1, `${name}: ${result}`);
      assert.ok(!existsSync(fixture.receipt), `${name}: ${result} produced a receipt`);
    }
  }
  const broad = fixture.invoke({ changes: { result: "success" }, test: { result: "success" }, runtime: { result: "success" } });
  assert.equal(broad.status, 1);
  assert.ok(!existsSync(fixture.receipt));
});

test("each runtime artifact must contain its own required mode/architecture row", (t) => {
  const fixture = runtimeGate(t);
  assert.equal(fixture.invoke().status, 0);
  for (const { file, row } of fixture.rows) {
    rmSync(join(fixture.root, file));
    const missing = fixture.invoke();
    assert.equal(missing.status, 1, file);
    assert.match(missing.stderr, /missing\/duplicate or misplaced runtime evidence/);
    assert.ok(!existsSync(fixture.receipt));
    fixture.save(file, row);
  }
  const first = fixture.rows[0];
  fixture.save(`${first.dir}/runtime-arm64-npm.json`, first.row);
  const duplicate = fixture.invoke();
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /missing\/duplicate or misplaced runtime evidence/);
  assert.ok(!existsSync(fixture.receipt));
});

test("split evidence still binds directory, source, run, package, fixtures and image identity", (t) => {
  const fixture = runtimeGate(t);
  assert.equal(fixture.invoke().status, 0);
  const { file, row } = fixture.rows.find(({ row }) => row.mode === "image" && row.arch === "arm64")!;
  for (const [patch, error] of [
    [{ mode: "npm" }, /runtime artifact mode mismatch/],
    [{ arch: "amd64" }, /runtime artifact architecture mismatch/],
    [{ source_sha: otherHead }, /stale source evidence/],
    [{ run_id: "16" }, /stale run evidence/],
    [{ event_id: `sha256:${"9".repeat(64)}` }, /stale manifest evidence/],
    [{ package_integrity: `sha512-${createHash("sha512").update("other package").digest("base64")}` }, /runtime tested another npm tarball/],
    [{ fixture_inventory_sha256: "0".repeat(64) }, /Expected values/],
    [{ hub_image: "ghcr.io/pineforge-4pass/pineforge-release:latest" }, /wrong tested hub image/],
    [{ image_id: null }, /string|sha256/],
  ] as Array<[Record<string, any>, RegExp]>) {
    fixture.save(file, { ...row, ...patch });
    const actual = fixture.invoke();
    assert.equal(actual.status, 1, JSON.stringify(patch));
    assert.match(actual.stderr, error);
    assert.ok(!existsSync(fixture.receipt));
  }
});

test("D2: TODAY: legacy 0.9.40 with the inherited base-image revision label is accepted", () => {
  const { output, state } = previous({ gitHead: todayGitHead, revision: todayImageRevision });
  assert.deepEqual(output.value, {
    legacy: true, npm_version: "0.9.40", npm_integrity: state.legacy.npm_integrity,
    git_head: todayGitHead, image_digest: state.image_digest,
  });
  assert.equal(output.image_revision, todayImageRevision);
  assert.ok(state.calls.some((c: any) => c.tool === "docker" && c.args.at(-1) === `${oci}:v0.9.40`));
  assert.ok(!state.calls.some((c: any) => c.tool === "gh"));
});
test("D2: equal per-architecture legacy revisions match the fixture oracle independently of gitHead", () => {
  const { output, state } = previous({
    gitHead: todayGitHead, revisions: { amd64: todayImageRevision, arm64: todayImageRevision },
  });
  assert.deepEqual(output.value, state.legacy);
  assert.equal(output.image_revision, todayImageRevision);
  assert.notEqual(output.image_revision, output.value.git_head);
  assert.deepEqual(Object.keys(output.value).sort(), ["git_head", "image_digest", "legacy", "npm_integrity", "npm_version"]);
});
test("D2: predecessor with a lock retains the exact full identity", () => {
  previous();
  const { output, state } = previous({ modern: true });
  assert.deepEqual(output.value, state.full);
  assert.ok(!Object.hasOwn(output, "image_revision"));
  assert.ok(!Object.hasOwn(output.value, "image_revision"));
  assert.ok(state.calls.some((c: any) => c.tool === "gh" && c.args[0] === "release"));
});
for (const [label, mutate, error] of [
  ["missing image tag", (s: any) => { s.missing_image = true; }, /Command failed|manifest unknown/],
  ["consumer image digest mismatch", (s: any) => { s.consumer_image = "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"; }, /Expected values/],
  ["absent gitHead", (s: any) => { delete s.responses["https://registry.npmjs.org/@pineforge%2fbacktest-mcp/0.9.40"].json.gitHead; }, /lacks source provenance/],
  ["tarball integrity mismatch", (s: any) => { s.responses["https://registry.npmjs.org/@pineforge%2fbacktest-mcp/0.9.40"].json.dist.integrity = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="; }, /Expected values/],
  ["image content hash mismatch", (s: any) => { s.responses[`https://ghcr.io/v2/pineforge-4pass/pineforge-backtest-mcp/manifests/${s.image_digest}`].body += "\n"; }, /content hash differs/],
  ["missing arm64 child", (_s: any) => {}, /Expected values/],
  ["wrong config architecture", (_s: any) => {}, /Expected values/],
] as Array<[string, (s: any) => void, RegExp]>) {
  test(`D2: legacy predecessor refuses ${label}`, () => {
    previous();
    const actual = invoke("previousIdentity", (root) => {
      const s = packageState(root, {
        missingArm: label === "missing arm64 child", badArch: label === "wrong config architecture",
      });
      mutate(s);
      return s;
    });
    assert.equal(actual.result.status, 1);
    assert.match(actual.output.error, error);
  });
}
test("D2: legacy predecessor refuses a wrong packed package version", () => {
  previous();
  const actual = invoke("previousIdentity", (root) => packageState(root, { packedVersion: "0.9.39" }));
  assert.equal(actual.result.status, 1);
  assert.match(actual.output.error, /Expected values/);
});
test("D2: packaged lock with a different source lock cannot fall back to legacy", () => {
  previous();
  const actual = invoke("previousIdentity", (root) => {
    const s = packageState(root, { modern: true });
    // Damage the source lock, leaving a real packaged lock and valid integrity.
    s.api[`repos/pineforge-4pass/pineforge-backtest-mcp/contents/release-lock.json?ref=${head}`].content = Buffer.from("{}").toString("base64");
    return s;
  });
  assert.equal(actual.result.status, 1);
  assert.match(actual.output.error, /package\/source lock differs/);
});
test("D2: a malformed packaged lock cannot fall back to legacy", () => {
  previous();
  const actual = invoke("previousIdentity", (root) => packageState(root, { modern: true, invalidLock: true }));
  assert.equal(actual.result.status, 1);
  assert.match(actual.output.error, /unexpected\/missing fields/);
});
test("D2: absent legacy image labels are accepted without inventing provenance", () => {
  previous();
  const { output, state } = previous({ omitLabels: true });
  assert.deepEqual(output.value, {
    legacy: true, npm_version: "0.9.40", npm_integrity: state.legacy.npm_integrity,
    git_head: head, image_digest: state.image_digest,
  });
  assert.equal(output.image_revision, null);
});
test("D2: absent legacy revision keys in both Labels maps record null", () => {
  const { output, state } = previous();
  assert.deepEqual(output.value, {
    legacy: true, npm_version: "0.9.40", npm_integrity: state.legacy.npm_integrity,
    git_head: head, image_digest: state.image_digest,
  });
  assert.equal(output.image_revision, null);
});
test("D2: null Labels maps in both legacy configs record null", () => {
  const { output, state } = previous({ nullLabels: true });
  assert.deepEqual(output.value, state.legacy);
  assert.equal(output.image_revision, null);
});
test("D2: missing config keys in both legacy configs record null", () => {
  const { output, state } = previous({ omitConfig: true });
  assert.deepEqual(output.value, state.legacy);
  assert.equal(output.image_revision, null);
});
for (const [label, revisions, error] of [
  ["revision on amd64 only", { amd64: todayImageRevision }, /legacy image revision differs between architectures/],
  ["revision on arm64 only", { arm64: todayImageRevision }, /legacy image revision differs between architectures/],
  ["different valid revisions", { amd64: todayImageRevision, arm64: otherHead }, /legacy image revision differs between architectures/],
  ["39-character revision", { amd64: "f05d2565985710f72f56008dd12eaa013ca8a0e", arm64: "f05d2565985710f72f56008dd12eaa013ca8a0e" }, /malformed legacy image revision/],
  ["uppercase revision", { amd64: "F05D2565985710F72F56008DD12EAA013CA8A0EB", arm64: "F05D2565985710F72F56008DD12EAA013CA8A0EB" }, /malformed legacy image revision/],
  ["non-hex revision", { amd64: "g05d2565985710f72f56008dd12eaa013ca8a0eb", arm64: "g05d2565985710f72f56008dd12eaa013ca8a0eb" }, /malformed legacy image revision/],
  ["malformed arm64 revision", { amd64: todayImageRevision, arm64: "invalid" }, /malformed legacy image revision/],
  ["explicit null revision label", { amd64: null, arm64: null }, /malformed legacy image revision/],
  ["surrounding whitespace in revision", { amd64: " f05d2565985710f72f56008dd12eaa013ca8a0eb ", arm64: " f05d2565985710f72f56008dd12eaa013ca8a0eb " }, /malformed legacy image revision/],
  ["numeric revision label", { amd64: 123, arm64: 123 }, /malformed legacy image revision/],
  ["empty-string revision label", { amd64: "", arm64: "" }, /malformed legacy image revision/],
] as Array<[string, any, RegExp]>) {
  test(`D2: legacy predecessor refuses ${label}`, () => {
    const actual = invoke("previousIdentity", (root) => packageState(root, { revisions }));
    assert.equal(actual.result.status, 1);
    assert.match(actual.output.error, error);
  });
}
for (const [label, options] of [
  ["revision", { revision: otherHead }],
  ["release image", { releaseImage: "ghcr.io/pineforge-4pass/pineforge-release@sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }],
] as Array<[string, any]>) {
  test(`D2: locked predecessor retains mandatory ${label} check`, () => {
    previous();
    const actual = invoke("previousIdentity", (root) => packageState(root, { modern: true, ...options }));
    assert.equal(actual.result.status, 1);
    assert.match(actual.output.error, /Expected values/);
  });
}

const chainPublishedTagRef = "repos/pineforge-4pass/pineforge-backtest-mcp/git/ref/tags/v0.9.40";
const chainPublishedTagObject = `repos/pineforge-4pass/pineforge-backtest-mcp/git/tags/${otherHead}`;
const chainPublishedSourceLock = `repos/pineforge-4pass/pineforge-backtest-mcp/contents/release-lock.json?ref=${head}`;
function chainPublishedPrevious(root: string) {
  const s: any = packageState(root, { modern: true });
  delete s.responses["https://registry.npmjs.org/@pineforge%2fbacktest-mcp/0.9.40"].json.gitHead;
  const lock = JSON.parse(Buffer.from(s.api[chainPublishedSourceLock].content, "base64").toString("utf8"));
  s.api[chainPublishedTagRef] = { object: { type: "tag", sha: otherHead } };
  s.api[chainPublishedTagObject] = {
    object: { type: "commit", sha: head }, message: `Release v0.9.40\n\nevent_id=${lock.event_id}`,
  };
  return s;
}

test("chain-published previous release without gitHead: uses the annotated tag source", () => {
  const actual = invoke("previousIdentity", chainPublishedPrevious);
  assert.equal(actual.result.status, 0, actual.output.error ?? actual.result.stderr);
  assert.equal(actual.output.value.source, head);
  assert.deepEqual(actual.output.value, actual.state.full);
  assert.ok(!Object.hasOwn(actual.output, "image_revision"));
  assert.deepEqual(actual.state.calls.filter((c: any) => c.tool === "gh" && c.args[0] === "api").map((c: any) => c.args.at(-1)), [
    chainPublishedTagRef, chainPublishedTagObject, chainPublishedSourceLock,
  ]);
});
for (const [label, mutate, error] of [
  ["a lightweight tag", (s: any) => {
    s.api[chainPublishedTagRef].object = { type: "commit", sha: head };
  }, /previous release must have an annotated tag/],
  ["a tag event_id mismatch", (s: any) => {
    s.api[chainPublishedTagObject].message = `Release v0.9.40\n\nevent_id=sha256:${"0".repeat(64)}`;
  }, /previous release tag and packed lock disagree/],
  ["a different source lock", (s: any) => {
    const lock = JSON.parse(Buffer.from(s.api[chainPublishedSourceLock].content, "base64").toString("utf8"));
    lock.run_id += 1;
    s.api[chainPublishedSourceLock].content = Buffer.from(JSON.stringify(lock)).toString("base64");
  }, /previous package\/source lock differs/],
] as Array<[string, (s: any) => void, RegExp]>) {
  test(`chain-published previous release without gitHead: refuses ${label}`, () => {
    const actual = invoke("previousIdentity", (root) => {
      const s = chainPublishedPrevious(root);
      mutate(s);
      return s;
    });
    assert.equal(actual.result.status, 1);
    assert.match(actual.output.error, error);
  });
}
