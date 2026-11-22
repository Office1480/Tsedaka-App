# Tsédaka — application + base SQLite dans un seul conteneur (aucune dépendance npm).
FROM node:24-alpine
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app
COPY index.html sw.js manifest.webmanifest ./
COPY css ./css
COPY js ./js
COPY icons ./icons
COPY server ./server
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
CMD ["node", "server/server.js"]
