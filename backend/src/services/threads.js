/**
 * Official Threads API Service Layer for SocialHub AI
 * Implements OAuth 2.0, Long-Lived Token Exchange/Refresh, User Profile, and Two-Step Container Publishing
 * Docs: https://developers.facebook.com/docs/threads
 */

export const THREADS_OAUTH_BASE = "https://threads.net/oauth/authorize";
export const THREADS_GRAPH_BASE = "https://graph.threads.net";
export const THREADS_GRAPH_VERSION = "v1.0";
export const THREADS_MAX_TEXT_LENGTH = 500;

export const THREADS_SCOPES = [
    "threads_basic",
    "threads_content_publish",
];

/**
 * URL-safe Base64 encoding for OAuth state payloads
 */
export function base64UrlEncode(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * URL-safe Base64 decoding
 */
export function base64UrlDecode(str) {
    let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4) {
        base64 += "=";
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/**
 * Resolve configured Threads scopes
 */
export function getThreadsScopes(env = {}) {
    if (env?.THREADS_SCOPES) {
        const parsed = env.THREADS_SCOPES.split(",").map((s) => s.trim()).filter(Boolean);
        if (parsed.length > 0) return parsed;
    }
    return [...THREADS_SCOPES];
}

/**
 * Parse error message safely from Threads API JSON response
 */
export function extractThreadsErrorMessage(data, fallback = "Threads API request failed.") {
    if (!data || typeof data !== "object") return fallback;
    if (data.error_message) return data.error_message;
    if (data.error?.error_user_msg) return data.error.error_user_msg;
    if (data.error?.message) return data.error.message;
    if (data.error_description) return data.error_description;
    if (typeof data.error === "string") return data.error;
    return fallback;
}

/**
 * Build the official Threads OAuth 2.0 authorization URL
 */
export function buildThreadsAuthUrl({
    appId,
    redirectUri,
    state,
    scopes = THREADS_SCOPES,
}) {
    if (!appId) {
        throw new Error("THREADS_APP_ID is required to build Threads authorization URL.");
    }

    const url = new URL(THREADS_OAUTH_BASE);
    url.searchParams.set("client_id", String(appId));
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", scopes.join(","));
    url.searchParams.set("response_type", "code");
    if (state) {
        url.searchParams.set("state", state);
    }

    return url.toString();
}

/**
 * Step 2 of OAuth: Exchange authorization code for a short-lived user access token (valid 1 hour)
 * POST https://graph.threads.net/oauth/access_token
 */
export async function exchangeThreadsCodeForShortLivedToken(code, redirectUri, env) {
    const appId = env?.THREADS_APP_ID;
    const appSecret = env?.THREADS_APP_SECRET;

    if (!appId || !appSecret) {
        throw new Error("THREADS_APP_ID and THREADS_APP_SECRET must be configured in backend environment secrets.");
    }

    const params = new URLSearchParams();
    params.set("client_id", String(appId));
    params.set("client_secret", String(appSecret));
    params.set("grant_type", "authorization_code");
    params.set("redirect_uri", redirectUri);
    params.set("code", code);

    const response = await fetch(`${THREADS_GRAPH_BASE}/oauth/access_token`, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: params.toString(),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error || !data.access_token) {
        const msg = extractThreadsErrorMessage(data, `Failed to exchange authorization code for Threads access token (HTTP ${response.status}).`);
        console.error(`Threads short-lived token exchange failed (HTTP ${response.status}):`, msg);
        throw new Error(msg);
    }

    return data; // { access_token, user_id }
}

/**
 * Step 3 of OAuth: Exchange short-lived token for a long-lived access token (valid 60 days)
 * GET https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret=...&access_token=...
 */
export async function exchangeForLongLivedThreadsToken(shortLivedToken, env) {
    const appSecret = env?.THREADS_APP_SECRET;

    if (!appSecret) {
        throw new Error("THREADS_APP_SECRET must be configured in backend environment secrets.");
    }
    if (!shortLivedToken) {
        throw new Error("Short-lived access token is required for long-lived token exchange.");
    }

    const url = new URL(`${THREADS_GRAPH_BASE}/access_token`);
    url.searchParams.set("grant_type", "th_exchange_token");
    url.searchParams.set("client_secret", String(appSecret));
    url.searchParams.set("access_token", shortLivedToken);

    const response = await fetch(url.toString(), {
        method: "GET",
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error || !data.access_token) {
        const msg = extractThreadsErrorMessage(data, `Failed to upgrade to long-lived Threads access token (HTTP ${response.status}).`);
        console.error(`Threads long-lived token exchange failed (HTTP ${response.status}):`, msg);
        throw new Error(msg);
    }

    return data; // { access_token, token_type, expires_in }
}

/**
 * Refresh a valid long-lived Threads access token (must be >= 24h old and not yet expired)
 * GET https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=...
 */
export async function refreshLongLivedThreadsToken(longLivedToken) {
    if (!longLivedToken) {
        throw new Error("Long-lived access token is required for refresh.");
    }

    const url = new URL(`${THREADS_GRAPH_BASE}/refresh_access_token`);
    url.searchParams.set("grant_type", "th_refresh_token");
    url.searchParams.set("access_token", longLivedToken);

    const response = await fetch(url.toString(), {
        method: "GET",
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error || !data.access_token) {
        const msg = extractThreadsErrorMessage(data, `Failed to refresh Threads access token (HTTP ${response.status}).`);
        console.error(`Threads token refresh failed (HTTP ${response.status}):`, msg);
        throw new Error(msg);
    }

    return data; // { access_token, token_type, expires_in }
}

/**
 * Fetch the authenticated user's Threads profile (requires threads_basic)
 * GET https://graph.threads.net/v1.0/me?fields=id,username,name,threads_profile_picture_url,threads_biography
 */
export async function getThreadsUserProfile(accessToken) {
    if (!accessToken) {
        throw new Error("Access token is required to fetch Threads profile.");
    }

    const url = new URL(`${THREADS_GRAPH_BASE}/${THREADS_GRAPH_VERSION}/me`);
    url.searchParams.set("fields", "id,username,name,threads_profile_picture_url,threads_biography");
    url.searchParams.set("access_token", accessToken);

    const response = await fetch(url.toString(), {
        method: "GET",
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error || !data.id) {
        const msg = extractThreadsErrorMessage(data, `Failed to retrieve Threads user profile (HTTP ${response.status}).`);
        console.error(`Threads profile fetch failed (HTTP ${response.status}):`, msg);
        throw new Error(msg);
    }

    return {
        id: String(data.id),
        username: data.username || `threads_user_${data.id}`,
        name: data.name || data.username || "Threads User",
        profile_picture_url: data.threads_profile_picture_url || null,
        biography: data.threads_biography || null,
    };
}

/**
 * Publishing Step 1: Create a Threads media container
 * POST https://graph.threads.net/v1.0/{threads-user-id}/threads
 */
export async function createThreadsMediaContainer({
    threadsUserId,
    accessToken,
    mediaType = "TEXT",
    text = "",
    imageUrl = null,
    videoUrl = null,
}) {
    if (!threadsUserId || !accessToken) {
        const err = new Error("Threads user ID and access token are required.");
        err.status = 401;
        err.confirmedNotPublished = true;
        throw err;
    }

    const normalizedType = mediaType.toUpperCase();
    const cleanText = text ? String(text).trim() : "";

    if (cleanText.length > THREADS_MAX_TEXT_LENGTH) {
        const err = new Error(`Threads post text cannot exceed ${THREADS_MAX_TEXT_LENGTH} characters (currently ${cleanText.length}).`);
        err.status = 400;
        err.confirmedNotPublished = true;
        throw err;
    }

    if (normalizedType === "TEXT" && !cleanText) {
        const err = new Error("Post text is required for a text Threads post.");
        err.status = 400;
        err.confirmedNotPublished = true;
        throw err;
    }
    if (normalizedType === "IMAGE" && !imageUrl) {
        const err = new Error("A publicly accessible image URL is required for a Threads image post.");
        err.status = 400;
        err.confirmedNotPublished = true;
        throw err;
    }
    if (normalizedType === "VIDEO" && !videoUrl) {
        const err = new Error("A publicly accessible video URL is required for a Threads video post.");
        err.status = 400;
        err.confirmedNotPublished = true;
        throw err;
    }

    const params = new URLSearchParams();
    params.set("media_type", normalizedType);
    if (cleanText) {
        params.set("text", cleanText);
    }
    if (normalizedType === "IMAGE" && imageUrl) {
        params.set("image_url", imageUrl);
    }
    if (normalizedType === "VIDEO" && videoUrl) {
        params.set("video_url", videoUrl);
    }
    params.set("access_token", accessToken);

    const response = await fetch(`${THREADS_GRAPH_BASE}/${THREADS_GRAPH_VERSION}/${encodeURIComponent(threadsUserId)}/threads`, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: params.toString(),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error || !data.id) {
        const msg = extractThreadsErrorMessage(data, `Failed to create Threads media container (HTTP ${response.status}).`);
        console.error(`Threads container creation failed (HTTP ${response.status}):`, msg);
        const err = new Error(msg);
        err.status = response.status;
        err.platformCode = data.error?.code;
        err.errorType = data.error?.type;
        err.confirmedNotPublished = true;
        throw err;
    }

    return { id: String(data.id) };
}

/**
 * Query Threads media container processing status
 * GET https://graph.threads.net/v1.0/{container-id}?fields=status,error_message
 */
export async function getThreadsContainerStatus(containerId, accessToken) {
    if (!containerId || !accessToken) {
        throw new Error("Container ID and access token are required.");
    }

    const url = new URL(`${THREADS_GRAPH_BASE}/${THREADS_GRAPH_VERSION}/${encodeURIComponent(containerId)}`);
    url.searchParams.set("fields", "status,error_message");
    url.searchParams.set("access_token", accessToken);

    const response = await fetch(url.toString(), {
        method: "GET",
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error) {
        const msg = extractThreadsErrorMessage(data, `Failed to check Threads container status (HTTP ${response.status}).`);
        const err = new Error(msg);
        err.status = response.status;
        err.platformCode = data.error?.code;
        err.errorType = data.error?.type;
        err.confirmedNotPublished = true;
        throw err;
    }

    return data; // { id, status: "IN_PROGRESS" | "FINISHED" | "ERROR" | "EXPIRED" | "PUBLISHED", error_message? }
}

/**
 * Publishing Step 2: Publish a prepared Threads container
 * POST https://graph.threads.net/v1.0/{threads-user-id}/threads_publish
 */
export async function publishThreadsContainer({
    threadsUserId,
    creationId,
    accessToken,
}) {
    if (!threadsUserId || !creationId || !accessToken) {
        throw new Error("Threads user ID, creation ID, and access token are required.");
    }

    const params = new URLSearchParams();
    params.set("creation_id", String(creationId));
    params.set("access_token", accessToken);

    const response = await fetch(`${THREADS_GRAPH_BASE}/${THREADS_GRAPH_VERSION}/${encodeURIComponent(threadsUserId)}/threads_publish`, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: params.toString(),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error || !data.id) {
        const msg = extractThreadsErrorMessage(data, `Failed to publish Threads container (HTTP ${response.status}).`);
        console.error(`Threads publish failed (HTTP ${response.status}):`, msg);
        const err = new Error(msg);
        err.status = response.status;
        err.platformCode = data.error?.code;
        err.errorType = data.error?.type;
        throw err;
    }

    return { id: String(data.id) };
}

/**
 * Fetch permalink of a published Threads post (best-effort)
 */
export async function getThreadsPostPermalink(postId, accessToken) {
    try {
        const url = new URL(`${THREADS_GRAPH_BASE}/${THREADS_GRAPH_VERSION}/${encodeURIComponent(postId)}`);
        url.searchParams.set("fields", "id,permalink");
        url.searchParams.set("access_token", accessToken);

        const response = await fetch(url.toString(), { method: "GET" });
        if (!response.ok) return null;
        const data = await response.json().catch(() => null);
        return data?.permalink || null;
    } catch {
        return null;
    }
}

/**
 * Complete two-step Threads organic publishing workflow:
 * 1. Create container (TEXT, IMAGE, or VIDEO)
 * 2. Poll container status until FINISHED (with fast path for TEXT)
 * 3. Publish container via threads_publish
 */
export async function publishThreadsPost({
    threadsUserId,
    accessToken,
    text = "",
    imageUrl = null,
    videoUrl = null,
    pollIntervalMs = 1500,
    maxPollAttempts = 20,
}) {
    const mediaType = videoUrl ? "VIDEO" : imageUrl ? "IMAGE" : "TEXT";

    // Step 1: Create media container
    const container = await createThreadsMediaContainer({
        threadsUserId,
        accessToken,
        mediaType,
        text,
        imageUrl,
        videoUrl,
    });

    const containerId = container.id;

    // Step 2: Poll container status until FINISHED
    // For TEXT containers, Threads usually marks FINISHED almost immediately;
    // for IMAGE/VIDEO containers, Meta downloads & processes media asynchronously.
    let isReady = false;
    for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
        let statusData;
        try {
            statusData = await getThreadsContainerStatus(containerId, accessToken);
        } catch (statusErr) {
            // If status check isn't supported or transient on TEXT, attempt delay before retrying
            if (mediaType === "TEXT" && attempt === 0) {
                isReady = true;
                break;
            }
            throw statusErr;
        }

        const status = (statusData?.status || "").toUpperCase();
        if (status === "FINISHED" || status === "PUBLISHED") {
            isReady = true;
            break;
        }
        if (status === "ERROR") {
            const err = new Error(statusData.error_message || "Threads media container processing failed.");
            err.status = 400;
            err.confirmedNotPublished = true;
            throw err;
        }
        if (status === "EXPIRED") {
            const err = new Error("Threads media container expired before it could be published.");
            err.status = 400;
            err.confirmedNotPublished = true;
            throw err;
        }

        if (attempt < maxPollAttempts - 1) {
            await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        }
    }

    if (!isReady) {
        const err = new Error("Threads media processing timed out. Please try again.");
        err.confirmedNotPublished = true;
        throw err;
    }

    // Step 3: Publish the container
    const published = await publishThreadsContainer({
        threadsUserId,
        creationId: containerId,
        accessToken,
    });

    const permalink = await getThreadsPostPermalink(published.id, accessToken);

    return {
        id: published.id,
        containerId,
        mediaType: mediaType.toLowerCase(),
        permalink,
    };
}
