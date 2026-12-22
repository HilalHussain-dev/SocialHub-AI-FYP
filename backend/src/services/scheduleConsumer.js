/**
 * SocialHub AI — Phase 4: Queue Consumer & Actual Platform Publishing
 *
 * Consumes messages from Cloudflare Queue (SCHEDULE_QUEUE) and publishes
 * scheduled posts to their respective platforms.
 *
 * Message format: { body: { targetId, scheduledPostId } }
 */

import { toUtcIsoSeconds } from "./scheduleStatus.js";
import {
    publishFacebookTextPost,
    publishFacebookPhotoPost,
} from "./facebook.js";
import { publishInstagramPhotoPost } from "./instagram.js";
import {
    publishLinkedInTextPost,
    publishLinkedInImagePost,
} from "./linkedin.js";
import { publishPinterestPin } from "./pinterest.js";
import {
    initVideoPublish,
    uploadVideoChunk,
    fetchPublishStatus,
    mapTikTokStatus,
    refreshTikTokToken,
} from "./tiktok.js";
import {
    publishThreadsPost,
    refreshLongLivedThreadsToken,
} from "./threads.js";
import { refreshParentStatuses } from "./scheduleDispatcher.js";

export const MAX_TIKTOK_POLL_ATTEMPTS = 24;
export const TIKTOK_POLL_INTERVAL_MS = 5000;
export const MAX_TIKTOK_STATUS_NULL_RETRIES = 3;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;
const DEFAULT_THREADS_LONG_LIVED_EXPIRES_IN = 60 * 24 * 60 * 60;

export class ConsumerProcessingError extends Error {
    constructor(message) {
        super(message);
        this.name = "ConsumerProcessingError";
    }
}

export class ConsumerRetryError extends Error {
    constructor(message) {
        super(message);
        this.name = "ConsumerRetryError";
    }
}

export class LeaseLostError extends Error {
    constructor(message) {
        super(message);
        this.name = "LeaseLostError";
    }
}

export function sanitizeErrorMessage(errOrMsg) {
    const raw = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg || "Unknown error");
    return raw
        .replace(/(access_token=|refresh_token=|client_secret=)[^&\s]+/gi, "$1[REDACTED]")
        .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, "$1[REDACTED]")
        .slice(0, 1000);
}

function classifyPublishError(err, platform) {
    const message = sanitizeErrorMessage(err);
    const status = typeof err?.status === "number" ? err.status : (typeof err?.code === "number" ? err.code : null);
    const codeStr = String(err?.code || err?.platformCode || "");
    const confirmedNotPublished = Boolean(err?.confirmedNotPublished);

    if (status === 429 || /rate limit|too many requests|throttl/i.test(message)) {
        return { category: "rate_limit", retryable: true, confirmed: true };
    }

    if (
        status === 401 ||
        status === 403 ||
        err?.errorType === "OAuthException" ||
        err?.platformCode === 190 ||
        err?.platformCode === 102 ||
        /^(access_token_invalid|access_token_expired|invalid_grant)$/i.test(codeStr) ||
        /access.?token|session has expired|oauth|token.*(expired|invalid|revoked|missing|malformed)|expired.*token|unauthorized|reauth|not authorized|permission.*denied/i.test(message)
    ) {
        return { category: "auth", retryable: false, confirmed: false };
    }

    if (
        /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|socket hang up|network|fetch failed|AbortError/i.test(message) ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        status === 520 ||
        status === 522 ||
        status === 524 ||
        err?.code === "ETIMEDOUT" ||
        err?.code === "ECONNRESET"
    ) {
        return { category: "timeout", retryable: true, confirmed: confirmedNotPublished };
    }

    if (status === 500) {
        return { category: "platform_error", retryable: true, confirmed: confirmedNotPublished };
    }

    if (status === 400 || status === 404 || status === 422) {
        return { category: "platform_error", retryable: false, confirmed: true };
    }

    return { category: "unknown", retryable: true, confirmed: confirmedNotPublished };
}

function calculateBackoff(attemptCount) {
    const delays = [60000, 300000, 900000, 1800000];
    const index = Math.max(0, Math.min((attemptCount || 1) - 1, delays.length - 1));
    return delays[index];
}

function calculateConsumerRetryDelay(message) {
    const retryCount = typeof message?.attempts === "number"
        ? Math.max(0, message.attempts - 1)
        : (message?.metadata?.retryCount || 0);
    const delays = [30000, 60000, 120000];
    const index = Math.min(retryCount, delays.length - 1);
    return Math.ceil(delays[index] / 1000);
}

async function executeD1WithRetry(fn, maxRetries = 2) {
    let lastErr;
    for (let i = 0; i <= maxRetries; i++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            const msg = err?.message || "";
            if (/constraint|syntax|no such/i.test(msg) || i === maxRetries) {
                throw err;
            }
            await new Promise((r) => setTimeout(r, 150 * (i + 1)));
        }
    }
    throw lastErr;
}

async function getR2ObjectAndPublicUrl(env, mediaKey, publicBaseUrl) {
    if (!env.socialhub_media || !mediaKey) {
        return { r2Object: null, r2Checked: false, r2Url: null };
    }
    try {
        const r2Object = await env.socialhub_media.get(mediaKey);
        if (!r2Object) {
            return { r2Object: null, r2Checked: true, r2Url: null };
        }
        if (!publicBaseUrl || publicBaseUrl.trim() === "") {
            console.warn(`[Consumer] PUBLIC_BASE_URL not configured for media key: ${mediaKey}`);
            return { r2Object, r2Checked: true, r2Url: null };
        }
        const url = new URL(`/api/media/${encodeURIComponent(mediaKey)}`, publicBaseUrl);
        return { r2Object, r2Checked: true, r2Url: url.toString() };
    } catch {
        return { r2Object: null, r2Checked: false, r2Url: null };
    }
}

async function r2ObjectToBlob(r2Object, fallbackType = "image/jpeg") {
    if (!r2Object) return null;
    try {
        const contentType = r2Object.httpMetadata?.contentType || fallbackType;
        if (typeof r2Object.arrayBuffer === "function") {
            const buf = await r2Object.arrayBuffer();
            return new Blob([buf], { type: contentType });
        }
        if (r2Object.body instanceof Uint8Array || r2Object.body instanceof ArrayBuffer) {
            return new Blob([r2Object.body], { type: contentType });
        }
    } catch {
        return null;
    }
    return null;
}

async function acquireConsumerLock(env, targetId, currentLease, nowIso) {
    const newLease = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);
    const lockId = crypto.randomUUID();

    const updateStmt = env.socialhub_db
        .prepare(
            `
        UPDATE post_targets
        SET processing_locked_until = ?, updated_at = ?
        WHERE id = ? AND status = 'processing'
          AND processing_locked_until = ?
          AND processing_locked_until > ?
          AND NOT EXISTS (
              SELECT 1 FROM publish_logs pl
              WHERE pl.post_target_id = post_targets.id
                AND pl.attempt_number = MAX(1, post_targets.attempt_count)
                AND pl.event_type IN ('lock_acquired', 'attempt')
          )
    `
        )
        .bind(newLease, nowIso, targetId, currentLease, nowIso);

    const insertLockStmt = env.socialhub_db
        .prepare(
            `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, platform_response_summary, created_at)
        SELECT ?, pt.id, MAX(1, pt.attempt_count), 'lock_acquired', 1, ?, ?
        FROM post_targets pt
        WHERE pt.id = ? AND pt.status = 'processing'
          AND pt.processing_locked_until = ?
          AND pt.processing_locked_until > ?
          AND NOT EXISTS (
              SELECT 1 FROM publish_logs pl
              WHERE pl.post_target_id = pt.id
                AND pl.attempt_number = MAX(1, pt.attempt_count)
                AND pl.event_type IN ('lock_acquired', 'attempt')
          )
    `
        )
        .bind(
            lockId,
            JSON.stringify({ lease_until: newLease }),
            nowIso,
            targetId,
            newLease,
            nowIso
        );

    if (typeof env.socialhub_db.batch === "function") {
        const batchResults = await env.socialhub_db.batch([updateStmt, insertLockStmt]);
        return batchResults?.[0]?.meta?.changes === 1 ? newLease : null;
    }

    const res = await updateStmt.run();
    if (res?.meta?.changes === 1) {
        await insertLockStmt.run().catch(() => {});
        return newLease;
    }
    return null;
}

async function renewLease(env, targetId, currentLease) {
    const currentNowIso = toUtcIsoSeconds();
    const newLease = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);
    const result = await env.socialhub_db
        .prepare(
            `
        UPDATE post_targets
        SET processing_locked_until = ?, updated_at = ?
        WHERE id = ? AND status = 'processing'
          AND processing_locked_until = ?
          AND processing_locked_until > ?
    `
        )
        .bind(newLease, currentNowIso, targetId, currentLease, currentNowIso)
        .run();
    return result.meta.changes === 1 ? newLease : null;
}

async function logAttempt(env, targetId, attemptNumber, nowIso) {
    const logId = crypto.randomUUID();
    await env.socialhub_db
        .prepare(
            `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, created_at)
        VALUES (?, ?, ?, 'attempt', 0, ?)
    `
        )
        .bind(logId, targetId, Math.max(1, attemptNumber || 1), nowIso)
        .run();
    return logId;
}

async function finalizeSuccess(env, targetId, scheduledPostId, attemptCount, platformPostId, nowIso) {
    const safePostId = platformPostId != null ? String(platformPostId) : null;
    const targetResult = await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        UPDATE post_targets
        SET status = 'published',
            platform_post_id = ?,
            published_at = ?,
            processing_locked_until = NULL,
            last_error = NULL,
            error_category = NULL,
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND attempt_count = ?
    `
            )
            .bind(safePostId, nowIso, nowIso, targetId, attemptCount)
            .run()
    );

    if (targetResult.meta.changes !== 1) {
        return { type: "stale_target" };
    }

    const logId = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, platform_response_summary, created_at)
        VALUES (?, ?, ?, 'success', 1, ?, ?)
    `
            )
            .bind(logId, targetId, Math.max(1, attemptCount || 1), JSON.stringify({ platform_post_id: safePostId }), nowIso)
            .run()
    );

    await refreshParentStatuses(env, [scheduledPostId], nowIso);
    return { type: "success" };
}

async function finalizeRetryable(env, targetId, scheduledPostId, attemptCount, errorMsg, errorCategory, nextRetryAt, nowIso) {
    const cleanErr = sanitizeErrorMessage(errorMsg);
    const validCategory = ["auth", "rate_limit", "platform_error", "timeout", "unknown"].includes(errorCategory)
        ? errorCategory
        : "unknown";

    const targetResult = await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        UPDATE post_targets
        SET status = 'retry_pending',
            next_retry_at = ?,
            processing_locked_until = NULL,
            last_error = ?,
            error_category = ?,
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND attempt_count = ?
    `
            )
            .bind(nextRetryAt, cleanErr, validCategory, nowIso, targetId, attemptCount)
            .run()
    );

    if (targetResult.meta.changes !== 1) {
        return { type: "stale_target" };
    }

    const logId = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, error_code, error_message, created_at)
        VALUES (?, ?, ?, 'failure', 0, ?, ?, ?)
    `
            )
            .bind(logId, targetId, Math.max(1, attemptCount || 1), validCategory, cleanErr, nowIso)
            .run()
    );

    const logId2 = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, platform_response_summary, created_at)
        VALUES (?, ?, ?, 'retry_scheduled', 0, ?, ?)
    `
            )
            .bind(
                logId2,
                targetId,
                Math.max(1, attemptCount || 1),
                JSON.stringify({ next_retry_at: nextRetryAt, reason: validCategory }),
                nowIso
            )
            .run()
    );

    await refreshParentStatuses(env, [scheduledPostId], nowIso);
    return { type: "retry_recorded" };
}

async function finalizeAuthFailure(env, targetId, scheduledPostId, attemptCount, errorMsg, nowIso) {
    const cleanErr = sanitizeErrorMessage(errorMsg);
    const targetResult = await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        UPDATE post_targets
        SET status = 'needs_reauth',
            processing_locked_until = NULL,
            last_error = ?,
            error_category = 'auth',
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND attempt_count = ?
    `
            )
            .bind(cleanErr, nowIso, targetId, attemptCount)
            .run()
    );

    if (targetResult.meta.changes !== 1) {
        return { type: "stale_target" };
    }

    const logId = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, error_code, error_message, created_at)
        VALUES (?, ?, ?, 'failure', 0, 'auth', ?, ?)
    `
            )
            .bind(logId, targetId, Math.max(1, attemptCount || 1), cleanErr, nowIso)
            .run()
    );

    const logId2 = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, error_code, error_message, created_at)
        VALUES (?, ?, ?, 'token_expired', 0, 'auth', ?, ?)
    `
            )
            .bind(logId2, targetId, Math.max(1, attemptCount || 1), cleanErr, nowIso)
            .run()
    );

    await refreshParentStatuses(env, [scheduledPostId], nowIso);
    return { type: "auth_recorded" };
}

async function finalizePermanentFailure(env, targetId, scheduledPostId, attemptCount, errorMsg, errorCategory, nowIso, extra = {}) {
    const cleanErr = sanitizeErrorMessage(errorMsg);
    const validCategory = ["auth", "rate_limit", "platform_error", "timeout", "unknown"].includes(errorCategory)
        ? errorCategory
        : "unknown";
    const errorCode = extra.errorCode || validCategory;

    const targetResult = await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        UPDATE post_targets
        SET status = 'failed',
            processing_locked_until = NULL,
            last_error = ?,
            error_category = ?,
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND attempt_count = ?
    `
            )
            .bind(cleanErr, validCategory, nowIso, targetId, attemptCount)
            .run()
    );

    if (targetResult.meta.changes !== 1) {
        return { type: "stale_target" };
    }

    const logId = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, error_code, error_message, platform_response_summary, created_at)
        VALUES (?, ?, ?, 'failure', 0, ?, ?, ?, ?)
    `
            )
            .bind(
                logId,
                targetId,
                Math.max(1, attemptCount || 1),
                errorCode,
                cleanErr,
                JSON.stringify({
                    manual_reconciliation_required: false,
                    ...(extra.maxAttemptsExceeded ? { max_attempts_exceeded: true } : {}),
                }),
                nowIso
            )
            .run()
    );

    await refreshParentStatuses(env, [scheduledPostId], nowIso);
    return { type: "failed_recorded" };
}

async function finalizeAmbiguousTerminal(env, targetId, scheduledPostId, attemptCount, errorMsg, errorCategory, nowIso, extra = {}) {
    const cleanErr = sanitizeErrorMessage(errorMsg);
    const validCategory = ["auth", "rate_limit", "platform_error", "timeout", "unknown"].includes(errorCategory)
        ? errorCategory
        : "unknown";

    const targetResult = await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        UPDATE post_targets
        SET status = 'failed',
            processing_locked_until = NULL,
            last_error = ?,
            error_category = ?,
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND attempt_count = ?
    `
            )
            .bind(cleanErr, validCategory, nowIso, targetId, attemptCount)
            .run()
    );

    if (targetResult.meta.changes !== 1) {
        return { type: "stale_target" };
    }

    const logId = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, error_code, error_message, platform_response_summary, created_at)
        VALUES (?, ?, ?, 'failure', 0, ?, ?, ?, ?)
    `
            )
            .bind(
                logId,
                targetId,
                Math.max(1, attemptCount || 1),
                validCategory,
                cleanErr,
                JSON.stringify({
                    manual_reconciliation_required: true,
                    note: "Ambiguous outcome — platform may have accepted post. Verify manually before retry.",
                    ...(extra.publishId ? { publish_id: extra.publishId } : {}),
                }),
                nowIso
            )
            .run()
    );

    await refreshParentStatuses(env, [scheduledPostId], nowIso);
    return { type: "ambiguous_terminal" };
}

async function finalizeTikTokDraft(env, targetId, scheduledPostId, attemptCount, nowIso) {
    const targetResult = await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        UPDATE post_targets
        SET status = 'failed',
            processing_locked_until = NULL,
            last_error = ?,
            error_category = ?,
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND attempt_count = ?
    `
            )
            .bind("TikTok: sent to user inbox (draft). Manual publish required.", "unknown", nowIso, targetId, attemptCount)
            .run()
    );

    if (targetResult.meta.changes !== 1) {
        return { type: "stale_target" };
    }

    const logId = crypto.randomUUID();
    await executeD1WithRetry(() =>
        env.socialhub_db
            .prepare(
                `
        INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, error_code, error_message, platform_response_summary, created_at)
        VALUES (?, ?, ?, 'failure', 0, 'draft_sent', ?, ?, ?)
    `
            )
            .bind(logId, targetId, Math.max(1, attemptCount || 1),
                "TikTok: sent to user inbox (draft). Manual publish required.",
                JSON.stringify({
                    status: "SEND_TO_USER_INBOX",
                    draft: true,
                    manual_reconciliation_required: true,
                    actionRequired: "manual_publish_from_tiktok_inbox"
                }), nowIso)
            .run()
    );

    await refreshParentStatuses(env, [scheduledPostId], nowIso);
    return { type: "ambiguous_terminal" };
}

function makePrePublishError(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    err.confirmedNotPublished = true;
    return err;
}

async function prepareAndValidateTarget(env, target, nowIso) {
    let platformOptions = {};
    if (target.platform_options) {
        try {
            platformOptions = JSON.parse(target.platform_options);
        } catch {
            throw makePrePublishError("Invalid JSON in target platform_options", 400);
        }
    }

    const nowMs = Date.now();

    // 1. Pre-flight OAuth token presence, expiration, and auto-refresh (before logAttempt)
    switch (target.platform) {
        case "facebook": {
            if (!target.fb_token) {
                throw makePrePublishError("Facebook Page access token is missing or disconnected. Please reconnect.", 401);
            }
            break;
        }
        case "instagram": {
            if (!target.ig_token || !target.ig_biz_id) {
                throw makePrePublishError("Instagram account access token is missing or disconnected. Please reconnect.", 401);
            }
            break;
        }
        case "linkedin": {
            if (!target.li_token || !target.li_urn) {
                throw makePrePublishError("LinkedIn account access token is missing or disconnected. Please reconnect.", 401);
            }
            if (target.li_token_expires_at && new Date(target.li_token_expires_at).getTime() <= nowMs) {
                throw makePrePublishError("LinkedIn access token has expired. Please reconnect your LinkedIn account.", 401);
            }
            break;
        }
        case "pinterest": {
            if (!target.pin_token) {
                throw makePrePublishError("Pinterest access token is missing or disconnected. Please reconnect.", 401);
            }
            if (target.pin_token_expires_at && new Date(target.pin_token_expires_at).getTime() <= nowMs) {
                if (!target.pin_refresh_token) {
                    throw makePrePublishError("Pinterest access token has expired. Please reconnect your Pinterest account.", 401);
                }
                try {
                    const refreshed = await refreshPinterestTokenAndPersist(
                        env.socialhub_db, target.user_id, target.account_id, target.pin_refresh_token, env
                    );
                    target.pin_token = refreshed.access_token;
                } catch (refreshErr) {
                    const err = new Error(`Pinterest access token expired and auto-refresh failed: ${refreshErr.message}`);
                    err.status = 401;
                    err.confirmedNotPublished = true;
                    throw err;
                }
            }
            const boardId = platformOptions.board_id || target.pin_default_board_id;
            if (!boardId) {
                throw makePrePublishError("Pinterest board_id is required in platform_options", 400);
            }
            platformOptions = { ...platformOptions, board_id: boardId };
            break;
        }
        case "tiktok": {
            if (!target.tt_token) {
                throw makePrePublishError("TikTok access token is missing or disconnected. Please reconnect.", 401);
            }
            const expiresAtMs = target.tt_token_expires_at ? new Date(target.tt_token_expires_at).getTime() : null;
            if (expiresAtMs && !Number.isNaN(expiresAtMs) && expiresAtMs <= nowMs + 60000) {
                const refreshExpMs = target.tt_refresh_expires_at ? new Date(target.tt_refresh_expires_at).getTime() : null;
                if (!target.tt_refresh_token || (refreshExpMs && !Number.isNaN(refreshExpMs) && refreshExpMs <= nowMs)) {
                    throw makePrePublishError("TikTok access token and refresh token have expired. Please reconnect your TikTok account.", 401);
                }
                const refreshed = await refreshTikTokToken(target.tt_refresh_token, env);
                const newAccessToken = refreshed.access_token;
                if (!newAccessToken) {
                    throw makePrePublishError("TikTok token refresh returned no access token. Please reconnect.", 401);
                }
                const newRefreshToken = refreshed.refresh_token || target.tt_refresh_token;
                const newExpiresAt = new Date(nowMs + (refreshed.expires_in || 86400) * 1000).toISOString();

                await env.socialhub_db
                    .prepare("UPDATE tiktok_accounts SET access_token = ?, refresh_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE open_id = ? AND user_id = ?")
                    .bind(newAccessToken, newRefreshToken, newExpiresAt, target.account_id, target.user_id)
                    .run()
                    .catch((e) => console.warn("[Consumer] Failed to persist refreshed TikTok token:", e.message));

                target.tt_token = newAccessToken;
            }
            if (target.media_type !== "video") {
                throw makePrePublishError("TikTok requires a video", 400);
            }
            break;
        }
        case "threads": {
            if (!target.th_token || !target.th_uid) {
                throw makePrePublishError("Threads account access token is missing or disconnected. Please reconnect.", 401);
            }
            const expiresAtMs = target.th_token_expires_at ? new Date(target.th_token_expires_at).getTime() : null;
            if (expiresAtMs && !Number.isNaN(expiresAtMs) && expiresAtMs <= nowMs) {
                throw makePrePublishError("Threads access token has expired. Please reconnect your Threads account.", 401);
            }
            const updatedAtMs = target.th_updated_at ? new Date(target.th_updated_at).getTime() : 0;
            if (expiresAtMs && expiresAtMs - nowMs <= SEVEN_DAYS_MS && nowMs - updatedAtMs >= ONE_DAY_MS) {
                try {
                    const refreshed = await refreshLongLivedThreadsToken(target.th_token);
                    if (refreshed?.access_token) {
                        const expiresIn = Number(refreshed.expires_in) || DEFAULT_THREADS_LONG_LIVED_EXPIRES_IN;
                        const newExpiresAt = new Date(nowMs + expiresIn * 1000).toISOString();
                        await env.socialhub_db
                            .prepare("UPDATE threads_accounts SET access_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE threads_user_id = ? AND user_id = ?")
                            .bind(refreshed.access_token, newExpiresAt, target.account_id, target.user_id)
                            .run()
                            .catch(() => {});
                        target.th_token = refreshed.access_token;
                    }
                } catch (refreshErr) {
                    console.warn("[Consumer] Best-effort Threads token refresh skipped:", refreshErr.message);
                }
            }
            break;
        }
        default:
            throw makePrePublishError(`Unsupported platform: ${target.platform}`, 400);
    }

    // 2. Resolve R2 media & public URL
    const { r2Object, r2Checked, r2Url } = target.media_key
        ? await getR2ObjectAndPublicUrl(env, target.media_key, env.PUBLIC_BASE_URL)
        : { r2Object: null, r2Checked: false, r2Url: null };

    if (target.media_key && r2Checked && !r2Object) {
        throw makePrePublishError(`Media file '${target.media_key}' was not found in storage.`, 404);
    }

    const mediaUrl = r2Url || target.media_url || null;
    const r2ImageBlob = (target.media_type === "image" && r2Object)
        ? await r2ObjectToBlob(r2Object, "image/jpeg")
        : null;

    // 3. Validate platform media prerequisites before starting external attempt
    if (target.platform === "facebook" && target.media_type === "image" && !mediaUrl) {
        throw makePrePublishError("Facebook image post requires a publicly accessible image URL", 400);
    }
    if (target.platform === "instagram" && !mediaUrl) {
        throw makePrePublishError("Instagram requires an image URL", 400);
    }
    if (target.platform === "linkedin" && target.media_type === "image" && !r2ImageBlob && !mediaUrl) {
        throw makePrePublishError("LinkedIn image post requires an image file or media URL", 400);
    }
    if (target.platform === "pinterest" && !mediaUrl && !r2ImageBlob) {
        throw makePrePublishError("Pinterest requires an image URL or media file", 400);
    }
    if (target.platform === "tiktok" && !mediaUrl) {
        throw makePrePublishError("TikTok requires a video URL", 400);
    }
    if (target.platform === "threads" && (target.media_type === "image" || target.media_type === "video") && !mediaUrl) {
        throw makePrePublishError(`Threads ${target.media_type} post requires a publicly accessible media URL`, 400);
    }

    return { platformOptions, mediaUrl, r2ImageBlob };
}

async function publishToPlatform(env, target, { platformOptions, mediaUrl, r2ImageBlob, currentLease }) {
    const platform = target.platform;

    switch (platform) {
        case "facebook": {
            if (target.media_type === "image" && mediaUrl) {
                const result = await publishFacebookPhotoPost({
                    pageId: target.account_id,
                    pageAccessToken: target.fb_token,
                    caption: target.caption || "",
                    imageUrl: mediaUrl,
                });
                return { platformPostId: result.post_id || result.id };
            } else {
                const result = await publishFacebookTextPost(
                    target.account_id,
                    target.fb_token,
                    target.caption || ""
                );
                return { platformPostId: result.post_id || result.id };
            }
        }

        case "instagram": {
            if (!mediaUrl) {
                throw makePrePublishError("Instagram requires an image URL", 400);
            }
            const result = await publishInstagramPhotoPost({
                instagramBusinessId: target.ig_biz_id,
                accessToken: target.ig_token,
                imageUrl: mediaUrl,
                caption: target.caption || "",
            });
            return { platformPostId: result.id };
        }

        case "linkedin": {
            if (target.media_type === "image") {
                const result = await publishLinkedInImagePost({
                    accessToken: target.li_token,
                    profileUrn: target.li_urn,
                    text: target.caption || "",
                    imageFile: r2ImageBlob || null,
                    imageUrl: mediaUrl,
                });
                return { platformPostId: result.id };
            } else {
                const result = await publishLinkedInTextPost(
                    target.li_token,
                    target.li_urn,
                    target.caption || ""
                );
                return { platformPostId: result.id };
            }
        }

        case "pinterest": {
            const boardId = platformOptions.board_id;
            if (!boardId) {
                throw makePrePublishError("Pinterest board_id is required in platform_options", 400);
            }
            const result = await publishPinterestPin({
                boardId,
                title: platformOptions.title || (target.caption ? target.caption.slice(0, 100) : "Pin via SocialHub"),
                description: target.caption || "",
                link: platformOptions.link || "",
                imageUrl: mediaUrl,
                imageFile: mediaUrl ? null : r2ImageBlob,
                accessToken: target.pin_token,
                env,
            });
            return { platformPostId: result.id };
        }

        case "tiktok": {
            if (target.media_type !== "video") {
                throw makePrePublishError("TikTok requires a video", 400);
            }
            const videoUrl = mediaUrl;
            if (!videoUrl) {
                throw makePrePublishError("TikTok requires a video URL", 400);
            }

            const privacyLevel = platformOptions.privacy_level || "SELF_ONLY";
            const initResult = await initVideoPublish(target.tt_token, {
                title: target.caption ? target.caption.slice(0, 2200) : "Video via SocialHub",
                privacyLevel,
                source: "PULL_FROM_URL",
                videoUrl,
                isDraft: false,
            }, env);

            const publishId = initResult.publishId;
            if (!publishId) {
                throw new Error("TikTok initVideoPublish did not return publishId");
            }

            let activeLease = currentLease || target.processing_locked_until;
            let nullRetries = 0;

            for (let poll = 0; poll < MAX_TIKTOK_POLL_ATTEMPTS; poll++) {
                const statusResult = await fetchPublishStatus(target.tt_token, publishId, env);
                if (!statusResult) {
                    nullRetries++;
                    if (nullRetries <= MAX_TIKTOK_STATUS_NULL_RETRIES && poll < MAX_TIKTOK_POLL_ATTEMPTS - 1) {
                        activeLease = await renewLease(env, target.id, activeLease);
                        if (!activeLease) {
                            throw new LeaseLostError("Lease lost during TikTok status polling");
                        }
                        await new Promise((resolve) => setTimeout(resolve, TIKTOK_POLL_INTERVAL_MS));
                        continue;
                    }
                    const statusErr = new Error(`Failed to fetch TikTok publish status (publishId: ${publishId})`);
                    statusErr.publishId = publishId;
                    throw statusErr;
                }

                nullRetries = 0;
                const tiktokStatus = mapTikTokStatus(statusResult.status);
                if (tiktokStatus === "published") {
                    const rawPostId = Array.isArray(statusResult.publiclyAvailablePostId)
                        ? statusResult.publiclyAvailablePostId[0]
                        : statusResult.publiclyAvailablePostId;
                    return { platformPostId: rawPostId ? String(rawPostId) : String(publishId) };
                }
                if (tiktokStatus === "failed") {
                    const failReason = statusResult.failReason || "TikTok publish failed";
                    const failErr = new Error(failReason);
                    failErr.status = 400;
                    throw failErr;
                }
                if (tiktokStatus === "draft_sent") {
                    return { draftSent: true };
                }

                activeLease = await renewLease(env, target.id, activeLease);
                if (!activeLease) {
                    throw new LeaseLostError("Lease lost during TikTok status polling");
                }

                await new Promise((resolve) => setTimeout(resolve, TIKTOK_POLL_INTERVAL_MS));
            }

            const timeoutErr = new Error(`TikTok publish status polling timed out while processing (publishId: ${publishId})`);
            timeoutErr.code = "ETIMEDOUT";
            timeoutErr.publishId = publishId;
            throw timeoutErr;
        }

        case "threads": {
            const result = await publishThreadsPost({
                threadsUserId: target.th_uid,
                accessToken: target.th_token,
                text: target.caption || "",
                imageUrl: target.media_type === "image" ? mediaUrl : null,
                videoUrl: target.media_type === "video" ? mediaUrl : null,
            });
            return { platformPostId: result.id };
        }

        default:
            throw makePrePublishError(`Unsupported platform: ${platform}`, 400);
    }
}

export async function consumeQueue(batch, env, ctx) {
    for (const message of batch.messages) {
        try {
            await processSingleMessage(message, env, ctx);
            message.ack();
        } catch (err) {
            if (err instanceof ConsumerProcessingError) {
                message.retry({ delaySeconds: calculateConsumerRetryDelay(message) });
            } else if (err instanceof ConsumerRetryError) {
                message.retry({ delaySeconds: 30 });
            } else if (err instanceof LeaseLostError) {
                message.ack();
            } else {
                console.error("[Consumer] Unexpected error processing queue message:", err);
                message.ack();
            }
        }
    }
}

async function processSingleMessage(message, env, ctx) {
    const { targetId, scheduledPostId } = message.body || {};

    if (!targetId || !scheduledPostId) {
        console.warn("[Consumer] Dropping invalid queue message without targetId or scheduledPostId");
        return { type: "invalid_message" };
    }

    const nowIso = toUtcIsoSeconds();

    const targetRow = await env.socialhub_db
        .prepare(
            `
        SELECT id, scheduled_post_id, status, processing_locked_until
        FROM post_targets
        WHERE id = ?
    `
        )
        .bind(targetId)
        .first();

    if (!targetRow) {
        return { type: "invalid_message" };
    }

    if (targetRow.scheduled_post_id !== scheduledPostId) {
        return { type: "invalid_message" };
    }

    if (targetRow.status !== "processing") {
        return { type: "already_handled" };
    }

    if (!targetRow.processing_locked_until) {
        return { type: "already_handled" };
    }

    const currentLease = targetRow.processing_locked_until;

    const renewed = await acquireConsumerLock(env, targetId, currentLease, nowIso);
    if (!renewed) {
        const refreshed = await env.socialhub_db
            .prepare(
                `
            SELECT status FROM post_targets WHERE id = ?
        `
            )
            .bind(targetId)
            .first();
        if (!refreshed || refreshed.status !== "processing") {
            return { type: "already_handled" };
        }
        throw new ConsumerRetryError("Lease renewal failed, another consumer may have it");
    }

    const fullTarget = await env.socialhub_db
        .prepare(
            `
        SELECT pt.*, sp.caption, sp.media_key, sp.media_url, sp.media_type, sp.user_id,
               fb.page_access_token as fb_token,
               ig.access_token as ig_token, ig.instagram_business_id as ig_biz_id,
               li.access_token as li_token, li.linkedin_urn as li_urn, li.token_expires_at as li_token_expires_at,
               pin.access_token as pin_token, pin.pinterest_user_id as pin_uid, pin.token_expires_at as pin_token_expires_at, pin.refresh_token as pin_refresh_token, pin.default_board_id as pin_default_board_id,
               tt.access_token as tt_token, tt.open_id as tt_open_id, tt.refresh_token as tt_refresh_token, tt.token_expires_at as tt_token_expires_at, tt.refresh_token_expires_at as tt_refresh_expires_at,
               th.access_token as th_token, th.threads_user_id as th_uid, th.token_expires_at as th_token_expires_at, th.updated_at as th_updated_at
        FROM post_targets pt
        JOIN scheduled_posts sp ON sp.id = pt.scheduled_post_id
        LEFT JOIN facebook_pages fb
          ON fb.page_id = pt.account_id AND fb.user_id = sp.user_id AND pt.platform = 'facebook'
        LEFT JOIN instagram_accounts ig
          ON ig.instagram_business_id = pt.account_id AND ig.user_id = sp.user_id AND pt.platform = 'instagram'
        LEFT JOIN linkedin_accounts li
          ON li.linkedin_id = pt.account_id AND li.user_id = sp.user_id AND pt.platform = 'linkedin'
        LEFT JOIN pinterest_accounts pin
          ON pin.pinterest_user_id = pt.account_id AND pin.user_id = sp.user_id AND pt.platform = 'pinterest'
        LEFT JOIN tiktok_accounts tt
          ON tt.open_id = pt.account_id AND tt.user_id = sp.user_id AND pt.platform = 'tiktok'
        LEFT JOIN threads_accounts th
          ON th.threads_user_id = pt.account_id AND th.user_id = sp.user_id AND pt.platform = 'threads'
        WHERE pt.id = ?
    `
        )
        .bind(targetId)
        .first();

    if (!fullTarget) {
        return { type: "already_handled" };
    }

    const attemptCount = fullTarget.attempt_count;
    const maxAttempts = fullTarget.max_attempts;

    try {
        const prepared = await prepareAndValidateTarget(env, fullTarget, nowIso);

        await logAttempt(env, targetId, attemptCount, toUtcIsoSeconds());

        const result = await publishToPlatform(env, fullTarget, {
            ...prepared,
            currentLease: renewed,
        });

        const finishedIso = toUtcIsoSeconds();
        if (result.draftSent) {
            return await finalizeTikTokDraft(env, targetId, scheduledPostId, attemptCount, finishedIso);
        }

        return await finalizeSuccess(env, targetId, scheduledPostId, attemptCount, result.platformPostId, finishedIso);

    } catch (err) {
        if (err instanceof LeaseLostError) {
            throw err;
        }

        const finishedIso = toUtcIsoSeconds();
        const classification = classifyPublishError(err, fullTarget.platform);
        const errorMsg = sanitizeErrorMessage(err);

        if (classification.category === "auth") {
            return await finalizeAuthFailure(env, targetId, scheduledPostId, attemptCount, errorMsg, finishedIso);
        }

        if (classification.confirmed && classification.retryable) {
            if (attemptCount < maxAttempts) {
                const nextRetryAt = toUtcIsoSeconds(Date.now() + calculateBackoff(attemptCount));
                return await finalizeRetryable(env, targetId, scheduledPostId, attemptCount, errorMsg, classification.category, nextRetryAt, finishedIso);
            } else {
                return await finalizePermanentFailure(
                    env,
                    targetId,
                    scheduledPostId,
                    attemptCount,
                    errorMsg,
                    classification.category,
                    finishedIso,
                    { errorCode: "max_attempts_exceeded", maxAttemptsExceeded: true }
                );
            }
        }

        if (!classification.retryable) {
            return await finalizePermanentFailure(env, targetId, scheduledPostId, attemptCount, errorMsg, classification.category, finishedIso);
        }

        return await finalizeAmbiguousTerminal(
            env,
            targetId,
            scheduledPostId,
            attemptCount,
            errorMsg,
            classification.category,
            finishedIso,
            { publishId: err?.publishId || null }
        );
    }
}