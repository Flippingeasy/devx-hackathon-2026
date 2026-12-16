# The Sluice keeper: submits reward claims and earns their bounties.
# Build from the repository root:  docker build -f operator/Dockerfile -t sluice-keeper .
# It holds no wallet and no deployment: both are mounted when it runs.
FROM node:22.22.1-bookworm-slim@sha256:4f77a690f2f8946ab16fe1e791a3ac0667ae1c3575c3e4d0d4589e9ed5bfaf3d AS build
WORKDIR /src/off-chain
COPY off-chain/package.json off-chain/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY blueprint/plutus.json /src/blueprint/plutus.json
COPY off-chain/tsconfig.json ./
COPY off-chain/scripts ./scripts
COPY off-chain/src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22.22.1-bookworm-slim@sha256:4f77a690f2f8946ab16fe1e791a3ac0667ae1c3575c3e4d0d4589e9ed5bfaf3d
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/off-chain/package.json ./
COPY --from=build /src/off-chain/node_modules ./node_modules
COPY --from=build /src/off-chain/dist ./dist
COPY LICENSE ./
COPY operator/keeper.sh operator/healthy.sh ./
# settings.json, engine.json and, if used, epochs/ are read from here.
WORKDIR /data
USER node
HEALTHCHECK --interval=1m --timeout=5s --start-period=5m CMD ["sh", "/app/healthy.sh"]
ENTRYPOINT ["sh", "/app/keeper.sh"]
