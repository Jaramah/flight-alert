# Host-agnostic container image for the flight-alert backend.
#
# Runs the TypeScript sources directly via Node's --experimental-strip-types (see `npm start`),
# so there is no separate compile/build step or emitted JS. Build context is apps/server.
#
# Build:  docker build -t flight-alert-server apps/server
# Run:    docker run -p 8080:8080 --env-file .env flight-alert-server
#
# Migrations are NOT run by CMD. Run `npm run migrate` (same image) as a separate pre-deploy
# release step so a failed migration halts the rollout before any new instance serves traffic.
# See docs/DEPLOYMENT.md.
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

# Install production dependencies against the committed lockfile for reproducible builds.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Application sources (node_modules, tests, and build artifacts are excluded via .dockerignore).
COPY . .

EXPOSE 8080

# Liveness/readiness are HTTP endpoints (/v1/health, /v1/ready); container healthchecks are
# configured by the orchestrator, not baked in, to stay host-agnostic.
CMD ["npm", "start"]
