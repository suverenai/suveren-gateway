# Build the same artifact as the npm distribution (`bundle/dist/`) and
# ship it under tini. One source of truth — the npm path and Docker
# image differ only in their supervisor wrapper (npm CLI vs. tini +
# `node server.js`).
#
# ─── Build stage ────────────────────────────────────────────────────────────
# Base image pinned by digest (node:22-slim); a new base is taken on purpose, by changing this line.
FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@9 --activate

WORKDIR /build
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/ apps/
COPY bundle/ bundle/
# Integration manifests — bundle/build.mjs bundles them (content/integrations).
COPY content/ content/
# bundle/build.mjs puts LICENSE and NOTICE into the package (Apache-2.0 §4).
COPY LICENSE NOTICE ./

# No fallback: a lockfile that does not match package.json fails the build.
RUN pnpm install --frozen-lockfile
RUN pnpm build

# Pull profiles BEFORE assembling the bundle — bundle/build.mjs copies the
# profile catalog into the bundle, so /hap-profiles must already exist (else it
# fails with "Missing profiles"). The clone is also reused by the production
# stage, so the runtime image needs no git.
# The exact catalog this release was tested with: the same commit as in publish-npm.yml and publish-windows.yml.
ARG HAP_PROFILES_REF=41ff5dd8f24e0aa33185b5f5d99a17814c8e050c
RUN git init -q /hap-profiles \
    && git -C /hap-profiles fetch -q --depth 1 https://github.com/humanagencyprotocol/hap-profiles.git "$HAP_PROFILES_REF" \
    && git -C /hap-profiles checkout -q FETCH_HEAD \
    && rm -rf /hap-profiles/.git

# Assemble the publishable bundle, incl. the profile catalog. Output: /build/bundle/dist/
RUN HAP_PROFILES_SRC=/hap-profiles node bundle/build.mjs

# ─── Production stage ──────────────────────────────────────────────────────
FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS production

RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# The bundle assembled by the build stage is the entire production tree:
#   /app/server.js                supervisor entry (== `node bin/suveren-gateway.js`'s server)
#   /app/bin/suveren-gateway.js   CLI (unused inside Docker but harmless)
#   /app/dist/ui/             static UI
#   /app/dist/control-plane/  built CP
#   /app/dist/mcp-server/     built MCP server
#   /app/package.json         flat runtime deps (workspace alias rewritten)
COPY --from=build /build/bundle/dist/ /app/

# Install only the runtime deps declared in the bundle's flat package.json.
# No pnpm workspace, no devDeps. The `@hap/core` workspace alias was
# rewritten to `npm:@humanagencyp/hap-core@<pin>` by bundle/build.mjs so
# this resolves cleanly without any source-code rewriting.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# Pre-install every connector from the lockfile that ships with the gateway (exact versions, integrity hashes, no
# install scripts) into the writable runtime folder, so the first user-driven enable does not hit npm. The gateway
# checks this tree against the same lock at start of each connector.
COPY content/connector-locks/ /app/content/connector-locks/
RUN mkdir -p /app/integrations && cp /app/content/connector-locks/package.json /app/content/connector-locks/package-lock.json /app/integrations/ \
    && cd /app/integrations && npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force \
    && chown -R node:node /app/integrations

# Integration manifests (read-only source the gateway lists in the UI).
# Distinct from /app/integrations which is a writable runtime install dir.
COPY content/integrations/ /app/content/integrations/
# Default setup guides (setup__get_guide); SUVEREN_GUIDES_DIR may add an override folder.
COPY content/guides/ /app/content/guides/

# Profiles
COPY --from=build /hap-profiles /hap-profiles

# Mount points — owned by the unprivileged runtime user (see USER below).
RUN mkdir -p /app/data && chown -R node:node /app/data

ARG GIT_SHA=dev
ENV HAP_BUILD_SHA=$GIT_SHA
ENV HAP_UI_DIST=/app/dist/ui
ENV SUVEREN_DATA_DIR=/app/data
ENV SUVEREN_CP_PORT=3000
ENV SUVEREN_MCP_PORT=3030
# A container must listen on its own interface. Whether the ports reach the
# network is decided where they are published (docker-compose: host loopback
# only). To expose the agent port further, also set SUVEREN_MCP_TOKEN.
ENV SUVEREN_BIND_HOST=0.0.0.0
ENV SUVEREN_CONTAINER=1
ENV SUVEREN_MCP_INTERNAL_URL=http://127.0.0.1:3030
# The documented host mapping (-p 7430:3030) — what the UI tells AI assistants
# to connect to. Override when mapping a different host port.
ENV SUVEREN_MCP_PUBLIC_PORT=7430
ENV SUVEREN_MANIFESTS_DIR=/app/content/integrations
ENV SUVEREN_BUILTIN_GUIDES_DIR=/app/content/guides
ENV SUVEREN_INTEGRATIONS_DIR=/app/integrations
ENV SUVEREN_PROFILES_DIR=/hap-profiles
ENV NODE_ENV=production

EXPOSE 3000 3030

# The vault, gate store, denial log and execution log all live here. Declaring
# it a volume stops a container replacement from silently discarding them into
# a throwaway container layer. docker-compose.yml binds it to ~/.suveren;
# Kubernetes ignores this line and uses its own volume spec.
VOLUME ["/app/data"]

# An orchestrator otherwise cannot tell a wedged gateway from a healthy one —
# the "Starting… / Not running" failure mode is invisible without this.
# start-period covers first boot, where the MCP server npm-installs the
# personalDefault integrations inside its listen callback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "const p=process.env.SUVEREN_CP_PORT||3000;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Run unprivileged. Kubernetes clusters enforcing the restricted Pod Security
# Standard reject root containers outright, and nothing here needs a privileged
# capability. Linux bind mounts: the host dir mounted at /app/data must be
# writable by uid 1000 (Docker Desktop on macOS/Windows maps this for you, so
# docker-compose.yml works unchanged).
USER node

# tini handles PID 1 / signal forwarding; server.js supervises the two
# child processes (CP + MCP) and propagates SIGINT/SIGTERM to them.
ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/server.js"]
