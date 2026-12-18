# PayLink — CI/CD Pipeline, Local Deployment & Rollback Runbook

## 1. CI/CD Pipeline Overview (`.github/workflows/ci.yml`)

### On Every Push & Pull Request (`build-lint-test-images`)
1. **Lint:** `npm run lint` (`oxlint --type-aware src/ test/`) — must pass with 0 errors.
2. **Build:** `npm run build` (`nest build`) + `npx tsc -p mock-billers/tsconfig.json --noEmit`.
3. **Tests & Coverage:** `npm run test:cov` (Vitest V8 coverage across all unit/integration suites; uploaded as `coverage-report-<sha>` artifact).
4. **Mandatory Hard Cases E2E:** `npx vitest run --config ./vitest.config.e2e.ts test/hard-cases/` (Hard Cases 1–8).
5. **Docker Image Verification:** Builds both `paylink-app:<sha>` (`Dockerfile`) and `paylink-mock-billers:<sha>` (`mock-billers/Dockerfile`).

### On `main` / `master` (`deploy-local`)
Runs on a registered local **GitHub Actions self-hosted runner** (enable by setting repository variable `ENABLE_LOCAL_DEPLOY=true`, or trigger manually via `workflow_dispatch`):
1. Tags the currently running `paylink-app:latest` image as `paylink-app:previous`.
2. Ensures `.env` exists and executes `docker compose up -d --build` (starts `postgres`, runs `db-migrate`, starts `kafka` KRaft + `kafka-init`, `mock-billers`, and `app`).
3. Polls `GET http://127.0.0.1:3000/health` (verifying `"status":"ok"`) and `GET http://127.0.0.1:3000/api/docs-json` for up to 60 seconds.
4. Automatically triggers rollback if deployment or health checks fail.

---

## 2. Manual Local Deployment (Team Laptop)

```bash
# 1. Configure environment (first time only)
cp .env.example .env

# 2. Save current image for rollback (if upgrading an existing local stack)
docker tag paylink-app:latest paylink-app:previous 2>/dev/null || true

# 3. Build & start the full stack (Postgres + Migrations + Kafka KRaft + Mock Billers + API)
docker compose up -d --build

# 4. Seed initial billers, FEE_INCOME platform account, and demo users (idempotent)
docker compose exec app npm run db:seed

# 5. Verify live health & Swagger UI
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/api/docs-json | head -c 200
```

---

## 3. Rollback Procedure

### Automated Rollback (CI `deploy-local` job)
If the post-deploy `/health` or `/api/docs-json` check fails, `.github/workflows/ci.yml` automatically re-tags `paylink-app:previous` back to `paylink-app:latest`, restarts `app` with `docker compose up -d --no-build app`, and re-verifies `/health`.

### Manual Rollback Steps
1. **Revert the application container to the previous known-good image (or git commit):**
   ```bash
   # Option A: Restore previously tagged Docker image
   docker tag paylink-app:previous paylink-app:latest
   docker compose up -d --no-build app

   # Option B: Roll back to the previous Git commit and rebuild
   git checkout <previous-good-commit-sha>
   docker compose up -d --build app
   ```
2. **Database migration safety note (Expand-and-Contract):**
   - PayLink's Drizzle migrations (`0000`–`0006`) are strictly **additive** (new nullable columns and `ALTER TYPE ... ADD VALUE IF NOT EXISTS`), so rolling back the API container does **not** require destructive `DROP COLUMN` statements and preserves 100% of immutable `ledger_entries` and `audit_logs`.
   - Never truncate or drop ledger/audit tables during rollback; if a bad data state occurred, restore from a PostgreSQL dump (`pg_dump` / `pg_restore`) taken prior to release.
3. **Confirm recovery:**
   ```bash
   curl -fsS http://127.0.0.1:3000/health
   docker compose ps
   ```
