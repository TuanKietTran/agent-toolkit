# The coordinator only. Its bundle has no runtime dependencies.
FROM node:24-alpine AS build
WORKDIR /src
RUN npm install --no-audit --no-fund esbuild@0.25.5 uqr@0.1.3
COPY src ./src
COPY scripts/remote/build.mjs ./scripts/remote/
RUN node scripts/remote/build.mjs server

FROM node:24-alpine
WORKDIR /app
COPY --from=build /src/dist/remote/server/ ./
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 DAC_DATA_DIR=/data
USER 10001:10001
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server.mjs"]
