FROM node:22-bookworm-slim AS build

WORKDIR /workspace
ARG NEXT_PUBLIC_FINCORE_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_FINCORE_API_URL=${NEXT_PUBLIC_FINCORE_API_URL}
COPY package.json package-lock.json ./
COPY tsconfig.base.json ./tsconfig.base.json
COPY apps/backend/package.json apps/backend/package.json
COPY apps/frontend/package.json apps/frontend/package.json
RUN npm ci

COPY apps/frontend/package.json apps/frontend/tsconfig.json apps/frontend/next-env.d.ts apps/frontend/postcss.config.mjs apps/frontend/
COPY apps/frontend/src apps/frontend/src
RUN npm run build --workspace @fincore/frontend
RUN npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /workspace

COPY --from=build --chown=node:node /workspace/package.json ./package.json
COPY --from=build --chown=node:node /workspace/package-lock.json ./package-lock.json
COPY --from=build --chown=node:node /workspace/node_modules ./node_modules
COPY --from=build --chown=node:node /workspace/apps/backend/package.json ./apps/backend/package.json
COPY --from=build --chown=node:node /workspace/apps/frontend/package.json ./apps/frontend/package.json
COPY --from=build --chown=node:node /workspace/apps/frontend/.next ./apps/frontend/.next
COPY --from=build --chown=node:node /workspace/apps/frontend/src ./apps/frontend/src

EXPOSE 3000
USER node
CMD ["npm", "start", "--workspace", "@fincore/frontend"]
