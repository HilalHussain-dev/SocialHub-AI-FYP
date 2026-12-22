/**
 * SocialHub AI — Scheduler Engine Input, Account, and Media Validation Service
 *
 * Implements strict ownership and readiness validation against the actual schemas
 * of all six supported platform account tables, R2 media ownership verification,
 * and platform media compatibility.
 */

import {
    refreshPinterestTokenAndPersist,
} from './pinterest.js';

export const SUPPORTED_PLATFORMS = [
    'facebook',
    'instagram',
    'linkedin',
    'pinterest',
    'tiktok',
    'threads',
];

/**
 * Validates a single platform target against the user's connected account in D1.
 *
 * @param {object} db - D1 Database binding
 * @param {string} userId - Authenticated user ID
 * @param {string} platform - Platform key
 * @param {string} accountId - Submitted account ID
 * @param {object} [platformOptions={}] - Optional platform specific settings
 * @param {object} [env={}]           - Worker env (required for Pinterest token auto-refresh)
 * @returns {Promise<{ accountId: string, accountRef: string, platformOptions: object }>}
 */
export async function validatePlatformTarget(db, userId, platform, accountId, platformOptions = {}, env = {}) {
    if (!SUPPORTED_PLATFORMS.includes(platform)) {
        const error = new Error(`Platform '${platform}' is not supported. Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`);
        error.status = 400;
        throw error;
    }

    if (!accountId || typeof accountId !== 'string' || accountId.trim() === '') {
        const error = new Error(`Account ID is required for platform '${platform}'.`);
        error.status = 400;
        throw error;
    }

    const cleanAccountId = accountId.trim();
    let canonicalAccountId = cleanAccountId;
    let accountRecord = null;
    let accountRef = '';
    const now = new Date();

    switch (platform) {
        case 'facebook': {
            accountRecord = await db
                .prepare(`
                    SELECT page_id, page_name, page_access_token 
                    FROM facebook_pages 
                    WHERE user_id = ? AND (page_id = ? OR id = ?)
                    LIMIT 1
                `)
                .bind(userId, cleanAccountId, cleanAccountId)
                .first();

            if (!accountRecord) {
                const error = new Error(`Facebook Page '${cleanAccountId}' was not found or is not owned by your account.`);
                error.status = 403;
                throw error;
            }

            if (!accountRecord.page_access_token || accountRecord.page_access_token.trim() === '') {
                const error = new Error(`Facebook Page '${accountRecord.page_name || cleanAccountId}' does not have a valid access token. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            canonicalAccountId = accountRecord.page_id;
            accountRef = accountRecord.page_name || accountRecord.page_id;
            break;
        }

        case 'instagram': {
            accountRecord = await db
                .prepare(`
                    SELECT instagram_business_id, username, name, access_token 
                    FROM instagram_accounts 
                    WHERE user_id = ? AND (instagram_business_id = ? OR id = ?)
                    LIMIT 1
                `)
                .bind(userId, cleanAccountId, cleanAccountId)
                .first();

            if (!accountRecord) {
                const error = new Error(`Instagram account '${cleanAccountId}' was not found or is not owned by your account.`);
                error.status = 403;
                throw error;
            }

            if (!accountRecord.access_token || accountRecord.access_token.trim() === '') {
                const error = new Error(`Instagram account '${accountRecord.username || cleanAccountId}' is missing an access token. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            canonicalAccountId = accountRecord.instagram_business_id;
            accountRef = accountRecord.username ? `@${accountRecord.username}` : (accountRecord.name || accountRecord.instagram_business_id);
            break;
        }

        case 'linkedin': {
            accountRecord = await db
                .prepare(`
                    SELECT linkedin_id, linkedin_urn, name, access_token, token_expires_at 
                    FROM linkedin_accounts 
                    WHERE user_id = ? AND (linkedin_id = ? OR id = ?)
                    LIMIT 1
                `)
                .bind(userId, cleanAccountId, cleanAccountId)
                .first();

            if (!accountRecord) {
                const error = new Error(`LinkedIn account '${cleanAccountId}' was not found or is not owned by your account.`);
                error.status = 403;
                throw error;
            }

            if (!accountRecord.access_token || accountRecord.access_token.trim() === '') {
                const error = new Error(`LinkedIn account '${accountRecord.name || cleanAccountId}' is missing an access token. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            if (accountRecord.token_expires_at && new Date(accountRecord.token_expires_at) <= now) {
                const error = new Error(`LinkedIn token for '${accountRecord.name || cleanAccountId}' expired on ${accountRecord.token_expires_at}. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            canonicalAccountId = accountRecord.linkedin_id;
            accountRef = accountRecord.name || accountRecord.linkedin_id;
            break;
        }

        case 'pinterest': {
            accountRecord = await db
                .prepare(`
                    SELECT pinterest_user_id, username, business_name, access_token, refresh_token, token_expires_at, default_board_id 
                    FROM pinterest_accounts 
                    WHERE user_id = ? AND (pinterest_user_id = ? OR id = ?)
                    LIMIT 1
                `)
                .bind(userId, cleanAccountId, cleanAccountId)
                .first();

            if (!accountRecord) {
                const error = new Error(`Pinterest account '${cleanAccountId}' was not found or is not owned by your account.`);
                error.status = 403;
                throw error;
            }

            if (!accountRecord.access_token || accountRecord.access_token.trim() === '') {
                const error = new Error(`Pinterest account '${accountRecord.username || cleanAccountId}' is missing an access token. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            if (accountRecord.token_expires_at && new Date(accountRecord.token_expires_at) <= now) {
                if (!accountRecord.refresh_token) {
                    const error = new Error(`Pinterest token for '${accountRecord.username || cleanAccountId}' expired. Please reconnect.`);
                    error.status = 400;
                    throw error;
                }
                try {
                    const refreshed = await refreshPinterestTokenAndPersist(
                        db, userId, accountRecord.pinterest_user_id, accountRecord.refresh_token, env
                    );
                    accountRecord.access_token = refreshed.access_token;
                } catch (refreshErr) {
                    const error = new Error(
                        `Pinterest token for '${accountRecord.username || cleanAccountId}' expired and auto-refresh failed: ${refreshErr.message}`
                    );
                    error.status = 400;
                    throw error;
                }
            }

            // Pinterest requires a board_id
            const boardId = platformOptions?.board_id || accountRecord.default_board_id;
            if (!boardId || String(boardId).trim() === '') {
                const error = new Error(`Pinterest scheduling requires a 'board_id' in platform_options or a configured default board.`);
                error.status = 400;
                throw error;
            }

            canonicalAccountId = accountRecord.pinterest_user_id;
            platformOptions = { ...platformOptions, board_id: String(boardId).trim() };
            accountRef = accountRecord.business_name || (accountRecord.username ? `@${accountRecord.username}` : accountRecord.pinterest_user_id);
            break;
        }

        case 'tiktok': {
            accountRecord = await db
                .prepare(`
                    SELECT open_id, username, display_name, access_token, refresh_token, token_expires_at, refresh_token_expires_at 
                    FROM tiktok_accounts 
                    WHERE user_id = ? AND (open_id = ? OR id = ?)
                    LIMIT 1
                `)
                .bind(userId, cleanAccountId, cleanAccountId)
                .first();

            if (!accountRecord) {
                const error = new Error(`TikTok account '${cleanAccountId}' was not found or is not owned by your account.`);
                error.status = 403;
                throw error;
            }

            if (!accountRecord.access_token || accountRecord.access_token.trim() === '') {
                const error = new Error(`TikTok account '${accountRecord.display_name || cleanAccountId}' is missing an access token. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            const accessExpired = accountRecord.token_expires_at && new Date(accountRecord.token_expires_at) <= now;
            const hasValidRefresh = Boolean(accountRecord.refresh_token) &&
                (!accountRecord.refresh_token_expires_at || new Date(accountRecord.refresh_token_expires_at) > now);

            if (accessExpired && !hasValidRefresh) {
                const error = new Error(`TikTok token for '${accountRecord.display_name || cleanAccountId}' expired. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            canonicalAccountId = accountRecord.open_id;
            accountRef = accountRecord.display_name || (accountRecord.username ? `@${accountRecord.username}` : accountRecord.open_id);
            break;
        }

        case 'threads': {
            accountRecord = await db
                .prepare(`
                    SELECT threads_user_id, username, name, access_token, token_expires_at 
                    FROM threads_accounts 
                    WHERE user_id = ? AND (threads_user_id = ? OR id = ?)
                    LIMIT 1
                `)
                .bind(userId, cleanAccountId, cleanAccountId)
                .first();

            if (!accountRecord) {
                const error = new Error(`Threads account '${cleanAccountId}' was not found or is not owned by your account.`);
                error.status = 403;
                throw error;
            }

            if (!accountRecord.access_token || accountRecord.access_token.trim() === '') {
                const error = new Error(`Threads account '${accountRecord.username || cleanAccountId}' is missing an access token. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            if (accountRecord.token_expires_at && new Date(accountRecord.token_expires_at) <= now) {
                const error = new Error(`Threads token for '${accountRecord.username || cleanAccountId}' expired. Please reconnect.`);
                error.status = 400;
                throw error;
            }

            canonicalAccountId = accountRecord.threads_user_id;
            accountRef = accountRecord.username ? `@${accountRecord.username}` : (accountRecord.name || accountRecord.threads_user_id);
            break;
        }

        default: {
            const error = new Error(`Unsupported platform '${platform}'.`);
            error.status = 400;
            throw error;
        }
    }

    return {
        accountId: canonicalAccountId,
        accountRef,
        platformOptions: platformOptions || {},
    };
}

/**
 * Validates media key ownership and checks existence in R2 storage.
 * Enforces platform-specific media compatibility rules.
 *
 * @param {object} mediaStorage - Cloudflare R2 bucket binding (socialhub_media)
 * @param {string} userId - Authenticated user ID
 * @param {object} params
 * @param {string} [params.mediaKey] - R2 object key
 * @param {string} [params.mediaType='text'] - 'text' | 'image' | 'video'
 * @param {Array<string>} [params.platforms=[]] - Target platforms
 * @param {URL} params.reqUrl - Incoming request URL for deriving canonical media_url
 * @returns {Promise<{ mediaKey: string|null, mediaUrl: string|null, mediaType: string }>}
 */
export async function validateMedia(mediaStorage, userId, { mediaKey, mediaType = 'text', platforms = [], reqUrl }) {
    let cleanKey = mediaKey ? String(mediaKey).trim() : null;
    let cleanType = mediaType ? String(mediaType).toLowerCase().trim() : 'text';

    if (!['text', 'image', 'video'].includes(cleanType)) {
        const error = new Error(`Invalid media_type '${cleanType}'. Allowed values: text, image, video.`);
        error.status = 400;
        throw error;
    }

    // Media ownership & R2 check
    if (cleanKey) {
        // Enforce user ownership prefix: posts/{userId}/...
        const expectedPrefix = `posts/${userId}/`;
        if (!cleanKey.startsWith(expectedPrefix)) {
            const error = new Error(`Access denied: Media key does not belong to the authenticated user.`);
            error.status = 403;
            throw error;
        }

        // Verify existence in R2 if bucket is configured
        if (mediaStorage) {
            try {
                const head = await mediaStorage.head(cleanKey);
                if (!head) {
                    const error = new Error(`Media file '${cleanKey}' was not found in storage.`);
                    error.status = 404;
                    throw error;
                }
            } catch (r2Err) {
                if (r2Err.status === 404 || r2Err.message?.includes('not found')) {
                    throw r2Err;
                }
                console.warn('R2 head check note:', r2Err.message);
            }
        }
    } else if (cleanType !== 'text') {
        cleanType = 'text'; // Reset to text if no media file was supplied
    }

    // Platform-specific media compatibility validation
    if (platforms.includes('tiktok')) {
        if (!cleanKey || cleanType !== 'video') {
            const error = new Error(`TikTok posts require a video attachment (media_type must be 'video').`);
            error.status = 400;
            throw error;
        }
    }

    if (platforms.includes('instagram')) {
        if (!cleanKey || cleanType === 'text') {
            const error = new Error(`Instagram posts require an image or video attachment.`);
            error.status = 400;
            throw error;
        }
    }

    if (platforms.includes('pinterest')) {
        if (!cleanKey || cleanType === 'text') {
            const error = new Error(`Pinterest posts require an image or video attachment.`);
            error.status = 400;
            throw error;
        }
    }

    const mediaUrl = cleanKey && reqUrl
        ? `${reqUrl.protocol}//${reqUrl.host}/api/media/${encodeURIComponent(cleanKey)}`
        : null;

    return {
        mediaKey: cleanKey,
        mediaUrl,
        mediaType: cleanType,
    };
}

/**
 * Safely cleans up a newly staged file from R2 if database writes fail.
 *
 * @param {object} mediaStorage
 * @param {string} mediaKey
 */
export async function cleanupStagedMedia(mediaStorage, mediaKey) {
    if (!mediaStorage || !mediaKey) return;
    try {
        await mediaStorage.delete(mediaKey);
    } catch (err) {
        console.warn(`Could not delete staged media '${mediaKey}':`, err.message);
    }
}
