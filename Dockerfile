# Stage 1: pack the browser extension and the Windows tools from their current folders.
FROM node:22-alpine AS extension
WORKDIR /build
COPY scripts/build-extension.mjs ./scripts/
COPY extension ./extension
COPY windows ./windows
RUN node scripts/build-extension.mjs extension dist/voler-extension.zip \
 && node scripts/build-extension.mjs windows dist/voler-windows.zip voler-windows

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY --from=extension /build/dist/ ./dist/
ENV NODE_ENV=production PORT=8080 DATA_FILE=/data/links.json
# A clone made with a strict umask has files only its owner can read; the app runs as another user.
RUN chmod -R a+rX package.json package-lock.json src public dist && mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "src/server.js"]
