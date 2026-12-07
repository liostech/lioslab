# Multi-stage Docker build for self-hosting the Lioslab standalone workbench.
# Usage:
#   docker build -t lioslab .
#   docker run -p 8080:80 lioslab
#
# To bundle prebuilt PlatformIO images from apps/web/public/pio/:
#   docker build --build-arg LIOSLAB_PIO=1 -t lioslab .

FROM --platform=$BUILDPLATFORM node:22-alpine AS builder
WORKDIR /app

ARG LIOSLAB_PIO=""
ENV LIOSLAB_PIO=${LIOSLAB_PIO}

COPY package.json package-lock.json* ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/ui/package.json packages/ui/
COPY apps/web/package.json apps/web/

RUN npm install --no-audit --no-fund

COPY packages/sdk packages/sdk
COPY packages/ui packages/ui
COPY apps/web apps/web
COPY firmware firmware

RUN npm -w @lioslab/web run build

FROM nginx:1.27-alpine AS runtime
LABEL org.opencontainers.image.title="Lioslab" \
      org.opencontainers.image.description="Open-source browser-native microcontroller & electronics simulator" \
      org.opencontainers.image.source="https://github.com/liostech/lioslab" \
      org.opencontainers.image.url="https://lioslab.dev" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

RUN apk add --no-cache curl
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1/ >/dev/null || exit 1
CMD ["/entrypoint.sh"]
