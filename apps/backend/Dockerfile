FROM node:22-bookworm-slim AS build

WORKDIR /workspace

# The npm workspace lockfile is at the repository root. Keep all workspace
# manifests available so npm can resolve the lockfile consistently.
COPY package.json package-lock.json ./
COPY tsconfig.base.json ./tsconfig.base.json
COPY apps/backend/package.json apps/backend/package.json
COPY apps/frontend/package.json apps/frontend/package.json
RUN npm ci

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

COPY apps/backend/prisma apps/backend/prisma
COPY apps/backend/src apps/backend/src
COPY apps/backend/tsconfig.json apps/backend/tsconfig.build.json apps/backend/
RUN npm run prisma:generate --workspace @fincore/backend \
    && npm run build --workspace @fincore/backend
RUN npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /workspace

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build --chown=node:node /workspace/package.json ./package.json
COPY --from=build --chown=node:node /workspace/package-lock.json ./package-lock.json
COPY --from=build --chown=node:node /workspace/node_modules ./node_modules
COPY --from=build --chown=node:node /workspace/apps/backend/package.json ./apps/backend/package.json
COPY --from=build --chown=node:node /workspace/apps/frontend/package.json ./apps/frontend/package.json
COPY --from=build --chown=node:node /workspace/apps/backend/dist ./apps/backend/dist
COPY --from=build --chown=node:node /workspace/apps/backend/prisma ./apps/backend/prisma

EXPOSE 4000
USER node
CMD ["npm", "start", "--workspace", "@fincore/backend"]
