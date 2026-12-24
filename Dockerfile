FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npx playwright-core install --with-deps chromium && rm -rf /var/lib/apt/lists/*
COPY server.js agent.js brain.js safety.js fwdproxy.mjs ./
COPY public ./public
ENV NODE_ENV=production
EXPOSE 4173
CMD ["node", "server.js"]
