# Gatepass (Next.js standalone server). The whole app: pages, backend, webhooks.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# Also used by the one-off migration container (see infra/docker-compose.yml).
FROM deps AS build
WORKDIR /app
COPY . .
# Only the address of Supabase Realtime, which goes into the Content Security
# Policy. Leave it empty to poll instead. No secret is needed to build.
ARG SUPABASE_URL=
# The site's address, for the share image. Optional.
ARG APP_URL=
ENV SUPABASE_URL=$SUPABASE_URL \
    APP_URL=$APP_URL \
    NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/ >/dev/null 2>&1 || exit 1
CMD ["node", "server.js"]
