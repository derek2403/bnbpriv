# Built from the repository root: the keeper reads the deployment the app uses.
FROM node:24.19.0-bookworm-slim
WORKDIR /srv
ENV NODE_ENV=production CHAIN_ID=97 ALIVE_FILE=/tmp/keeper-alive
COPY keeper/package.json keeper/package-lock.json ./keeper/
RUN npm ci --prefix keeper --omit=dev --no-audit --no-fund
COPY keeper/src ./keeper/src
COPY app/package.json ./app/
COPY app/src/generated ./app/src/generated
USER node
CMD ["node", "keeper/src/main.ts"]
