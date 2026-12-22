# syntax=docker/dockerfile:1

# Duel Masters NestJS backend.
# Self-contained; build context MUST be the nestjs folder:
#   docker build -f backends/nestjs/Dockerfile backends/nestjs

FROM node:22-alpine AS build
WORKDIR /app

COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src/ ./src/
COPY migrations/ ./migrations/
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations

USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]