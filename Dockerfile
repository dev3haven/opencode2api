# syntax=docker/dockerfile:1.29.0
FROM oven/bun:1.5.0-alpine AS build
WORKDIR /app
COPY package.json bun.js warp.js foxyproxy.js config.json ./
COPY assets ./assets
COPY scripts ./scripts
RUN bun scripts/build-binary.mjs --out dist/opencode2api --no-aux

FROM oven/bun:1.5.0-alpine AS runtime
LABEL org.opencontainers.image.source="https://github.com/dev3haven/opencode2api"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=47821 WARP_WIREPROXY_PATH=/usr/local/bin/wireproxy
WORKDIR /app
RUN --mount=type=cache,target=/etc/apk/cache,sharing=locked apk add ca-certificates tar \
    && addgroup -S -g 1001 opencode2api \
    && adduser -S -D -H -u 1001 -G opencode2api opencode2api \
    && mkdir -p /var/lib/opencode2api \
    && chown 1001:1001 /var/lib/opencode2api
COPY --from=build --chown=1001:1001 --link /app/dist/opencode2api /usr/local/bin/opencode2api
COPY --chown=1001:1001 --link config.json ./config.json
COPY --chown=1001:1001 --link scripts/install-wireproxy.mjs /tmp/install-wireproxy.mjs
COPY --chown=1001:1001 --link scripts/generate-opencode-config.mjs ./scripts/generate-opencode-config.mjs
COPY --chown=1001:1001 --link docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN bun /tmp/install-wireproxy.mjs --output /usr/local/bin/wireproxy --force \
    && rm /tmp/install-wireproxy.mjs \
    && chmod 755 /usr/local/bin/opencode2api /usr/local/bin/docker-entrypoint.sh /usr/local/bin/wireproxy
USER 1001:1001
EXPOSE 47821
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
