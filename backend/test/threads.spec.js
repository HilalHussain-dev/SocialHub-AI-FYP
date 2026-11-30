import { describe, it, expect, vi, beforeEach } from "vitest";
import {
    THREADS_OAUTH_BASE,
    THREADS_GRAPH_BASE,
    THREADS_SCOPES,
    THREADS_MAX_TEXT_LENGTH,
    buildThreadsAuthUrl,
    exchangeThreadsCodeForShortLivedToken,
    exchangeForLongLivedThreadsToken,
    refreshLongLivedThreadsToken,
    getThreadsUserProfile,
    createThreadsMediaContainer,
    getThreadsContainerStatus,
    publishThreadsContainer,
    publishThreadsPost,
    base64UrlEncode,
} from "../src/services/threads.js";
import {
    ensureThreadsTable,
    threadsAuth,
    threadsCallback,
    getThreadsAccountsForUser,
    activateThreadsAccount,
    disconnectThreadsAccount,
    refreshThreadsTokenHandler,
    handleThreadsPost,
} from "../src/routes/threads.js";

describe("Threads Service & Routes", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    describe("Threads Service Helpers", () => {
        it("builds official Threads OAuth authorization URL with required scopes", () => {
            const urlStr = buildThreadsAuthUrl({
                appId: "1234567890",
                redirectUri: "http://localhost:8787/api/threads/callback",
                state: "csrf_state_abc",
                scopes: THREADS_SCOPES,
            });

            const parsed = new URL(urlStr);
            expect(`${parsed.origin}${parsed.pathname}`).toBe(THREADS_OAUTH_BASE);
            expect(parsed.searchParams.get("client_id")).toBe("1234567890");
            expect(parsed.searchParams.get("redirect_uri")).toBe("http://localhost:8787/api/threads/callback");
            expect(parsed.searchParams.get("response_type")).toBe("code");
            expect(parsed.searchParams.get("scope")).toBe("threads_basic,threads_content_publish");
            expect(parsed.searchParams.get("state")).toBe("csrf_state_abc");
        });

        it("throws when exchanging code without configured credentials", async () => {
            await expect(
                exchangeThreadsCodeForShortLivedToken("code_123", "http://localhost:8787/api/threads/callback", {})
            ).rejects.toThrow(/THREADS_APP_ID and THREADS_APP_SECRET/);
        });

        it("exchanges authorization code for short-lived token via POST graph.threads.net", async () => {
            const mockFetch = vi.fn().mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    access_token: "THQW_short_lived_token",
                    user_id: 987654321,
                }),
            });
            globalThis.fetch = mockFetch;

            const data = await exchangeThreadsCodeForShortLivedToken(
                "auth_code_xyz",
                "http://localhost:8787/api/threads/callback",
                { THREADS_APP_ID: "app_1", THREADS_APP_SECRET: "sec_1" }
            );

            expect(data.access_token).toBe("THQW_short_lived_token");
            expect(data.user_id).toBe(987654321);
            expect(mockFetch.mock.calls[0][0]).toBe(`${THREADS_GRAPH_BASE}/oauth/access_token`);
            expect(mockFetch.mock.calls[0][1].method).toBe("POST");
            expect(mockFetch.mock.calls[0][1].body).toContain("grant_type=authorization_code");
            expect(mockFetch.mock.calls[0][1].body).toContain("client_secret=sec_1");
        });

        it("upgrades short-lived token to 60-day long-lived token", async () => {
            const mockFetch = vi.fn().mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    access_token: "THQW_long_lived_token",
                    token_type: "bearer",
                    expires_in: 5184000,
                }),
            });
            globalThis.fetch = mockFetch;

            const data = await exchangeForLongLivedThreadsToken("THQW_short_lived_token", {
                THREADS_APP_SECRET: "sec_1",
            });

            expect(data.access_token).toBe("THQW_long_lived_token");
            expect(data.expires_in).toBe(5184000);
            const calledUrl = new URL(mockFetch.mock.calls[0][0]);
            expect(calledUrl.pathname).toBe("/access_token");
            expect(calledUrl.searchParams.get("grant_type")).toBe("th_exchange_token");
            expect(calledUrl.searchParams.get("client_secret")).toBe("sec_1");
        });

        it("refreshes long-lived token via th_refresh_token", async () => {
            const mockFetch = vi.fn().mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    access_token: "THQW_refreshed_token",
                    token_type: "bearer",
                    expires_in: 5184000,
                }),
            });
            globalThis.fetch = mockFetch;

            const data = await refreshLongLivedThreadsToken("THQW_long_lived_token");
            expect(data.access_token).toBe("THQW_refreshed_token");
            const calledUrl = new URL(mockFetch.mock.calls[0][0]);
            expect(calledUrl.pathname).toBe("/refresh_access_token");
            expect(calledUrl.searchParams.get("grant_type")).toBe("th_refresh_token");
        });

        it("fetches authenticated Threads user profile", async () => {
            globalThis.fetch = vi.fn().mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    id: "1234567",
                    username: "socialhub_threads",
                    name: "SocialHub Official",
                    threads_profile_picture_url: "https://cdn.example.com/pic.jpg",
                    threads_biography: "Building SocialHub AI",
                }),
            });

            const profile = await getThreadsUserProfile("THQW_valid_token");
            expect(profile.id).toBe("1234567");
            expect(profile.username).toBe("socialhub_threads");
            expect(profile.name).toBe("SocialHub Official");
            expect(profile.profile_picture_url).toBe("https://cdn.example.com/pic.jpg");
            expect(profile.biography).toBe("Building SocialHub AI");
        });

        it("validates 500-character limit and required content on container creation", async () => {
            const tooLong = "a".repeat(THREADS_MAX_TEXT_LENGTH + 1);
            await expect(
                createThreadsMediaContainer({
                    threadsUserId: "12345",
                    accessToken: "tok",
                    mediaType: "TEXT",
                    text: tooLong,
                })
            ).rejects.toThrow(/500 characters/);

            await expect(
                createThreadsMediaContainer({
                    threadsUserId: "12345",
                    accessToken: "tok",
                    mediaType: "TEXT",
                    text: "   ",
                })
            ).rejects.toThrow(/Post text is required/);
        });

        it("executes two-step container creation, status check, and publish for text post", async () => {
            const mockFetch = vi
                .fn()
                // 1. POST /{id}/threads
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_111" }),
                })
                // 2. GET /{container_id}?fields=status,error_message
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_111", status: "FINISHED" }),
                })
                // 3. POST /{id}/threads_publish
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "threads_post_999" }),
                })
                // 4. GET /{post_id}?fields=id,permalink
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "threads_post_999", permalink: "https://www.threads.net/@user/post/999" }),
                });
            globalThis.fetch = mockFetch;

            const result = await publishThreadsPost({
                threadsUserId: "1234567",
                accessToken: "THQW_token",
                text: "Hello from SocialHub AI!",
            });

            expect(result.id).toBe("threads_post_999");
            expect(result.containerId).toBe("container_111");
            expect(result.mediaType).toBe("text");
            expect(result.permalink).toBe("https://www.threads.net/@user/post/999");
            expect(mockFetch).toHaveBeenCalledTimes(4);
        });

        it("handles container processing error gracefully", async () => {
            globalThis.fetch = vi
                .fn()
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_err" }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_err", status: "ERROR", error_message: "FAILED_DOWNLOADING_IMAGE" }),
                });

            await expect(
                publishThreadsPost({
                    threadsUserId: "1234567",
                    accessToken: "THQW_token",
                    text: "Image post",
                    imageUrl: "https://example.com/bad.jpg",
                })
            ).rejects.toThrow(/FAILED_DOWNLOADING_IMAGE/);
        });
    });

    describe("Threads Routes Integration", () => {
        function createMockDb() {
            const store = {
                users: [{ id: "user_test_1" }],
                sessions: [
                    {
                        session_token: "sess_valid_123",
                        user_id: "user_test_1",
                        expires_at: new Date(Date.now() + 3600_000).toISOString(),
                    },
                ],
                pending_oauth_sessions: [],
                threads_accounts: [],
                posts: [],
            };

            const makeOps = (sql, args = []) => ({
                first: async () => {
                    if (sql.includes("FROM sessions")) {
                        return store.sessions.find((s) => s.session_token === args[0]) || null;
                    }
                    if (sql.includes("FROM users")) {
                        return store.users[0] || null;
                    }
                    if (sql.includes("FROM pending_oauth_sessions")) {
                        return store.pending_oauth_sessions.find((p) => p.id === args[0]) || null;
                    }
                    if (sql.includes("FROM threads_accounts")) {
                        if (args.length >= 2) {
                            return (
                                store.threads_accounts.find(
                                    (a) => a.user_id === args[0] && (a.threads_user_id === args[1] || a.id === args[2])
                                ) || store.threads_accounts[0] || null
                            );
                        }
                        return store.threads_accounts.find((a) => a.user_id === args[0]) || null;
                    }
                    return null;
                },
                all: async () => {
                    if (sql.includes("FROM threads_accounts")) {
                        return { results: store.threads_accounts.filter((a) => a.user_id === args[0]) };
                    }
                    if (sql.includes("FROM posts")) {
                        return { results: store.posts };
                    }
                    return { results: [] };
                },
                run: async () => {
                    if (sql.includes("INSERT INTO pending_oauth_sessions")) {
                        store.pending_oauth_sessions.push({
                            id: args[0],
                            user_id: args[1],
                            platform: "threads_state",
                            payload: args[2],
                            expires_at: args[3],
                        });
                    }
                    if (sql.includes("DELETE FROM pending_oauth_sessions")) {
                        store.pending_oauth_sessions = store.pending_oauth_sessions.filter((p) => p.id !== args[0]);
                    }
                    if (sql.includes("INSERT INTO threads_accounts")) {
                        const existingIdx = store.threads_accounts.findIndex(
                            (a) => a.user_id === args[1] && a.threads_user_id === args[2]
                        );
                        const row = {
                            id: args[0],
                            user_id: args[1],
                            threads_user_id: args[2],
                            username: args[3],
                            name: args[4],
                            profile_picture_url: args[5],
                            biography: args[6],
                            access_token: args[7],
                            token_type: args[8],
                            token_expires_at: args[9],
                            scope: args[10],
                            updated_at: new Date().toISOString(),
                        };
                        if (existingIdx >= 0) {
                            store.threads_accounts[existingIdx] = row;
                        } else {
                            store.threads_accounts.push(row);
                        }
                    }
                    if (sql.includes("UPDATE threads_accounts SET access_token")) {
                        const acc = store.threads_accounts.find((a) => a.id === args[2]);
                        if (acc) {
                            acc.access_token = args[0];
                            acc.token_expires_at = args[1];
                        }
                    }
                    if (sql.includes("DELETE FROM threads_accounts")) {
                        store.threads_accounts = store.threads_accounts.filter((a) => a.id !== args[0]);
                    }
                    if (sql.includes("INSERT INTO posts")) {
                        store.posts.push({
                            id: args[0],
                            user_id: args[1],
                            channel: "threads",
                            page_id: args[2],
                            page_name: args[3],
                            post_id: args[4],
                            message: args[5],
                            media_key: args[6],
                            media_url: args[7],
                            media_type: args[8],
                        });
                    }
                    return { success: true };
                },
            });

            return {
                prepare: vi.fn((sql) => ({
                    ...makeOps(sql),
                    bind: vi.fn((...args) => makeOps(sql, args)),
                })),
                _store: store,
            };
        }

        it("threadsAuth sets state cookie, stores CSRF nonce in D1, and redirects to threads.net", async () => {
            const db = createMockDb();
            const req = new Request("http://localhost:8787/api/threads/auth", {
                headers: { Cookie: "session_token=sess_valid_123" },
            });
            const env = {
                socialhub_db: db,
                THREADS_APP_ID: "threads_app_123",
                THREADS_APP_SECRET: "threads_sec_123",
            };

            const res = await threadsAuth(req, env);
            expect(res.status).toBe(302);
            const location = res.headers.get("Location");
            expect(location).toContain("https://threads.net/oauth/authorize");
            expect(location).toContain("client_id=threads_app_123");
            expect(location).toContain("threads_basic");
            expect(location).toContain("threads_content_publish");
            expect(res.headers.get("Set-Cookie")).toContain("threads_oauth_state=");
            expect(db._store.pending_oauth_sessions.length).toBe(1);
        });

        it("threadsCallback rejects forged/missing CSRF state", async () => {
            const db = createMockDb();
            const forgedState = base64UrlEncode(
                new TextEncoder().encode(JSON.stringify({ nonce: "forged", userId: "user_test_1", origin: "http://localhost:8443" }))
            );

            const req = new Request(`http://localhost:8787/api/threads/callback?code=abc&state=${encodeURIComponent(forgedState)}`, {
                headers: { Cookie: "session_token=sess_valid_123" },
            });
            const env = {
                socialhub_db: db,
                THREADS_APP_ID: "threads_app_123",
                THREADS_APP_SECRET: "threads_sec_123",
            };

            const res = await threadsCallback(req, env);
            expect(res.status).toBe(302);
            const location = res.headers.get("Location");
            expect(location).toContain("http://localhost:8443/threads/callback");
            expect(location).toContain("error=");
            expect(decodeURIComponent(location)).toContain("CSRF");
            expect(db._store.threads_accounts.length).toBe(0);
        });

        it("threadsCallback rejects login-CSRF user mismatch", async () => {
            const db = createMockDb();
            const stateObj = {
                nonce: "nonce_other_user",
                userId: "attacker_user",
                origin: "http://localhost:8443",
                redirectUri: "http://localhost:8787/api/threads/callback",
            };
            const statePayload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(stateObj)));
            db._store.pending_oauth_sessions.push({
                id: "nonce_other_user",
                user_id: "attacker_user",
                platform: "threads_state",
                payload: statePayload,
                expires_at: new Date(Date.now() + 600_000).toISOString(),
            });

            const req = new Request(`http://localhost:8787/api/threads/callback?code=abc&state=${encodeURIComponent(statePayload)}`, {
                headers: {
                    Cookie: `session_token=sess_valid_123; threads_oauth_state=${encodeURIComponent(statePayload)}`,
                },
            });
            const env = {
                socialhub_db: db,
                THREADS_APP_ID: "threads_app_123",
                THREADS_APP_SECRET: "threads_sec_123",
            };

            const res = await threadsCallback(req, env);
            expect(res.status).toBe(302);
            expect(res.headers.get("Location")).toContain("error=");
            expect(db._store.threads_accounts.length).toBe(0);
        });

        it("threadsCallback completes OAuth, upgrades to long-lived token, saves account, and does not expose tokens", async () => {
            const db = createMockDb();
            const stateObj = {
                nonce: "valid_nonce_1",
                userId: "user_test_1",
                origin: "http://localhost:8443",
                redirectUri: "http://localhost:8787/api/threads/callback",
            };
            const statePayload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(stateObj)));
            db._store.pending_oauth_sessions.push({
                id: "valid_nonce_1",
                user_id: "user_test_1",
                platform: "threads_state",
                payload: statePayload,
                expires_at: new Date(Date.now() + 600_000).toISOString(),
            });

            globalThis.fetch = vi
                .fn()
                // 1. Short-lived token
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ access_token: "short_tok_1", user_id: 777888 }),
                })
                // 2. Long-lived token
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ access_token: "long_tok_60d", token_type: "bearer", expires_in: 5184000 }),
                })
                // 3. Profile fetch
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({
                        id: "777888",
                        username: "creator_threads",
                        name: "Creator Name",
                        threads_profile_picture_url: "https://cdn.example.com/avatar.jpg",
                        threads_biography: "Bio text",
                    }),
                });

            const req = new Request(`http://localhost:8787/api/threads/callback?code=good_code&state=${encodeURIComponent(statePayload)}`, {
                headers: {
                    Cookie: `session_token=sess_valid_123; threads_oauth_state=${encodeURIComponent(statePayload)}`,
                },
            });
            const env = {
                socialhub_db: db,
                THREADS_APP_ID: "threads_app_123",
                THREADS_APP_SECRET: "threads_sec_123",
            };

            const res = await threadsCallback(req, env);
            expect(res.status).toBe(302);
            const location = res.headers.get("Location");
            expect(location).toContain("http://localhost:8443/threads/callback");
            expect(location).toContain("platform=threads");
            expect(location).toContain("success=true");
            expect(location).toContain("username=creator_threads");
            // Never leak tokens or secret in redirect URL
            expect(location).not.toContain("long_tok_60d");
            expect(location).not.toContain("threads_sec_123");

            // One-time nonce consumed
            expect(db._store.pending_oauth_sessions.length).toBe(0);
            // Account saved with long-lived token
            expect(db._store.threads_accounts.length).toBe(1);
            expect(db._store.threads_accounts[0].access_token).toBe("long_tok_60d");
            expect(db._store.threads_accounts[0].username).toBe("creator_threads");
        });

        it("getThreadsAccountsForUser returns connected accounts without access_token", async () => {
            const db = createMockDb();
            db._store.threads_accounts.push({
                id: "th_rec_1",
                user_id: "user_test_1",
                threads_user_id: "777888",
                username: "creator_threads",
                name: "Creator Name",
                profile_picture_url: "https://cdn.example.com/avatar.jpg",
                token_expires_at: new Date(Date.now() + 86400_000).toISOString(),
            });

            const req = new Request("http://localhost:8787/api/threads/accounts", {
                headers: { Cookie: "session_token=sess_valid_123" },
            });
            const res = await getThreadsAccountsForUser(req, { socialhub_db: db });
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.accounts.length).toBe(1);
            expect(data.accounts[0].username).toBe("creator_threads");
            expect(data.accounts[0].access_token).toBeUndefined();
        });

        it("disconnectThreadsAccount removes account from D1", async () => {
            const db = createMockDb();
            db._store.threads_accounts.push({
                id: "th_rec_1",
                user_id: "user_test_1",
                threads_user_id: "777888",
                username: "creator_threads",
                access_token: "secret_token",
            });

            const req = new Request("http://localhost:8787/api/threads/disconnect", {
                method: "POST",
                headers: {
                    Cookie: "session_token=sess_valid_123",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ accountId: "777888" }),
            });

            const res = await disconnectThreadsAccount(req, { socialhub_db: db });
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.success).toBe(true);
            expect(db._store.threads_accounts.length).toBe(0);
        });

        it("handleThreadsPost publishes an organic text post and records it in D1 posts", async () => {
            const db = createMockDb();
            db._store.threads_accounts.push({
                id: "th_rec_1",
                user_id: "user_test_1",
                threads_user_id: "777888",
                username: "creator_threads",
                name: "Creator Name",
                access_token: "long_tok_60d",
                token_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
                updated_at: new Date().toISOString(),
            });

            globalThis.fetch = vi
                .fn()
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_text_1" }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_text_1", status: "FINISHED" }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "threads_media_555" }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "threads_media_555", permalink: "https://www.threads.net/@creator_threads/post/555" }),
                });

            const req = new Request("http://localhost:8787/api/threads/post", {
                method: "POST",
                headers: {
                    Cookie: "session_token=sess_valid_123",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    accountId: "777888",
                    text: "Launching our new Threads integration in SocialHub AI!",
                }),
            });

            const res = await handleThreadsPost(req, { socialhub_db: db });
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.type).toBe("text");
            expect(data.postId).toBe("threads_media_555");
            expect(data.permalink).toBe("https://www.threads.net/@creator_threads/post/555");
            expect(db._store.posts.length).toBe(1);
            expect(db._store.posts[0].channel).toBe("threads");
            expect(db._store.posts[0].post_id).toBe("threads_media_555");
        });

        it("handleThreadsPost uploads image to R2 when PUBLIC_BASE_URL is set and publishes IMAGE post", async () => {
            const db = createMockDb();
            db._store.threads_accounts.push({
                id: "th_rec_1",
                user_id: "user_test_1",
                threads_user_id: "777888",
                username: "creator_threads",
                name: "Creator Name",
                access_token: "long_tok_60d",
                token_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
                updated_at: new Date().toISOString(),
            });

            const mockR2 = {
                put: vi.fn().mockResolvedValue({}),
            };

            globalThis.fetch = vi
                .fn()
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_img_1" }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "container_img_1", status: "FINISHED" }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "threads_img_888" }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => ({ id: "threads_img_888", permalink: "https://www.threads.net/@creator_threads/post/888" }),
                });

            const formData = new FormData();
            formData.append("text", "Photo on Threads");
            formData.append("image", new Blob(["fake-img"], { type: "image/jpeg" }), "photo.jpg");

            const req = new Request("http://localhost:8787/api/threads/post", {
                method: "POST",
                headers: { Cookie: "session_token=sess_valid_123" },
                body: formData,
            });

            const res = await handleThreadsPost(req, {
                socialhub_db: db,
                socialhub_media: mockR2,
                PUBLIC_BASE_URL: "https://media.socialhub.example",
            });

            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.type).toBe("image");
            expect(data.savedToR2).toBe(true);
            expect(mockR2.put).toHaveBeenCalledTimes(1);
            expect(data.mediaUrl).toContain("https://media.socialhub.example/api/media/");
        });

        it("handleThreadsPost returns 401 when stored token is expired", async () => {
            const db = createMockDb();
            db._store.threads_accounts.push({
                id: "th_rec_1",
                user_id: "user_test_1",
                threads_user_id: "777888",
                username: "creator_threads",
                access_token: "expired_tok",
                token_expires_at: new Date(Date.now() - 3600_000).toISOString(),
            });

            const req = new Request("http://localhost:8787/api/threads/post", {
                method: "POST",
                headers: {
                    Cookie: "session_token=sess_valid_123",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ text: "Should fail because expired" }),
            });

            const res = await handleThreadsPost(req, { socialhub_db: db });
            expect(res.status).toBe(401);
            const data = await res.json();
            expect(data.success).toBe(false);
            expect(data.error).toContain("expired");
        });
    });
});
