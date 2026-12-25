FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DB_PATH=/data/app.db
RUN mkdir /data && chown node:node /data
COPY package.json ./
COPY src ./src
COPY public ./public
USER node
VOLUME /data
EXPOSE 4310
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD ["node", "-e", "fetch('http://127.0.0.1:4310/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "src/server.js"]
