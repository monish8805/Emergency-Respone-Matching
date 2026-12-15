FROM node:22-alpine
WORKDIR /app
COPY . .
# npm is only needed to install; the image runs without it (fewer packages, fewer vulnerabilities).
RUN npm install --omit=dev && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
# Runs as the unprivileged "node" user (uid 1000). Nothing here needs to write to /app.
USER node
CMD ["node_modules/.bin/tsx", "services/matching-service/src/index.ts"]
