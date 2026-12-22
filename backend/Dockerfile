# The SNAP! backend. Built from the repository root (it uses the shared wallet core in utils/):
#   docker build -f backend/Dockerfile .
FROM node:24.19.0-bookworm-slim
WORKDIR /srv
ENV NODE_ENV=production CHAIN_ID=97 ALIVE_FILE=/tmp/backend-alive PORT=8787
# Every workspace manifest is needed for npm to check the lockfile; only the backend and utils are installed.
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/mobile/package.json apps/mobile/
COPY apps/ext/package.json apps/ext/
COPY contracts/package.json contracts/
COPY utils/package.json utils/
COPY backend/package.json backend/
RUN npm ci -w @snap/backend -w @snap/utils --omit=dev --no-audit --no-fund --ignore-scripts
COPY utils/src utils/src
COPY backend/src backend/src
# The gas station's book lives in /data (the snap-data volume); a new named volume takes this owner.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8787
CMD ["node", "backend/src/index.ts"]
