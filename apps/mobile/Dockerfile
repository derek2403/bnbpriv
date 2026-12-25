# The SNAP! mobile app (the installable PWA). Built from the repository root (it uses the shared wallet UI and the
# wallet core):
#   docker build -f apps/mobile/Dockerfile .
FROM node:24.19.0-bookworm-slim AS build
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1
# Every workspace manifest is needed for npm to check the lockfile; only the root, the mobile app and utils install.
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/mobile/package.json apps/mobile/
COPY apps/ext/package.json apps/ext/
COPY contracts/package.json contracts/
COPY utils/package.json utils/
COPY backend/package.json backend/
RUN npm ci -w @snap/mobile -w @snap/utils --include-workspace-root --no-audit --no-fund --ignore-scripts
COPY utils/src utils/src
COPY wallet-ui wallet-ui
COPY apps/mobile apps/mobile
COPY apps/shared apps/shared
COPY apps/web/scripts apps/web/scripts
# Zama's key and CRS, served from this origin (see the script).
RUN node apps/web/scripts/mirror-zama-keys.mjs apps/mobile
# The domain the app lives on (compose.yaml passes WEB_DOMAIN); empty means wallet-ui/site.ts's default.
ARG SNAP_DOMAIN=""
RUN SNAP_DOMAIN="$SNAP_DOMAIN" npm run build -w @snap/mobile

# Only Next's standalone server, its static files and public/ ship.
FROM node:24.19.0-bookworm-slim
WORKDIR /srv
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build /repo/apps/mobile/.next/standalone ./
COPY --from=build /repo/apps/mobile/.next/static apps/mobile/.next/static
COPY --from=build /repo/apps/mobile/public apps/mobile/public
USER node
EXPOSE 3000
CMD ["node", "apps/mobile/server.js"]
