# syntax=docker/dockerfile:1
# DocuMind frontend: Vite production build served as static assets by an unprivileged Nginx.
# The public edge proxy (deploy/nginx) routes "/" here and "/api" to the API — this image
# never proxies API traffic and knows nothing about internal services.

# Build stage only (the output is static files served by Nginx). Same pinned Node as the backend.
FROM node:24.23.0-alpine3.25 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.js ./
COPY src ./src
# API base URL.  Set to the full API origin when frontend and API are on different domains
# (Render default subdomains).  Leave as /api when both are served through the same Nginx.
ARG VITE_API_BASE_URL=/api
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
# Optional: canonical frontend origin used to build invitation links when the backend's
# APP_BASE_URL is unset.  Must be an https origin in production, e.g.
# https://documind-web.onrender.com.  Leave blank to rely on the backend's APP_BASE_URL.
ARG VITE_PUBLIC_APP_URL=
ENV VITE_PUBLIC_APP_URL=${VITE_PUBLIC_APP_URL}
RUN npm run build

FROM nginx:1.29-alpine AS runtime
# Run as the unprivileged nginx user on port 8080.
RUN rm -f /etc/nginx/conf.d/default.conf \
 && mkdir -p /var/cache/nginx /tmp/nginx \
 && chown -R nginx:nginx /var/cache/nginx /tmp/nginx /usr/share/nginx/html
COPY deploy/nginx.conf /etc/nginx/nginx.conf
COPY --from=build --chown=nginx:nginx /app/dist /usr/share/nginx/html
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/index.html || exit 1
STOPSIGNAL SIGQUIT
CMD ["nginx", "-g", "daemon off;"]
