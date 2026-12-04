FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ARG NEXT_PUBLIC_API_BASE_URL=""
ARG NEXT_PUBLIC_IDLE_LOGOUT_MINUTES=""
ENV NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL}
ENV NEXT_PUBLIC_IDLE_LOGOUT_MINUTES=${NEXT_PUBLIC_IDLE_LOGOUT_MINUTES}
ENV NEXT_TELEMETRY_DISABLED=1

RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
RUN apk add --no-cache nginx \
    && mkdir -p /var/lib/nginx/logs /var/log/nginx /run/nginx \
    && chown -R node:node /app /var/lib/nginx /var/log/nginx /run/nginx

COPY --from=builder --chown=node:node /app/out ./out
COPY --chown=node:node docker ./docker

ENV NODE_ENV=production
ENV ROS_API_ORIGIN=https://api-prod.rccgros.org
ENV IMAGE_PROXY_PORT=3099

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/login/ || exit 1

CMD ["node", "/app/docker/entrypoint.mjs"]
