# Self-contained Glama-deployable MCP image: the pineforge-release base (the
# pineforge-engine runtime + the bundled codegen transpiler, g++, the prebuilt
# libpineforge.a, entrypoint.sh) plus the Node MCP server. Runs every tool with
# no host Docker daemon — the local entrypoint (dist/index.local.js) execs the
# base image entrypoint in-process.
#
# CI supplies repository@sha256 from release-lock.json, never a moving tag.
# Both arguments are checked against that same lock during the build.
ARG PINEFORGE_RELEASE_IMAGE

# --- build MCP dist + prod deps (reproducible: committed lockfile + npm ci) ---
FROM node:22-slim AS mcp
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

# --- final: pineforge-release image + node runtime + MCP server ---
FROM ${PINEFORGE_RELEASE_IMAGE}
ARG PINEFORGE_RELEASE_IMAGE
ARG PINEFORGE_RELEASE_VERSION
ARG PINEFORGE_SOURCE_SHA
# We copy only the `node` binary onto the release base. This is sound ONLY while
# the base stays Debian/glibc-compatible with node:22-slim (node is
# dynamically linked against glibc + libstdc++). If the engine base ever moves
# to Alpine/musl or a divergent glibc, node will fail at load — switch to
# installing node in the final stage instead of copying the binary.
# Root ONLY for build-time setup (COPY is root-owned; the chown below needs
# root). The engine base went non-root (USER pineforge, uid 10001) in 0.10.1 —
# we keep that hardened default and drop back to it before ENTRYPOINT.
USER root
COPY --from=node:22-slim /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=mcp /app/dist ./dist
COPY --from=mcp /app/node_modules ./node_modules
COPY --from=mcp /app/package.json ./
COPY --from=mcp /app/release-lock.json ./
RUN node --input-type=module -e 'import fs from "node:fs"; const l=JSON.parse(fs.readFileSync("release-lock.json")); if (process.argv[1] !== `${l.image.repository}@${l.image.digest}` || process.argv[2] !== l.release_version) throw Error("build arguments contradict release lock")' "${PINEFORGE_RELEASE_IMAGE}" "${PINEFORGE_RELEASE_VERSION}"
# The server works in the folder that the user mounts at /work (src/workdir.ts).
# Without one its reports go to cwd (= /app), and with the container; engine temp
# work already goes to world-writable /tmp. Give the non-root runtime user
# ownership of /app so that a report without a mounted folder is written at all.
RUN chown -R 10001 /app
# The check_tradingview_parity grading core (driver + the vendored engine
# harness and grader), copied after the chown so it stays root-owned and
# read-only to the runtime user.
COPY --from=mcp /app/parity ./parity
ENV PINEFORGE_PREFIX=/opt/pineforge \
    PINEFORGE_ALLOW_ANYWHERE=1 \
    PINEFORGE_VERSION=${PINEFORGE_RELEASE_VERSION}
# Ownership annotation for the official MCP Registry — its validator checks this
# label on the published image and requires it to match the `name` in server.json.
LABEL io.modelcontextprotocol.server.name="io.github.pineforge-4pass/pineforge-backtest-mcp"
# Identify this image as the MCP server, not the pineforge-release base it is
# built FROM (which would otherwise leave its title, description and source
# link on this image). The revision identifies this consumer's tested source;
# the release-image label records the exact inherited hub digest.
LABEL org.opencontainers.image.title="pineforge-backtest-mcp" \
      org.opencontainers.image.description="Offline MCP server: PineScript v6 -> C++ backtests at deterministic TradingView parity (pineforge-release engine + bundled codegen, stdio)" \
      org.opencontainers.image.source="https://github.com/pineforge-4pass/pineforge-backtest-mcp" \
      org.opencontainers.image.url="https://github.com/pineforge-4pass/pineforge-backtest-mcp" \
      org.opencontainers.image.revision="${PINEFORGE_SOURCE_SHA}" \
      io.pineforge.release.image="${PINEFORGE_RELEASE_IMAGE}"
# Drop privileges: run the MCP server as the engine base's non-root user (uid
# 10001). To write into a HOST bind-mount, mount it (-v <hostdir>:/work) and pass
# --user $(id -u):$(id -g), so that the files carry your ownership. File names
# count from /work then.
USER 10001
ENTRYPOINT ["node", "/app/dist/index.local.js"]
