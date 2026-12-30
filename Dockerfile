# syntax=docker/dockerfile:1
# Compile for musl so the shell-free runtime does not need Debian's glibc.
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /src
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.base.json tsconfig.web.json tsconfig.node.json tsconfig.e2e.json vite.config.ts ./
COPY app ./app
ARG APP_VERSION=dev
ARG APP_COMMIT=unknown
RUN bun run build:web \
 && bun app/cli/build-exe.ts --target bun-linux-x64-musl --version "$APP_VERSION" --commit "$APP_COMMIT" --out /out/asset-studio
# Distroless links /lib to /usr/lib. Place the musl loader and resolved libraries there.
RUN mkdir -p /out/data \
 && ldd /out/asset-studio > /tmp/asset-studio.ldd \
 && awk '$1 ~ /^\// {print $1} $3 ~ /^\// {print $3}' /tmp/asset-studio.ldd | sort -u \
    | while IFS= read -r lib; do install -D "$lib" "/out/libs/${lib##*/}" || exit 1; done

FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/libs/ /usr/lib/
COPY --from=build --chown=nonroot:nonroot /out/data /data
COPY --from=build /out/asset-studio /usr/local/bin/asset-studio
USER nonroot:nonroot
EXPOSE 8790
ENTRYPOINT ["/usr/local/bin/asset-studio"]
CMD ["serve"]
