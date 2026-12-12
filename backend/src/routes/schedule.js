/**
 * SocialHub AI — Scheduler Engine Route Handlers (Phase 2: Scheduler API)
 *
 * Implements REST endpoints for:
 *   POST   /api/schedule          - Create scheduled post (draft or scheduled)
 *   GET    /api/schedule          - List user scheduled posts (paginated, filtered)
 *   GET    /api/schedule/:id      - Retrieve post details with targets and audit logs
 *   PUT    /api/schedule/:id      - Edit scheduled post (content, scheduling, targets)
 *   POST   /api/schedule/:id/cancel - Cancel pending/retryable targets and update parent
 *   DELETE /api/schedule/:id      - Delete draft post without publishing history
 */

import { getSessionCookie } from "../utils/auth.js";
import { withCors } from "../utils/cors.js";
import {
    deriveParentPostStatus,
    canEditPost,
    isTargetEditable,
    canDeletePost,
    toUtcIsoSeconds,
    isProcessingLeaseActive,
    buildDeriveParentStatusSqlCase,
    SCHEDULED_POST_STATUSES,
} from "../services/scheduleStatus.js";
import {
    validatePlatformTarget,
    validateMedia,
    cleanupStagedMedia,
    SUPPORTED_PLATFORMS,
} from "../services/scheduleValidation.js";

const DRAFT_SENTINEL_SCHEDULED_AT = "1970-01-01T00:00:00Z";

/**
 * Resolves authenticated user ID from session cookie.
 */
export async function resolveAuthenticatedUserId(request, env) {
    const token = getSessionCookie(request);
    if (!token || !env?.socialhub_db) return null;

    try {
        const session = await env.socialhub_db
            .prepare("SELECT user_id, expires_at FROM sessions WHERE session_token = ?")
            .bind(token)
            .first();

        if (session && new Date(session.expires_at) >= new Date()) {
            return session.user_id;
        }
    } catch (err) {
        console.warn("Session resolution error in schedule routes:", err.message);
    }
    return null;
}

/**
 * Helper to build JSON responses wrapped in CORS.
 */
function jsonResponse(data, status = 200, request = null) {
    return withCors(
        new Response(JSON.stringify(data), {
            status,
            headers: { "Content-Type": "application/json" },
        }),
        request
    );
}

/**
 * Helper to extract post ID from path: /api/schedule/:id or /api/schedule/:id/cancel
 */
function extractPostId(pathname) {
    const parts = pathname.replace(/^\/api\/schedule\/?/, "").split("/");
    return parts[0] ? decodeURIComponent(parts[0]) : null;
}

/**
 * POST /api/schedule
 * Creates a scheduled post or draft across one or more platform targets.
 */
export async function handleCreateSchedule(request, env) {
    const userId = await resolveAuthenticatedUserId(request, env);
    if (!userId) {
        return jsonResponse({ success: false, error: "Unauthorized. Please log in first." }, 401, request);
    }

    const contentType = request.headers.get("content-type") || "";
    let stagedMediaKey = null;

    try {
        let caption = "";
        let mediaKey = null;
        let mediaType = "text";
        let scheduledAt = null;
        let timezone = "UTC";
        let isDraft = false;
        let aiGenerated = 0;
        let aiPrompt = null;
        let rawTargets = [];

        // Parse multipart/form-data or application/json
        if (contentType.includes("multipart/form-data")) {
            const formData = await request.formData();
            caption = formData.get("caption")?.toString() || "";
            mediaType = (formData.get("media_type")?.toString() || "text").toLowerCase();
            scheduledAt = formData.get("scheduled_at")?.toString() || null;
            timezone = formData.get("timezone")?.toString() || "UTC";
            isDraft = formData.get("is_draft") === "true" || formData.get("is_draft") === "1";
            aiGenerated = formData.get("ai_generated") === "true" || formData.get("ai_generated") === "1" ? 1 : 0;
            aiPrompt = formData.get("ai_prompt")?.toString() || null;

            const targetsJson = formData.get("targets")?.toString();
            if (targetsJson) {
                try {
                    rawTargets = JSON.parse(targetsJson);
                } catch {
                    throw new Error("Invalid 'targets' JSON format in form data.");
                }
            }

            // Check if a direct file was attached
            const file = formData.get("file") || formData.get("image") || formData.get("video");
            if (file && typeof file.arrayBuffer === "function" && env?.socialhub_media) {
                const arrayBuffer = await file.arrayBuffer();
                const sanitizedName = file.name ? file.name.replace(/[^a-zA-Z0-9._-]/g, "_") : "media.bin";
                const fileId = crypto.randomUUID();
                stagedMediaKey = `posts/${userId}/${fileId}-${sanitizedName}`;

                await env.socialhub_media.put(stagedMediaKey, arrayBuffer, {
                    httpMetadata: { contentType: file.type || "application/octet-stream" },
                    customMetadata: { userId, uploadedAt: new Date().toISOString() },
                });
                mediaKey = stagedMediaKey;
            } else {
                mediaKey = formData.get("media_key")?.toString() || null;
            }
        } else {
            const body = await request.json().catch(() => ({}));
            caption = body.caption || "";
            mediaKey = body.media_key || null;
            mediaType = (body.media_type || "text").toLowerCase();
            scheduledAt = body.scheduled_at || null;
            timezone = body.timezone || "UTC";
            isDraft = Boolean(body.is_draft);
            aiGenerated = body.ai_generated ? 1 : 0;
            aiPrompt = body.ai_prompt || null;
            rawTargets = Array.isArray(body.targets) ? body.targets : [];
        }

        // Validate draft vs scheduled requirements
        if (!isDraft) {
            if (!scheduledAt) {
                const err = new Error("A valid future 'scheduled_at' timestamp is required to schedule a post.");
                err.status = 400;
                throw err;
            }

            const schedDate = new Date(scheduledAt);
            if (isNaN(schedDate.getTime())) {
                const err = new Error("Invalid 'scheduled_at' timestamp format. Please use ISO-8601 UTC format.");
                err.status = 400;
                throw err;
            }

            // Require scheduling at least 1 minute into the future
            if (schedDate.getTime() <= Date.now() + 60 * 1000) {
                const err = new Error("'scheduled_at' must be at least 1 minute in the future.");
                err.status = 400;
                throw err;
            }

            scheduledAt = toUtcIsoSeconds(schedDate);

            if (!rawTargets || rawTargets.length === 0) {
                const err = new Error("At least one platform target is required to schedule a post.");
                err.status = 400;
                throw err;
            }
        } else {
            // For drafts, if no scheduled_at provided, use the sentinel
            if (!scheduledAt) {
                scheduledAt = DRAFT_SENTINEL_SCHEDULED_AT;
            } else {
                const normalizedDraftTime = toUtcIsoSeconds(scheduledAt);
                scheduledAt = normalizedDraftTime || DRAFT_SENTINEL_SCHEDULED_AT;
            }
        }

        // Content validation: must have caption or media
        if (!caption.trim() && !mediaKey) {
            const err = new Error("Please provide either post text/caption or a media attachment.");
            err.status = 400;
            throw err;
        }

        // Validate target duplicate prevention within the request
        const targetKeys = new Set();
        const targetPlatforms = [];
        for (const t of rawTargets) {
            if (!t.platform || !t.account_id) {
                const err = new Error("Each target must include 'platform' and 'account_id'.");
                err.status = 400;
                throw err;
            }
            const key = `${t.platform}:${t.account_id}`;
            if (targetKeys.has(key)) {
                const err = new Error(`Duplicate target for ${t.platform} account '${t.account_id}' in the same post.`);
                err.status = 400;
                throw err;
            }
            targetKeys.add(key);
            targetPlatforms.push(t.platform);
        }

        // Validate media ownership, R2 existence, and platform compatibility
        const reqUrl = new URL(request.url);
        const validatedMedia = await validateMedia(env?.socialhub_media, userId, {
            mediaKey,
            mediaType,
            platforms: targetPlatforms,
            reqUrl,
        });

        // Validate each target against DB platform account tables (and enforce canonical deduplication)
        const validatedTargets = [];
        const canonicalTargetKeys = new Set();
        for (const t of rawTargets) {
            const validated = await validatePlatformTarget(
                env.socialhub_db,
                userId,
                t.platform,
                t.account_id,
                t.platform_options || {}
            );
            const canonicalKey = `${t.platform}:${validated.accountId}`;
            if (canonicalTargetKeys.has(canonicalKey)) {
                const err = new Error(`Duplicate target for ${t.platform} account '${validated.accountId}' in the same post.`);
                err.status = 400;
                throw err;
            }
            canonicalTargetKeys.add(canonicalKey);

            validatedTargets.push({
                id: crypto.randomUUID(),
                platform: t.platform,
                accountId: validated.accountId,
                accountRef: validated.accountRef,
                platformOptions: JSON.stringify(validated.platformOptions),
                status: "scheduled",
                attemptCount: 0,
                maxAttempts: 3,
            });
        }

        const postId = crypto.randomUUID();
        const initialStatus = isDraft ? "draft" : "scheduled";
        const nowIso = toUtcIsoSeconds();

        // Atomic D1 batch write: parent post + all targets
        const statements = [
            env.socialhub_db
                .prepare(`
                    INSERT INTO scheduled_posts (
                        id, user_id, caption, media_key, media_url, media_type,
                        scheduled_at, timezone, status, ai_generated, ai_prompt,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `)
                .bind(
                    postId,
                    userId,
                    caption.trim() || null,
                    validatedMedia.mediaKey,
                    validatedMedia.mediaUrl,
                    validatedMedia.mediaType,
                    scheduledAt,
                    timezone,
                    initialStatus,
                    aiGenerated,
                    aiPrompt,
                    nowIso,
                    nowIso
                ),
        ];

        for (const vt of validatedTargets) {
            statements.push(
                env.socialhub_db
                    .prepare(`
                        INSERT INTO post_targets (
                            id, scheduled_post_id, platform, account_id, account_ref,
                            platform_options, status, attempt_count, max_attempts,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `)
                    .bind(
                        vt.id,
                        postId,
                        vt.platform,
                        vt.accountId,
                        vt.accountRef,
                        vt.platformOptions,
                        vt.status,
                        vt.attemptCount,
                        vt.maxAttempts,
                        nowIso,
                        nowIso
                    )
            );
        }

        await env.socialhub_db.batch(statements);

        // Success response
        return jsonResponse(
            {
                success: true,
                post: {
                    id: postId,
                    user_id: userId,
                    caption: caption.trim() || null,
                    media_key: validatedMedia.mediaKey,
                    media_url: validatedMedia.mediaUrl,
                    media_type: validatedMedia.mediaType,
                    scheduled_at: scheduledAt,
                    timezone,
                    status: initialStatus,
                    ai_generated: aiGenerated,
                    ai_prompt: aiPrompt,
                    created_at: nowIso,
                    updated_at: nowIso,
                    targets: validatedTargets.map((vt) => ({
                        id: vt.id,
                        platform: vt.platform,
                        account_id: vt.accountId,
                        account_ref: vt.accountRef,
                        status: vt.status,
                        platform_options: JSON.parse(vt.platformOptions),
                        attempt_count: vt.attemptCount,
                        max_attempts: vt.maxAttempts,
                    })),
                },
            },
            201,
            request
        );
    } catch (err) {
        // Rollback newly staged media file on any failure
        if (stagedMediaKey && env?.socialhub_media) {
            await cleanupStagedMedia(env.socialhub_media, stagedMediaKey);
        }

        const statusCode = err.status || (err.message?.includes("Access denied") ? 403 : 400);
        return jsonResponse(
            {
                success: false,
                error: err.message || "Failed to create scheduled post.",
            },
            statusCode,
            request
        );
    }
}

/**
 * GET /api/schedule
 * Lists scheduled posts for authenticated user with deduplicated EXISTS pagination.
 */
export async function handleListSchedule(request, env) {
    const userId = await resolveAuthenticatedUserId(request, env);
    if (!userId) {
        return jsonResponse({ success: false, error: "Unauthorized." }, 401, request);
    }

    try {
        const url = new URL(request.url);
        const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20));
        const offset = (page - 1) * limit;

        const statusFilter = url.searchParams.get("status") || null;
        const platformFilter = url.searchParams.get("platform") || null;
        const rawFromFilter = url.searchParams.get("from") || null;
        const rawToFilter = url.searchParams.get("to") || null;
        const calendarMode = url.searchParams.get("calendar") === "true" || url.searchParams.get("calendar") === "1";

        if (statusFilter && !SCHEDULED_POST_STATUSES.includes(statusFilter)) {
            return jsonResponse({ success: false, error: `Invalid status filter '${statusFilter}'.` }, 400, request);
        }
        if (platformFilter && !SUPPORTED_PLATFORMS.includes(platformFilter)) {
            return jsonResponse({ success: false, error: `Invalid platform filter '${platformFilter}'.` }, 400, request);
        }

        let fromFilter = null;
        if (rawFromFilter) {
            fromFilter = toUtcIsoSeconds(rawFromFilter);
            if (!fromFilter) {
                return jsonResponse({ success: false, error: "Invalid 'from' timestamp format." }, 400, request);
            }
        }

        let toFilter = null;
        if (rawToFilter) {
            toFilter = toUtcIsoSeconds(rawToFilter);
            if (!toFilter) {
                return jsonResponse({ success: false, error: "Invalid 'to' timestamp format." }, 400, request);
            }
        }

        // Exclude draft sentinel dates from calendar/date-range queries while keeping
        // normal draft listing (?status=draft or unfiltered list) accessible.
        const hasDateRange = Boolean(fromFilter || toFilter || calendarMode);
        const excludeSentinelDrafts = hasDateRange ? 1 : 0;
        const excludeDraftStatus = calendarMode && statusFilter !== "draft" ? 1 : 0;

        // Count total parent posts using EXISTS to prevent duplicate counting
        const countQuery = `
            SELECT COUNT(*) AS total
            FROM scheduled_posts sp
            WHERE sp.user_id = ?
              AND (? IS NULL OR sp.status = ?)
              AND (? IS NULL OR sp.scheduled_at >= ?)
              AND (? IS NULL OR sp.scheduled_at <= ?)
              AND (? = 0 OR sp.scheduled_at != ?)
              AND (? = 0 OR sp.status != 'draft')
              AND (? IS NULL OR EXISTS (
                  SELECT 1 FROM post_targets pt
                  WHERE pt.scheduled_post_id = sp.id AND pt.platform = ?
              ))
        `;

        const countResult = await env.socialhub_db
            .prepare(countQuery)
            .bind(
                userId,
                statusFilter,
                statusFilter,
                fromFilter,
                fromFilter,
                toFilter,
                toFilter,
                excludeSentinelDrafts,
                DRAFT_SENTINEL_SCHEDULED_AT,
                excludeDraftStatus,
                platformFilter,
                platformFilter
            )
            .first();

        const total = countResult?.total || 0;

        // Fetch paginated parent posts
        const postsQuery = `
            SELECT sp.*
            FROM scheduled_posts sp
            WHERE sp.user_id = ?
              AND (? IS NULL OR sp.status = ?)
              AND (? IS NULL OR sp.scheduled_at >= ?)
              AND (? IS NULL OR sp.scheduled_at <= ?)
              AND (? = 0 OR sp.scheduled_at != ?)
              AND (? = 0 OR sp.status != 'draft')
              AND (? IS NULL OR EXISTS (
                  SELECT 1 FROM post_targets pt
                  WHERE pt.scheduled_post_id = sp.id AND pt.platform = ?
              ))
            ORDER BY sp.scheduled_at DESC, sp.created_at DESC
            LIMIT ? OFFSET ?
        `;

        const postsResult = await env.socialhub_db
            .prepare(postsQuery)
            .bind(
                userId,
                statusFilter,
                statusFilter,
                fromFilter,
                fromFilter,
                toFilter,
                toFilter,
                excludeSentinelDrafts,
                DRAFT_SENTINEL_SCHEDULED_AT,
                excludeDraftStatus,
                platformFilter,
                platformFilter,
                limit,
                offset
            )
            .all();

        const posts = postsResult.results || [];

        // Hydrate child targets for all retrieved parent posts
        if (posts.length > 0) {
            const postIds = posts.map((p) => p.id);
            const placeholders = postIds.map(() => "?").join(",");
            const targetsResult = await env.socialhub_db
                .prepare(`SELECT * FROM post_targets WHERE scheduled_post_id IN (${placeholders}) ORDER BY created_at ASC`)
                .bind(...postIds)
                .all();

            const targetsByPost = {};
            for (const t of targetsResult.results || []) {
                if (!targetsByPost[t.scheduled_post_id]) {
                    targetsByPost[t.scheduled_post_id] = [];
                }
                targetsByPost[t.scheduled_post_id].push({
                    id: t.id,
                    platform: t.platform,
                    account_id: t.account_id,
                    account_ref: t.account_ref,
                    status: t.status,
                    platform_options: JSON.parse(t.platform_options || "{}"),
                    attempt_count: t.attempt_count,
                    max_attempts: t.max_attempts,
                    platform_post_id: t.platform_post_id || null,
                    published_at: t.published_at,
                    last_error: t.last_error,
                    error_category: t.error_category || null,
                    next_retry_at: t.next_retry_at || null,
                });
            }

            for (const post of posts) {
                post.targets = targetsByPost[post.id] || [];
            }
        }

        return jsonResponse(
            {
                success: true,
                data: posts,
                pagination: {
                    page,
                    limit,
                    total,
                    total_pages: Math.ceil(total / limit) || 1,
                },
            },
            200,
            request
        );
    } catch (err) {
        console.error("handleListSchedule error:", err);
        return jsonResponse({ success: false, error: err.message || "Failed to list scheduled posts." }, 500, request);
    }
}

/**
 * GET /api/schedule/:id
 * Retrieves a single scheduled post with its platform targets and audit logs.
 */
export async function handleGetSchedule(request, env) {
    const userId = await resolveAuthenticatedUserId(request, env);
    if (!userId) {
        return jsonResponse({ success: false, error: "Unauthorized." }, 401, request);
    }

    const postId = extractPostId(new URL(request.url).pathname);
    if (!postId) {
        return jsonResponse({ success: false, error: "Missing scheduled post ID." }, 400, request);
    }

    try {
        const post = await env.socialhub_db
            .prepare("SELECT * FROM scheduled_posts WHERE id = ? AND user_id = ?")
            .bind(postId, userId)
            .first();

        if (!post) {
            return jsonResponse({ success: false, error: "Scheduled post not found." }, 404, request);
        }

        const targetsResult = await env.socialhub_db
            .prepare("SELECT * FROM post_targets WHERE scheduled_post_id = ? ORDER BY created_at ASC")
            .bind(postId)
            .all();

        const targets = targetsResult.results || [];
        const targetIds = targets.map((t) => t.id);

        let logs = [];
        if (targetIds.length > 0) {
            const placeholders = targetIds.map(() => "?").join(",");
            const logsResult = await env.socialhub_db
                .prepare(`
                    SELECT id, post_target_id, attempt_number, event_type, success,
                           error_code, error_message, platform_response_summary, created_at
                    FROM publish_logs
                    WHERE post_target_id IN (${placeholders})
                    ORDER BY created_at DESC
                    LIMIT 50
                `)
                .bind(...targetIds)
                .all();

            logs = logsResult.results || [];
        }

        const hydratedTargets = targets.map((t) => ({
            ...t,
            platform_options: JSON.parse(t.platform_options || "{}"),
            logs: logs
                .filter((l) => l.post_target_id === t.id)
                .map((l) => ({
                    ...l,
                    platform_response_summary: JSON.parse(l.platform_response_summary || "{}"),
                })),
        }));

        return jsonResponse(
            {
                success: true,
                post: {
                    ...post,
                    targets: hydratedTargets,
                },
            },
            200,
            request
        );
    } catch (err) {
        console.error("handleGetSchedule error:", err);
        return jsonResponse({ success: false, error: err.message || "Failed to retrieve scheduled post." }, 500, request);
    }
}

/**
 * PUT /api/schedule/:id
 * Edits an eligible scheduled post or partially published post.
 */
export async function handleUpdateSchedule(request, env) {
    const userId = await resolveAuthenticatedUserId(request, env);
    if (!userId) {
        return jsonResponse({ success: false, error: "Unauthorized." }, 401, request);
    }

    const postId = extractPostId(new URL(request.url).pathname);
    if (!postId) {
        return jsonResponse({ success: false, error: "Missing scheduled post ID." }, 400, request);
    }

    try {
        const post = await env.socialhub_db
            .prepare("SELECT * FROM scheduled_posts WHERE id = ? AND user_id = ?")
            .bind(postId, userId)
            .first();

        if (!post) {
            return jsonResponse({ success: false, error: "Scheduled post not found." }, 404, request);
        }

        const targetsResult = await env.socialhub_db
            .prepare("SELECT * FROM post_targets WHERE scheduled_post_id = ?")
            .bind(postId)
            .all();

        const existingTargets = targetsResult.results || [];
        const editGuard = canEditPost(post.status, existingTargets);

        if (!editGuard.allowed) {
            const hasActiveLease = existingTargets.some(
                (t) => t.status === "processing" && isProcessingLeaseActive(t.processing_locked_until)
            );
            const status = post.status === "processing" || hasActiveLease ? 409 : 400;
            return jsonResponse({ success: false, error: editGuard.reason }, status, request);
        }

        const body = await request.json().catch(() => ({}));

        // Content lock rule: if any target has already published, caption & media cannot be modified
        if (editGuard.hasPublishedTargets) {
            if (
                (body.caption !== undefined && body.caption !== post.caption) ||
                (body.media_key !== undefined && body.media_key !== post.media_key) ||
                (body.media_type !== undefined && body.media_type !== post.media_type)
            ) {
                return jsonResponse(
                    {
                        success: false,
                        error: "Content lock: Caption and media cannot be modified because one or more platforms have already published this post.",
                    },
                    400,
                    request
                );
            }
        }

        let newCaption = body.caption !== undefined ? body.caption : post.caption;
        let newMediaKey = body.media_key !== undefined ? body.media_key : post.media_key;
        let newMediaType = body.media_type !== undefined ? body.media_type : post.media_type;
        let newScheduledAt = body.scheduled_at !== undefined ? body.scheduled_at : post.scheduled_at;
        let newTimezone = body.timezone !== undefined ? body.timezone : post.timezone;
        const markAsScheduled = (body.is_draft === false || body.status === "scheduled") && post.status === "draft";

        // Validate scheduled_at if updated or if transitioning draft -> scheduled
        if (body.scheduled_at !== undefined || markAsScheduled) {
            if (!markAsScheduled && post.status === "draft" && !body.scheduled_at) {
                newScheduledAt = post.scheduled_at;
            } else {
                const schedDate = new Date(newScheduledAt);
                if (isNaN(schedDate.getTime())) {
                    return jsonResponse({ success: false, error: "Invalid 'scheduled_at' timestamp format." }, 400, request);
                }
                if (schedDate.getTime() <= Date.now() + 60 * 1000) {
                    return jsonResponse({ success: false, error: "'scheduled_at' must be at least 1 minute in the future." }, 400, request);
                }
                newScheduledAt = toUtcIsoSeconds(schedDate);
            }
        }

        const nowIso = toUtcIsoSeconds();
        const batchStatements = [];
        let hasNewTargets = false;

        // Validate duplicate targets in request and handle target modifications if provided
        if (Array.isArray(body.targets)) {
            const seenTargetKeys = new Set();
            for (const newT of body.targets) {
                if (!newT.platform || !newT.account_id) {
                    return jsonResponse(
                        { success: false, error: "Each target must include 'platform' and 'account_id'." },
                        400,
                        request
                    );
                }
                const targetKey = `${newT.platform}:${newT.account_id}`;
                if (seenTargetKeys.has(targetKey)) {
                    return jsonResponse(
                        {
                            success: false,
                            error: `Duplicate target for ${newT.platform} account '${newT.account_id}' in the same request.`,
                        },
                        400,
                        request
                    );
                }
                seenTargetKeys.add(targetKey);

                if (newT.status !== undefined && newT.status !== "scheduled") {
                    return jsonResponse(
                        { success: false, error: `Invalid target status '${newT.status}'. Only 'scheduled' is permitted.` },
                        400,
                        request
                    );
                }

                const existing = existingTargets.find(
                    (et) => et.platform === newT.platform && et.account_id === newT.account_id
                );

                if (existing) {
                    // Target exists. If published or locked processing, reject modification
                    if (!isTargetEditable(existing)) {
                        return jsonResponse(
                            {
                                success: false,
                                error: `Target for ${existing.platform} (${existing.account_ref}) cannot be modified because its current status is '${existing.status}'.`,
                            },
                            400,
                            request
                        );
                    }

                    const wantsManualRetry = Boolean(newT.reschedule || newT.status === "scheduled");
                    const isRetryingTarget = wantsManualRetry && existing.status !== "scheduled";

                    let targetStatus = existing.status;
                    const targetAttempts = existing.attempt_count || 0;
                    const targetMaxAttempts = existing.max_attempts || 3;

                    if (isRetryingTarget) {
                        // Enforce max_attempts and never reset attempt_count to 0
                        if (targetAttempts >= targetMaxAttempts) {
                            return jsonResponse(
                                {
                                    success: false,
                                    error: `Target for ${existing.platform} (${existing.account_ref || existing.account_id}) has reached max_attempts (${targetAttempts}/${targetMaxAttempts}) and cannot be retried.`,
                                },
                                400,
                                request
                            );
                        }
                        // Verify the account still exists and its OAuth token is valid before re-queuing
                        let existingOptions = {};
                        try {
                            existingOptions = existing.platform_options ? JSON.parse(existing.platform_options) : {};
                        } catch {
                            existingOptions = {};
                        }
                        await validatePlatformTarget(
                            env.socialhub_db,
                            userId,
                            newT.platform,
                            existing.account_id,
                            newT.platform_options || existingOptions
                        );
                        targetStatus = "scheduled";
                    }

                    const mergedOptions = newT.platform_options ? JSON.stringify(newT.platform_options) : existing.platform_options;

                    if (isRetryingTarget) {
                        batchStatements.push(
                            env.socialhub_db
                                .prepare(`
                                    UPDATE post_targets
                                    SET platform_options = ?, status = 'scheduled',
                                        next_retry_at = NULL, last_error = NULL, error_category = NULL,
                                        processing_locked_until = NULL, updated_at = ?
                                    WHERE id = ?
                                      AND status != 'published'
                                      AND (status != 'processing' OR processing_locked_until IS NULL OR processing_locked_until <= ?)
                                `)
                                .bind(mergedOptions, nowIso, existing.id, nowIso)
                        );

                        // Preserve audit trail by recording retry_scheduled event
                        batchStatements.push(
                            env.socialhub_db
                                .prepare(`
                                    INSERT INTO publish_logs (
                                        id, post_target_id, attempt_number, event_type, success,
                                        platform_response_summary, created_at
                                    ) VALUES (?, ?, ?, 'retry_scheduled', 1, ?, ?)
                                `)
                                .bind(
                                    crypto.randomUUID(),
                                    existing.id,
                                    Math.max(1, targetAttempts),
                                    JSON.stringify({ trigger: "manual_retry", previous_status: existing.status }),
                                    nowIso
                                )
                        );
                    } else {
                        batchStatements.push(
                            env.socialhub_db
                                .prepare(`
                                    UPDATE post_targets
                                    SET platform_options = ?, updated_at = ?
                                    WHERE id = ?
                                      AND status != 'published'
                                      AND (status != 'processing' OR processing_locked_until IS NULL OR processing_locked_until <= ?)
                                `)
                                .bind(mergedOptions, nowIso, existing.id, nowIso)
                        );
                    }

                    existing.status = targetStatus;
                    existing.attempt_count = targetAttempts;
                } else {
                    hasNewTargets = true;
                    // New target added
                    const validated = await validatePlatformTarget(
                        env.socialhub_db,
                        userId,
                        newT.platform,
                        newT.account_id,
                        newT.platform_options || {}
                    );

                    const canonicalExisting = existingTargets.find(
                        (et) => et.platform === newT.platform && et.account_id === validated.accountId
                    );
                    if (canonicalExisting) {
                        return jsonResponse(
                            {
                                success: false,
                                error: `Duplicate target for ${newT.platform} account '${validated.accountId}' in the same post.`,
                            },
                            400,
                            request
                        );
                    }

                    const newTargetId = crypto.randomUUID();
                    batchStatements.push(
                        env.socialhub_db
                            .prepare(`
                                INSERT INTO post_targets (
                                    id, scheduled_post_id, platform, account_id, account_ref,
                                    platform_options, status, attempt_count, max_attempts,
                                    created_at, updated_at
                                ) VALUES (?, ?, ?, ?, ?, ?, 'scheduled', 0, 3, ?, ?)
                            `)
                            .bind(
                                newTargetId,
                                postId,
                                newT.platform,
                                validated.accountId,
                                validated.accountRef,
                                JSON.stringify(validated.platformOptions),
                                nowIso,
                                nowIso
                            )
                    );
                    existingTargets.push({
                        id: newTargetId,
                        platform: newT.platform,
                        account_id: validated.accountId,
                        account_ref: validated.accountRef,
                        status: "scheduled",
                        attempt_count: 0,
                        max_attempts: 3,
                    });
                }
            }
        }

        // Prevent scheduling a draft without at least one valid target
        if (markAsScheduled && existingTargets.length === 0) {
            return jsonResponse(
                { success: false, error: "At least one platform target is required to schedule a draft post." },
                400,
                request
            );
        }

        // Validate media if updated, new targets added, or promoting draft -> scheduled
        const reqUrl = new URL(request.url);
        let validatedMedia = {
            mediaKey: newMediaKey,
            mediaUrl: post.media_url,
            mediaType: newMediaType,
        };

        if (body.media_key !== undefined || body.media_type !== undefined || hasNewTargets || markAsScheduled) {
            const allPlatforms = existingTargets.map((t) => t.platform);
            validatedMedia = await validateMedia(env?.socialhub_media, userId, {
                mediaKey: newMediaKey,
                mediaType: newMediaType,
                platforms: allPlatforms,
                reqUrl,
            });
        }

        if ((markAsScheduled || !post.status || post.status !== "draft") && !String(newCaption || "").trim() && !validatedMedia.mediaKey) {
            return jsonResponse(
                { success: false, error: "Please provide either post text/caption or a media attachment." },
                400,
                request
            );
        }

        // Re-derive parent status accurately (passing correct parent status context)
        const targetDerivationParentContext = markAsScheduled ? "scheduled" : post.status;
        let updatedParentStatus = deriveParentPostStatus(existingTargets, targetDerivationParentContext);

        // Atomic parent update deriving status from live post_targets rows to prevent stale overwrites
        const deriveSqlCase = buildDeriveParentStatusSqlCase(markAsScheduled);
        batchStatements.push(
            env.socialhub_db
                .prepare(`
                    UPDATE scheduled_posts
                    SET caption = ?, media_key = ?, media_url = ?, media_type = ?,
                        scheduled_at = ?, timezone = ?,
                        status = (${deriveSqlCase}),
                        cancelled_at = CASE WHEN status = 'cancelled' THEN NULL ELSE cancelled_at END,
                        updated_at = ?
                    WHERE id = ? AND user_id = ? AND status != 'published'
                      AND NOT EXISTS (
                          SELECT 1 FROM post_targets
                          WHERE scheduled_post_id = scheduled_posts.id
                            AND status = 'processing'
                            AND processing_locked_until > ?
                      )
                `)
                .bind(
                    newCaption,
                    validatedMedia.mediaKey,
                    validatedMedia.mediaUrl,
                    validatedMedia.mediaType,
                    newScheduledAt,
                    newTimezone,
                    nowIso,
                    postId,
                    userId,
                    nowIso
                )
        );

        const batchResults = await env.socialhub_db.batch(batchStatements);
        const parentBatchResult = batchResults?.[batchResults.length - 1];
        if (parentBatchResult?.meta && parentBatchResult.meta.changes === 0) {
            return jsonResponse(
                { success: false, error: "Post state changed concurrently and could not be updated." },
                409,
                request
            );
        }

        // Read authoritative parent status if DB supports live SQL derivation
        const refreshedPost = await env.socialhub_db
            .prepare("SELECT status, updated_at FROM scheduled_posts WHERE id = ? AND user_id = ?")
            .bind(postId, userId)
            .first()
            .catch(() => null);

        if (refreshedPost?.status) {
            updatedParentStatus = refreshedPost.status;
        }

        return jsonResponse(
            {
                success: true,
                message: "Scheduled post updated successfully.",
                post: {
                    id: postId,
                    caption: newCaption,
                    media_key: validatedMedia.mediaKey,
                    media_url: validatedMedia.mediaUrl,
                    media_type: validatedMedia.mediaType,
                    scheduled_at: newScheduledAt,
                    timezone: newTimezone,
                    status: updatedParentStatus,
                    updated_at: refreshedPost?.updated_at || nowIso,
                },
            },
            200,
            request
        );
    } catch (err) {
        console.error("handleUpdateSchedule error:", err);
        return jsonResponse({ success: false, error: err.message || "Failed to update scheduled post." }, err.status || 400, request);
    }
}

/**
 * POST /api/schedule/:id/cancel
 * Cancels eligible scheduled/retryable targets without touching published targets or active processing leases.
 */
export async function handleCancelSchedule(request, env) {
    const userId = await resolveAuthenticatedUserId(request, env);
    if (!userId) {
        return jsonResponse({ success: false, error: "Unauthorized." }, 401, request);
    }

    const postId = extractPostId(new URL(request.url).pathname);
    if (!postId) {
        return jsonResponse({ success: false, error: "Missing scheduled post ID." }, 400, request);
    }

    try {
        const post = await env.socialhub_db
            .prepare("SELECT * FROM scheduled_posts WHERE id = ? AND user_id = ?")
            .bind(postId, userId)
            .first();

        if (!post) {
            return jsonResponse({ success: false, error: "Scheduled post not found." }, 404, request);
        }

        if (post.status === "draft") {
            return jsonResponse({ success: false, error: "Draft posts have not been scheduled. Delete the draft instead." }, 400, request);
        }
        if (post.status === "cancelled") {
            return jsonResponse({ success: false, error: "Post is already cancelled." }, 400, request);
        }
        if (post.status === "published") {
            return jsonResponse({ success: false, error: "Cannot cancel a post that has already published completely." }, 400, request);
        }

        const nowIso = toUtcIsoSeconds();
        const nowMs = Date.now();

        // 1. Conditional atomic update on eligible targets:
        // - Never matches 'published' or already-'cancelled'
        // - Never matches active 'processing' leases (processing_locked_until > nowIso)
        // - Safely cancels expired-lease 'processing' targets and clears stale lock
        // - Uses RETURNING to identify exact rows transitioned by THIS call
        const cancelResult = await env.socialhub_db
            .prepare(`
                UPDATE post_targets
                SET status = 'cancelled',
                    processing_locked_until = NULL,
                    updated_at = ?
                WHERE scheduled_post_id = ?
                  AND status IN ('scheduled', 'retry_pending', 'needs_reauth', 'failed', 'missed', 'processing')
                  AND (processing_locked_until IS NULL OR processing_locked_until <= ?)
                RETURNING id, attempt_count
            `)
            .bind(nowIso, postId, nowIso)
            .all();

        const newlyCancelledTargets = cancelResult?.results || [];
        const affectedRows = cancelResult?.meta?.changes ?? newlyCancelledTargets.length;

        // 2. Record cancellation audit logs ONLY for targets transitioned in this call
        if (newlyCancelledTargets.length > 0) {
            const logBatch = newlyCancelledTargets.map((t) =>
                env.socialhub_db
                    .prepare(`
                        INSERT INTO publish_logs (
                            id, post_target_id, attempt_number, event_type, success,
                            platform_response_summary, created_at
                        ) VALUES (?, ?, ?, 'cancelled', 0, ?, ?)
                    `)
                    .bind(
                        crypto.randomUUID(),
                        t.id,
                        Math.max(1, t.attempt_count || 0),
                        JSON.stringify({ trigger: "user_cancel" }),
                        nowIso
                    )
            );
            await env.socialhub_db.batch(logBatch).catch((logErr) => {
                console.warn("Could not insert cancellation publish_logs:", logErr.message);
            });
        }

        // 3. Atomically derive & update parent post status from live post_targets rows
        //    Only stamp cancelled_at if at least one target was actually cancelled.
        const deriveSqlCase = buildDeriveParentStatusSqlCase(false);
        const parentUpdateResult = await env.socialhub_db
            .prepare(`
                UPDATE scheduled_posts
                SET status = (${deriveSqlCase}),
                    cancelled_at = CASE
                        WHEN ? > 0 THEN COALESCE(cancelled_at, ?)
                        ELSE cancelled_at
                    END,
                    updated_at = ?
                WHERE id = ? AND user_id = ? AND status != 'published'
                RETURNING status, cancelled_at
            `)
            .bind(affectedRows, nowIso, nowIso, postId, userId)
            .first()
            .catch(() => null);

        // 4. Fetch authoritative post-cancellation status of all targets
        const targetsResult = await env.socialhub_db
            .prepare("SELECT id, platform, account_ref, status, processing_locked_until FROM post_targets WHERE scheduled_post_id = ?")
            .bind(postId)
            .all();

        const targets = targetsResult.results || [];

        let cancelledCount = 0;
        let publishedCount = 0;
        let stillProcessingCount = 0;

        for (const t of targets) {
            if (t.status === "cancelled") {
                cancelledCount++;
            } else if (t.status === "published") {
                publishedCount++;
            } else if (t.status === "processing" && isProcessingLeaseActive(t.processing_locked_until, nowMs)) {
                stillProcessingCount++;
            }
        }

        const derivedParentStatus =
            parentUpdateResult?.status || deriveParentPostStatus(targets, post.status);

        return jsonResponse(
            {
                success: true,
                message: affectedRows > 0
                    ? "Scheduled post cancellation processed."
                    : "No eligible targets could be cancelled (targets may be actively processing or already settled).",
                post_status: derivedParentStatus,
                summary: {
                    total_targets: targets.length,
                    cancelled: cancelledCount,
                    newly_cancelled: affectedRows,
                    published: publishedCount,
                    still_processing: stillProcessingCount,
                },
                targets: targets.map((t) => ({
                    id: t.id,
                    platform: t.platform,
                    account_ref: t.account_ref,
                    status: t.status,
                })),
            },
            200,
            request
        );
    } catch (err) {
        console.error("handleCancelSchedule error:", err);
        return jsonResponse({ success: false, error: err.message || "Failed to cancel scheduled post." }, 500, request);
    }
}

/**
 * DELETE /api/schedule/:id
 * Permanently deletes a post ONLY if it is a draft with zero publishing history.
 */
export async function handleDeleteSchedule(request, env) {
    const userId = await resolveAuthenticatedUserId(request, env);
    if (!userId) {
        return jsonResponse({ success: false, error: "Unauthorized." }, 401, request);
    }

    const postId = extractPostId(new URL(request.url).pathname);
    if (!postId) {
        return jsonResponse({ success: false, error: "Missing scheduled post ID." }, 400, request);
    }

    try {
        const post = await env.socialhub_db
            .prepare("SELECT id, status FROM scheduled_posts WHERE id = ? AND user_id = ?")
            .bind(postId, userId)
            .first();

        if (!post) {
            return jsonResponse({ success: false, error: "Scheduled post not found." }, 404, request);
        }

        // Check if any publish logs exist for this post's targets
        const logsCountResult = await env.socialhub_db
            .prepare(`
                SELECT COUNT(pl.id) AS log_count
                FROM publish_logs pl
                JOIN post_targets pt ON pt.id = pl.post_target_id
                WHERE pt.scheduled_post_id = ?
            `)
            .bind(postId)
            .first();

        const logCount = logsCountResult?.log_count || 0;
        const deleteCheck = canDeletePost(post.status, logCount);

        if (!deleteCheck.allowed) {
            return jsonResponse({ success: false, error: deleteCheck.reason }, 400, request);
        }

        // Allowed: Delete draft post (cascades targets cleanly)
        await env.socialhub_db
            .prepare("DELETE FROM scheduled_posts WHERE id = ? AND user_id = ?")
            .bind(postId, userId)
            .run();

        return jsonResponse({ success: true, message: "Draft post deleted successfully." }, 200, request);
    } catch (err) {
        console.error("handleDeleteSchedule error:", err);
        return jsonResponse({ success: false, error: err.message || "Failed to delete scheduled post." }, 500, request);
    }
}
