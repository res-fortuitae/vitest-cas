# The remote cache server. From the repo root:
#   docker build -f deploy/docker/Dockerfile -t vitest-cas-server .
#   docker run -p 3939:3939 -v vitest-cas:/data -e VITEST_CAS_SERVER_TOKEN=... vitest-cas-server
FROM node:24-slim AS build
WORKDIR /src
RUN npm install -g pnpm@12
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY build.mjs tsconfig.json tsconfig.cloudflare.json ./
COPY src src
RUN pnpm build

# The CLI is bundled, so the server needs no node_modules.
FROM node:24-slim
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/dist/cli.js dist/cli.js
COPY --from=build /src/dist/cli dist/cli
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3939
ENTRYPOINT ["node", "dist/cli.js", "serve", "--host", "0.0.0.0", "--cas-dir", "/data"]
