# Build stage
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS builder

WORKDIR /app

# Install dependencies for better-sqlite3 compilation
RUN apk add --no-cache python3 make g++

# Copy package files
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Install pnpm
RUN corepack enable && corepack prepare pnpm@12.14.0 --activate

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy source code
COPY . .

# Next.js reports anonymous build telemetry unless told not to.
ENV NEXT_TELEMETRY_DISABLED=1

# Build the application
RUN pnpm build

# Keep runtime dependencies used by the standalone migration runner.
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS prod-deps

WORKDIR /app

RUN apk add --no-cache python3 make g++
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack prepare pnpm@12.14.0 --activate
RUN pnpm install --prod --frozen-lockfile

# Production stage
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runner

WORKDIR /app

# Install dependencies for better-sqlite3
RUN apk add --no-cache python3 make g++

ENV NODE_ENV=production

# Create non-root user
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy built application
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/drizzle ./drizzle
# The release notes the version link leads to (src/lib/changelog.ts reads it).
COPY --from=builder /app/CHANGELOG.md ./CHANGELOG.md
# The production migration entrypoint and the shared helpers it imports.
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/src/lib/db/apply-migrations.mjs ./src/lib/db/apply-migrations.mjs
COPY --from=builder /app/src/lib/db/workspace-history.mjs ./src/lib/db/workspace-history.mjs
COPY --from=builder /app/src/lib/db/legacy-database.mjs ./src/lib/db/legacy-database.mjs
COPY --from=builder /app/src/lib/instance.mjs ./src/lib/instance.mjs
COPY --from=builder /app/src/lib/auth-metadata.mjs ./src/lib/auth-metadata.mjs
COPY --from=builder /app/src/lib/workspace-settings-link.mjs ./src/lib/workspace-settings-link.mjs
# The SMTP settings and transport scripts/mail-test.mjs and the environment check use.
COPY --from=builder /app/src/lib/email/smtp-settings.mjs ./src/lib/email/smtp-settings.mjs
COPY --from=builder /app/src/lib/email/smtp.mjs ./src/lib/email/smtp.mjs
# What scripts/health-detail.mjs reads.
COPY --from=builder /app/src/lib/health.mjs ./src/lib/health.mjs
COPY --from=prod-deps /app/node_modules ./node_modules

# Create data directory for SQLite
RUN mkdir -p /app/data && chown -R nextjs:nodejs /app/data

# The commit this image was built from, for /api/health and the start line.
# Declared last so a new commit does not invalidate the layers above.
ARG COMMIT=unknown
ENV APP_COMMIT=${COMMIT}

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

CMD ["sh", "-c", "node scripts/migrate-production.mjs && exec node server.js"]

