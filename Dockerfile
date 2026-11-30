# Stage 1: build. Has the compiler and dev dependencies; none of it ships.
FROM node:22-alpine AS build
WORKDIR /app
# Dependencies first: this layer is reused from cache until package*.json changes.
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Stage 2: run. Only compiled code and production dependencies.
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main"]
