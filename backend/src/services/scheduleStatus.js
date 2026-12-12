/**
 * SocialHub AI — Scheduler Engine Status Derivation & State Machine
 *
 * Implements authoritative derivation rules for scheduled_posts.status
 * based on child post_targets.status, and guards against unsafe state transitions.
 */

export const SCHEDULED_POST_STATUSES = [
    'draft',
    'scheduled',
    'processing',
    'published',
    'partially_published',
    'failed',
    'cancelled',
    'missed',
];

export const POST_TARGET_STATUSES = [
    'scheduled',
    'processing',
    'retry_pending',
    'published',
    'failed',
    'cancelled',
    'needs_reauth',
    'missed',
];

export const CRON_BATCH_LIMIT = 50;
export const PROCESSING_LEASE_MINUTES = 5;
export const MISSED_POST_GRACE_HOURS = 1;

/**
 * Derives parent scheduled_posts status from child post_targets statuses.
 *
 * @param {Array<{ status: string }>} targets
 * @param {string} [currentParentStatus='scheduled']
 * @returns {string} Derived parent status
 */
export function deriveParentPostStatus(targets, currentParentStatus = 'scheduled') {
    // If the post is currently an unsubmitted draft and has no targets, it remains a draft
    if (currentParentStatus === 'draft' && (!targets || targets.length === 0)) {
        return 'draft';
    }

    if (!targets || targets.length === 0) {
        return currentParentStatus || 'draft';
    }

    const statuses = targets.map((t) => t.status);

    // 1. All identical terminal states
    if (statuses.every((s) => s === 'published')) return 'published';
    if (statuses.every((s) => s === 'cancelled')) return 'cancelled';
    if (statuses.every((s) => s === 'failed')) return 'failed';
    if (statuses.every((s) => s === 'missed')) return 'missed';

    // If all targets are scheduled, parent is scheduled (unless explicitly draft)
    if (statuses.every((s) => s === 'scheduled')) {
        return currentParentStatus === 'draft' ? 'draft' : 'scheduled';
    }

    // 2. Any active in-flight or retryable states keep parent in 'processing'
    const hasProcessing = statuses.some((s) => s === 'processing');
    const hasRetryPending = statuses.some((s) => s === 'retry_pending');
    const hasNeedsReauth = statuses.some((s) => s === 'needs_reauth');

    if (hasProcessing || hasRetryPending || hasNeedsReauth) {
        return 'processing';
    }

    const hasPublished = statuses.some((s) => s === 'published');
    const hasScheduled = statuses.some((s) => s === 'scheduled');

    // 3. Some targets published, others still awaiting scheduled time
    if (hasPublished && hasScheduled) {
        return 'processing'; // In-flight campaign
    }

    // 4. Some targets published, and all remaining targets are in settled terminal non-retryable states
    // (failed, cancelled, missed)
    if (hasPublished) {
        return 'partially_published';
    }

    // 5. If there are still scheduled targets (and none published, processing, or retrying)
    if (hasScheduled) {
        return currentParentStatus === 'draft' ? 'draft' : 'scheduled';
    }

    // 6. Mixed terminal states without any success (e.g. some failed, some cancelled)
    return 'failed';
}

/**
 * Formats a Date or valid timestamp string to canonical second-precision UTC ISO-8601
 * ("YYYY-MM-DDTHH:MM:SSZ"), matching SQLite's strftime('%Y-%m-%dT%H:%M:%SZ', 'now').
 *
 * @param {Date|string|number} [dateInput=new Date()]
 * @returns {string|null}
 */
export function toUtcIsoSeconds(dateInput = new Date()) {
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Checks whether a processing lease timestamp is still active.
 *
 * @param {string|null|undefined} lockedUntil
 * @param {number} [nowMs=Date.now()]
 * @returns {boolean}
 */
export function isProcessingLeaseActive(lockedUntil, nowMs = Date.now()) {
    if (!lockedUntil) return false;
    const lockMs = Date.parse(lockedUntil);
    return !Number.isNaN(lockMs) && lockMs > nowMs;
}

/**
 * Validates whether a post can be edited based on parent status and target states.
 *
 * @param {string} parentStatus
 * @param {Array<{ status: string, processing_locked_until?: string }>} targets
 * @returns {{ allowed: boolean, reason?: string, hasPublishedTargets: boolean }}
 */
export function canEditPost(parentStatus, targets = []) {
    const nowMs = Date.now();
    const hasActiveLease = targets.some(
        (t) => t.status === 'processing' && isProcessingLeaseActive(t.processing_locked_until, nowMs)
    );
    if (hasActiveLease) {
        return {
            allowed: false,
            reason: 'Cannot edit a post that is actively being published.',
            hasPublishedTargets: targets.some((t) => t.status === 'published'),
        };
    }

    if (parentStatus === 'published') {
        return {
            allowed: false,
            reason: 'Post has already been completely published and cannot be modified.',
            hasPublishedTargets: true,
        };
    }

    const hasPublishedTargets = targets.some((t) => t.status === 'published');

    return {
        allowed: true,
        hasPublishedTargets,
    };
}

/**
 * Checks if a specific target can be modified or removed.
 * Published targets are strictly immutable. Active processing targets are locked.
 *
 * @param {{ status: string, processing_locked_until?: string }} target
 * @returns {boolean}
 */
export function isTargetEditable(target) {
    if (!target) return false;
    if (target.status === 'published') return false;

    if (target.status === 'processing' && isProcessingLeaseActive(target.processing_locked_until)) {
        return false; // Active lease held
    }

    return true;
}

/**
 * Determines whether a scheduled post can be permanently deleted.
 * Only posts in 'draft' status with 0 publish logs can be deleted.
 *
 * @param {string} parentStatus
 * @param {number} logCount
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function canDeletePost(parentStatus, logCount = 0) {
    if (parentStatus === 'draft' && logCount === 0) {
        return { allowed: true };
    }

    return {
        allowed: false,
        reason: 'Posts with publishing or scheduling history cannot be permanently deleted. Use cancellation instead to preserve audit records.',
    };
}

/**
 * Checks whether a scheduled post's scheduled_at time has passed the missed-post grace period.
 *
 * @param {string} scheduledAt - ISO-8601 UTC timestamp
 * @param {number} [graceHours=1] - Grace period in hours
 * @param {number} [nowMs=Date.now()] - Current time in ms
 * @returns {boolean}
 */
export function isPostMissed(scheduledAt, graceHours = 1, nowMs = Date.now()) {
    if (!scheduledAt) return false;
    const scheduledMs = Date.parse(scheduledAt);
    if (Number.isNaN(scheduledMs)) return false;
    const cutoff = nowMs - graceHours * 60 * 60 * 1000;
    return scheduledMs < cutoff;
}

/**
 * Checks whether a processing lease has expired (stuck job).
 *
 * @param {string|null|undefined} lockedUntil
 * @param {number} [nowMs=Date.now()]
 * @returns {boolean}
 */
export function isLeaseStuck(lockedUntil, nowMs = Date.now()) {
    return isProcessingLeaseActive(lockedUntil, nowMs) === false && lockedUntil !== null && lockedUntil !== undefined;
}

/**
 * Determines if a target is eligible for claiming by the cron job.
 *
 * @param {object} target - post_targets row
 * @param {object} parent - scheduled_posts row
 * @param {string} nowIso - Current UTC ISO timestamp
 * @returns {boolean}
 */
export function isTargetClaimable(target, parent, nowIso) {
    if (!target || !parent) return false;
    if (!['scheduled', 'retry_pending'].includes(target.status)) return false;
    if (!['scheduled', 'processing'].includes(parent.status)) return false;
    if (parent.scheduled_at > nowIso) return false;
    if (target.next_retry_at && target.next_retry_at > nowIso) return false;
    if (target.processing_locked_until && target.processing_locked_until > nowIso) return false;
    return true;
}

/**
 * Builds the SQLite CASE expression to atomically derive scheduled_posts.status
 * from live child post_targets rows inside an UPDATE statement.
 * Mirrors deriveParentPostStatus() to prevent TOCTOU races with concurrent workers.
 *
 * @param {boolean} [isPromotingDraft=false] - True when explicitly promoting a draft to 'scheduled'.
 * @returns {string}
 */
export function buildDeriveParentStatusSqlCase(isPromotingDraft = false) {
    const draftTransitionBranch = isPromotingDraft
        ? `'scheduled'`
        : `CASE WHEN scheduled_posts.status = 'draft' THEN 'draft' ELSE 'scheduled' END`;

    return `CASE
        WHEN (SELECT COUNT(*) FROM post_targets WHERE scheduled_post_id = scheduled_posts.id) = 0
            THEN scheduled_posts.status
        WHEN NOT EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status != 'published')
            THEN 'published'
        WHEN NOT EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status != 'cancelled')
            THEN 'cancelled'
        WHEN NOT EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status != 'failed')
            THEN 'failed'
        WHEN NOT EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status != 'missed')
            THEN 'missed'
        WHEN NOT EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status != 'scheduled')
            THEN ${draftTransitionBranch}
        WHEN EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status IN ('processing', 'retry_pending', 'needs_reauth'))
            THEN 'processing'
        WHEN EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status = 'published')
         AND EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status = 'scheduled')
            THEN 'processing'
        WHEN EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status = 'published')
            THEN 'partially_published'
        WHEN EXISTS (SELECT 1 FROM post_targets WHERE scheduled_post_id = scheduled_posts.id AND status = 'scheduled')
            THEN ${draftTransitionBranch}
        ELSE 'failed'
    END`;
}
