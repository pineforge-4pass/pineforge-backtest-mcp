# Offline MCP release-chain adapter

This implements Brief 6 of the 2026-10-16 release-chain design. Stable hub
releases produce a protected update PR, run this consumer's CI and real stdio
runtime suites, merge on current evidence, and publish through `publish.yml`.
Prereleases use npm `next` and fixed image/GitHub prerelease versions; they do
not activate `latest` or enter the MCP Registry.

## Receiving a ready release

The default-branch `pineforge-release.yml` accepts `repository_dispatch` with
`event_type: pineforge-release` and the exact `pineforge/release-ready/v1` payload
from section 3.2. `scripts/release-contract.mjs` rejects the legacy three-field
payload, extra/missing fields, contradictory types/versions, wrong source
repositories, missing HPO after the cutoff, malformed hashes and circular
manifest identities.

The engine and codegen share one version, and the facts are filed under it. The
release and HPO share theirs: the same `X.Y`, and a patch that is not below the
engine's, because a release may bring a new optimizer on an unchanged engine
(2.0.1 stands on engine 2.0.0). A prerelease has one version for all of them.

The receiver downloads `release-manifest.json` from the fixed hub repository's
`v<release_version>` release, hashes its original bytes, and compares the
manifest's `release_version`, `prerelease`, `hub_commit`, `versions`, `image` and
`facts` with the dispatch. The design does not define a separate manifest
schema; additional manifest evidence is allowed, and self-identity fields are
forbidden. These artifact fields must retain the same names in the hub lane.
It then verifies hub/component source tags, original facts bytes and their
measured release entry, codegen PyPI/npm package bytes, HPO wheel/sdist bytes
when present, and OCI index/child/config identities and version/source labels.
The package and image data are fetched from their fixed upstream repositories.

A new event creates:

```text
bot/pineforge-release/main/<stable|next>/<version>-<manifest12>
```

The PR changes `VERSION`, `package.json`, `package-lock.json`, `server.json`,
`release-lock.json` and `release-manifest.json`. From hub release 1.11.0 onward,
it also refreshes the engine parity payload files that the manifest names in
`parity/vendor`, `parity/vendor/SHA256SUMS`, the source statement in
`parity/README.md`, and the grader hash/source in `parity/pf_parity.py`, and
removes the payload files that this release no longer ships. The receiver checks
every fetched byte from the pinned engine commit against the manifest before
writing any vendor file. The strict PR allowlist includes exactly these
additional paths for events carrying the validated parity identity. The
independent package version uses the existing semver/patch-bump rules. The full event identity appears in a
machine-readable PR marker. The App pushes only this branch. Duplicate desired
or applied events create no new PR or publication. Older events are superseded;
a newer PR closes obsolete bot PRs while preserving their branches and commits.
The same release version with a different manifest is an error.

`release-lock.json` stores the validated dispatch unchanged. Builds generate
`src/release.generated.ts` from it, and npm's runtime defaults to its digest.
`PINEFORGE_IMAGE` remains an explicit user override. The Dockerfile accepts only
the locked `repository@sha256` and checks the supplied version/image arguments
against the copied lock. Its labels identify the tested consumer source and hub
base. Deployment never resolves a newer hub tag.

The initial lock is explicitly `pineforge/offline-bootstrap/v1`, pinned to the
existing 1.5.0 image observed in GHCR on 2026-10-16. The current package remains
0.9.40. This permits building the existing source without fabricating a ready
manifest or facts evidence. Publication rejects this bootstrap schema. The first
newer ready release replaces it through the ordinary update PR.

## Required CI and merge gate

Configure `release/ready` from the `Test` workflow as a required check on `main`,
with strict up-to-date branches. The workflow preserves build/typecheck and all
existing unit tests and packs npm once in `test`. After that job succeeds,
`runtime-npm` and `runtime-image` run independently, each with amd64 and arm64
matrix entries on `ubuntu-24.04` and `ubuntu-24.04-arm`, with matrix fail-fast
disabled. npm jobs install the packed tarball; image jobs build the same
self-contained candidate natively and retain its tested image tar. All four
jobs prepare and verify the frozen fixtures and run their delivery entry point
against the locked hub image.

Ordinary PR pushes cancel stale runs of `Test`. Only `pull_request` events whose head branch
does not start with `bot/pineforge-release/`, with at least one non-empty
`GITHUB_ACTOR` or `GITHUB_TRIGGERING_ACTOR` and neither login ending in `[bot]`,
and with a non-empty diff containing exclusively paths matching `^docs/.+\.md$`
skip `test` and both runtime matrices (all four runtime jobs);
`release/ready` still verifies successful classification and the skipped jobs.
README.md, LICENSE and all other paths require the full graph; diff failures
and two missing/empty actors fail closed. The release App login is derived at
run time from `steps.app.outputs.app-slug` in `release-pr.yml:60` and
`pineforge-release.yml:42`; no static bot-login variable or configuration was
found by repository search, so both actor checks apply to every `[bot]` suffix.
Publisher `workflow_call` runs inherit `push` or `workflow_dispatch`, which can
never classify as docs-only. Bot release PRs and publisher calls always run the full Test graph
with unique run/attempt concurrency groups, without cancellation or queueing.

`scripts/release-receipt.mjs` requires `test`, `runtime-npm (amd64)`,
`runtime-npm (arm64)`, `runtime-image (amd64)`, `runtime-image (arm64)` and
`release/ready` in both CI and E2E receipts, with no approved skips. Deployment
requires the same names prefixed with `gates / ` alongside the existing
publisher jobs. `checkEvidence` requires exactly one completed, permitted result
per expected name. The hub's offline `RELEASE_RECEIPT_POLICY` must match this
expanded inventory; the former two broad runtime names cannot satisfy it.
`changes` and publisher `gates / changes` remain additional classification jobs.
The required aggregate check's name remains `release/ready`.

`test/docs-only-bot-replay.test.ts` replays the real classifier CLI in a temporary
Git merge containing only `docs/x.md`, evaluates the job conditions parsed from
`test.yml`, expands both architectures in each runtime matrix, and calls the real
`checkEvidence` for CI and E2E: the bot-shaped release PR must report `test`,
all four mode-specific runtime jobs and `release/ready` as `success`; the same
human docs-only diff skips test and both runtime matrices and is rejected with
`approved_skips: []`.
This is a replay using real expressions and scripts, not a live bot PR;
jobs selected to run have synthetic successful outcomes, so it verifies routing
and receipt acceptance/refusal rather than actual runtime execution.

Each entry point runs the existing parity, syminfo and negative stdio suites,
plus an identity assertion. The declared top-level test counts are respectively
1, 12, 19 and 1. Parity additionally requires agreement for all 30 seeded probes.
The corpus is pinned to commit `11ef0350f60a27245f400b669a6edb329a1dfca6`, the one
that engine v2.0.0 pins and is graded on, the
original LFS feed is SHA-256 checked, and the vendored resampler derives 15m
bars.

The syminfo and negative suites run on a made market: `test/fixtures/made.ts`
makes 2188 4-hour bars, the same bytes on every machine, and a script that trades
on them. The syminfo suite holds each report against the one that the locked release
image prints when it is run by itself on the same script, bars and settings, and the
negative suite checks the server's own backtest of the script, written as TradingView
exports a list, and changes that list.

The network-fetch negative case uses a local Binance HTTP server
(`test/e2e/binance-stub.ts`) serving the made bars and a hand-made list of symbols.
The real transpiler, compiler, engine and grader still execute.
The self-contained image runs its real local entry point through stdio with
matching host/container paths, including the temporary-path refusal cases.
Successful parity calls must report the manifest's actual engine/codegen
versions. npm must choose its digest without `PINEFORGE_IMAGE` being set.

`release/ready` needs `changes`, `test`, `runtime-npm` and `runtime-image`. The
non-docs gate requires all four dependency results to succeed and four complete
architecture/entry-point receipts. The docs-only gate requires successful
classification and all three execution dependencies skipped; a partially run
runtime graph fails. Failed, cancelled, skipped, missing, empty, stale-source
or different-manifest runtime results fail the non-docs gate. The tested tarball
integrity, fixture inventory digest, candidate config IDs and archive hashes
are retained.
A CI-only mutation witness restores the former `:latest` default and requires
the actual pin regression to fail with an assertion error; source is restored
in `finally`. Its red TAP and proof are retained with the packed artifact.

`release-pr.yml` runs trusted main code on `workflow_run`, main pushes and a
15-minute reconciliation cadence. It refuses human/unknown commits or changes
outside the allowlist. Before merging it re-verifies the artifacts, latest
successful Test evidence, exact head, current base and newest desired event.
An outdated branch is updated with the App and requires fresh ordinary CI.
It uses the protected merge API with the expected head SHA, never an admin merge.
After merge, it tags the landed release PR commit without rewriting any tag.
Receiver completion also wakes this coordinator; the receiver retains only the
unchanged validated ready event as internal handoff data. The coordinator reports
failed or superseded deliveries using the shared contract.

## Publishing, receipts and repair

`publish.yml` is still the sole npm/GHCR/GitHub/MCP Registry publisher. It reuses
the complete Test workflow for the landed tag source before any distribution.
It requires an annotated tag matching VERSION and event identity and a merged
release PR. Direct/manual branch publication is rejected.

The publisher saves the previous npm channel and GHCR `latest` digest, requiring
agreement with the prior fixed image version. It publishes the saved tested
architecture images and composes their fixed-version index. It publishes the
exact tested npm tarball under an event-specific candidate tag, verifies npm
integrity, and publishes/verifies the stable MCP Registry entry. Only then can
it move npm `latest`/`next`, stable GHCR `latest`, and GitHub Latest. A final fresh
desired-release check prevents superseded promotion. Fixed versions/assets are
never overwritten or removed.

The npm toolchain is pinned to **11.21.0**, the documented minimum 11.x CLI for
OIDC dist-tag management. Before npm publication, the workflow performs the real
`npm dist-tag add` operation pointing the existing channel at its recorded
current version and reads it back. This proves this workflow's OIDC dist-tag
permission without advancing the channel. A failed proof blocks npm/Registry
publication and channel activation. See [npm's trusted-publisher documentation](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).

Artifacts include run attempts. Failed-job reruns select the latest evidence for
each job of the same run and retain earlier history. The channel snapshot records
which exact packed and gated artifacts to reuse; publication does not rebuild.
The collector extracts each selected artifact into `.release-ci/<artifact-prefix>/`
(for example, `offline-package`, `offline-runtime-npm-amd64`,
`offline-runtime-image-arm64`, or `offline-image-arm64`).
All downloaded inputs are read from those directories, so common TAP filenames
and candidate metadata cannot collide. Evidence collection downloads all four
`offline-runtime-<npm|image>-<amd64|arm64>-<run>-<attempt>` artifacts separately;
the gate requires each artifact's single runtime row to match its mode and
architecture. The image tar artifacts keep their `offline-image-<arch>` prefix.
Locally produced upload files remain directly under `.release-ci`.
Re-run failed jobs after a transient publication failure. Do not rerun successful
image-build jobs after publishing fixed versions: a newly built image may differ,
and the fixed-version guard correctly refuses to replace it. A source fix uses a
tested patch release. A fully successful publication is not published again.

A further server version on the same PineForge release comes only by a named
reason. `next-server-version.json` on `main` says which version it follows
(`after`) and why (`reason`, one sentence of plain words). Once `main` has that
version and its publication is verified, or has failed, the coordinator opens the
bot's request for the next version and puts the reason into its text. The lock, the
manifest and the parity files stay byte-identical, and it goes through the same
checks, merge and publication as every version. Without the file, or while `main`
has another version than the one it names, nothing is opened, and a request that
somebody closed is not opened again while its branch exists. The file may stay on
`main` behind its use: it does nothing any more. The hub has the release
as verified by then and takes nothing less for it, so it gets the final `verified`
receipt alone. It also refuses to deliver a release again to a consumer that has
verified it, so this way needs no redelivery.

Promotion failure/cancellation schedules restoration from the recorded snapshot.
A manual restoration uses `publish.yml`, action `restore`, and the original
`receipt_run_id`. It accepts artifacts only from this repository's publisher,
validates source/run identity, and preflights both current channels before any
write. A newer npm/image publication blocks restoration. The same pinned npm CLI
restores the npm pointer through OIDC, restores GHCR/GitHub Latest when stable,
and verifies the results. No package, tag, release, branch or asset is deleted.
The internal restoration evidence records `channels_restored`. The coordinator
reports the rejected publication as `failed`, without claiming it is deployed.

The only hub-facing receipt implements **Consumer receipt contract v1** from the
hub's `docs/release-chain.md`, with `scripts/release_receipts.py` as authority.
Its schema is `pineforge/consumer-receipt/v1`, consumer is `offline`, and all
fifteen required fields are present. Unknown evidence is JSON `null`; attempts
use the reporting run ID and sequences use its positive integer run attempt.
Timestamps are UTC seconds. `scripts/release-receipt.mjs` projects public fields,
hashes raw distribution identities, and writes canonical JSON plus final LF.
Before merge it emits `pending` with null evidence so a later branch update does
not invalidate an old snapshot during polling. A terminal-state Actions rerun
dispatches a fresh coordinator run to supply the larger attempt required by the
hub; a previously verified snapshot is preserved if a rerun's reporting fails.

Only `.github/workflows/release-pr.yml`, job `reconcile`, checks out trusted
`main` and writes `.release-ci/release-receipt.json`. It uploads the exact literal
artifact **`release-receipt-offline`**, containing exactly one root file,
**`release-receipt.json`**, retained for 90 days. Reruns replace that run's live
artifact so the hub never sees ambiguous duplicate names. No PR-head workflow
writes this receipt, and receiver/publisher custom consumer receipts and release
asset receipts have been replaced. Existing gate/runtime/package/OIDC/channel/
restoration artifacts remain internal verification inputs, not alternate hub
completion reports.

A final receipt is dispatched through `release-pr.yml` with `publisher_run_id`
on the exact immutable consumer tag. The workflow definition at that landed
source is trusted because release PR changes are allowlisted; the reporting
script checkout remains `main`. Its Actions `head_sha` must equal `pr.merge`.
The dispatcher verifies that annotated tag, main ancestry, actual merged PR and
allowlist before launching the reporting workflow on its ref.
This satisfies the hub even after `main` advances. The coordinator rechecks the
actual same-repository PR, original successful CI/E2E workflow attempt, every
required job, tested merge parents, and check completion before merge. It then
requires the completed successful publisher's full inventory, distribution
identity observations, and recorded previous identity. Stable MCP Registry jobs
must succeed; only prereleases may skip that job. CI/E2E cannot be substituted
with tag-source checks.

Before publication, the previous npm channel's actual tarball integrity,
release lock, source commit, hub manifest and facts bytes are checked and its
served identity is recorded for rollback. A legacy baseline without that
provenance fails before publication; it needs a reviewed baseline migration.
No previous source/facts identity is invented from the new release. The terminal
`verified` receipt means verified npm/image **distribution**, and does not claim
to update user installations or external hosts such as Glama.

After a successful receipt upload, a **separate hub-only** App token with
Contents write posts `pineforge-release-status` to the fixed hub. Its
`client_payload` has exactly `schema: pineforge/consumer-signal/v1`,
`consumer: offline`, the bare product `release_version`, and numeric `run_id`
of the reporting run containing the artifact. The full receipt is never sent
as the callback. Hub polling recovers a lost callback. Failure/success details
continue to reuse a human-facing incident issue per event and mention
`RELEASE_CHAIN_OWNER`; issues are not receipt transport.

Publication uses `offline-release-publish`, independently of coalesced receiver/
normal coordinator work in `offline-release-control`. Final receipt runs use
`offline-receipt-<publisher run ID>`. `tagLanded` checks existing tags too: it
dispatches a missing/cancelled/skipped publisher on the same immutable tag,
waits for active runs, reports real failures, and requests the final receipt
after success. It neither rewrites tags nor republishes a successful run. The
15-minute cadence repairs a dropped tag run or reporting wakeup.

## Supervisor configuration and lane dependencies

| Name / setting | Scope | Purpose |
|---|---|---|
| `PINEFORGE_APP_ID` | Existing repository/organization Actions secret | Existing GitHub App identity; install on this consumer and the hub. |
| `PINEFORGE_APP_PRIVATE_KEY` | Existing repository/organization Actions secret | Mint separate target-only consumer and hub-only callback tokens. |
| App permissions | This repository | Contents write, Pull requests write, Actions write for same-tag publisher/final-reporter dispatch (receiver requests Actions read only). No required-check/ruleset bypass. |
| App callback permissions | Hub repository only | Separate `repositories: pineforge-release` token with Contents write, minted only after artifact upload. |
| `RELEASE_RECEIPT_POLICY.offline` | Hub `release-automation` environment secret | Set the exact workflow, literal artifact name and complete job inventories from the current executor report. |
| `RELEASE_CHAIN_OWNER` | **New repository/organization Actions variable** | GitHub user or team to mention for failure, recovery and success issues. |
| `release/ready` | Main branch protection/ruleset | Required status from Test; require up-to-date branch and squash merging. Remove App bypass. Any retained required review must be satisfied before automation can merge. |
| Actions, Issues, native arm64 runner | Repository settings | Enable workflows/Issues; permit artifact retention, scoped App PRs, package writes and `ubuntu-24.04-arm`. |
| npm trusted publisher | `@pineforge/backtest-mcp`, this repo, **`publish.yml`** | Allow direct `npm publish` **and** explicitly enable **Allow npm dist-tag**. Keep GitHub OIDC; create no npm token. The publish/restore jobs use GitHub-hosted Node 22 runners. |
| GHCR package permissions | Existing consumer image package | Allow this repository's GITHUB_TOKEN to publish; public read access for distributed images. |
| MCP Registry GitHub OIDC | Existing namespace/repository | Preserve existing registry publishing authorization. |

No new consumer secret is required. Built-in GITHUB_TOKEN handles incidents
separately from the App credentials. Receivers/reporting workflows must land on
default `main` before enabling `offline` in hub `RELEASE_READY_CONSUMERS` and
configuring its receipt policy. The hub collects the literal artifact with
Actions read and validates its full GitHub evidence; a callback alone is never
completion. See [the current executor report](release-chain-offline-report.md)
for the exact policy, sample receipt, callback and static checks. Live CI and
the OIDC proof run after supervisor review/configuration; suites are CI-only.
