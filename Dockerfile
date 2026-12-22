# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY admin/package.json admin/
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src src
COPY upstream upstream
COPY scripts scripts
COPY bench bench
COPY migrations migrations
COPY admin admin
RUN npm run build && npm run build:admin && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production ADMIN_UI_DIR=/app/admin/dist
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/migrations migrations
COPY --from=build /app/admin/dist admin/dist
USER node
EXPOSE 8080
CMD ["node", "dist/src/main.js"]
