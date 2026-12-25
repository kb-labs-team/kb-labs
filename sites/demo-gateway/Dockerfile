FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.json tsconfig.build.json ./
COPY src ./src

# Zero runtime dependencies — compile directly with TypeScript in build stage
RUN npm install --no-audit --no-fund --ignore-scripts typescript@^5.6.3 @types/node@^24.3.3 \
  && ./node_modules/.bin/tsc -p tsconfig.build.json

FROM node:24-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3005

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/dist ./dist

USER node
EXPOSE 3005

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3005') + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/bin.js"]
