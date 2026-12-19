# Magnus hub: self-hosted companion for the NZB Magnus iOS app.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
# su-exec: start as root only to make /data writable (a bind-mounted folder is often root's), then run as "node".
RUN apk add --no-cache su-exec
ENV NODE_ENV=production MAGNUS_HOST=0.0.0.0 MAGNUS_PORT=7676 MAGNUS_DATA=/data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json docker-entrypoint.sh ./
VOLUME /data
EXPOSE 7676
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${MAGNUS_PORT}/api/health || exit 1
ENTRYPOINT ["/bin/sh", "/app/docker-entrypoint.sh"]
CMD ["node", "dist/server.mjs"]
