FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ARG BUILD_COMMIT
RUN BUILD_COMMIT="$BUILD_COMMIT" npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=8080
ENV HOSTNAME=0.0.0.0
RUN addgroup -S nextjs && adduser -S nextjs -G nextjs
COPY --from=builder /app/public ./public
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json ./package-lock.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/scripts/start-with-data-migrations.cjs /app/scripts/install-access-log.cjs /app/scripts/access-log.cjs ./scripts/
COPY --from=builder /app/knowledge ./knowledge
COPY --from=builder /app/prompts ./prompts
COPY --from=builder /app/config ./config
COPY --from=builder /app/db/migrations/042_auth_relations.sql ./db/migrations/042_auth_relations.sql
COPY --from=builder /app/db/migrations/resume/043_lesson_bookmark_slots.sql ./db/migrations/resume/043_lesson_bookmark_slots.sql
COPY --from=builder /app/db/migrations/044_provider_identities.sql ./db/migrations/044_provider_identities.sql
COPY --from=builder /app/db/migrations/045_avatar_upload_intents.sql ./db/migrations/045_avatar_upload_intents.sql
COPY --from=builder /app/db/migrations/063_notification_audience_indexes.sql ./db/migrations/063_notification_audience_indexes.sql
COPY --from=builder /app/db/migrations/064_student_access.sql ./db/migrations/064_student_access.sql
COPY --from=builder /app/db/migrations/study/066_study_business_keys.sql ./db/migrations/study/066_study_business_keys.sql
COPY --from=builder /app/db/migrations/resume/067_bookmark_record_owner.sql ./db/migrations/resume/067_bookmark_record_owner.sql
COPY --from=builder /app/db/migrations/068_portal_legacy_snapshot.sql ./db/migrations/068_portal_legacy_snapshot.sql
COPY --from=builder /app/db/migrations/069_study_record_owner.sql ./db/migrations/069_study_record_owner.sql
COPY --from=builder /app/db/migrations/070_course_delivery.sql ./db/migrations/070_course_delivery.sql
COPY --from=builder /app/db/migrations/071_bookmark_owner_lookup.sql ./db/migrations/071_bookmark_owner_lookup.sql
COPY --from=builder /app/db/migrations/072_product_snapshot_fields.sql ./db/migrations/072_product_snapshot_fields.sql
COPY --from=builder /app/db/migrations/073_study_order.sql ./db/migrations/073_study_order.sql
COPY --from=builder /app/deploy/rds-ap-southeast-1.pem ./deploy/rds-ap-southeast-1.pem
COPY --from=builder /app/next.config.ts ./next.config.ts
RUN mkdir -p /app/data && chown -R nextjs:nextjs /app/data /app/.next
USER nextjs
EXPOSE 8080
CMD ["node", "scripts/start-with-data-migrations.cjs", "-p", "8080"]
