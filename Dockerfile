FROM node:20-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DB_FILE=/data/twiggy.db
ENV ALLOW_DEV_ENDPOINTS=0

COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY data/seed ./data/seed

RUN mkdir -p /data /app/data && chown -R 1000:1000 /app /data
USER 1000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
