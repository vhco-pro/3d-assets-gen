# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS build
WORKDIR /src
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.base.json tsconfig.web.json tsconfig.node.json tsconfig.e2e.json vite.config.ts ./
COPY app ./app
ARG APP_VERSION=dev
ARG APP_COMMIT=unknown
RUN bun run build:web \
 && bun app/cli/build-exe.ts --version "$APP_VERSION" --commit "$APP_COMMIT" --out /out/asset-studio \
 && mkdir -p /out/data

# The shell-free runtime supplies glibc and libstdc++ together. Debian 13's glibc
# was still affected by CVE-2026-146838 when this digest was selected.
FROM cgr.dev/chainguard/glibc-dynamic@sha256:0030f5220c09b0a47231272acc7ecf03420603cba76bc586228e2f15ea064551
COPY --from=build --chown=nonroot:nonroot /out/data /data
COPY --from=build /out/asset-studio /usr/local/bin/asset-studio
USER nonroot:nonroot
EXPOSE 8790
ENTRYPOINT ["/usr/local/bin/asset-studio"]
CMD ["serve"]
