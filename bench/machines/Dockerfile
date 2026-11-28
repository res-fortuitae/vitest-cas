# One image per Node major for the cross-machine benchmark (bench/machines/run.mjs).
# Build context: bench/.work/machines/ctx (prepared by run.mjs):
#   vitest-cas.tgz            `npm pack` of this repo's build, identical for every machine
#   projects/<name>/          generated test projects with their package-lock.json
#                             (generated once, in a node:24 Linux container)
#   variants/<name>/          package.json + package-lock.json of a project with one
#                             package bumped (M10), npm cache warmed for them too
#   agent.mjs                 in-container runner (bench/machines/agent.mjs)
ARG NODE=24
FROM node:${NODE}-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git iproute2 iptables procps ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY vitest-cas.tgz /opt/seed/vitest-cas.tgz
COPY projects /opt/seed/projects
COPY variants /opt/seed/variants
# The server runs vitest-cas from here; machines unpack the same tarball into each project.
RUN mkdir -p /opt/vitest-cas && tar xzf /opt/seed/vitest-cas.tgz -C /opt/vitest-cas --strip-components=1
# Warm the npm cache so each machine's `npm ci` needs no registry round trips.
RUN for p in /opt/seed/projects/*; do (cd "$p" && npm ci --no-audit --no-fund --loglevel=error && rm -rf node_modules); done \
  && for v in /opt/seed/variants/*; do [ -d "$v" ] || continue; d=$(mktemp -d) && cp "$v"/package*.json "$d" && (cd "$d" && npm ci --no-audit --no-fund --loglevel=error) && rm -rf "$d"; done
COPY agent.mjs /opt/bench/agent.mjs
CMD ["sleep", "infinity"]
