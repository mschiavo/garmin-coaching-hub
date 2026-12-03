FROM node:22.23.5-alpine AS build
WORKDIR /app
COPY dashboard/package*.json ./
RUN npm ci --no-audit --no-fund
COPY dashboard/ ./
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_PUBLISHABLE_KEY
RUN npm run build

FROM nginx:1.28.0-alpine
RUN sed -i 's/worker_processes *auto;/worker_processes 1;/' /etc/nginx/nginx.conf
COPY deploy/self-hosted/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
