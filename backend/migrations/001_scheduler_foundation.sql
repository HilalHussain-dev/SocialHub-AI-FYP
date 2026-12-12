-- ============================================================
-- SocialHub AI — Scheduler Engine Phase 1: Database Foundation
-- Migration: 001_scheduler_foundation.sql
-- Created: 2026-11-30
--
-- Safe: Does NOT modify, drop, or alter any existing table.
-- Existing tables preserved: users, sessions, posts,
--   facebook_pages, instagram_accounts, pinterest_accounts,
--   linkedin_accounts, tiktok_accounts, threads_accounts,
--   pending_oauth_sessions
--
-- Apply locally:
--   npx wrangler d1 execute socialhub-db --local \
--     --file=./migrations/001_scheduler_foundation.sql
--
-- Apply to production (Phase 2 approval required):
--   npx wrangler d1 execute socialhub-db --remote \
--     --file=./migrations/001_scheduler_foundation.sql
-- ============================================================

-- ----------------------------------------------------------------
-- TABLE: scheduled_posts
--
-- Parent record for a scheduled publish job.
-- One row = one composition (caption + optional single media)
-- scheduled to publish at a specific UTC time across one or more
-- platform accounts.
--
-- Media limitation: a single media attachment (image or video) is
-- supported per post, matching the current platform publish routes.
-- Multi-image / carousel scheduling requires a dedicated
-- scheduled_post_media table and updated publish logic, deferred
-- to a future phase.
-- ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scheduled_posts (
    id                  TEXT    NOT NULL PRIMARY KEY,
    user_id             TEXT    NOT NULL,

    -- Content
    caption             TEXT,
    media_key           TEXT,                               -- R2 object key (e.g. "users/abc/img.jpg")
    media_url           TEXT,                               -- Publicly accessible URL after R2 upload
    media_type          TEXT    NOT NULL DEFAULT 'text',    -- 'text' | 'image' | 'video'

    -- Scheduling
    -- All timestamps stored as ISO-8601 UTC strings: "2026-12-01T14:30:00Z"
    scheduled_at        TEXT    NOT NULL,
    timezone            TEXT    NOT NULL DEFAULT 'UTC',     -- IANA timezone name, e.g. "Asia/Karachi"

    -- Status lifecycle:
    --   draft               → not yet submitted for scheduling
    --   scheduled           → queued, waiting for scheduled_at to arrive
    --   processing          → one or more targets are actively being published
    --   published           → all targets published successfully
    --   partially_published → some targets published, others permanently failed/cancelled/missed
    --   failed              → all targets failed (all exhausted max_attempts)
    --   cancelled           → user cancelled before or during publishing
    --   missed              → scheduled_at passed before the cron worker could process it
    status              TEXT    NOT NULL DEFAULT 'draft',

    -- AI metadata (optional — recorded for analytics)
    ai_generated        INTEGER NOT NULL DEFAULT 0,         -- 1 = AI-generated caption, 0 = manual
    ai_prompt           TEXT,

    -- Timestamps
    cancelled_at        TEXT,
    created_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    updated_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),

    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,

    CHECK (status IN (
        'draft', 'scheduled', 'processing', 'published',
        'partially_published', 'failed', 'cancelled', 'missed'
    )),
    CHECK (media_type IN ('text', 'image', 'video')),
    CHECK (ai_generated IN (0, 1))
);

-- ----------------------------------------------------------------
-- TABLE: post_targets
--
-- One row per platform/account pair for a scheduled_post.
-- Each target has a fully independent publishing lifecycle.
-- A published target is NEVER reset, even if sibling targets fail.
--
-- Retry semantics:
--   max_attempts = total number of publishing attempts allowed,
--   including the initial attempt (not just retries).
--   Example: max_attempts=3 means: attempt 1 (initial),
--   attempt 2 (retry 1), attempt 3 (retry 2). No further attempts.
--   attempt_count is incremented on every attempt, including the
--   first. When attempt_count reaches max_attempts and the target
--   has not published, status transitions to 'failed'.
--
-- Account ownership: account_id is a platform-specific identifier
-- (page_id, open_id, threads_user_id, etc.) spanning separate
-- account tables. Ownership and validity are enforced by the Phase 2
-- Scheduler API at write time, not by DB foreign keys (SQLite does
-- not support conditional/polymorphic FKs).
-- ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS post_targets (
    id                      TEXT    NOT NULL PRIMARY KEY,
    scheduled_post_id       TEXT    NOT NULL,

    -- Which platform/account
    platform                TEXT    NOT NULL,
    account_id              TEXT    NOT NULL,               -- Platform-specific account identifier
    account_ref             TEXT,                           -- Human-readable label for display

    -- Platform-specific publish options stored as JSON object string.
    -- Examples:
    --   Facebook:  {}
    --   Pinterest: {"board_id": "123456"}
    --   TikTok:    {"privacy_level": "PUBLIC_TO_EVERYONE", "allow_comment": true}
    --   YouTube:   {"title": "Video Title", "privacy": "public"}
    platform_options        TEXT    NOT NULL DEFAULT '{}',

    -- Status lifecycle:
    --   scheduled       → waiting for scheduled_at
    --   processing      → currently being published (lease held)
    --   retry_pending   → failed attempt, eligible for retry after next_retry_at
    --   published       → successfully published (terminal, never reset)
    --   failed          → all attempts exhausted (attempt_count = max_attempts), no more retries
    --   cancelled       → cancelled before publishing completed
    --   needs_reauth    → access token expired/revoked; waiting for user to reconnect account
    --   missed          → parent post scheduled_at passed before this target was processed
    status                  TEXT    NOT NULL DEFAULT 'scheduled',

    -- Retry tracking
    -- max_attempts: total attempts allowed including the initial attempt.
    -- attempt_count: incremented on every attempt (1 on first attempt).
    -- When attempt_count = max_attempts and publish fails → status = 'failed'.
    attempt_count           INTEGER NOT NULL DEFAULT 0,
    max_attempts            INTEGER NOT NULL DEFAULT 3,
    next_retry_at           TEXT,                           -- ISO-8601 UTC — eligible for retry at/after this time
    last_error              TEXT,
    error_category          TEXT,                           -- Classification for routing/alerting

    -- Result
    platform_post_id        TEXT,                           -- Post ID returned by platform on success
    published_at            TEXT,                           -- ISO-8601 UTC timestamp of successful publish

    -- Processing lease (concurrency / duplicate-delivery protection)
    -- Set to a future UTC timestamp when a Cron/Queue worker claims this target.
    -- No other worker will claim it until this timestamp has passed.
    -- Expired lease = stuck job eligible for recovery sweep.
    processing_locked_until TEXT,

    -- Timestamps
    created_at              TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    updated_at              TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),

    FOREIGN KEY (scheduled_post_id) REFERENCES scheduled_posts(id) ON DELETE CASCADE,

    -- Prevent duplicate targets for the same platform account on the same post
    UNIQUE (scheduled_post_id, platform, account_id),

    CHECK (status IN (
        'scheduled', 'processing', 'retry_pending', 'published',
        'failed', 'cancelled', 'needs_reauth', 'missed'
    )),
    -- Supported platforms (current integrations + YouTube for future compatibility)
    CHECK (platform IN (
        'facebook', 'instagram', 'linkedin', 'pinterest',
        'tiktok', 'threads', 'youtube'
    )),
    CHECK (error_category IS NULL OR error_category IN (
        'auth', 'rate_limit', 'platform_error', 'timeout', 'unknown'
    )),
    CHECK (attempt_count >= 0),
    CHECK (max_attempts >= 1),
    -- attempt_count must never exceed max_attempts (total attempts including initial)
    CHECK (attempt_count <= max_attempts)
);

-- ----------------------------------------------------------------
-- TABLE: publish_logs
--
-- Immutable, append-only audit trail of every publishing event.
-- Never UPDATE existing rows — INSERT only.
-- Does NOT store access tokens, refresh tokens, or any secret.
-- ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS publish_logs (
    id                          TEXT    NOT NULL PRIMARY KEY,
    post_target_id              TEXT    NOT NULL,

    attempt_number              INTEGER NOT NULL DEFAULT 1,

    -- Event classification:
    --   attempt         — a publish attempt started
    --   success         — platform accepted the post
    --   failure         — platform rejected or errored
    --   retry_scheduled — retry queued with exponential backoff delay
    --   cancelled       — target was cancelled before publishing
    --   token_expired   — access token found expired before attempt
    --   lock_acquired   — processing lease claimed by a worker
    --   lock_released   — processing lease released after success/failure/timeout
    event_type                  TEXT    NOT NULL,

    success                     INTEGER NOT NULL DEFAULT 0,     -- 1 = success, 0 = failure/neutral

    -- Error details (populated on failure events only)
    error_code                  TEXT,
    error_message               TEXT,

    -- Sanitised platform API response summary (no tokens, no PII)
    -- Example: {"http_status": 200, "post_id": "123456"}
    platform_response_summary   TEXT    NOT NULL DEFAULT '{}',

    created_at                  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),

    FOREIGN KEY (post_target_id) REFERENCES post_targets(id) ON DELETE CASCADE,

    CHECK (success IN (0, 1)),
    CHECK (event_type IN (
        'attempt', 'success', 'failure', 'retry_scheduled', 'cancelled',
        'token_expired', 'lock_acquired', 'lock_released'
    ))
);

-- ================================================================
-- INDEXES
--
-- Anticipated hot-path Cron Trigger query (Phase 3):
--
--   SELECT pt.*
--   FROM post_targets pt
--   JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
--   WHERE sp.scheduled_at <= strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
--     AND sp.status IN ('scheduled', 'processing')
--     AND pt.status IN ('scheduled', 'retry_pending')
--     AND (pt.next_retry_at IS NULL
--          OR pt.next_retry_at <= strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
--     AND (pt.processing_locked_until IS NULL
--          OR pt.processing_locked_until < strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
--   LIMIT 50;
--
-- Query plan:
--   1. idx_scheduled_posts_due   → filter parent posts due for publishing
--   2. idx_post_targets_by_post  → find targets per post + filter by status (JOIN)
--   3. idx_post_targets_retryable → retry-eligible targets by backoff window
--   4. idx_post_targets_stuck    → stuck-job recovery (expired processing lease)
-- ================================================================

-- Step 1: Parent posts due for processing (Cron filters by scheduled_at + status)
CREATE INDEX IF NOT EXISTS idx_scheduled_posts_due
    ON scheduled_posts (scheduled_at, status);

-- Step 2: Targets belonging to a parent post, filtered by status (JOIN + filter)
CREATE INDEX IF NOT EXISTS idx_post_targets_by_post
    ON post_targets (scheduled_post_id, status);

-- Step 3: Retry eligibility — targets waiting for their backoff window
CREATE INDEX IF NOT EXISTS idx_post_targets_retryable
    ON post_targets (status, next_retry_at)
    WHERE status = 'retry_pending';

-- Step 4: Stuck-job recovery — processing lease has expired
CREATE INDEX IF NOT EXISTS idx_post_targets_stuck
    ON post_targets (status, processing_locked_until)
    WHERE status = 'processing';

-- Dashboard/queue view: all scheduled posts for a user ordered by schedule time
CREATE INDEX IF NOT EXISTS idx_scheduled_posts_user_time
    ON scheduled_posts (user_id, scheduled_at);

-- Audit/debug: publish log entries for a target ordered by time
CREATE INDEX IF NOT EXISTS idx_publish_logs_target_time
    ON publish_logs (post_target_id, created_at);
