/**
 * SocialHub AI — Scheduler Engine Phase 3: Cron Trigger & Queue Dispatcher
 *
 * Implements:
 * - 1-minute cron trigger to poll for due scheduled posts
 * - Atomic target claiming with 5-minute processing lease
 * - 1-hour missed-post grace period handling
 * - Stuck-lease recovery for expired processing leases
 * - Batch dispatch to Cloudflare Queue (max 50 targets per cron run)
 * - Queue messages contain identifiers ONLY (no tokens/secrets)
 */

import { toUtcIsoSeconds, buildDeriveParentStatusSqlCase } from "./scheduleStatus.js";

export const CRON_BATCH_LIMIT = 50;
export const PROCESSING_LEASE_MINUTES = 5;
export const MISSED_POST_GRACE_HOURS = 1;

export const SCHEDULE_QUEUE_BINDING = "SCHEDULE_QUEUE";

const CLAIM_SQL = `
    UPDATE post_targets
    SET status = 'processing',
        processing_locked_until = ?,
        attempt_count = attempt_count + 1,
        updated_at = ?
    WHERE id IN (
        SELECT pt.id
        FROM post_targets pt
        JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
        WHERE sp.scheduled_at <= ?
          AND sp.status IN ('scheduled', 'processing')
          AND pt.status IN ('scheduled', 'retry_pending')
          AND (pt.next_retry_at IS NULL OR pt.next_retry_at <= ?)
          AND (pt.processing_locked_until IS NULL OR pt.processing_locked_until <= ?)
          AND pt.attempt_count < pt.max_attempts
        ORDER BY sp.scheduled_at ASC, pt.created_at ASC
        LIMIT ?
    )
    RETURNING id, scheduled_post_id, platform, account_id, account_ref,
              platform_options, attempt_count, max_attempts
`;

const FETCH_PARENT_DATA_SQL = `
    SELECT sp.id, sp.user_id, sp.caption, sp.media_key, sp.media_url,
           sp.media_type, sp.timezone, sp.ai_generated, sp.ai_prompt
    FROM scheduled_posts sp
    WHERE sp.id IN ({placeholders})
`;

const MISSED_POSTS_SQL = `
    UPDATE post_targets
    SET status = 'missed',
        last_error = 'Scheduled publishing window missed (exceeded 1-hour grace period).',
        updated_at = ?
    WHERE id IN (
        SELECT pt.id
        FROM post_targets pt
        JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
        WHERE sp.status IN ('scheduled', 'processing')
          AND (
              (pt.status = 'scheduled' AND pt.attempt_count = 0 AND sp.scheduled_at < ?)
              OR (pt.status = 'retry_pending' AND COALESCE(pt.next_retry_at, sp.scheduled_at) < ?)
              OR (pt.status = 'scheduled' AND pt.attempt_count > 0 AND pt.updated_at < ?)
          )
    )
`;

const FETCH_MISSED_PARENTS_SQL = `
    SELECT DISTINCT sp.id
    FROM scheduled_posts sp
    JOIN post_targets pt ON pt.scheduled_post_id = sp.id
    WHERE sp.scheduled_at < ?
      AND sp.status IN ('scheduled', 'processing')
      AND pt.status = 'missed'
`;

const STUCK_LEASES_CANCELLED_PARENT_SQL = `
    UPDATE post_targets
    SET status = 'cancelled',
        processing_locked_until = NULL,
        updated_at = ?
    WHERE id IN (
        SELECT pt.id
        FROM post_targets pt
        JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
        WHERE pt.status = 'processing'
          AND (pt.processing_locked_until IS NULL OR pt.processing_locked_until <= ?)
          AND sp.status = 'cancelled'
    )
    RETURNING id, scheduled_post_id, attempt_count
`;

const STUCK_LEASES_AMBIGUOUS_SQL = `
    UPDATE post_targets
    SET status = 'failed',
        processing_locked_until = NULL,
        last_error = 'Worker interrupted during active publish attempt; outcome ambiguous. Verify on platform before retrying.',
        error_category = 'timeout',
        updated_at = ?
    WHERE id IN (
        SELECT pt.id
        FROM post_targets pt
        JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
        WHERE pt.status = 'processing'
          AND (pt.processing_locked_until IS NULL OR pt.processing_locked_until <= ?)
          AND sp.status NOT IN ('published', 'cancelled')
          AND pt.attempt_count > 0
          AND EXISTS (
              SELECT 1 FROM publish_logs pl
              WHERE pl.post_target_id = pt.id
                AND pl.attempt_number = pt.attempt_count
                AND pl.event_type = 'attempt'
          )
          AND NOT EXISTS (
              SELECT 1 FROM publish_logs pl
              WHERE pl.post_target_id = pt.id
                AND pl.attempt_number = pt.attempt_count
                AND pl.event_type IN ('success', 'failure', 'token_expired', 'cancelled')
          )
    )
    RETURNING id, scheduled_post_id, attempt_count
`;

const STUCK_LEASES_SQL = `
    UPDATE post_targets
    SET status = 'retry_pending',
        next_retry_at = ?,
        processing_locked_until = NULL,
        last_error = 'Processing lease expired before publish started; scheduled for retry.',
        error_category = 'timeout',
        updated_at = ?
    WHERE id IN (
        SELECT pt.id
        FROM post_targets pt
        JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
        WHERE pt.status = 'processing'
          AND (pt.processing_locked_until IS NULL OR pt.processing_locked_until <= ?)
          AND sp.status NOT IN ('published', 'cancelled')
          AND pt.attempt_count < pt.max_attempts
    )
    RETURNING id, scheduled_post_id, attempt_count, max_attempts
`;

const STUCK_LEASES_EXHAUSTED_SQL = `
    UPDATE post_targets
    SET status = 'failed',
        processing_locked_until = NULL,
        last_error = 'Processing lease expired and maximum publish attempts reached.',
        error_category = 'timeout',
        updated_at = ?
    WHERE id IN (
        SELECT pt.id
        FROM post_targets pt
        JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
        WHERE pt.status = 'processing'
          AND (pt.processing_locked_until IS NULL OR pt.processing_locked_until <= ?)
          AND sp.status NOT IN ('published', 'cancelled')
          AND pt.attempt_count >= pt.max_attempts
    )
    RETURNING id, scheduled_post_id, attempt_count
`;

const UPDATE_PARENT_STATUS_SQL = `
    UPDATE scheduled_posts
    SET status = (${buildDeriveParentStatusSqlCase(false)}),
    updated_at = ?
    WHERE id = ?
`;

function sanitizeDispatcherError(message) {
    return String(message || "Unknown error")
        .replace(/(access_token=)[^&\s]+/gi, "$1[REDACTED]")
        .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, "$1[REDACTED]")
        .slice(0, 1000);
}

function buildQueueMessage(targetId, scheduledPostId) {
    return { body: { targetId, scheduledPostId } };
}

async function insertDispatcherLogs(env, logRows) {
    if (!logRows.length || !env?.socialhub_db) return;
    try {
        const stmts = logRows.map((row) =>
            env.socialhub_db
                .prepare(`
                    INSERT INTO publish_logs (
                        id, post_target_id, attempt_number, event_type, success,
                        error_code, error_message, platform_response_summary, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `)
                .bind(
                    crypto.randomUUID(),
                    row.postTargetId,
                    Math.max(1, row.attemptNumber || 1),
                    row.eventType,
                    row.success ? 1 : 0,
                    row.errorCode || null,
                    row.errorMessage || null,
                    JSON.stringify(row.summary || {}),
                    row.createdAt
                )
        );
        if (typeof env.socialhub_db.batch === "function") {
            await env.socialhub_db.batch(stmts);
        } else {
            for (const stmt of stmts) {
                await stmt.run();
            }
        }
    } catch (e) {
        console.warn("[Scheduler] Failed to write publish_logs:", e.message);
    }
}

async function recordMissedLogs(env, nowIso) {
    try {
        const res = await env.socialhub_db
            .prepare(`
                SELECT pt.id, pt.attempt_count
                FROM post_targets pt
                WHERE pt.status = 'missed'
                  AND pt.updated_at = ?
                  AND NOT EXISTS (
                      SELECT 1 FROM publish_logs pl
                      WHERE pl.post_target_id = pt.id AND pl.error_code = 'missed'
                  )
            `)
            .bind(nowIso)
            .all();
        const rows = res?.results || [];
        if (rows.length > 0) {
            await insertDispatcherLogs(
                env,
                rows.map((r) => ({
                    postTargetId: r.id,
                    attemptNumber: Math.max(1, r.attempt_count || 1),
                    eventType: "failure",
                    success: false,
                    errorCode: "missed",
                    errorMessage: "Scheduled publishing window missed (exceeded 1-hour grace period).",
                    summary: { reason: "missed_grace_period" },
                    createdAt: nowIso,
                }))
            );
        }
    } catch (e) {
        console.warn("[Scheduler] Failed to record missed logs:", e.message);
    }
}

async function recoverStuckLeases(env, nowIso) {
    const retryAt = toUtcIsoSeconds(Date.now() + 60 * 1000);
    const logs = [];

    // 0. Clean up stuck targets whose parent post was already cancelled
    const cancelledResult = await env.socialhub_db
        .prepare(STUCK_LEASES_CANCELLED_PARENT_SQL)
        .bind(nowIso, nowIso)
        .all();
    const cancelledTargets = cancelledResult?.results || [];
    for (const t of cancelledTargets) {
        logs.push({
            postTargetId: t.id,
            attemptNumber: t.attempt_count,
            eventType: "cancelled",
            success: false,
            summary: { trigger: "parent_cancelled_lease_cleanup" },
            createdAt: nowIso,
        });
    }

    // 1. Handle interrupted workers AFTER external publish attempt started (ambiguous outcome — NEVER auto-retry)
    const ambiguousResult = await env.socialhub_db
        .prepare(STUCK_LEASES_AMBIGUOUS_SQL)
        .bind(nowIso, nowIso)
        .all();
    const ambiguousTargets = ambiguousResult?.results || [];
    if (ambiguousTargets.length > 0) {
        console.warn(`[Scheduler] Marked ${ambiguousTargets.length} interrupted target(s) as failed (ambiguous outcome)`);
        for (const t of ambiguousTargets) {
            logs.push({
                postTargetId: t.id,
                attemptNumber: t.attempt_count,
                eventType: "failure",
                success: false,
                errorCode: "worker_interrupted",
                errorMessage: "Worker interrupted during active publish attempt; outcome ambiguous. Verify on platform before retrying.",
                summary: {
                    manual_reconciliation_required: true,
                    lease_expired: true,
                    note: "Worker was interrupted after starting publish attempt. Do not blindly retry.",
                },
                createdAt: nowIso,
            });
        }
    }

    // 2. Recover stuck leases where publish never started and attempts remain
    const stuckResult = await env.socialhub_db
        .prepare(STUCK_LEASES_SQL)
        .bind(retryAt, nowIso, nowIso)
        .all();
    const stuckTargets = stuckResult?.results || [];
    if (stuckTargets.length > 0) {
        console.log(`[Scheduler] Recovered ${stuckTargets.length} stuck lease(s)`);
        for (const t of stuckTargets) {
            logs.push({
                postTargetId: t.id,
                attemptNumber: t.attempt_count,
                eventType: "lock_released",
                success: false,
                errorCode: "lease_expired",
                errorMessage: "Processing lease expired before publish started; scheduled for retry.",
                summary: {
                    recovery_action: "retry_scheduled",
                    next_retry_at: retryAt,
                },
                createdAt: nowIso,
            });
        }
    }

    // 3. Handle exhausted stuck leases (attempt_count >= max_attempts)
    const exhaustedResult = await env.socialhub_db
        .prepare(STUCK_LEASES_EXHAUSTED_SQL)
        .bind(nowIso, nowIso)
        .all();
    const exhaustedTargets = exhaustedResult?.results || [];
    if (exhaustedTargets.length > 0) {
        console.log(`[Scheduler] Marked ${exhaustedTargets.length} exhausted target(s) as failed`);
        for (const t of exhaustedTargets) {
            logs.push({
                postTargetId: t.id,
                attemptNumber: t.attempt_count,
                eventType: "failure",
                success: false,
                errorCode: "max_attempts_exceeded",
                errorMessage: "Processing lease expired and maximum publish attempts reached.",
                summary: {
                    manual_reconciliation_required: false,
                    lease_expired: true,
                },
                createdAt: nowIso,
            });
        }
    }

    if (logs.length > 0) {
        await insertDispatcherLogs(env, logs);
    }

    const allParentIds = [
        ...new Set([
            ...cancelledTargets.map((t) => t.scheduled_post_id),
            ...ambiguousTargets.map((t) => t.scheduled_post_id),
            ...stuckTargets.map((t) => t.scheduled_post_id),
            ...exhaustedTargets.map((t) => t.scheduled_post_id),
        ]),
    ];
    if (allParentIds.length > 0) {
        await refreshParentStatuses(env, allParentIds, nowIso);
    }

    return {
        recoveredCount: stuckTargets.length + exhaustedTargets.length + ambiguousTargets.length + cancelledTargets.length,
    };
}

async function handleDispatchFailureReset(env, claimedTargets, leaseUntil, nowIso, errorMessage, errorCode) {
    const cleanErr = sanitizeDispatcherError(errorMessage);
    const nextRetryAt = toUtcIsoSeconds(Date.now() + 60 * 1000);
    const logs = [];

    for (const t of claimedTargets) {
        const attempts = t.attempt_count || 1;
        const maxAttempts = t.max_attempts || 3;

        if (attempts < maxAttempts) {
            const res = await env.socialhub_db
                .prepare(`
                    UPDATE post_targets
                    SET status = 'retry_pending',
                        next_retry_at = ?,
                        processing_locked_until = NULL,
                        last_error = ?,
                        error_category = 'unknown',
                        updated_at = ?
                    WHERE id = ?
                      AND status = 'processing'
                      AND processing_locked_until = ?
                `)
                .bind(nextRetryAt, cleanErr, nowIso, t.id, leaseUntil)
                .run();

            if (res?.meta?.changes === 1) {
                logs.push({
                    postTargetId: t.id,
                    attemptNumber: attempts,
                    eventType: "failure",
                    success: false,
                    errorCode,
                    errorMessage: cleanErr,
                    summary: { phase: "queue_dispatch", retry_scheduled: true, next_retry_at: nextRetryAt },
                    createdAt: nowIso,
                });
            }
        } else {
            const res = await env.socialhub_db
                .prepare(`
                    UPDATE post_targets
                    SET status = 'failed',
                        processing_locked_until = NULL,
                        last_error = ?,
                        error_category = 'unknown',
                        updated_at = ?
                    WHERE id = ?
                      AND status = 'processing'
                      AND processing_locked_until = ?
                `)
                .bind(cleanErr, nowIso, t.id, leaseUntil)
                .run();

            if (res?.meta?.changes === 1) {
                logs.push({
                    postTargetId: t.id,
                    attemptNumber: attempts,
                    eventType: "failure",
                    success: false,
                    errorCode: "max_attempts_exceeded",
                    errorMessage: cleanErr,
                    summary: { phase: "queue_dispatch", manual_reconciliation_required: false },
                    createdAt: nowIso,
                });
            }
        }
    }

    if (logs.length > 0) {
        await insertDispatcherLogs(env, logs);
    }
}

export async function processDueTargets(env) {
    const nowIso = toUtcIsoSeconds();
    const leaseUntil = toUtcIsoSeconds(Date.now() + PROCESSING_LEASE_MINUTES * 60 * 1000);
    const missedGraceCutoff = toUtcIsoSeconds(Date.now() - MISSED_POST_GRACE_HOURS * 60 * 60 * 1000);

    let claimedCount = 0;
    let missedCount = 0;
    let recoveredCount = 0;
    const errors = [];

    try {
        // 1. RECOVER STUCK LEASES (including interrupted worker detection & exhausted targets)
        const recovery = await recoverStuckLeases(env, nowIso);
        recoveredCount = recovery.recoveredCount;

        // 2. HANDLE MISSED POSTS (scheduled_at / retry window passed + grace period)
        const missedResult = await env.socialhub_db
            .prepare(MISSED_POSTS_SQL)
            .bind(nowIso, missedGraceCutoff, missedGraceCutoff, missedGraceCutoff)
            .run();

        missedCount = missedResult?.meta?.changes ?? 0;
        if (missedCount > 0) {
            console.log(`[Scheduler] Marked ${missedCount} target(s) as missed (past grace period)`);

            await recordMissedLogs(env, nowIso);

            const missedParentsResult = await env.socialhub_db
                .prepare(FETCH_MISSED_PARENTS_SQL)
                .bind(missedGraceCutoff)
                .all();

            const missedParentIds = missedParentsResult?.results?.map((r) => r.id) || [];
            if (missedParentIds.length > 0) {
                await refreshParentStatuses(env, missedParentIds, nowIso);
            }
        }

        // 3. CLAIM DUE TARGETS (atomic with processing lease)
        const claimResult = await env.socialhub_db
            .prepare(CLAIM_SQL)
            .bind(leaseUntil, nowIso, nowIso, nowIso, nowIso, CRON_BATCH_LIMIT)
            .all();

        const claimedTargets = claimResult?.results || [];
        claimedCount = claimedTargets.length;

        if (claimedTargets.length > 0) {
            console.log(`[Scheduler] Claimed ${claimedTargets.length} target(s) for processing`);

            // 4. FETCH PARENT DATA FOR QUEUE MESSAGES
            const parentIds = [...new Set(claimedTargets.map((t) => t.scheduled_post_id))];
            const placeholders = parentIds.map(() => "?").join(",");
            const parentDataResult = await env.socialhub_db
                .prepare(FETCH_PARENT_DATA_SQL.replace("{placeholders}", placeholders))
                .bind(...parentIds)
                .all();

            const parentDataMap = new Map();
            for (const row of parentDataResult?.results || []) {
                parentDataMap.set(row.id, row);
            }

            // 5. DISPATCH TO QUEUE (identifiers only)
            if (env.SCHEDULE_QUEUE) {
                const messages = claimedTargets.map((t) => buildQueueMessage(t.id, t.scheduled_post_id));

                try {
                    await env.SCHEDULE_QUEUE.sendBatch(messages);
                    console.log(`[Scheduler] Dispatched ${messages.length} job(s) to queue`);
                } catch (queueErr) {
                    console.error("[Scheduler] Queue dispatch failed:", queueErr);

                    // Handle ambiguous failure: only reset targets that are still in 'processing'
                    // with our lease (others may have been accepted by queue)
                    const claimedTargetIds = new Set(claimedTargets.map((t) => t.id));
                    await handleDispatchFailureReset(
                        env,
                        claimedTargets,
                        leaseUntil,
                        nowIso,
                        `Queue dispatch failed: ${queueErr.message}`,
                        "queue_dispatch_failed"
                    );

                    errors.push({
                        phase: "queue_dispatch",
                        error: queueErr.message,
                        claimedTargetIds: Array.from(claimedTargetIds),
                    });
                }
            } else {
                console.warn("[Scheduler] SCHEDULE_QUEUE binding not configured, skipping dispatch");

                // No queue configured: revert claimed targets to retry_pending (or failed if exhausted)
                await handleDispatchFailureReset(
                    env,
                    claimedTargets,
                    leaseUntil,
                    nowIso,
                    "Queue not configured",
                    "queue_not_configured"
                );
            }

            // 6. REFRESH PARENT POST STATUSES
            await refreshParentStatuses(env, parentIds, nowIso);
        }

    } catch (err) {
        console.error("[Scheduler] Cron handler error:", err);
        errors.push({ phase: "main", error: err.message });
    }

    return {
        success: errors.length === 0,
        claimed: claimedCount,
        missed: missedCount,
        recovered: recoveredCount,
        errors,
        timestamp: nowIso,
    };
}

export async function refreshParentStatuses(env, parentIds, nowIso) {
    if (!parentIds.length) return;

    for (const parentId of parentIds) {
        try {
            await env.socialhub_db
                .prepare(UPDATE_PARENT_STATUS_SQL)
                .bind(nowIso, parentId)
                .run();
        } catch (e) {
            console.warn(`[Scheduler] Failed to refresh parent status for ${parentId}:`, e.message);
        }
    }
}

export async function handleMissedPostsManual(env, userId = null) {
    const nowIso = toUtcIsoSeconds();
    const missedGraceCutoff = toUtcIsoSeconds(Date.now() - MISSED_POST_GRACE_HOURS * 60 * 60 * 1000);

    let sql = MISSED_POSTS_SQL;
    const params = [nowIso, missedGraceCutoff, missedGraceCutoff, missedGraceCutoff];

    if (userId) {
        sql = `
            UPDATE post_targets
            SET status = 'missed',
                last_error = 'Scheduled publishing window missed (exceeded 1-hour grace period).',
                updated_at = ?
            WHERE id IN (
                SELECT pt.id
                FROM post_targets pt
                JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
                WHERE sp.user_id = ?
                  AND sp.status IN ('scheduled', 'processing')
                  AND (
                      (pt.status = 'scheduled' AND pt.attempt_count = 0 AND sp.scheduled_at < ?)
                      OR (pt.status = 'retry_pending' AND COALESCE(pt.next_retry_at, sp.scheduled_at) < ?)
                      OR (pt.status = 'scheduled' AND pt.attempt_count > 0 AND pt.updated_at < ?)
                  )
            )
        `;
        params.splice(1, 0, userId);
    }

    const result = await env.socialhub_db.prepare(sql).bind(...params).run();
    const missedCount = result?.meta?.changes ?? 0;

    if (missedCount > 0) {
        await recordMissedLogs(env, nowIso);

        const missedParentsResult = await env.socialhub_db
            .prepare(FETCH_MISSED_PARENTS_SQL)
            .bind(missedGraceCutoff)
            .all();
        const missedParentIds = missedParentsResult?.results?.map((r) => r.id) || [];
        if (missedParentIds.length > 0) {
            await refreshParentStatuses(env, missedParentIds, nowIso);
        }
    }

    return { missed: missedCount };
}

export async function handleStuckLeasesManual(env) {
    const nowIso = toUtcIsoSeconds();
    const { recoveredCount } = await recoverStuckLeases(env, nowIso);
    return { recovered: recoveredCount };
}