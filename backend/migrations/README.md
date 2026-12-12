# SocialHub AI — Database Migrations

## Convention

Migration files are numbered sequentially: `NNN_description.sql`.  
Each file is **additive only** — no existing table is ever dropped, recreated, or altered destructively.

| File | Phase | Description |
|---|---|---|
| `001_scheduler_foundation.sql` | Phase 1 | Scheduler Engine — three new tables + indexes |

---

## Applying Migrations

### Local development (safe, isolated)
```bash
cd backend
npx wrangler d1 execute socialhub-db --local --file=./migrations/001_scheduler_foundation.sql
```

### Production (requires explicit approval before each run)
```bash
cd backend
npx wrangler d1 execute socialhub-db --remote --file=./migrations/001_scheduler_foundation.sql
```

> All migrations use `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` — safe to re-run if a migration was partially applied.

---

## Schema: Scheduler Tables (Phase 1)

### `scheduled_posts`
Parent record for a scheduled publish job. One row = one composition (caption + optional single media) due at a specific UTC time.

**Status values:** `draft` → `scheduled` → `processing` → `published` | `partially_published` | `failed` | `cancelled` | `missed`

**Media limitation:** A single image or video per post. Carousel/multi-image requires a future `scheduled_post_media` table.

### `post_targets`
One row per platform/account pair. Each target has an independent lifecycle — a published target is never reset.

**Status values:** `scheduled` → `processing` → `published` | `retry_pending` → `processing` | `failed` | `cancelled` | `needs_reauth` | `missed`

**Retry semantics:** `max_attempts` = total attempts including the initial attempt. `attempt_count` increments on every attempt. When `attempt_count = max_attempts` and publish has not succeeded, `status` → `failed`.

**Platforms:** `facebook`, `instagram`, `linkedin`, `pinterest`, `tiktok`, `threads`, `youtube`

**Account validation:** `account_id` ownership and validity are enforced by the Phase 2 Scheduler API, not by DB foreign keys (SQLite does not support polymorphic FKs across the six platform-specific account tables).

### `publish_logs`
Immutable append-only audit trail. Never stores tokens or secrets. Used for debugging and retry analysis.

---

## Parent Post Status Derivation Rules

Applied by the Phase 2 Scheduler API and Phase 3 Cron worker after each target status update:

| Condition | Parent status |
|---|---|
| All targets = `published` | `published` |
| All targets = `cancelled` | `cancelled` |
| All targets = `failed` (all exhausted `max_attempts`) | `failed` |
| All targets = `missed` | `missed` |
| Any target = `processing` | `processing` |
| Any target = `retry_pending`, none `processing` | `processing` *(still in-flight)* |
| Any target = `needs_reauth`, none `processing`/`retry_pending` | `processing` *(awaiting reconnect)* |
| Some `published`, rest all non-retryable (`failed`/`cancelled`/`missed`) | `partially_published` |
| Some `published`, rest include any retryable target | `processing` *(do not mark partial yet)* |

---

## Index Rationale

| Index | Purpose |
|---|---|
| `idx_scheduled_posts_due` | Cron: filter parent posts by `scheduled_at` + `status` |
| `idx_post_targets_by_post` | Cron: JOIN post_targets to parent + filter by status |
| `idx_post_targets_retryable` | Retry sweep: find `retry_pending` targets past their backoff window |
| `idx_post_targets_stuck` | Recovery sweep: find `processing` targets with expired leases |
| `idx_scheduled_posts_user_time` | Dashboard: user's post queue ordered by schedule time |
| `idx_publish_logs_target_time` | Audit/debug: logs for a target in chronological order |

---

## Phase Roadmap

| Phase | Scope |
|---|---|
| **1 — Database Foundation** | ✅ Done — `scheduled_posts`, `post_targets`, `publish_logs` |
| 2 — Scheduler API | REST endpoints; account ownership validation; frontend "Schedule" button |
| 3 — Cron Trigger | `scheduled()` handler polls D1 for due targets; dispatches to Queue |
| 4 — Queue Consumer | `queue()` handler calls existing publish functions; writes results to D1 |
| 5 — Frontend Queue | Scheduled post queue in BufferDashboard; status badges; cancel/reschedule |
| 6 — Retry + Recovery | Exponential backoff; stuck-job sweeper; `needs_reauth` re-auth flow |
