FROM node:22-alpine
WORKDIR /app
COPY . .
# npm is only needed to install; the image runs without it (fewer packages, fewer vulnerabilities).
RUN npm install --omit=dev && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
RUN mkdir -p /data && chown node:node /data
# Runs as the unprivileged "node" user (uid 1000). Nothing here needs to write to /app.
USER node
CMD ["node_modules/.bin/tsx", "services/storage-node/src/index.ts"]
