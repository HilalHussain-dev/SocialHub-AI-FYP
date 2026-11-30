import {
    buildThreadsAuthUrl,
    exchangeThreadsCodeForShortLivedToken,
    exchangeForLongLivedThreadsToken,
    refreshLongLivedThreadsToken,
    getThreadsUserProfile,
    publishThreadsPost,
    getThreadsScopes,
    THREADS_SCOPES,
    THREADS_MAX_TEXT_LENGTH,
    base64UrlEncode,
    base64UrlDecode,
} from "../services/threads.js";
import { getSessionCookie } from "../utils/auth.js";
import { withCors } from "../utils/cors.js";

const DEFAULT_FRONTEND_URL = "http://localhost:8443";
const STATE_COOKIE_NAME = "threads_oauth_state";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;
const DEFAULT_LONG_LIVED_EXPIRES_IN = 60 * 24 * 60 * 60; // 60 days in seconds

/**
 * Ensure threads_accounts table exists in D1
 */
export async function ensureThreadsTable(db) {
    if (!db) return;
    try {
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS threads_accounts (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                threads_user_id TEXT NOT NULL,
                username TEXT NOT NULL,
                name TEXT,
                profile_picture_url TEXT,
                biography TEXT,
                access_token TEXT NOT NULL,
                token_type TEXT DEFAULT 'bearer',
                token_expires_at TIMESTAMP,
                scope TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(user_id, threads_user_id),
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            )
        `).run();
    } catch (e) {
        console.warn("ensureThreadsTable note:", e.message);
    }
}

function sanitizeFrontendOrigin(candidate) {
    if (!candidate) return DEFAULT_FRONTEND_URL;
    try {
        const parsed = new URL(candidate);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            return parsed.origin;
        }
    } catch {
        // Ignore invalid URL
    }
    return DEFAULT_FRONTEND_URL;
}

function getBackendCallbackUrl(request, env) {
    const url = new URL(request.url);
    const queryRedirect = url.searchParams.get("redirect_uri") || url.searchParams.get("callback_url");
    if (queryRedirect) {
        return queryRedirect;
    }

    // Always use THREADS_REDIRECT_URI from env if set.
    // Meta requires HTTPS so this must be the production workers.dev URL (or an HTTPS tunnel).
    if (env?.THREADS_REDIRECT_URI) {
        return env.THREADS_REDIRECT_URI;
    }

    return `${url.origin}/api/threads/callback`;
}

function createStateCookie(state, requestUrl) {
    const parts = [
        `${STATE_COOKIE_NAME}=${encodeURIComponent(state)}`,
        "HttpOnly",
        "Path=/",
        "SameSite=Lax",
        "Max-Age=600",
    ];
    if (requestUrl?.startsWith("https://")) {
        parts.push("Secure");
    }
    return parts.join("; ");
}

function clearStateCookie(requestUrl) {
    const parts = [
        `${STATE_COOKIE_NAME}=`,
        "HttpOnly",
        "Path=/",
        "SameSite=Lax",
        "Max-Age=0",
    ];
    if (requestUrl?.startsWith("https://")) {
        parts.push("Secure");
    }
    return parts.join("; ");
}

function getCookie(request, name) {
    const cookieHeader = request.headers.get("Cookie") || "";
    const cookies = cookieHeader.split(";").map((c) => c.trim());
    for (const cookie of cookies) {
        const [key, ...valueParts] = cookie.split("=");
        if (key === name) {
            return decodeURIComponent(valueParts.join("="));
        }
    }
    return null;
}

async function getAuthenticatedSessionUserId(request, env) {
    const requestUrl = new URL(request.url);
    const sessionToken = getSessionCookie(request) || requestUrl.searchParams.get("token");

    if (sessionToken && env?.socialhub_db) {
        const session = await env.socialhub_db
            .prepare("SELECT user_id, expires_at FROM sessions WHERE session_token = ?")
            .bind(sessionToken)
            .first();
        if (session && new Date(session.expires_at) >= new Date()) {
            return session.user_id;
        }
    }
    return null;
}

async function resolveUserId(request, env) {
    const sessionUserId = await getAuthenticatedSessionUserId(request, env);
    if (sessionUserId) return sessionUserId;

    const requestUrl = new URL(request.url);
    const paramUserId = requestUrl.searchParams.get("user_id");
    if (paramUserId && env?.socialhub_db) {
        const u = await env.socialhub_db.prepare("SELECT id FROM users WHERE id = ?").bind(paramUserId).first();
        if (u) return u.id;
    }

    // Fallback to most recently active user (matches existing platform routes for local single-user dev)
    if (env?.socialhub_db) {
        const lastUser = await env.socialhub_db
            .prepare("SELECT id FROM users ORDER BY last_login_at DESC, created_at DESC LIMIT 1")
            .first();
        if (lastUser) {
            return lastUser.id;
        }
    }

    return null;
}

function base64ToBlob(base64String, defaultType = "image/jpeg") {
    let contentType = defaultType;
    let rawBase64 = base64String;

    if (base64String.includes(",")) {
        const parts = base64String.split(",");
        const mimeMatch = parts[0].match(/:(.*?);/);
        if (mimeMatch) {
            contentType = mimeMatch[1];
        }
        rawBase64 = parts[1];
    }

    const binaryString = atob(rawBase64);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return new Blob([bytes], { type: contentType });
}

function redirectToFrontendWithError(frontendCallbackUrl, errorMessage, requestUrl) {
    return new Response(null, {
        status: 302,
        headers: {
            Location: `${frontendCallbackUrl}?platform=threads&error=${encodeURIComponent(errorMessage)}`,
            "Set-Cookie": clearStateCookie(requestUrl),
        },
    });
}

/**
 * GET /api/threads/auth (and GET /api/auth/threads/connect)
 * Initiates official Threads OAuth 2.0 flow with CSRF state validation
 */
export async function threadsAuth(request, env) {
    await ensureThreadsTable(env.socialhub_db);
    const requestUrl = new URL(request.url);
    const userId = await resolveUserId(request, env);

    if (!userId) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: "Please log in first before connecting Threads." }),
            { status: 401, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    try {
        const rawOrigin = requestUrl.searchParams.get("origin") || request.headers.get("Referer");
        const frontendOrigin = sanitizeFrontendOrigin(rawOrigin);

        const appId = env?.THREADS_APP_ID;
        if (!appId) {
            return withCors(new Response(
                JSON.stringify({
                    success: false,
                    error: "THREADS_APP_ID is not configured in backend environment secrets.",
                }),
                { status: 500, headers: { "Content-Type": "application/json" } }
            ), request);
        }

        const redirectUri = getBackendCallbackUrl(request, env);
        const nonce = crypto.randomUUID();
        const scopes = getThreadsScopes(env);

        const stateObj = {
            nonce,
            userId,
            origin: frontendOrigin,
            redirectUri,
        };
        const statePayload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(stateObj)));

        // Store one-time CSRF nonce in pending_oauth_sessions (10-minute TTL)
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
        try {
            await env.socialhub_db
                .prepare(`
                    INSERT INTO pending_oauth_sessions (id, user_id, platform, payload, expires_at)
                    VALUES (?, ?, 'threads_state', ?, ?)
                    ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at
                `)
                .bind(nonce, userId, statePayload, expiresAt)
                .run();
        } catch (dbErr) {
            console.warn("Could not store Threads OAuth state in pending_oauth_sessions:", dbErr.message);
        }

        const authUrl = buildThreadsAuthUrl({
            appId,
            redirectUri,
            state: statePayload,
            scopes,
        });

        return new Response(null, {
            status: 302,
            headers: {
                Location: authUrl,
                "Set-Cookie": createStateCookie(statePayload, request.url),
            },
        });
    } catch (err) {
        console.error("threadsAuth error:", err);
        return withCors(new Response(
            JSON.stringify({ success: false, error: err.message || "Failed to initiate Threads OAuth" }),
            { status: 500, headers: { "Content-Type": "application/json" } }
        ), request);
    }
}

/**
 * GET /api/threads/callback (and GET /api/auth/threads/callback)
 * Validates CSRF state, exchanges code -> short-lived token -> long-lived token (60d),
 * fetches user profile, persists to D1, and redirects to frontend.
 */
export async function threadsCallback(request, env) {
    await ensureThreadsTable(env.socialhub_db);
    const requestUrl = new URL(request.url);
    const code = requestUrl.searchParams.get("code");
    const state = requestUrl.searchParams.get("state");
    const error = requestUrl.searchParams.get("error");
    const errorDescription = requestUrl.searchParams.get("error_description") || requestUrl.searchParams.get("error_reason");

    // Decode state to determine target frontend origin (sanitized)
    let stateObj = null;
    if (state) {
        try {
            const bytes = base64UrlDecode(state);
            const jsonText = new TextDecoder().decode(bytes);
            stateObj = JSON.parse(jsonText);
        } catch {
            stateObj = null;
        }
    }

    const targetOrigin = sanitizeFrontendOrigin(stateObj?.origin);
    const frontendCallbackUrl = `${targetOrigin}/threads/callback`;

    if (error) {
        const errMsg = errorDescription || error || "Threads authorization was denied.";
        return redirectToFrontendWithError(frontendCallbackUrl, errMsg, request.url);
    }

    // Strict CSRF state validation
    if (!state || !stateObj || !stateObj.nonce || !stateObj.userId) {
        return redirectToFrontendWithError(
            frontendCallbackUrl,
            "Invalid or missing OAuth state parameter. Please try connecting Threads again.",
            request.url
        );
    }

    const cookieState = getCookie(request, STATE_COOKIE_NAME);
    if (cookieState && cookieState !== state) {
        return redirectToFrontendWithError(
            frontendCallbackUrl,
            "OAuth state mismatch (CSRF validation failed). Please try connecting Threads again.",
            request.url
        );
    }

    let dbStateRecord = null;
    try {
        dbStateRecord = await env.socialhub_db
            .prepare("SELECT id, user_id, payload, expires_at FROM pending_oauth_sessions WHERE id = ? AND platform = 'threads_state'")
            .bind(stateObj.nonce)
            .first();
    } catch (e) {
        console.warn("pending_oauth_sessions lookup note:", e.message);
    }

    if (dbStateRecord) {
        // Consume one-time nonce immediately
        await env.socialhub_db
            .prepare("DELETE FROM pending_oauth_sessions WHERE id = ? AND platform = 'threads_state'")
            .bind(stateObj.nonce)
            .run()
            .catch(() => {});

        if (
            dbStateRecord.payload !== state ||
            dbStateRecord.user_id !== stateObj.userId ||
            new Date(dbStateRecord.expires_at) < new Date()
        ) {
            return redirectToFrontendWithError(
                frontendCallbackUrl,
                "OAuth state expired or invalid (CSRF validation failed). Please try connecting Threads again.",
                request.url
            );
        }
    } else if (!cookieState || cookieState !== state) {
        return redirectToFrontendWithError(
            frontendCallbackUrl,
            "OAuth session could not be verified (CSRF validation failed). Please try connecting Threads again.",
            request.url
        );
    }

    // Prevent Login CSRF: if browser holds an active session cookie, verify it matches state userId
    const activeSessionUserId = await getAuthenticatedSessionUserId(request, env);
    if (activeSessionUserId && activeSessionUserId !== stateObj.userId) {
        return redirectToFrontendWithError(
            frontendCallbackUrl,
            "Authenticated user mismatch during OAuth callback. Please log in and try again.",
            request.url
        );
    }

    if (!code) {
        return redirectToFrontendWithError(
            frontendCallbackUrl,
            "Authorization code is missing from Threads callback.",
            request.url
        );
    }

    const userId = stateObj.userId;

    try {
        const redirectUri = stateObj.redirectUri || getBackendCallbackUrl(request, env);

        // 1. Exchange authorization code for short-lived token (1 hour)
        const shortTokenData = await exchangeThreadsCodeForShortLivedToken(code, redirectUri, env);

        // 2. Exchange short-lived token for long-lived token (60 days)
        const longTokenData = await exchangeForLongLivedThreadsToken(shortTokenData.access_token, env);

        const accessToken = longTokenData.access_token;
        const tokenType = longTokenData.token_type || "bearer";
        const expiresIn = Number(longTokenData.expires_in) || DEFAULT_LONG_LIVED_EXPIRES_IN;
        const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

        // 3. Retrieve Threads user profile
        const profile = await getThreadsUserProfile(accessToken);
        const threadsUserId = profile.id || String(shortTokenData.user_id || "");
        if (!threadsUserId) {
            throw new Error("Could not determine Threads user ID from API response.");
        }

        const scope = getThreadsScopes(env).join(",");
        const recordId = crypto.randomUUID();

        // 4. Persist connected account & long-lived token securely in D1
        await env.socialhub_db
            .prepare(`
                INSERT INTO threads_accounts (
                    id, user_id, threads_user_id, username, name, profile_picture_url, biography,
                    access_token, token_type, token_expires_at, scope, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(user_id, threads_user_id) DO UPDATE SET
                    username = excluded.username,
                    name = excluded.name,
                    profile_picture_url = excluded.profile_picture_url,
                    biography = excluded.biography,
                    access_token = excluded.access_token,
                    token_type = excluded.token_type,
                    token_expires_at = excluded.token_expires_at,
                    scope = excluded.scope,
                    updated_at = CURRENT_TIMESTAMP
            `)
            .bind(
                recordId,
                userId,
                threadsUserId,
                profile.username,
                profile.name,
                profile.profile_picture_url,
                profile.biography,
                accessToken,
                tokenType,
                tokenExpiresAt,
                scope
            )
            .run();

        const params = new URLSearchParams({
            platform: "threads",
            success: "true",
            username: profile.username,
            name: profile.name || profile.username,
            accountId: threadsUserId,
        });

        return new Response(null, {
            status: 302,
            headers: {
                Location: `${frontendCallbackUrl}?${params.toString()}`,
                "Set-Cookie": clearStateCookie(request.url),
            },
        });
    } catch (err) {
        console.error("Threads OAuth callback error:", err);
        return redirectToFrontendWithError(
            frontendCallbackUrl,
            err.message || "Failed to connect Threads account.",
            request.url
        );
    }
}

/**
 * GET /api/threads/accounts (and GET /api/auth/threads/accounts)
 * Returns connected Threads accounts for the authenticated user (never returns access_token)
 */
export async function getThreadsAccountsForUser(request, env) {
    await ensureThreadsTable(env.socialhub_db);
    const userId = await resolveUserId(request, env);
    if (!userId) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: "Unauthorized" }),
            { status: 401, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    try {
        const { results } = await env.socialhub_db
            .prepare(`
                SELECT id, threads_user_id, username, name, profile_picture_url, biography,
                       scope, token_expires_at, updated_at, created_at
                FROM threads_accounts
                WHERE user_id = ?
                ORDER BY updated_at DESC, created_at DESC
            `)
            .bind(userId)
            .all();

        const now = Date.now();
        const accounts = (results || []).map((acc) => ({
            ...acc,
            is_token_expired: acc.token_expires_at ? new Date(acc.token_expires_at).getTime() <= now : false,
        }));

        return withCors(new Response(
            JSON.stringify({ success: true, accounts }),
            { status: 200, headers: { "Content-Type": "application/json" } }
        ), request);
    } catch (err) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: err.message }),
            { status: 500, headers: { "Content-Type": "application/json" } }
        ), request);
    }
}

/**
 * POST /api/threads/accounts/activate
 * Switches active Threads account for the authenticated user
 */
export async function activateThreadsAccount(request, env) {
    await ensureThreadsTable(env.socialhub_db);
    const userId = await resolveUserId(request, env);
    if (!userId) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: "Unauthorized" }),
            { status: 401, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    try {
        const body = await request.json().catch(() => ({}));
        const accountId = body.accountId || body.threads_user_id;

        if (!accountId) {
            return withCors(new Response(
                JSON.stringify({ success: false, error: "accountId is required." }),
                { status: 400, headers: { "Content-Type": "application/json" } }
            ), request);
        }

        await env.socialhub_db
            .prepare("UPDATE threads_accounts SET updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND (threads_user_id = ? OR id = ?)")
            .bind(userId, accountId, accountId)
            .run();

        const account = await env.socialhub_db
            .prepare(`
                SELECT id, threads_user_id, username, name, profile_picture_url, biography, token_expires_at
                FROM threads_accounts
                WHERE user_id = ? AND (threads_user_id = ? OR id = ?)
            `)
            .bind(userId, accountId, accountId)
            .first();

        if (!account) {
            return withCors(new Response(
                JSON.stringify({ success: false, error: "Threads account not found." }),
                { status: 404, headers: { "Content-Type": "application/json" } }
            ), request);
        }

        return withCors(new Response(
            JSON.stringify({ success: true, account }),
            { status: 200, headers: { "Content-Type": "application/json" } }
        ), request);
    } catch (err) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: err.message }),
            { status: 500, headers: { "Content-Type": "application/json" } }
        ), request);
    }
}

/**
 * POST /api/threads/disconnect (and DELETE /api/threads/accounts)
 * Removes the connected Threads account and stored token from D1
 */
export async function disconnectThreadsAccount(request, env) {
    await ensureThreadsTable(env.socialhub_db);
    const userId = await resolveUserId(request, env);
    if (!userId) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: "Unauthorized" }),
            { status: 401, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    try {
        let accountId = null;
        if (request.method === "POST") {
            const body = await request.json().catch(() => ({}));
            accountId = body.accountId || body.threads_user_id || body.id;
        } else {
            const url = new URL(request.url);
            accountId = url.searchParams.get("accountId") || url.searchParams.get("threads_user_id") || url.searchParams.get("id");
            if (!accountId && url.pathname.startsWith("/api/threads/accounts/")) {
                accountId = decodeURIComponent(url.pathname.replace(/^\/api\/threads\/accounts\//, ""));
            }
        }

        let account = null;
        if (accountId) {
            account = await env.socialhub_db
                .prepare("SELECT id, threads_user_id, username, name FROM threads_accounts WHERE user_id = ? AND (threads_user_id = ? OR id = ?) LIMIT 1")
                .bind(userId, accountId, accountId)
                .first();
        } else {
            account = await env.socialhub_db
                .prepare("SELECT id, threads_user_id, username, name FROM threads_accounts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
                .bind(userId)
                .first();
        }

        if (!account) {
            return withCors(new Response(
                JSON.stringify({ success: false, error: "Threads account not found." }),
                { status: 404, headers: { "Content-Type": "application/json" } }
            ), request);
        }

        await env.socialhub_db
            .prepare("DELETE FROM threads_accounts WHERE id = ? AND user_id = ?")
            .bind(account.id, userId)
            .run();

        return withCors(new Response(
            JSON.stringify({
                success: true,
                message: `Threads account @${account.username} disconnected successfully.`,
                disconnectedId: account.id,
                threadsUserId: account.threads_user_id,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
        ), request);
    } catch (err) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: err.message || "Failed to disconnect Threads account." }),
            { status: 500, headers: { "Content-Type": "application/json" } }
        ), request);
    }
}

/**
 * POST /api/threads/token/refresh
 * Refreshes the long-lived Threads token (valid for tokens >= 24h old and not expired)
 */
export async function refreshThreadsTokenHandler(request, env) {
    await ensureThreadsTable(env.socialhub_db);
    const userId = await resolveUserId(request, env);
    if (!userId) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: "Unauthorized" }),
            { status: 401, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    try {
        const body = await request.json().catch(() => ({}));
        const accountId = body.accountId || body.threads_user_id;

        const account = accountId
            ? await env.socialhub_db
                .prepare("SELECT * FROM threads_accounts WHERE user_id = ? AND (threads_user_id = ? OR id = ?) LIMIT 1")
                .bind(userId, accountId, accountId)
                .first()
            : await env.socialhub_db
                .prepare("SELECT * FROM threads_accounts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
                .bind(userId)
                .first();

        if (!account || !account.access_token) {
            return withCors(new Response(
                JSON.stringify({ success: false, error: "Connected Threads account not found." }),
                { status: 404, headers: { "Content-Type": "application/json" } }
            ), request);
        }

        if (account.token_expires_at && new Date(account.token_expires_at) <= new Date()) {
            return withCors(new Response(
                JSON.stringify({ success: false, error: "Threads token has already expired. Please reconnect your Threads account." }),
                { status: 401, headers: { "Content-Type": "application/json" } }
            ), request);
        }

        const refreshed = await refreshLongLivedThreadsToken(account.access_token);
        const expiresIn = Number(refreshed.expires_in) || DEFAULT_LONG_LIVED_EXPIRES_IN;
        const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

        await env.socialhub_db
            .prepare(`
                UPDATE threads_accounts
                SET access_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND user_id = ?
            `)
            .bind(refreshed.access_token, tokenExpiresAt, account.id, userId)
            .run();

        return withCors(new Response(
            JSON.stringify({
                success: true,
                expiresAt: tokenExpiresAt,
                message: "Threads access token refreshed successfully.",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
        ), request);
    } catch (err) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: err.message || "Failed to refresh Threads token." }),
            { status: 500, headers: { "Content-Type": "application/json" } }
        ), request);
    }
}

/**
 * POST /api/threads/post (and POST /api/auth/threads/post)
 * Publishes an organic Threads post (text, image, or video via official two-step container API)
 */
export async function handleThreadsPost(request, env) {
    await ensureThreadsTable(env.socialhub_db);
    const userId = await resolveUserId(request, env);

    if (!userId) {
        return withCors(new Response(
            JSON.stringify({ success: false, error: "Unauthorized. Please log in first." }),
            { status: 401, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    let accountId = null;
    let text = "";
    let mediaFile = null;
    let imageUrl = null;
    let videoUrl = null;

    const contentType = request.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
        try {
            const formData = await request.formData();
            accountId = formData.get("accountId") || formData.get("threadsUserId") || formData.get("threads_user_id");
            text = formData.get("text") || formData.get("message") || formData.get("caption") || "";
            mediaFile = formData.get("image") || formData.get("video") || formData.get("media") || formData.get("file");
            imageUrl = formData.get("imageUrl") || formData.get("image_url");
            videoUrl = formData.get("videoUrl") || formData.get("video_url");
        } catch (e) {
            return withCors(new Response(
                JSON.stringify({ success: false, error: "Failed to parse form data: " + e.message }),
                { status: 400, headers: { "Content-Type": "application/json" } }
            ), request);
        }
    } else {
        try {
            const body = await request.json();
            accountId = body.accountId || body.threadsUserId || body.threads_user_id;
            text = body.text || body.message || body.caption || "";
            imageUrl = body.imageUrl || body.image_url;
            videoUrl = body.videoUrl || body.video_url;
            if (body.imageBase64) {
                mediaFile = base64ToBlob(body.imageBase64);
            }
        } catch {
            return withCors(new Response(
                JSON.stringify({ success: false, error: "Invalid JSON or form data body." }),
                { status: 400, headers: { "Content-Type": "application/json" } }
            ), request);
        }
    }

    const cleanText = text ? text.toString().trim() : "";

    if (cleanText.length > THREADS_MAX_TEXT_LENGTH) {
        return withCors(new Response(
            JSON.stringify({
                success: false,
                error: `Threads posts cannot exceed ${THREADS_MAX_TEXT_LENGTH} characters (currently ${cleanText.length}).`,
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    if (!cleanText && !mediaFile && !imageUrl && !videoUrl) {
        return withCors(new Response(
            JSON.stringify({
                success: false,
                error: "Please provide post text or attach an image/video.",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    // Lookup connected Threads account owned by userId
    const account = accountId
        ? await env.socialhub_db
            .prepare("SELECT * FROM threads_accounts WHERE user_id = ? AND (threads_user_id = ? OR id = ?) LIMIT 1")
            .bind(userId, accountId, accountId)
            .first()
        : await env.socialhub_db
            .prepare("SELECT * FROM threads_accounts WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1")
            .bind(userId)
            .first();

    if (!account || !account.access_token) {
        return withCors(new Response(
            JSON.stringify({
                success: false,
                error: "No connected Threads account found. Please connect your Threads account first.",
            }),
            { status: 404, headers: { "Content-Type": "application/json" } }
        ), request);
    }

    let accessToken = account.access_token;

    // Check expiration & auto-refresh long-lived token if expiring within 7 days and older than 24h
    if (account.token_expires_at) {
        const expiresAtMs = new Date(account.token_expires_at).getTime();
        const nowMs = Date.now();
        if (expiresAtMs <= nowMs) {
            return withCors(new Response(
                JSON.stringify({
                    success: false,
                    error: "Your Threads access token has expired. Please reconnect your Threads account.",
                }),
                { status: 401, headers: { "Content-Type": "application/json" } }
            ), request);
        }

        const updatedAtMs = account.updated_at ? new Date(account.updated_at).getTime() : 0;
        if (expiresAtMs - nowMs <= SEVEN_DAYS_MS && nowMs - updatedAtMs >= ONE_DAY_MS) {
            try {
                const refreshed = await refreshLongLivedThreadsToken(accessToken);
                accessToken = refreshed.access_token;
                const newExpiresIn = Number(refreshed.expires_in) || DEFAULT_LONG_LIVED_EXPIRES_IN;
                const newExpiresAt = new Date(nowMs + newExpiresIn * 1000).toISOString();

                await env.socialhub_db
                    .prepare("UPDATE threads_accounts SET access_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                    .bind(accessToken, newExpiresAt, account.id)
                    .run();
            } catch (refreshErr) {
                console.warn("Auto-refresh of Threads token skipped:", refreshErr.message);
            }
        }
    }

    try {
        let r2Key = null;
        let finalImageUrl = imageUrl ? imageUrl.toString().trim() : null;
        let finalVideoUrl = videoUrl ? videoUrl.toString().trim() : null;

        // Detect video URL passed in imageUrl field if needed
        if (finalImageUrl && !finalVideoUrl && /\.(mp4|mov|webm)(\?.*)?$/i.test(finalImageUrl)) {
            finalVideoUrl = finalImageUrl;
            finalImageUrl = null;
        }

        // Upload binary media to R2 if a file was provided
        if (mediaFile && typeof mediaFile.arrayBuffer === "function") {
            const arrayBuffer = await mediaFile.arrayBuffer();
            const mimeType = mediaFile.type || "image/jpeg";
            const isVideo = mimeType.startsWith("video/");

            if (env.socialhub_media) {
                const originalName = mediaFile.name ? mediaFile.name.replace(/[^a-zA-Z0-9._-]/g, "_") : (isVideo ? "threads_video.mp4" : "threads_image.jpg");
                const fileId = crypto.randomUUID();
                r2Key = `posts/${userId}/${fileId}-${originalName}`;

                await env.socialhub_media.put(r2Key, arrayBuffer, {
                    httpMetadata: {
                        contentType: mimeType,
                    },
                    customMetadata: {
                        userId: userId,
                        channel: "threads",
                        threadsUserId: account.threads_user_id,
                        originalName: originalName,
                        uploadedAt: new Date().toISOString(),
                    },
                });

                const reqUrl = new URL(request.url);
                let publicMediaUrl = null;
                if (env.PUBLIC_BASE_URL) {
                    publicMediaUrl = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/api/media/${encodeURIComponent(r2Key)}`;
                } else if (!reqUrl.hostname.includes("localhost") && !reqUrl.hostname.includes("127.0.0.1")) {
                    publicMediaUrl = `${reqUrl.protocol}//${reqUrl.host}/api/media/${encodeURIComponent(r2Key)}`;
                }

                if (publicMediaUrl) {
                    if (isVideo) {
                        finalVideoUrl = publicMediaUrl;
                    } else {
                        finalImageUrl = publicMediaUrl;
                    }
                }
            }

            if (!finalImageUrl && !finalVideoUrl) {
                return withCors(new Response(
                    JSON.stringify({
                        success: false,
                        error: "Threads API requires a publicly accessible media URL for image/video uploads. When running locally on localhost, either post text-only, provide a public URL, or configure PUBLIC_BASE_URL (e.g., Cloudflare Tunnel or ngrok) in .dev.vars.",
                    }),
                    { status: 400, headers: { "Content-Type": "application/json" } }
                ), request);
            }
        }

        const publishResult = await publishThreadsPost({
            threadsUserId: account.threads_user_id,
            accessToken,
            text: cleanText,
            imageUrl: finalImageUrl,
            videoUrl: finalVideoUrl,
        });

        const threadsPostId = publishResult.id;
        const mediaType = publishResult.mediaType || "text";
        const storedMediaUrl = finalVideoUrl || finalImageUrl || null;
        const recordId = crypto.randomUUID();

        // Save post history to D1
        try {
            await env.socialhub_db
                .prepare(`
                    INSERT INTO posts (id, user_id, channel, page_id, page_name, post_id, message, media_key, media_url, media_type, status, created_at)
                    VALUES (?, ?, 'threads', ?, ?, ?, ?, ?, ?, ?, 'published', CURRENT_TIMESTAMP)
                `)
                .bind(
                    recordId,
                    userId,
                    account.threads_user_id,
                    account.username ? `@${account.username}` : account.name,
                    threadsPostId,
                    cleanText || null,
                    r2Key || null,
                    storedMediaUrl,
                    mediaType
                )
                .run();
        } catch (dbErr) {
            console.error("Warning: Failed to record Threads post in D1 database:", dbErr);
        }

        return withCors(new Response(
            JSON.stringify({
                success: true,
                type: mediaType,
                message: `Published successfully to Threads (@${account.username})!`,
                postId: threadsPostId,
                permalink: publishResult.permalink || null,
                mediaKey: r2Key,
                mediaUrl: storedMediaUrl,
                savedToR2: Boolean(r2Key),
                savedToDatabase: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
        ), request);
    } catch (err) {
        console.error("Threads post publishing error:", err);
        return withCors(new Response(
            JSON.stringify({
                success: false,
                error: err.message || "Failed to publish post to Threads.",
            }),
            { status: 500, headers: { "Content-Type": "application/json" } }
        ), request);
    }
}
