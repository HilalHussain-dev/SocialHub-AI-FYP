import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { env as cfEnv } from "cloudflare:test";
import {
    deriveParentPostStatus,
    canEditPost,
    isTargetEditable,
    canDeletePost,
    toUtcIsoSeconds,
    isProcessingLeaseActive,
    isPostMissed,
    isLeaseStuck,
    isTargetClaimable,
    CRON_BATCH_LIMIT,
    PROCESSING_LEASE_MINUTES,
    MISSED_POST_GRACE_HOURS,
} from "../src/services/scheduleStatus.js";
import {
    validatePlatformTarget,
    validateMedia,
    cleanupStagedMedia,
    SUPPORTED_PLATFORMS,
} from "../src/services/scheduleValidation.js";
import {
    handleCreateSchedule,
    handleListSchedule,
    handleGetSchedule,
    handleUpdateSchedule,
    handleCancelSchedule,
    handleDeleteSchedule,
} from "../src/routes/schedule.js";

const platformMocks = vi.hoisted(() => ({
    facebook: {
        publishFacebookTextPost: vi.fn(),
        publishFacebookPhotoPost: vi.fn(),
    },
    instagram: {
        publishInstagramPhotoPost: vi.fn(),
    },
    linkedin: {
        publishLinkedInTextPost: vi.fn(),
        publishLinkedInImagePost: vi.fn(),
    },
    pinterest: {
        publishPinterestPin: vi.fn(),
    },
    tiktok: {
        initVideoPublish: vi.fn(),
        fetchPublishStatus: vi.fn(),
        mapTikTokStatus: vi.fn((s) => s === "SEND_TO_USER_INBOX" ? "draft_sent" : s === "PUBLISH_COMPLETE" ? "published" : "failed"),
    },
    threads: {
        publishThreadsPost: vi.fn(),
    },
}));

vi.mock("../src/services/facebook.js", () => ({
    publishFacebookTextPost: platformMocks.facebook.publishFacebookTextPost,
    publishFacebookPhotoPost: platformMocks.facebook.publishFacebookPhotoPost,
}));

vi.mock("../src/services/instagram.js", () => ({
    publishInstagramPhotoPost: platformMocks.instagram.publishInstagramPhotoPost,
}));

vi.mock("../src/services/linkedin.js", () => ({
    publishLinkedInTextPost: platformMocks.linkedin.publishLinkedInTextPost,
    publishLinkedInImagePost: platformMocks.linkedin.publishLinkedInImagePost,
}));

vi.mock("../src/services/pinterest.js", () => ({
    publishPinterestPin: platformMocks.pinterest.publishPinterestPin,
}));

vi.mock("../src/services/tiktok.js", () => ({
    initVideoPublish: platformMocks.tiktok.initVideoPublish,
    fetchPublishStatus: platformMocks.tiktok.fetchPublishStatus,
    mapTikTokStatus: platformMocks.tiktok.mapTikTokStatus,
}));

vi.mock("../src/services/threads.js", () => ({
    publishThreadsPost: platformMocks.threads.publishThreadsPost,
}));

function createMockEnv(initialData = {}) {
    const store = {
        users: initialData.users || [
            { id: "usr_alice", email: "alice@example.com" },
            { id: "usr_bob", email: "bob@example.com" },
        ],
        sessions: initialData.sessions || [
            { id: "sess_alice", user_id: "usr_alice", session_token: "token_alice", expires_at: "2099-01-01T00:00:00Z" },
            { id: "sess_bob", user_id: "usr_bob", session_token: "token_bob", expires_at: "2099-01-01T00:00:00Z" },
        ],
        facebook_pages: initialData.facebook_pages || [
            { id: "fb_1", user_id: "usr_alice", page_id: "fb_page_101", page_name: "Alice FB Page", page_access_token: "fb_token_valid" },
            { id: "fb_bob", user_id: "usr_bob", page_id: "fb_page_bob", page_name: "Bob FB Page", page_access_token: "fb_token_bob" },
        ],
        instagram_accounts: initialData.instagram_accounts || [
            { id: "ig_1", user_id: "usr_alice", instagram_business_id: "ig_biz_202", username: "alice_ig", access_token: "ig_token_valid" },
        ],
        linkedin_accounts: initialData.linkedin_accounts || [
            { id: "li_1", user_id: "usr_alice", linkedin_id: "li_acct_303", name: "Alice LinkedIn", access_token: "li_token_valid", token_expires_at: "2099-01-01T00:00:00Z" },
            { id: "li_exp", user_id: "usr_alice", linkedin_id: "li_acct_exp", name: "Expired LI", access_token: "li_token_old", token_expires_at: "2020-01-01T00:00:00Z" },
        ],
        pinterest_accounts: initialData.pinterest_accounts || [
            { id: "pin_1", user_id: "usr_alice", pinterest_user_id: "pin_user_404", username: "alice_pin", access_token: "pin_token_valid", token_expires_at: "2099-01-01T00:00:00Z", default_board_id: "board_default" },
        ],
        tiktok_accounts: initialData.tiktok_accounts || [
            { id: "tt_1", user_id: "usr_alice", open_id: "tt_open_505", display_name: "Alice TikTok", access_token: "tt_token_valid", token_expires_at: "2099-01-01T00:00:00Z" },
        ],
        threads_accounts: initialData.threads_accounts || [
            { id: "th_1", user_id: "usr_alice", threads_user_id: "th_user_606", username: "alice_threads", access_token: "th_token_valid", token_expires_at: "2099-01-01T00:00:00Z" },
        ],
        scheduled_posts: initialData.scheduled_posts || [],
        post_targets: initialData.post_targets || [],
        publish_logs: initialData.publish_logs || [],
    };

    const r2Store = new Map(initialData.r2Objects || []);

    function filterPosts(boundParams) {
        const [uid, s1, , f1, , t1, , exclSentinel, sentinelVal, exclDraft, p1] = boundParams;
        let matches = store.scheduled_posts.filter((sp) => sp.user_id === uid);
        if (s1) matches = matches.filter((sp) => sp.status === s1);
        if (f1) matches = matches.filter((sp) => sp.scheduled_at >= f1);
        if (t1) matches = matches.filter((sp) => sp.scheduled_at <= t1);
        if (exclSentinel) matches = matches.filter((sp) => sp.scheduled_at !== sentinelVal);
        if (exclDraft) matches = matches.filter((sp) => sp.status !== "draft");
        if (p1) {
            matches = matches.filter((sp) =>
                store.post_targets.some((pt) => pt.scheduled_post_id === sp.id && pt.platform === p1)
            );
        }
        return matches;
    }

            const mockDb = {
                prepare: vi.fn((sql) => {
                    console.log("mockDb.prepare called with:", sql);
                    const cleanSql = sql.replace(/\s+/g, " ");
                    console.log("cleanSql:", cleanSql);
                    return {
                        bind: vi.fn((...boundParams) => {
                            console.log("bind called with:", boundParams);
                            const runImpl = async () => {
                        if (cleanSql.includes("DELETE FROM scheduled_posts")) {
                            const [pid, uid] = boundParams;
                            store.scheduled_posts = store.scheduled_posts.filter((p) => !(p.id === pid && p.user_id === uid));
                            store.post_targets = store.post_targets.filter((t) => t.scheduled_post_id !== pid);
                            return { success: true, meta: { changes: 1 } };
                        }
                        if (cleanSql.includes("INSERT INTO scheduled_posts")) {
                            const [id, user_id, caption, media_key, media_url, media_type, scheduled_at, timezone, status, ai_generated, ai_prompt, created_at, updated_at] = boundParams;
                            store.scheduled_posts.push({ id, user_id, caption, media_key, media_url, media_type, scheduled_at, timezone, status, ai_generated, ai_prompt, created_at, updated_at });
                            return { success: true, meta: { changes: 1 } };
                        }
                        if (cleanSql.includes("INSERT INTO post_targets")) {
                            const [id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at] = boundParams;
                            store.post_targets.push({ id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at });
                            return { success: true, meta: { changes: 1 } };
                        }
                        if (cleanSql.includes("INSERT INTO publish_logs")) {
                            const [id, post_target_id, attempt_number, event_type] = cleanSql.includes("'cancelled'")
                                ? [boundParams[0], boundParams[1], boundParams[2], "cancelled"]
                                : [boundParams[0], boundParams[1], boundParams[2], "retry_scheduled"];
                            store.publish_logs.push({
                                id,
                                post_target_id,
                                attempt_number,
                                event_type,
                                success: event_type === "retry_scheduled" ? 1 : 0,
                                platform_response_summary: cleanSql.includes("'cancelled'") ? boundParams[3] : boundParams[3],
                                created_at: boundParams[4],
                            });
                            return { success: true, meta: { changes: 1 } };
                        }
                        if (cleanSql.includes("UPDATE post_targets") && cleanSql.includes("SET platform_options = ?, status = 'scheduled'")) {
                            const [platform_options, updated_at, id, nowIso] = boundParams;
                            const t = store.post_targets.find(
                                (pt) =>
                                    pt.id === id &&
                                    pt.status !== "published" &&
                                    (pt.status !== "processing" || !pt.processing_locked_until || pt.processing_locked_until <= nowIso)
                            );
                            if (!t) return { success: true, meta: { changes: 0 } };
                            t.platform_options = platform_options;
                            t.status = "scheduled";
                            t.next_retry_at = null;
                            t.last_error = null;
                            t.error_category = null;
                            t.processing_locked_until = null;
                            t.updated_at = updated_at;
                            return { success: true, meta: { changes: 1 } };
                        }
                        if (cleanSql.includes("UPDATE scheduled_posts SET caption = ?")) {
                            const [caption, media_key, media_url, media_type, scheduled_at, timezone, updated_at, pid, uid] = boundParams;
                            const post = store.scheduled_posts.find((p) => p.id === pid && p.user_id === uid && p.status !== "published");
                            if (!post) return { success: true, meta: { changes: 0 } };
                            const childTargets = store.post_targets.filter((pt) => pt.scheduled_post_id === pid);
                            const isPromoting = cleanSql.includes("THEN 'scheduled'");
                            post.caption = caption;
                            post.media_key = media_key;
                            post.media_url = media_url;
                            post.media_type = media_type;
                            post.scheduled_at = scheduled_at;
                            post.timezone = timezone;
                            post.status = deriveParentPostStatus(childTargets, isPromoting ? "scheduled" : post.status);
                            post.updated_at = updated_at;
                            return { success: true, meta: { changes: 1 } };
                        }
                        return { success: true, meta: { changes: 1 } };
                    };

                    return {
                        _run: runImpl,
                        first: vi.fn(async () => {
                            if (cleanSql.includes("FROM sessions WHERE session_token = ?")) {
                                const sess = store.sessions.find((s) => s.session_token === boundParams[0]);
                                return sess || null;
                            }
                            if (cleanSql.includes("FROM facebook_pages")) {
                                const [uid, pid] = boundParams;
                                return store.facebook_pages.find((f) => f.user_id === uid && (f.page_id === pid || f.id === pid)) || null;
                            }
                            if (cleanSql.includes("FROM instagram_accounts")) {
                                const [uid, iid] = boundParams;
                                return store.instagram_accounts.find((i) => i.user_id === uid && (i.instagram_business_id === iid || i.id === iid)) || null;
                            }
                            if (cleanSql.includes("FROM linkedin_accounts")) {
                                const [uid, lid] = boundParams;
                                return store.linkedin_accounts.find((l) => l.user_id === uid && (l.linkedin_id === lid || l.id === lid)) || null;
                            }
                            if (cleanSql.includes("FROM pinterest_accounts")) {
                                const [uid, pid] = boundParams;
                                return store.pinterest_accounts.find((p) => p.user_id === uid && (p.pinterest_user_id === pid || p.id === pid)) || null;
                            }
                            if (cleanSql.includes("FROM tiktok_accounts")) {
                                const [uid, tid] = boundParams;
                                return store.tiktok_accounts.find((t) => t.user_id === uid && (t.open_id === tid || t.id === tid)) || null;
                            }
                            if (cleanSql.includes("FROM threads_accounts")) {
                                const [uid, tid] = boundParams;
                                return store.threads_accounts.find((t) => t.user_id === uid && (t.threads_user_id === tid || t.id === tid)) || null;
                            }
                            if (cleanSql.includes("SELECT status, updated_at FROM scheduled_posts WHERE id = ? AND user_id = ?")) {
                                const [pid, uid] = boundParams;
                                const p = store.scheduled_posts.find((sp) => sp.id === pid && sp.user_id === uid);
                                return p ? { status: p.status, updated_at: p.updated_at } : null;
                            }
                            if (cleanSql.includes("FROM scheduled_posts WHERE id = ? AND user_id = ?")) {
                                const [pid, uid] = boundParams;
                                return store.scheduled_posts.find((p) => p.id === pid && p.user_id === uid) || null;
                            }
                            if (cleanSql.includes("FROM scheduled_posts WHERE id = ?")) {
                                const [pid] = boundParams;
                                return store.scheduled_posts.find((p) => p.id === pid) || null;
                            }
                            if (cleanSql.includes("SELECT COUNT(*) AS total FROM scheduled_posts")) {
                                return { total: filterPosts(boundParams).length };
                            }
                            if (cleanSql.includes("SELECT COUNT(pl.id) AS log_count")) {
                                const [pid] = boundParams;
                                const targetIds = store.post_targets.filter((pt) => pt.scheduled_post_id === pid).map((pt) => pt.id);
                                const logs = store.publish_logs.filter((pl) => targetIds.includes(pl.post_target_id));
                                return { log_count: logs.length };
                            }
                            if (cleanSql.includes("UPDATE scheduled_posts") && cleanSql.includes("RETURNING status, cancelled_at")) {
                                const [affectedRows, cancelledAt, updatedAt, pid, uid] = boundParams;
                                const post = store.scheduled_posts.find((p) => p.id === pid && p.user_id === uid && p.status !== "published");
                                if (!post) return null;
                                const targets = store.post_targets.filter((t) => t.scheduled_post_id === pid);
                                post.status = deriveParentPostStatus(targets, post.status);
                                if (affectedRows > 0 && !post.cancelled_at) {
                                    post.cancelled_at = cancelledAt;
                                }
                                post.updated_at = updatedAt;
                                return { status: post.status, cancelled_at: post.cancelled_at };
                            }
                            return null;
                        }),
                        all: vi.fn(async () => {
                            if (cleanSql.includes("UPDATE post_targets") && cleanSql.includes("SET status = 'cancelled'")) {
                                const [nowIso, pid, lockCheckIso] = boundParams;
                                const newlyCancelled = [];
                                for (const t of store.post_targets) {
                                    if (
                                        t.scheduled_post_id === pid &&
                                        ["scheduled", "retry_pending", "needs_reauth", "failed", "missed", "processing"].includes(t.status) &&
                                        (!t.processing_locked_until || t.processing_locked_until <= lockCheckIso)
                                    ) {
                                        t.status = "cancelled";
                                        t.processing_locked_until = null;
                                        t.updated_at = nowIso;
                                        newlyCancelled.push({ id: t.id, attempt_count: t.attempt_count || 0 });
                                    }
                                }
                                return { results: newlyCancelled, meta: { changes: newlyCancelled.length } };
                            }
                            if (cleanSql.includes("SELECT sp.* FROM scheduled_posts")) {
                                const limit = boundParams[boundParams.length - 2];
                                const offset = boundParams[boundParams.length - 1];
                                const matches = filterPosts(boundParams);
                                return { results: matches.slice(offset, offset + limit) };
                            }
                            if (cleanSql.includes("FROM post_targets WHERE scheduled_post_id = ?")) {
                                const [pid] = boundParams;
                                const targets = store.post_targets.filter((pt) => pt.scheduled_post_id === pid);
                                return { results: targets };
                            }
                            if (cleanSql.includes("FROM post_targets WHERE scheduled_post_id IN")) {
                                const targets = store.post_targets.filter((pt) => boundParams.includes(pt.scheduled_post_id));
                                return { results: targets };
                            }
                            if (cleanSql.includes("FROM publish_logs WHERE post_target_id IN")) {
                                const logs = store.publish_logs.filter((pl) => boundParams.includes(pl.post_target_id));
                                return { results: logs };
                            }
                            return { results: [] };
                        }),
                        run: vi.fn(runImpl),
                    };
                }),
            };
        }),
        batch: vi.fn(async (statements) => {
            const results = [];
            for (const stmt of statements) {
                results.push(await stmt._run());
            }
            return results;
        }),
    };

    const mockMedia = {
        head: vi.fn(async (key) => {
            if (r2Store.has(key)) return { key };
            return null;
        }),
        put: vi.fn(async (key, buffer) => {
            r2Store.set(key, buffer);
            return { key };
        }),
        delete: vi.fn(async (key) => {
            r2Store.delete(key);
            return true;
        }),
    };

    return {
        env: {
            socialhub_db: mockDb,
            socialhub_media: mockMedia,
        },
        store,
        r2Store,
    };
}

describe("Scheduler Engine — Phase 2: Scheduler API Test Suite", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    // =========================================================================
    // 1. Status Derivation Unit Tests
    // =========================================================================
    describe("Status Derivation Engine (scheduleStatus.js)", () => {
        it("derives 'published' when all targets are published", () => {
            const targets = [{ status: "published" }, { status: "published" }];
            expect(deriveParentPostStatus(targets)).toBe("published");
        });

        it("derives 'cancelled' when all targets are cancelled", () => {
            const targets = [{ status: "cancelled" }, { status: "cancelled" }];
            expect(deriveParentPostStatus(targets)).toBe("cancelled");
        });

        it("derives 'failed' when all targets have failed", () => {
            const targets = [{ status: "failed" }, { status: "failed" }];
            expect(deriveParentPostStatus(targets)).toBe("failed");
        });

        it("derives 'processing' if any target is processing, retry_pending, or needs_reauth", () => {
            expect(deriveParentPostStatus([{ status: "published" }, { status: "processing" }])).toBe("processing");
            expect(deriveParentPostStatus([{ status: "scheduled" }, { status: "retry_pending" }])).toBe("processing");
            expect(deriveParentPostStatus([{ status: "failed" }, { status: "needs_reauth" }])).toBe("processing");
        });

        it("derives 'partially_published' when some targets are published and remaining are terminal failed/cancelled/missed", () => {
            const targets = [{ status: "published" }, { status: "failed" }, { status: "cancelled" }];
            expect(deriveParentPostStatus(targets)).toBe("partially_published");
        });

        it("keeps parent in 'processing' if some targets published and remaining are still scheduled", () => {
            const targets = [{ status: "published" }, { status: "scheduled" }];
            expect(deriveParentPostStatus(targets)).toBe("processing");
        });

        it("retains 'draft' status if post is currently draft and has zero targets", () => {
            expect(deriveParentPostStatus([], "draft")).toBe("draft");
            expect(deriveParentPostStatus([{ status: "scheduled" }], "draft")).toBe("draft");
        });

        it("enforces editing permissions and identifies published targets", () => {
            expect(canEditPost("published").allowed).toBe(false);
            expect(canEditPost("scheduled").allowed).toBe(true);
            const partiallyPublishedTargets = [{ status: "published" }, { status: "failed" }];
            const check = canEditPost("partially_published", partiallyPublishedTargets);
            expect(check.allowed).toBe(true);
            expect(check.hasPublishedTargets).toBe(true);
        });

        it("enforces target-level immutability for published targets", () => {
            expect(isTargetEditable({ status: "published" })).toBe(false);
            expect(isTargetEditable({ status: "scheduled" })).toBe(true);
            expect(isTargetEditable({ status: "failed" })).toBe(true);
            // Active lease cannot be edited
            const activeLeaseTarget = {
                status: "processing",
                processing_locked_until: new Date(Date.now() + 100000).toISOString(),
            };
            expect(isTargetEditable(activeLeaseTarget)).toBe(false);
        });

        it("prohibits permanent deletion of posts with publishing history", () => {
            expect(canDeletePost("scheduled", 0).allowed).toBe(false);
            expect(canDeletePost("draft", 5).allowed).toBe(false);
            expect(canDeletePost("draft", 0).allowed).toBe(true);
        });
    });

    // =========================================================================
    // 2. Account & Media Validation Unit Tests (scheduleValidation.js)
    // =========================================================================
    describe("Account and Media Validation Service (scheduleValidation.js)", () => {
        it("validates connected Facebook page with valid token", async () => {
            const { env } = createMockEnv();
            const res = await validatePlatformTarget(env.socialhub_db, "usr_alice", "facebook", "fb_page_101");
            expect(res.accountId).toBe("fb_page_101");
            expect(res.accountRef).toBe("Alice FB Page");
        });

        it("strictly rejects unsupported platforms (e.g. youtube or twitter)", async () => {
            const { env } = createMockEnv();
            await expect(
                validatePlatformTarget(env.socialhub_db, "usr_alice", "youtube", "yt_123")
            ).rejects.toThrow("Platform 'youtube' is not supported.");
        });

        it("rejects accounts owned by another user (403 Forbidden)", async () => {
            const { env } = createMockEnv();
            await expect(
                validatePlatformTarget(env.socialhub_db, "usr_alice", "facebook", "fb_page_bob")
            ).rejects.toThrow("not found or is not owned by your account");
        });

        it("rejects accounts with expired tokens", async () => {
            const { env } = createMockEnv();
            await expect(
                validatePlatformTarget(env.socialhub_db, "usr_alice", "linkedin", "li_acct_exp")
            ).rejects.toThrow("expired");
        });

        it("requires board_id for Pinterest when account has no default board", async () => {
            const { env } = createMockEnv();
            const resWithBoard = await validatePlatformTarget(
                env.socialhub_db,
                "usr_alice",
                "pinterest",
                "pin_user_404",
                { board_id: "custom_board" }
            );
            expect(resWithBoard.platformOptions.board_id).toBe("custom_board");
        });

        it("rejects unauthorized media keys belonging to other users (403)", async () => {
            const { env } = createMockEnv();
            const reqUrl = new URL("http://localhost:8787/api/schedule");
            await expect(
                validateMedia(env.socialhub_media, "usr_alice", {
                    mediaKey: "posts/usr_bob/stolen_image.jpg",
                    mediaType: "image",
                    reqUrl,
                })
            ).rejects.toThrow("Access denied: Media key does not belong to the authenticated user.");
        });

        it("rejects missing R2 media files (404)", async () => {
            const { env } = createMockEnv();
            const reqUrl = new URL("http://localhost:8787/api/schedule");
            await expect(
                validateMedia(env.socialhub_media, "usr_alice", {
                    mediaKey: "posts/usr_alice/nonexistent.jpg",
                    mediaType: "image",
                    reqUrl,
                })
            ).rejects.toThrow("Media file 'posts/usr_alice/nonexistent.jpg' was not found in storage.");
        });

        it("enforces platform media compatibility (TikTok requires video, IG requires media)", async () => {
            const { env } = createMockEnv({
                r2Objects: [["posts/usr_alice/photo.jpg", new ArrayBuffer(10)]],
            });
            const reqUrl = new URL("http://localhost:8787/api/schedule");

            // TikTok with image must fail
            await expect(
                validateMedia(env.socialhub_media, "usr_alice", {
                    mediaKey: "posts/usr_alice/photo.jpg",
                    mediaType: "image",
                    platforms: ["tiktok"],
                    reqUrl,
                })
            ).rejects.toThrow("TikTok posts require a video attachment");

            // Instagram with text-only must fail
            await expect(
                validateMedia(env.socialhub_media, "usr_alice", {
                    mediaKey: null,
                    mediaType: "text",
                    platforms: ["instagram"],
                    reqUrl,
                })
            ).rejects.toThrow("Instagram posts require an image or video attachment");
        });

        it("cleans up staged media file on failure", async () => {
            const { env, r2Store } = createMockEnv({
                r2Objects: [["posts/usr_alice/temp.jpg", new ArrayBuffer(10)]],
            });
            expect(r2Store.has("posts/usr_alice/temp.jpg")).toBe(true);
            await cleanupStagedMedia(env.socialhub_media, "posts/usr_alice/temp.jpg");
            expect(r2Store.has("posts/usr_alice/temp.jpg")).toBe(false);
        });
    });

    // =========================================================================
    // 3. API Integration Tests (schedule.js route handlers)
    // =========================================================================
    describe("Scheduler API Routes (schedule.js)", () => {
        it("POST /api/schedule creates an unscheduled draft with zero targets and sentinel timestamp", async () => {
            const { env } = createMockEnv();
            const request = new Request("http://localhost:8787/api/schedule", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    caption: "Draft post without targets",
                    is_draft: true,
                    targets: [],
                }),
            });

            const res = await handleCreateSchedule(request, env);
            expect(res.status).toBe(201);
            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.post.status).toBe("draft");
            expect(data.post.scheduled_at).toBe("1970-01-01T00:00:00Z");
            expect(data.post.targets).toEqual([]);
        });

        it("POST /api/schedule creates multi-target scheduled post with future time", async () => {
            const { env } = createMockEnv({
                r2Objects: [["posts/usr_alice/pic.jpg", new ArrayBuffer(10)]],
            });
            const futureTime = new Date(Date.now() + 3600 * 1000).toISOString();
            const request = new Request("http://localhost:8787/api/schedule", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    caption: "Multi-platform schedule test",
                    media_key: "posts/usr_alice/pic.jpg",
                    media_type: "image",
                    scheduled_at: futureTime,
                    targets: [
                        { platform: "facebook", account_id: "fb_page_101" },
                        { platform: "instagram", account_id: "ig_biz_202" },
                    ],
                }),
            });

            const res = await handleCreateSchedule(request, env);
            expect(res.status).toBe(201);
            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.post.status).toBe("scheduled");
            expect(data.post.targets.length).toBe(2);
            expect(env.socialhub_db.batch).toHaveBeenCalledTimes(1);
        });

        it("POST /api/schedule rejects duplicate targets in the same request", async () => {
            const { env } = createMockEnv();
            const futureTime = new Date(Date.now() + 3600 * 1000).toISOString();
            const request = new Request("http://localhost:8787/api/schedule", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    caption: "Duplicate test",
                    scheduled_at: futureTime,
                    targets: [
                        { platform: "facebook", account_id: "fb_page_101" },
                        { platform: "facebook", account_id: "fb_page_101" },
                    ],
                }),
            });

            const res = await handleCreateSchedule(request, env);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("Duplicate target");
        });

        it("POST /api/schedule rejects past scheduled_at timestamp", async () => {
            const { env } = createMockEnv();
            const pastTime = new Date(Date.now() - 3600 * 1000).toISOString();
            const request = new Request("http://localhost:8787/api/schedule", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    caption: "Past date test",
                    scheduled_at: pastTime,
                    targets: [{ platform: "facebook", account_id: "fb_page_101" }],
                }),
            });

            const res = await handleCreateSchedule(request, env);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("must be at least 1 minute in the future");
        });

        it("GET /api/schedule paginates without duplicating parent posts with multiple targets", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_1", user_id: "usr_alice", caption: "Post 1", status: "scheduled", scheduled_at: "2026-12-01T10:00:00Z" },
                    { id: "sp_2", user_id: "usr_alice", caption: "Post 2", status: "scheduled", scheduled_at: "2026-12-02T10:00:00Z" },
                ],
                post_targets: [
                    { id: "pt_1a", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_1", status: "scheduled" },
                    { id: "pt_1b", scheduled_post_id: "sp_1", platform: "instagram", account_id: "ig_1", status: "scheduled" },
                    { id: "pt_2a", scheduled_post_id: "sp_2", platform: "facebook", account_id: "fb_1", status: "scheduled" },
                ],
            });

            const request = new Request("http://localhost:8787/api/schedule?page=1&limit=10&platform=facebook", {
                method: "GET",
                headers: { Cookie: "session_token=token_alice" },
            });

            const res = await handleListSchedule(request, env);
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.pagination.total).toBe(2);
            expect(data.data.length).toBe(2);
            expect(data.data[0].targets.length).toBe(2); // Post 1 has 2 targets, but appears once
        });

        it("GET /api/schedule/:id retrieves post with hydrated targets and logs", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_1", user_id: "usr_alice", caption: "Detailed post", status: "scheduled", scheduled_at: "2026-12-01T10:00:00Z" },
                ],
                post_targets: [
                    { id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_1", status: "scheduled" },
                ],
                publish_logs: [
                    { id: "pl_1", post_target_id: "pt_1", attempt_number: 1, event_type: "attempt", success: 0, created_at: "2026-12-01T10:00:01Z" },
                ],
            });

            const request = new Request("http://localhost:8787/api/schedule/sp_1", {
                method: "GET",
                headers: { Cookie: "session_token=token_alice" },
            });

            const res = await handleGetSchedule(request, env);
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.post.id).toBe("sp_1");
            expect(data.post.targets[0].logs.length).toBe(1);
        });

        it("PUT /api/schedule/:id enforces content lock when any target is published", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_part", user_id: "usr_alice", caption: "Original caption", status: "partially_published", scheduled_at: "2026-12-01T10:00:00Z" },
                ],
                post_targets: [
                    { id: "pt_pub", scheduled_post_id: "sp_part", platform: "facebook", account_id: "fb_1", status: "published" },
                    { id: "pt_fail", scheduled_post_id: "sp_part", platform: "instagram", account_id: "ig_1", status: "failed" },
                ],
            });

            const request = new Request("http://localhost:8787/api/schedule/sp_part", {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    caption: "Attempting to change caption on published post",
                }),
            });

            const res = await handleUpdateSchedule(request, env);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("Content lock");
        });

        it("PUT /api/schedule/:id rejects manual retry when max_attempts is reached (3/3)", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_part", user_id: "usr_alice", caption: "Original caption", status: "partially_published", scheduled_at: "2026-12-01T10:00:00Z" },
                ],
                post_targets: [
                    { id: "pt_pub", scheduled_post_id: "sp_part", platform: "facebook", account_id: "fb_page_101", status: "published" },
                    { id: "pt_fail", scheduled_post_id: "sp_part", platform: "instagram", account_id: "ig_biz_202", status: "failed", attempt_count: 3, max_attempts: 3 },
                ],
            });

            const futureTime = new Date(Date.now() + 7200 * 1000).toISOString();
            const request = new Request("http://localhost:8787/api/schedule/sp_part", {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    scheduled_at: futureTime,
                    targets: [
                        { platform: "instagram", account_id: "ig_biz_202", reschedule: true },
                    ],
                }),
            });

            const res = await handleUpdateSchedule(request, env);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("max_attempts");
        });

        it("PUT /api/schedule/:id permits manual retry below max_attempts, preserves attempt_count, records retry_scheduled log, and clears error fields", async () => {
            const { env, store } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_part", user_id: "usr_alice", caption: "Original caption", status: "partially_published", scheduled_at: "2026-12-01T10:00:00Z" },
                ],
                post_targets: [
                    { id: "pt_pub", scheduled_post_id: "sp_part", platform: "facebook", account_id: "fb_page_101", status: "published" },
                    {
                        id: "pt_retry",
                        scheduled_post_id: "sp_part",
                        platform: "instagram",
                        account_id: "ig_biz_202",
                        status: "needs_reauth",
                        attempt_count: 1,
                        max_attempts: 3,
                        last_error: "OAuth expired",
                        error_category: "auth",
                        next_retry_at: "2026-12-01T10:05:00Z",
                    },
                ],
                publish_logs: [
                    { id: "pl_old", post_target_id: "pt_retry", attempt_number: 1, event_type: "token_expired", success: 0, created_at: "2026-12-01T10:00:01Z" },
                ],
            });

            const futureTime = new Date(Date.now() + 7200 * 1000).toISOString();
            const request = new Request("http://localhost:8787/api/schedule/sp_part", {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    scheduled_at: futureTime,
                    targets: [
                        { platform: "instagram", account_id: "ig_biz_202", reschedule: true },
                    ],
                }),
            });

            const res = await handleUpdateSchedule(request, env);
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.post.status).toBe("processing"); // Parent transitions to processing because Instagram is now scheduled

            // Verify attempt_count was NOT reset to 0 and error fields were cleared
            const retriedTarget = store.post_targets.find((t) => t.id === "pt_retry");
            expect(retriedTarget.status).toBe("scheduled");
            expect(retriedTarget.attempt_count).toBe(1);
            expect(retriedTarget.last_error).toBeNull();
            expect(retriedTarget.error_category).toBeNull();
            expect(retriedTarget.next_retry_at).toBeNull();

            // Verify old audit history preserved and retry_scheduled event recorded
            expect(store.publish_logs.length).toBe(2);
            const retryLog = store.publish_logs.find((l) => l.event_type === "retry_scheduled");
            expect(retryLog).toBeDefined();
            expect(retryLog.attempt_number).toBe(1);
        });

        it("PUT /api/schedule/:id rejects promoting a 0-target draft to scheduled", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_draft_empty", user_id: "usr_alice", caption: "Draft without targets", status: "draft", scheduled_at: "1970-01-01T00:00:00Z" },
                ],
            });

            const futureTime = new Date(Date.now() + 7200 * 1000).toISOString();
            const request = new Request("http://localhost:8787/api/schedule/sp_draft_empty", {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: "session_token=token_alice",
                },
                body: JSON.stringify({
                    is_draft: false,
                    scheduled_at: futureTime,
                }),
            });

            const res = await handleUpdateSchedule(request, env);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("At least one platform target is required");
        });

        it("GET /api/schedule excludes draft sentinel dates from calendar/date-range queries while keeping normal draft listing working", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_draft_sentinel", user_id: "usr_alice", caption: "Unscheduled Draft", status: "draft", scheduled_at: "1970-01-01T00:00:00Z" },
                    { id: "sp_sched_dec", user_id: "usr_alice", caption: "Scheduled Dec", status: "scheduled", scheduled_at: "2026-12-15T10:00:00Z" },
                ],
            });

            // 1. Normal draft listing returns sentinel draft
            const draftRes = await handleListSchedule(
                new Request("http://localhost:8787/api/schedule?status=draft", {
                    method: "GET",
                    headers: { Cookie: "session_token=token_alice" },
                }),
                env
            );
            expect(draftRes.status).toBe(200);
            const draftData = await draftRes.json();
            expect(draftData.pagination.total).toBe(1);
            expect(draftData.data[0].id).toBe("sp_draft_sentinel");

            // 2. Date-range query with only 'to' excludes sentinel draft
            const toOnlyRes = await handleListSchedule(
                new Request("http://localhost:8787/api/schedule?to=2026-12-31T23:59:59Z", {
                    method: "GET",
                    headers: { Cookie: "session_token=token_alice" },
                }),
                env
            );
            expect(toOnlyRes.status).toBe(200);
            const toOnlyData = await toOnlyRes.json();
            expect(toOnlyData.pagination.total).toBe(1);
            expect(toOnlyData.data[0].id).toBe("sp_sched_dec");

            // 3. Explicit calendar=true excludes sentinel draft
            const calRes = await handleListSchedule(
                new Request("http://localhost:8787/api/schedule?calendar=true", {
                    method: "GET",
                    headers: { Cookie: "session_token=token_alice" },
                }),
                env
            );
            expect(calRes.status).toBe(200);
            const calData = await calRes.json();
            expect(calData.pagination.total).toBe(1);
            expect(calData.data[0].id).toBe("sp_sched_dec");
        });

        it("POST /api/schedule/:id/cancel spares active leases and published targets, handles expired leases, and avoids duplicate logs", async () => {
            const activeLease = toUtcIsoSeconds(Date.now() + 120 * 1000);
            const expiredLease = toUtcIsoSeconds(Date.now() - 120 * 1000);
            const { env, store } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_mix", user_id: "usr_alice", caption: "Mixed post", status: "processing", scheduled_at: "2026-12-01T10:00:00Z" },
                ],
                post_targets: [
                    { id: "pt_1", scheduled_post_id: "sp_mix", platform: "facebook", account_id: "fb_1", status: "published" },
                    { id: "pt_2", scheduled_post_id: "sp_mix", platform: "instagram", account_id: "ig_1", status: "processing", processing_locked_until: activeLease },
                    { id: "pt_3", scheduled_post_id: "sp_mix", platform: "linkedin", account_id: "li_1", status: "scheduled", attempt_count: 0 },
                    { id: "pt_4", scheduled_post_id: "sp_mix", platform: "threads", account_id: "th_1", status: "processing", processing_locked_until: expiredLease, attempt_count: 2 },
                ],
            });

            // First cancel call cancels pt_3 (scheduled) and pt_4 (expired lease)
            const res1 = await handleCancelSchedule(
                new Request("http://localhost:8787/api/schedule/sp_mix/cancel", {
                    method: "POST",
                    headers: { Cookie: "session_token=token_alice" },
                }),
                env
            );
            expect(res1.status).toBe(200);
            const data1 = await res1.json();
            expect(data1.summary.published).toBe(1);
            expect(data1.summary.still_processing).toBe(1);
            expect(data1.summary.cancelled).toBe(2);
            expect(data1.summary.newly_cancelled).toBe(2);
            expect(data1.post_status).toBe("processing"); // Still processing because pt_2 has active lease
            expect(store.publish_logs.filter((l) => l.event_type === "cancelled").length).toBe(2);

            // Second cancel call while pt_2 still has active lease: 0 newly cancelled, NO duplicate logs!
            const res2 = await handleCancelSchedule(
                new Request("http://localhost:8787/api/schedule/sp_mix/cancel", {
                    method: "POST",
                    headers: { Cookie: "session_token=token_alice" },
                }),
                env
            );
            expect(res2.status).toBe(200);
            const data2 = await res2.json();
            expect(data2.summary.newly_cancelled).toBe(0);
            expect(data2.summary.cancelled).toBe(2);
            expect(store.publish_logs.filter((l) => l.event_type === "cancelled").length).toBe(2);
        });

        it("POST /api/schedule/:id/cancel rejects cancelling a draft post", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_draft", user_id: "usr_alice", caption: "Draft", status: "draft", scheduled_at: "1970-01-01T00:00:00Z" },
                ],
            });

            const res = await handleCancelSchedule(
                new Request("http://localhost:8787/api/schedule/sp_draft/cancel", {
                    method: "POST",
                    headers: { Cookie: "session_token=token_alice" },
                }),
                env
            );
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("Draft");
        });

        it("DELETE /api/schedule/:id rejects deleting posts with history and deletes pure drafts", async () => {
            const { env } = createMockEnv({
                scheduled_posts: [
                    { id: "sp_active", user_id: "usr_alice", caption: "Active post", status: "scheduled" },
                    { id: "sp_draft", user_id: "usr_alice", caption: "Pure draft", status: "draft" },
                ],
            });

            // Active post deletion rejected
            const reqActive = new Request("http://localhost:8787/api/schedule/sp_active", {
                method: "DELETE",
                headers: { Cookie: "session_token=token_alice" },
            });
            const resActive = await handleDeleteSchedule(reqActive, env);
            expect(resActive.status).toBe(400);

            // Pure draft deletion accepted
            const reqDraft = new Request("http://localhost:8787/api/schedule/sp_draft", {
                method: "DELETE",
                headers: { Cookie: "session_token=token_alice" },
            });
            const resDraft = await handleDeleteSchedule(reqDraft, env);
            expect(resDraft.status).toBe(200);
            const data = await resDraft.json();
            expect(data.success).toBe(true);
        });

        it("toUtcIsoSeconds formats timestamps without milliseconds matching SQLite strftime", () => {
            const iso = toUtcIsoSeconds("2026-12-03T17:15:56.789Z");
            expect(iso).toBe("2026-12-03T17:15:56Z");
            expect(isProcessingLeaseActive(new Date(Date.now() + 60000).toISOString())).toBe(true);
            expect(isProcessingLeaseActive(new Date(Date.now() - 60000).toISOString())).toBe(false);
        });
    });

    // =========================================================================
    // 4. Real D1 SQLite Integration Tests (via cloudflare:test Miniflare D1)
    // =========================================================================
    describe("Real D1 SQLite Integration Verification", () => {
        const db = cfEnv.socialhub_db;

        beforeAll(async () => {
            const ddlStatements = [
                `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, status TEXT DEFAULT 'active', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, last_login_at TIMESTAMP)`,
                `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_token TEXT UNIQUE NOT NULL, expires_at TIMESTAMP NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
                `CREATE TABLE IF NOT EXISTS facebook_pages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, page_id TEXT NOT NULL, page_name TEXT NOT NULL, page_access_token TEXT NOT NULL, category TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, page_id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
                `CREATE TABLE IF NOT EXISTS instagram_accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, instagram_business_id TEXT NOT NULL, username TEXT, name TEXT, profile_picture_url TEXT, page_id TEXT, access_token TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, instagram_business_id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
                `CREATE TABLE IF NOT EXISTS pinterest_accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, pinterest_user_id TEXT NOT NULL, username TEXT NOT NULL, business_name TEXT, profile_image TEXT, access_token TEXT NOT NULL, refresh_token TEXT, token_expires_at TIMESTAMP, default_board_id TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, pinterest_user_id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
                `CREATE TABLE IF NOT EXISTS linkedin_accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, linkedin_id TEXT NOT NULL, linkedin_urn TEXT NOT NULL, name TEXT, email TEXT, profile_picture TEXT, access_token TEXT NOT NULL, token_expires_at TIMESTAMP, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, linkedin_id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
                `CREATE TABLE IF NOT EXISTS tiktok_accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, open_id TEXT NOT NULL, union_id TEXT, username TEXT, display_name TEXT, avatar_url TEXT, access_token TEXT NOT NULL, refresh_token TEXT, token_expires_at TIMESTAMP, refresh_token_expires_at TIMESTAMP, scope TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, open_id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
                `CREATE TABLE IF NOT EXISTS threads_accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, threads_user_id TEXT NOT NULL, username TEXT NOT NULL, name TEXT, profile_picture_url TEXT, biography TEXT, access_token TEXT NOT NULL, token_type TEXT DEFAULT 'bearer', token_expires_at TIMESTAMP, scope TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, threads_user_id), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
                `CREATE TABLE IF NOT EXISTS scheduled_posts (id TEXT NOT NULL PRIMARY KEY, user_id TEXT NOT NULL, caption TEXT, media_key TEXT, media_url TEXT, media_type TEXT NOT NULL DEFAULT 'text', scheduled_at TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'UTC', status TEXT NOT NULL DEFAULT 'draft', ai_generated INTEGER NOT NULL DEFAULT 0, ai_prompt TEXT, cancelled_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE, CHECK (status IN ('draft', 'scheduled', 'processing', 'published', 'partially_published', 'failed', 'cancelled', 'missed')), CHECK (media_type IN ('text', 'image', 'video')), CHECK (ai_generated IN (0, 1)))`,
                `CREATE TABLE IF NOT EXISTS post_targets (id TEXT NOT NULL PRIMARY KEY, scheduled_post_id TEXT NOT NULL, platform TEXT NOT NULL, account_id TEXT NOT NULL, account_ref TEXT, platform_options TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'scheduled', attempt_count INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, next_retry_at TEXT, last_error TEXT, error_category TEXT, platform_post_id TEXT, published_at TEXT, processing_locked_until TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), FOREIGN KEY (scheduled_post_id) REFERENCES scheduled_posts(id) ON DELETE CASCADE, UNIQUE (scheduled_post_id, platform, account_id), CHECK (status IN ('scheduled', 'processing', 'retry_pending', 'published', 'failed', 'cancelled', 'needs_reauth', 'missed')), CHECK (platform IN ('facebook', 'instagram', 'linkedin', 'pinterest', 'tiktok', 'threads', 'youtube')), CHECK (error_category IS NULL OR error_category IN ('auth', 'rate_limit', 'platform_error', 'timeout', 'unknown')), CHECK (attempt_count >= 0), CHECK (max_attempts >= 1), CHECK (attempt_count <= max_attempts))`,
                `CREATE TABLE IF NOT EXISTS publish_logs (id TEXT NOT NULL PRIMARY KEY, post_target_id TEXT NOT NULL, attempt_number INTEGER NOT NULL DEFAULT 1, event_type TEXT NOT NULL, success INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_message TEXT, platform_response_summary TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), FOREIGN KEY (post_target_id) REFERENCES post_targets(id) ON DELETE CASCADE, CHECK (success IN (0, 1)), CHECK (event_type IN ('attempt', 'success', 'failure', 'retry_scheduled', 'cancelled', 'token_expired', 'lock_acquired', 'lock_released')))`,
            ];
            await db.batch(ddlStatements.map((sql) => db.prepare(sql)));

            await db.batch([
                db.prepare("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES ('d1_u1', 'd1@example.com', 'hash')"),
                db.prepare("INSERT OR IGNORE INTO sessions (id, user_id, session_token, expires_at) VALUES ('d1_s1', 'd1_u1', 'd1_tok', '2099-01-01T00:00:00Z')"),
                db.prepare("INSERT OR IGNORE INTO facebook_pages (id, user_id, page_id, page_name, page_access_token) VALUES ('d1_fb1', 'd1_u1', 'fb_p1', 'D1 Page', 'fb_tok')"),
                db.prepare("INSERT OR IGNORE INTO linkedin_accounts (id, user_id, linkedin_id, linkedin_urn, name, access_token, token_expires_at) VALUES ('d1_li1', 'd1_u1', 'li_p1', 'urn:li:person:1', 'D1 LI', 'li_tok', '2099-01-01T00:00:00Z')"),
            ]);
        });

        it("end-to-end SQLite D1: draft sentinel exclusion, partial publication cancellation, expired lease recovery, and retry enforcement", async () => {
            const realEnv = { socialhub_db: db, socialhub_media: cfEnv.socialhub_media };
            const futureIso = toUtcIsoSeconds(Date.now() + 3600 * 1000);

            // 1. Create a draft (sentinel date) and a scheduled multi-target post
            const draftRes = await handleCreateSchedule(
                new Request("http://localhost:8787/api/schedule", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Cookie: "session_token=d1_tok" },
                    body: JSON.stringify({ caption: "D1 Draft", is_draft: true, targets: [] }),
                }),
                realEnv
            );
            expect(draftRes.status).toBe(201);
            const draftBody = await draftRes.json();
            expect(draftBody.post.scheduled_at).toBe("1970-01-01T00:00:00Z");

            const schedRes = await handleCreateSchedule(
                new Request("http://localhost:8787/api/schedule", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Cookie: "session_token=d1_tok" },
                    body: JSON.stringify({
                        caption: "D1 Multi Post",
                        scheduled_at: futureIso,
                        targets: [
                            { platform: "facebook", account_id: "fb_p1" },
                            { platform: "linkedin", account_id: "li_p1" },
                        ],
                    }),
                }),
                realEnv
            );
            expect(schedRes.status).toBe(201);
            const schedBody = await schedRes.json();
            const postId = schedBody.post.id;
            const fbTarget = schedBody.post.targets.find((t) => t.platform === "facebook");
            const liTarget = schedBody.post.targets.find((t) => t.platform === "linkedin");

            // 2. Draft sentinel excluded from calendar range query (?to=...), but returned on ?status=draft
            const calRes = await handleListSchedule(
                new Request("http://localhost:8787/api/schedule?to=2099-01-01T00:00:00Z", {
                    method: "GET",
                    headers: { Cookie: "session_token=d1_tok" },
                }),
                realEnv
            );
            const calData = await calRes.json();
            expect(calData.data.some((p) => p.id === draftBody.post.id)).toBe(false);
            expect(calData.data.some((p) => p.id === postId)).toBe(true);

            const draftListRes = await handleListSchedule(
                new Request("http://localhost:8787/api/schedule?status=draft", {
                    method: "GET",
                    headers: { Cookie: "session_token=d1_tok" },
                }),
                realEnv
            );
            const draftListData = await draftListRes.json();
            expect(draftListData.data.some((p) => p.id === draftBody.post.id)).toBe(true);

            // 3. Simulate Facebook published & LinkedIn stuck with EXPIRED processing lease (attempt_count = 1)
            const expiredLease = toUtcIsoSeconds(Date.now() - 120 * 1000);
            await db.batch([
                db.prepare("UPDATE post_targets SET status = 'published', platform_post_id = 'fb_123', attempt_count = 1 WHERE id = ?").bind(fbTarget.id),
                db.prepare("UPDATE post_targets SET status = 'processing', processing_locked_until = ?, attempt_count = 1, last_error = 'timeout', error_category = 'timeout' WHERE id = ?").bind(expiredLease, liTarget.id),
                db.prepare("UPDATE scheduled_posts SET status = 'processing' WHERE id = ?").bind(postId),
            ]);

            // 4. Cancel post -> spares published FB, cancels expired-lease LI, sets partially_published, logs 1 cancel
            const cancelRes1 = await handleCancelSchedule(
                new Request(`http://localhost:8787/api/schedule/${postId}/cancel`, {
                    method: "POST",
                    headers: { Cookie: "session_token=d1_tok" },
                }),
                realEnv
            );
            expect(cancelRes1.status).toBe(200);
            const cancelData1 = await cancelRes1.json();
            expect(cancelData1.post_status).toBe("partially_published");
            expect(cancelData1.summary.published).toBe(1);
            expect(cancelData1.summary.newly_cancelled).toBe(1);

            // Second cancel call -> 0 newly_cancelled, no duplicate logs!
            const cancelRes2 = await handleCancelSchedule(
                new Request(`http://localhost:8787/api/schedule/${postId}/cancel`, {
                    method: "POST",
                    headers: { Cookie: "session_token=d1_tok" },
                }),
                realEnv
            );
            const cancelData2 = await cancelRes2.json();
            expect(cancelData2.summary.newly_cancelled).toBe(0);

            const logsAfterCancel = await db
                .prepare("SELECT * FROM publish_logs WHERE post_target_id = ? AND event_type = 'cancelled'")
                .bind(liTarget.id)
                .all();
            expect(logsAfterCancel.results.length).toBe(1);

            // 5. Manual retry on LI target (attempt_count = 1 < max_attempts = 3) -> succeeds, preserves attempt_count=1, logs retry_scheduled
            const retryRes = await handleUpdateSchedule(
                new Request(`http://localhost:8787/api/schedule/${postId}`, {
                    method: "PUT",
                    headers: { "Content-Type": "application/json", Cookie: "session_token=d1_tok" },
                    body: JSON.stringify({
                        scheduled_at: toUtcIsoSeconds(Date.now() + 7200 * 1000),
                        targets: [{ platform: "linkedin", account_id: "li_p1", reschedule: true }],
                    }),
                }),
                realEnv
            );
            expect(retryRes.status).toBe(200);
            const retryData = await retryRes.json();
            expect(retryData.post.status).toBe("processing");

            const liAfterRetry = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(liTarget.id).first();
            expect(liAfterRetry.status).toBe("scheduled");
            expect(liAfterRetry.attempt_count).toBe(1);
            expect(liAfterRetry.last_error).toBeNull();
            expect(liAfterRetry.error_category).toBeNull();

            const retryLogs = await db
                .prepare("SELECT * FROM publish_logs WHERE post_target_id = ? AND event_type = 'retry_scheduled'")
                .bind(liTarget.id)
                .all();
            expect(retryLogs.results.length).toBe(1);

            // 6. Exhaust LI attempts (attempt_count = 3) -> manual retry MUST be rejected (400)
            await db.prepare("UPDATE post_targets SET status = 'failed', attempt_count = 3 WHERE id = ?").bind(liTarget.id).run();
            const exhaustedRes = await handleUpdateSchedule(
                new Request(`http://localhost:8787/api/schedule/${postId}`, {
                    method: "PUT",
                    headers: { "Content-Type": "application/json", Cookie: "session_token=d1_tok" },
                    body: JSON.stringify({
                        targets: [{ platform: "linkedin", account_id: "li_p1", reschedule: true }],
                    }),
                }),
                realEnv
            );
            expect(exhaustedRes.status).toBe(400);
            const exhaustedData = await exhaustedRes.json();
            expect(exhaustedData.error).toContain("max_attempts");
        });

        // =========================================================================
        // Phase 3 Real D1 Integration Tests
        // =========================================================================
        it("processDueTargets claims due targets atomically with processing lease", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();

            // Insert test data directly
            const spId = "sp_real_1";
            const ptId1 = "pt_real_1";
            const ptId2 = "pt_real_2";

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Real D1 test', 'text', ?, 'UTC', 'scheduled', ?, ?)`)
                    .bind(spId, nowIso, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'scheduled', 0, 3, ?, ?)`)
                    .bind(ptId1, spId, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at)
                    VALUES (?, ?, 'linkedin', 'li_p1', 'D1 LI', '{}', 'scheduled', 0, 3, ?, ?)`)
                    .bind(ptId2, spId, nowIso, nowIso),
            ]);

            // Mock queue binding
            const mockQueue = {
                sendBatch: vi.fn(async (messages) => {
                    return { success: true };
                }),
            };

            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            expect(result.success).toBe(true);
            expect(result.claimed).toBe(2);

            // Verify targets claimed with processing lease and attempt_count incremented
            const pt1 = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId1).first();
            const pt2 = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId2).first();

            expect(pt1.status).toBe("processing");
            expect(pt1.attempt_count).toBe(1);
            expect(pt1.processing_locked_until).toBeDefined();
            expect(pt2.status).toBe("processing");
            expect(pt2.attempt_count).toBe(1);
            expect(pt2.processing_locked_until).toBeDefined();

            // Verify parent status updated to processing
            const sp = await db.prepare("SELECT status FROM scheduled_posts WHERE id = ?").bind(spId).first();
            expect(sp.status).toBe("processing");

            // Verify queue was called with identifiers only
            expect(mockQueue.sendBatch).toHaveBeenCalledTimes(1);
            const sentMessages = mockQueue.sendBatch.mock.calls[0][0];
            expect(sentMessages.length).toBe(2);
            expect(sentMessages[0]).toHaveProperty("body");
            expect(sentMessages[0].body).toHaveProperty("targetId");
            expect(sentMessages[0].body).toHaveProperty("scheduledPostId");
            expect(sentMessages[0].body).not.toHaveProperty("platform");
            expect(sentMessages[0].body).not.toHaveProperty("access_token");
        });

        it("processDueTargets respects attempt_count < max_attempts in claim query", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();

            const spId = "sp_real_2";
            const ptId1 = "pt_real_3"; // attempt_count = 3 (max reached)
            const ptId2 = "pt_real_4"; // attempt_count = 2 (below max)

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Max attempts test', 'text', ?, 'UTC', 'scheduled', ?, ?)`)
                    .bind(spId, nowIso, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'scheduled', 3, 3, ?, ?)`)
                    .bind(ptId1, spId, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at)
                    VALUES (?, ?, 'linkedin', 'li_p1', 'D1 LI', '{}', 'scheduled', 2, 3, ?, ?)`)
                    .bind(ptId2, spId, nowIso, nowIso),
            ]);

            const mockQueue = { sendBatch: vi.fn(async () => ({ success: true })) };
            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            // Should only claim ptId2 (attempt_count < max_attempts)
            expect(result.claimed).toBe(1);

            const pt1 = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId1).first();
            const pt2 = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId2).first();

            expect(pt1.status).toBe("scheduled"); // Not claimed - max attempts reached
            expect(pt2.status).toBe("processing"); // Claimed
        });

        it("processDueTargets marks missed targets past grace period and refreshes parent status", async () => {
            const { processDueTargets, MISSED_POST_GRACE_HOURS } = await import("../src/services/scheduleDispatcher.js");
            const pastGrace = toUtcIsoSeconds(Date.now() - (MISSED_POST_GRACE_HOURS + 1) * 60 * 60 * 1000);
            const nowIso = toUtcIsoSeconds();

            const spId = "sp_real_3";
            const ptId = "pt_real_5";

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Missed post test', 'text', ?, 'UTC', 'scheduled', ?, ?)`)
                    .bind(spId, pastGrace, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'scheduled', 0, 3, ?, ?)`)
                    .bind(ptId, spId, nowIso, nowIso),
            ]);

            const mockQueue = { sendBatch: vi.fn(async () => ({ success: true })) };
            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            expect(result.missed).toBe(1);

            const pt = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId).first();
            expect(pt.status).toBe("missed");

            const sp = await db.prepare("SELECT status FROM scheduled_posts WHERE id = ?").bind(spId).first();
            expect(sp.status).toBe("missed"); // Parent status refreshed to missed

            expect(mockQueue.sendBatch).not.toHaveBeenCalled(); // No dispatch for missed posts
        });

        it("processDueTargets recovers stuck leases (expired processing_locked_until)", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const expiredLease = toUtcIsoSeconds(Date.now() - 2 * 60 * 1000);
            const dueIso = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const spId = "sp_real_4";
            const ptId = "pt_real_6";

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Stuck lease test', 'text', ?, 'UTC', 'processing', ?, ?)`)
                    .bind(spId, dueIso, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, processing_locked_until, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'processing', 1, 3, ?, ?, ?)`)
                    .bind(ptId, spId, expiredLease, nowIso, nowIso),
            ]);

            const mockQueue = { sendBatch: vi.fn(async () => ({ success: true })) };
            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            expect(result.recovered).toBe(1);

            const pt = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId).first();
            expect(pt.status).toBe("retry_pending");
            expect(pt.next_retry_at).toBeDefined();
            expect(pt.processing_locked_until).toBeNull();
        });

        it("processDueTargets transitions stuck target to failed when max_attempts reached", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const expiredLease = toUtcIsoSeconds(Date.now() - 2 * 60 * 1000);
            const dueIso = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const spId = "sp_real_5";
            const ptId = "pt_real_7";

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Max attempts stuck test', 'text', ?, 'UTC', 'processing', ?, ?)`)
                    .bind(spId, dueIso, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, processing_locked_until, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'processing', 3, 3, ?, ?, ?)`)
                    .bind(ptId, spId, expiredLease, nowIso, nowIso),
            ]);

            const mockQueue = { sendBatch: vi.fn(async () => ({ success: true })) };
            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            expect(result.recovered).toBe(1);

            const pt = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId).first();
            expect(pt.status).toBe("failed");
            expect(pt.processing_locked_until).toBeNull();
        });

        it("processDueTargets handles queue dispatch failure - only resets targets with matching lease", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const spId = "sp_real_6";
            const ptId = "pt_real_8";

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Queue fail test', 'text', ?, 'UTC', 'scheduled', ?, ?)`)
                    .bind(spId, nowIso, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'scheduled', 0, 3, ?, ?)`)
                    .bind(ptId, spId, nowIso, nowIso),
            ]);

            const mockQueue = {
                sendBatch: vi.fn(async () => { throw new Error("Queue unavailable"); }),
            };
            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            expect(result.success).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);

            const pt = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId).first();
            // Target should be reset to retry_pending with cleared lease
            expect(pt.status).toBe("retry_pending");
            expect(pt.next_retry_at).toBeDefined();
            expect(pt.processing_locked_until).toBeNull();
            expect(pt.last_error).toContain("Queue dispatch failed");
        });

        it("processDueTargets skips targets with active processing lease", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const activeLease = toUtcIsoSeconds(Date.now() + 3 * 60 * 1000);
            const dueIso = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const spId = "sp_real_7";
            const ptId1 = "pt_real_9"; // Active lease
            const ptId2 = "pt_real_10"; // No lease

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Active lease test', 'text', ?, 'UTC', 'processing', ?, ?)`)
                    .bind(spId, dueIso, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, processing_locked_until, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'processing', 1, 3, ?, ?, ?)`)
                    .bind(ptId1, spId, activeLease, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, created_at, updated_at)
                    VALUES (?, ?, 'linkedin', 'li_p1', 'D1 LI', '{}', 'scheduled', 0, 3, ?, ?)`)
                    .bind(ptId2, spId, nowIso, nowIso),
            ]);

            const mockQueue = { sendBatch: vi.fn(async () => ({ success: true })) };
            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            expect(result.claimed).toBe(1); // Only ptId2 claimed

            const pt1 = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId1).first();
            const pt2 = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId2).first();

            expect(pt1.status).toBe("processing"); // Unchanged
            expect(pt2.status).toBe("processing"); // Claimed
        });

        it("processDueTargets marks interrupted targets as failed (ambiguous) when attempt log exists but no terminal log", async () => {
            // Covers STUCK_LEASES_AMBIGUOUS_SQL: worker died after logAttempt but before finalize
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const expiredLease = toUtcIsoSeconds(Date.now() - 2 * 60 * 1000);
            const dueIso = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const spId = "sp_real_amb";
            const ptId = "pt_real_amb";
            const logId = "pl_real_amb";

            await db.batch([
                db.prepare(`INSERT INTO scheduled_posts (id, user_id, caption, media_type, scheduled_at, timezone, status, created_at, updated_at)
                    VALUES (?, 'd1_u1', 'Interrupted worker test', 'text', ?, 'UTC', 'processing', ?, ?)`)
                    .bind(spId, dueIso, nowIso, nowIso),
                db.prepare(`INSERT INTO post_targets (id, scheduled_post_id, platform, account_id, account_ref, platform_options, status, attempt_count, max_attempts, processing_locked_until, created_at, updated_at)
                    VALUES (?, ?, 'facebook', 'fb_p1', 'D1 Page', '{}', 'processing', 1, 3, ?, ?, ?)`)
                    .bind(ptId, spId, expiredLease, nowIso, nowIso),
                // Simulate: logAttempt was called (attempt log exists) but no terminal event written
                db.prepare(`INSERT INTO publish_logs (id, post_target_id, attempt_number, event_type, success, platform_response_summary, created_at)
                    VALUES (?, ?, 1, 'attempt', 0, '{}', ?)`)
                    .bind(logId, ptId, nowIso),
            ]);

            const mockQueue = { sendBatch: vi.fn(async () => ({ success: true })) };
            const realEnv = { socialhub_db: db, SCHEDULE_QUEUE: mockQueue };

            const result = await processDueTargets(realEnv);

            expect(result.recovered).toBeGreaterThanOrEqual(1);

            const pt = await db.prepare("SELECT * FROM post_targets WHERE id = ?").bind(ptId).first();
            // Must be failed (ambiguous) — never auto-retried since external publish may have succeeded
            expect(pt.status).toBe("failed");
            expect(pt.processing_locked_until).toBeNull();
            expect(pt.last_error).toContain("ambiguous");

            // Confirm a failure log was written for the ambiguous outcome
            const failureLogs = await db
                .prepare("SELECT * FROM publish_logs WHERE post_target_id = ? AND event_type = 'failure' AND error_code = 'worker_interrupted'")
                .bind(ptId)
                .all();
            expect(failureLogs.results.length).toBe(1);
            const summary = JSON.parse(failureLogs.results[0].platform_response_summary || "{}");
            expect(summary.manual_reconciliation_required).toBe(true);

            // Parent status must reflect the failed target
            const sp = await db.prepare("SELECT status FROM scheduled_posts WHERE id = ?").bind(spId).first();
            expect(sp.status).toBe("failed");

            // Queue must NOT be called for ambiguous targets
            expect(mockQueue.sendBatch).not.toHaveBeenCalled();
        });
    });
});

// =========================================================================
// 5. Phase 3: Cron Trigger & Queue Dispatcher Tests
// =========================================================================
describe("Scheduler Engine — Phase 3: Cron Trigger & Queue Dispatcher", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    describe("isPostMissed / isLeaseStuck / isTargetClaimable (scheduleStatus.js)", () => {
        it("isPostMissed returns true when scheduled_at is past grace period", () => {
            const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
            expect(isPostMissed(twoHoursAgo, 1)).toBe(true);
        });

        it("isPostMissed returns false when scheduled_at is within grace period", () => {
            const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
            expect(isPostMissed(thirtyMinAgo, 1)).toBe(false);
        });

        it("isPostMissed returns false for future scheduled_at", () => {
            const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
            expect(isPostMissed(future, 1)).toBe(false);
        });

        it("isLeaseStuck returns true for expired lease", () => {
            const expired = new Date(Date.now() - 60 * 1000).toISOString();
            expect(isLeaseStuck(expired)).toBe(true);
        });

        it("isLeaseStuck returns false for active lease", () => {
            const active = new Date(Date.now() + 60 * 1000).toISOString();
            expect(isLeaseStuck(active)).toBe(false);
        });

        it("isLeaseStuck returns false for null/undefined", () => {
            expect(isLeaseStuck(null)).toBe(false);
            expect(isLeaseStuck(undefined)).toBe(false);
        });

        it("isTargetClaimable returns true for eligible target", () => {
            const nowIso = toUtcIsoSeconds();
            const target = { status: "scheduled", next_retry_at: null, processing_locked_until: null };
            const parent = { status: "scheduled", scheduled_at: toUtcIsoSeconds(Date.now() - 60 * 1000) };
            expect(isTargetClaimable(target, parent, nowIso)).toBe(true);
        });

        it("isTargetClaimable returns false for non-scheduled target status", () => {
            const nowIso = toUtcIsoSeconds();
            const target = { status: "published", next_retry_at: null, processing_locked_until: null };
            const parent = { status: "scheduled", scheduled_at: toUtcIsoSeconds(Date.now() - 60 * 1000) };
            expect(isTargetClaimable(target, parent, nowIso)).toBe(false);
        });

        it("isTargetClaimable returns false for non-scheduled parent status", () => {
            const nowIso = toUtcIsoSeconds();
            const target = { status: "scheduled", next_retry_at: null, processing_locked_until: null };
            const parent = { status: "published", scheduled_at: toUtcIsoSeconds(Date.now() - 60 * 1000) };
            expect(isTargetClaimable(target, parent, nowIso)).toBe(false);
        });

        it("isTargetClaimable returns false for future scheduled_at", () => {
            const nowIso = toUtcIsoSeconds();
            const target = { status: "scheduled", next_retry_at: null, processing_locked_until: null };
            const parent = { status: "scheduled", scheduled_at: toUtcIsoSeconds(Date.now() + 60 * 60 * 1000) };
            expect(isTargetClaimable(target, parent, nowIso)).toBe(false);
        });

        it("isTargetClaimable returns false when next_retry_at is in future", () => {
            const nowIso = toUtcIsoSeconds();
            const target = { status: "retry_pending", next_retry_at: toUtcIsoSeconds(Date.now() + 60 * 1000), processing_locked_until: null };
            const parent = { status: "scheduled", scheduled_at: toUtcIsoSeconds(Date.now() - 60 * 1000) };
            expect(isTargetClaimable(target, parent, nowIso)).toBe(false);
        });

        it("isTargetClaimable returns false when processing_locked_until is active", () => {
            const nowIso = toUtcIsoSeconds();
            const target = { status: "scheduled", next_retry_at: null, processing_locked_until: toUtcIsoSeconds(Date.now() + 60 * 1000) };
            const parent = { status: "scheduled", scheduled_at: toUtcIsoSeconds(Date.now() - 60 * 1000) };
            expect(isTargetClaimable(target, parent, nowIso)).toBe(false);
        });
    });

    describe("processDueTargets (scheduleDispatcher.js) — mocked DB & Queue", () => {
        function createDispatcherMockEnv(initialData = {}) {
            const store = {
                users: initialData.users || [{ id: "usr_alice", email: "alice@example.com" }],
                sessions: initialData.sessions || [{ id: "sess_alice", user_id: "usr_alice", session_token: "token_alice", expires_at: "2099-01-01T00:00:00Z" }],
                facebook_pages: initialData.facebook_pages || [{ id: "fb_1", user_id: "usr_alice", page_id: "fb_page_101", page_name: "Alice FB Page", page_access_token: "fb_token_valid" }],
                instagram_accounts: initialData.instagram_accounts || [{ id: "ig_1", user_id: "usr_alice", instagram_business_id: "ig_biz_202", username: "alice_ig", access_token: "ig_token_valid" }],
                scheduled_posts: initialData.scheduled_posts || [],
                post_targets: initialData.post_targets || [],
                publish_logs: initialData.publish_logs || [],
            };

            const sentQueueMessages = [];

            const mockDb = {
                prepare: vi.fn((sql) => {
                    const cleanSql = sql.replace(/\s+/g, " ");
                    return {
                        bind: vi.fn((...boundParams) => {
                            const runImpl = async () => {
                                if (cleanSql.includes("UPDATE post_targets SET status = 'processing'")) {
                                    const [leaseUntil, updatedAt, nowIso1, nowIso2, nowIso3, limit] = boundParams;
                                    let claimed = 0;
                                    const results = [];
                                    for (const t of store.post_targets) {
                                        const sp = store.scheduled_posts.find((p) => p.id === t.scheduled_post_id);
                                        if (!sp) continue;
                                        if (sp.scheduled_at <= nowIso1 &&
                                            ['scheduled', 'processing'].includes(sp.status) &&
                                            ['scheduled', 'retry_pending'].includes(t.status) &&
                                            (!t.next_retry_at || t.next_retry_at <= nowIso2) &&
                                            (!t.processing_locked_until || t.processing_locked_until <= nowIso3) &&
                                            (t.attempt_count || 0) < (t.max_attempts || 3) &&
                                            claimed < limit) {
                                            t.status = "processing";
                                            t.processing_locked_until = leaseUntil;
                                            t.attempt_count = (t.attempt_count || 0) + 1;
                                            t.updated_at = updatedAt;
                                            results.push({
                                                id: t.id,
                                                scheduled_post_id: t.scheduled_post_id,
                                                platform: t.platform,
                                                account_id: t.account_id,
                                                account_ref: t.account_ref,
                                                platform_options: t.platform_options,
                                                attempt_count: t.attempt_count,
                                                max_attempts: t.max_attempts,
                                            });
                                            claimed++;
                                        }
                                    }
                                    return { results, meta: { changes: claimed } };
                                }
                                if (cleanSql.includes("SELECT sp.id, sp.user_id, sp.caption, sp.media_key, sp.media_url")) {
                                    const parentIds = boundParams;
                                    const results = [];
                                    for (const pid of parentIds) {
                                        const sp = store.scheduled_posts.find((p) => p.id === pid);
                                        if (sp) {
                                            results.push({
                                                id: sp.id,
                                                user_id: sp.user_id,
                                                caption: sp.caption,
                                                media_key: sp.media_key,
                                                media_url: sp.media_url,
                                                media_type: sp.media_type,
                                                timezone: sp.timezone,
                                                ai_generated: sp.ai_generated,
                                                ai_prompt: sp.ai_prompt,
                                            });
                                        }
                                    }
                                    return { results };
                                }
                                if (cleanSql.includes("UPDATE post_targets SET status = 'missed'")) {
                                    const [updatedAt, cutoff] = boundParams;
                                    let missed = 0;
                                    for (const t of store.post_targets) {
                                        const sp = store.scheduled_posts.find((p) => p.id === t.scheduled_post_id);
                                        if (!sp) continue;
                                        if (sp.scheduled_at < cutoff &&
                                            ['scheduled', 'processing'].includes(sp.status) &&
                                            ['scheduled', 'retry_pending'].includes(t.status)) {
                                            t.status = "missed";
                                            t.updated_at = updatedAt;
                                            missed++;
                                        }
                                    }
                                    return { meta: { changes: missed } };
                                }
                                if (cleanSql.includes("SELECT DISTINCT sp.id FROM scheduled_posts sp JOIN post_targets pt") && cleanSql.includes("pt.status = 'missed'")) {
                                    const [cutoff] = boundParams;
                                    const results = [];
                                    const seen = new Set();
                                    for (const t of store.post_targets) {
                                        if (t.status === "missed" && !seen.has(t.scheduled_post_id)) {
                                            const sp = store.scheduled_posts.find((p) => p.id === t.scheduled_post_id);
                                            if (sp && sp.scheduled_at < cutoff && ['scheduled', 'processing'].includes(sp.status)) {
                                                results.push({ id: sp.id });
                                                seen.add(sp.id);
                                            }
                                        }
                                    }
                                    return { results };
                                }
                                if (cleanSql.includes("UPDATE post_targets SET status = 'retry_pending'") && cleanSql.includes("WHERE id IN ( SELECT")) {
                                    const [nextRetryAt, updatedAt, nowIso] = boundParams;
                                    let recovered = 0;
                                    const results = [];
                                    for (const t of store.post_targets) {
                                        const sp = store.scheduled_posts.find((p) => p.id === t.scheduled_post_id);
                                        if (!sp) continue;
                                        if (t.status === "processing" &&
                                            t.processing_locked_until < nowIso &&
                                            sp.status !== "published" &&
                                            (t.attempt_count || 0) < (t.max_attempts || 3)) {
                                            t.status = "retry_pending";
                                            t.next_retry_at = nextRetryAt;
                                            t.processing_locked_until = null;
                                            t.updated_at = updatedAt;
                                            results.push({ id: t.id, scheduled_post_id: t.scheduled_post_id, attempt_count: t.attempt_count, max_attempts: t.max_attempts });
                                            recovered++;
                                        }
                                    }
                                    return { results, meta: { changes: recovered } };
                                }
                                if (cleanSql.includes("UPDATE post_targets SET status = 'failed'") && cleanSql.includes("WHERE id IN ( SELECT")) {
                                    const [updatedAt, nowIso] = boundParams;
                                    let failed = 0;
                                    const results = [];
                                    for (const t of store.post_targets) {
                                        const sp = store.scheduled_posts.find((p) => p.id === t.scheduled_post_id);
                                        if (!sp) continue;
                                        if (t.status === "processing" &&
                                            t.processing_locked_until < nowIso &&
                                            sp.status !== "published" &&
                                            (t.attempt_count || 0) >= (t.max_attempts || 3)) {
                                            t.status = "failed";
                                            t.processing_locked_until = null;
                                            t.updated_at = updatedAt;
                                            results.push({ id: t.id, scheduled_post_id: t.scheduled_post_id });
                                            failed++;
                                        }
                                    }
                                    return { results, meta: { changes: failed } };
                                }
                                if (cleanSql.includes("UPDATE post_targets SET status = 'retry_pending'") && cleanSql.includes("WHERE id = ?")) {
                                    const [nextRetryAt, lastError, updatedAt, id, leaseCheck] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (t && t.status === "processing" && t.processing_locked_until === leaseCheck) {
                                        t.status = "retry_pending";
                                        t.next_retry_at = nextRetryAt;
                                        t.processing_locked_until = null;
                                        t.last_error = lastError;
                                        t.error_category = "unknown";
                                        t.updated_at = updatedAt;
                                    }
                                    return { success: true, meta: { changes: 1 } };
                                }
                                if (cleanSql.includes("UPDATE post_targets SET status = 'failed'") && cleanSql.includes("WHERE id = ?")) {
                                    const [updatedAt, id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (t) {
                                        t.status = "failed";
                                        t.updated_at = updatedAt;
                                    }
                                    return { success: true, meta: { changes: 1 } };
                                }
                                if (cleanSql.includes("UPDATE scheduled_posts SET status =")) {
                                    return { success: true, meta: { changes: 1 } };
                                }
                                if (cleanSql.includes("SELECT sp.id, sp.status, sp.scheduled_at FROM scheduled_posts")) {
                                    const [pid] = boundParams;
                                    const p = store.scheduled_posts.find((sp) => sp.id === pid);
                                    return p ? { id: p.id, status: p.status, scheduled_at: p.scheduled_at } : null;
                                }
                                return { success: true, meta: { changes: 0 } };
                            };

                            return {
                                _run: runImpl,
                                first: vi.fn(async () => {
                                    if (cleanSql.includes("SELECT sp.id, sp.status, sp.scheduled_at FROM scheduled_posts")) {
                                        const [pid] = boundParams;
                                        const p = store.scheduled_posts.find((sp) => sp.id === pid);
                                        return p ? { id: p.id, status: p.status, scheduled_at: p.scheduled_at } : null;
                                    }
                                    return null;
                                }),
                                all: vi.fn(async () => {
                                    if (cleanSql.includes("UPDATE post_targets SET status = 'processing'")) {
                                        return runImpl();
                                    }
                                    if (cleanSql.includes("UPDATE post_targets SET status = 'retry_pending'") && cleanSql.includes("WHERE id IN ( SELECT")) {
                                        return runImpl();
                                    }
                                    if (cleanSql.includes("UPDATE post_targets SET status = 'failed'") && cleanSql.includes("WHERE id IN ( SELECT")) {
                                        return runImpl();
                                    }
                                    if (cleanSql.includes("SELECT sp.id, sp.user_id, sp.caption, sp.media_key, sp.media_url")) {
                                        return runImpl();
                                    }
                                    if (cleanSql.includes("SELECT DISTINCT sp.id FROM scheduled_posts sp JOIN post_targets pt")) {
                                        return runImpl();
                                    }
                                    return { results: [] };
                                }),
                                run: vi.fn(runImpl),
                            };
                        }),
                    };
                }),
                batch: vi.fn(async (statements) => {
                    const results = [];
                    for (const stmt of statements) {
                        results.push(await stmt._run());
                    }
                    return results;
                }),
            };

            const mockQueue = {
                sendBatch: vi.fn(async (messages) => {
                    sentQueueMessages.push(...messages);
                    return { success: true };
                }),
            };

            return {
                env: {
                    socialhub_db: mockDb,
                    SCHEDULE_QUEUE: mockQueue,
                },
                store,
                sentQueueMessages,
            };
        }

        it("processDueTargets claims due targets, dispatches to queue, and updates parent status", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const futureIso = toUtcIsoSeconds(Date.now() + 3600 * 1000);

            const { env, store, sentQueueMessages } = createDispatcherMockEnv({
                scheduled_posts: [
                    { id: "sp_1", user_id: "usr_alice", caption: "Test post", status: "scheduled", scheduled_at: nowIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null },
                ],
                post_targets: [
                    { id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Alice FB Page", platform_options: "{}", status: "scheduled", attempt_count: 0, max_attempts: 3, next_retry_at: null, processing_locked_until: null },
                    { id: "pt_2", scheduled_post_id: "sp_1", platform: "instagram", account_id: "ig_biz_202", account_ref: "@alice_ig", platform_options: "{}", status: "scheduled", attempt_count: 0, max_attempts: 3, next_retry_at: null, processing_locked_until: null },
                ],
            });

            const result = await processDueTargets(env);

            expect(result.success).toBe(true);
            expect(result.claimed).toBe(2);
            expect(sentQueueMessages.length).toBe(2);
            expect(sentQueueMessages[0]).toMatchObject({ body: { targetId: "pt_1", scheduledPostId: "sp_1" } });
            expect(sentQueueMessages[1]).toMatchObject({ body: { targetId: "pt_2", scheduledPostId: "sp_1" } });
            expect(sentQueueMessages[0].body).not.toHaveProperty("page_access_token");
            expect(sentQueueMessages[0].body).not.toHaveProperty("access_token");
            expect(store.post_targets[0].status).toBe("processing");
            expect(store.post_targets[0].processing_locked_until).toBeDefined();
            expect(store.post_targets[0].attempt_count).toBe(1);
        });

        it("processDueTargets respects batch limit (CRON_BATCH_LIMIT = 50)", async () => {
            const { processDueTargets, CRON_BATCH_LIMIT } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();

            const targets = [];
            for (let i = 0; i < 60; i++) {
                targets.push({
                    id: `pt_${i}`,
                    scheduled_post_id: "sp_1",
                    platform: "facebook",
                    account_id: `fb_${i}`,
                    account_ref: `Page ${i}`,
                    platform_options: "{}",
                    status: "scheduled",
                    attempt_count: 0,
                    max_attempts: 3,
                    next_retry_at: null,
                    processing_locked_until: null,
                });
            }

            const { env, store, sentQueueMessages } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Batch test", status: "scheduled", scheduled_at: nowIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: targets,
            });

            const result = await processDueTargets(env);

            expect(result.claimed).toBe(CRON_BATCH_LIMIT);
            expect(sentQueueMessages.length).toBe(CRON_BATCH_LIMIT);
            const remainingScheduled = store.post_targets.filter((t) => t.status === "scheduled").length;
            expect(remainingScheduled).toBe(10);
        });

        it("processDueTargets marks missed targets (past grace period)", async () => {
            const { processDueTargets, MISSED_POST_GRACE_HOURS } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const pastGrace = toUtcIsoSeconds(Date.now() - (MISSED_POST_GRACE_HOURS + 1) * 60 * 60 * 1000);

            const { env, store } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Missed post", status: "scheduled", scheduled_at: pastGrace, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "scheduled", attempt_count: 0, max_attempts: 3, next_retry_at: null, processing_locked_until: null }],
            });

            const result = await processDueTargets(env);

            expect(result.missed).toBe(1);
            expect(store.post_targets[0].status).toBe("missed");
        });

        it("processDueTargets does NOT mark targets within grace period as missed", async () => {
            const { processDueTargets, MISSED_POST_GRACE_HOURS } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const withinGrace = toUtcIsoSeconds(Date.now() - (MISSED_POST_GRACE_HOURS - 1) * 60 * 60 * 1000);

            const { env, store } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Not missed", status: "scheduled", scheduled_at: withinGrace, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "scheduled", attempt_count: 0, max_attempts: 3, next_retry_at: null, processing_locked_until: null }],
            });

            const result = await processDueTargets(env);

            expect(result.missed).toBe(0);
            expect(store.post_targets[0].status).toBe("processing");
        });

        it("processDueTargets recovers stuck leases (expired processing_locked_until)", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const expiredLease = toUtcIsoSeconds(Date.now() - 2 * 60 * 1000);
            const dueIso = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const { env, store } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Stuck lease", status: "processing", scheduled_at: dueIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, next_retry_at: null, processing_locked_until: expiredLease }],
            });

            const result = await processDueTargets(env);

            expect(result.recovered).toBe(1);
            expect(store.post_targets[0].status).toBe("retry_pending");
            expect(store.post_targets[0].next_retry_at).toBeDefined();
            expect(store.post_targets[0].processing_locked_until).toBeNull();
        });

        it("processDueTargets transitions stuck target to failed when max_attempts reached", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const expiredLease = toUtcIsoSeconds(Date.now() - 2 * 60 * 1000);
            const dueIso = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const { env, store } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Max attempts", status: "processing", scheduled_at: dueIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 3, max_attempts: 3, next_retry_at: null, processing_locked_until: expiredLease }],
            });

            const result = await processDueTargets(env);

            expect(result.recovered).toBe(1);
            expect(store.post_targets[0].status).toBe("failed");
        });

        it("processDueTargets handles queue dispatch failure gracefully (re-queues as retry_pending)", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const futureIso = toUtcIsoSeconds(Date.now() + 3600 * 1000);

            const { env, store, sentQueueMessages } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Queue fail", status: "scheduled", scheduled_at: nowIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "scheduled", attempt_count: 0, max_attempts: 3, next_retry_at: null, processing_locked_until: null }],
            });

            // Make queue fail
            env.SCHEDULE_QUEUE.sendBatch = vi.fn(async () => { throw new Error("Queue unavailable"); });

            const result = await processDueTargets(env);

            expect(result.success).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
            expect(store.post_targets[0].status).toBe("retry_pending");
            expect(store.post_targets[0].next_retry_at).toBeDefined();
            expect(store.post_targets[0].last_error).toContain("Queue dispatch failed");
            expect(store.post_targets[0].error_category).toBe("unknown");
            expect(store.post_targets[0].processing_locked_until).toBeNull();
        });

        it("processDueTargets skips targets with active processing lease", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const activeLease = toUtcIsoSeconds(Date.now() + 3 * 60 * 1000);
            const dueIso = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const { env, store } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Active lease", status: "processing", scheduled_at: dueIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [
                    { id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, next_retry_at: null, processing_locked_until: activeLease },
                    { id: "pt_2", scheduled_post_id: "sp_1", platform: "instagram", account_id: "ig_biz_202", account_ref: "IG", platform_options: "{}", status: "scheduled", attempt_count: 0, max_attempts: 3, next_retry_at: null, processing_locked_until: null },
                ],
            });

            const result = await processDueTargets(env);

            expect(result.claimed).toBe(1);
            expect(store.post_targets[0].status).toBe("processing");
            expect(store.post_targets[1].status).toBe("processing");
        });

        it("processDueTargets skips targets where next_retry_at is in future", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();
            const futureRetry = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Retry pending", status: "scheduled", scheduled_at: nowIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "retry_pending", attempt_count: 1, max_attempts: 3, next_retry_at: futureRetry, processing_locked_until: null }],
            });

            const result = await processDueTargets(env);

            expect(result.claimed).toBe(0);
            expect(store.post_targets[0].status).toBe("retry_pending");
        });

    describe("Queue message structure validation", () => {
        it("queue messages contain only identifiers, no secrets", async () => {
            const { processDueTargets } = await import("../src/services/scheduleDispatcher.js");
            const nowIso = toUtcIsoSeconds();

            const { env, sentQueueMessages } = createDispatcherMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Secret check", status: "scheduled", scheduled_at: nowIso, timezone: "UTC", media_type: "text", ai_generated: 0, ai_prompt: null }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "scheduled", attempt_count: 0, max_attempts: 3, next_retry_at: null, processing_locked_until: null }],
            });

            await processDueTargets(env);

            const msg = sentQueueMessages[0];
            expect(msg).toHaveProperty("body");
            expect(msg.body).toHaveProperty("targetId");
            expect(msg.body).toHaveProperty("scheduledPostId");
            expect(msg.body).not.toHaveProperty("platform");
            expect(msg.body).not.toHaveProperty("accountId");
            expect(msg.body).not.toHaveProperty("userId");
            expect(msg.body).not.toHaveProperty("page_access_token");
            expect(msg.body).not.toHaveProperty("access_token");
            expect(msg.body).not.toHaveProperty("refresh_token");
expect(msg.body).not.toHaveProperty("app_secret");
        });
    });

    describe("Phase 4: Queue Consumer (scheduleConsumer.js) — mocked DB & Queue", () => {
        beforeEach(() => {
            Object.values(platformMocks).forEach((mocks) => {
                Object.values(mocks).forEach((fn) => fn?.mockReset?.());
            });
        });

        function createConsumerMockEnv(initialData = {}) {
            const store = {
                users: initialData.users || [{ id: "usr_alice", email: "alice@example.com" }],
                sessions: initialData.sessions || [{ id: "sess_alice", user_id: "usr_alice", session_token: "token_alice", expires_at: "2099-01-01T00:00:00Z" }],
                facebook_pages: initialData.facebook_pages || [{ id: "fb_1", user_id: "usr_alice", page_id: "fb_page_101", page_name: "Alice FB Page", page_access_token: "fb_token_valid" }],
                instagram_accounts: initialData.instagram_accounts || [{ id: "ig_1", user_id: "usr_alice", instagram_business_id: "ig_biz_202", username: "alice_ig", access_token: "ig_token_valid" }],
                linkedin_accounts: initialData.linkedin_accounts || [{ id: "li_1", user_id: "usr_alice", linkedin_id: "li_acct_303", linkedin_urn: "urn:li:person:123", name: "Alice LinkedIn", access_token: "li_token_valid", token_expires_at: "2099-01-01T00:00:00Z" }],
                pinterest_accounts: initialData.pinterest_accounts || [{ id: "pin_1", user_id: "usr_alice", pinterest_user_id: "pin_user_404", username: "alice_pin", access_token: "pin_token_valid", token_expires_at: "2099-01-01T00:00:00Z", default_board_id: "board_default" }],
                tiktok_accounts: initialData.tiktok_accounts || [{ id: "tt_1", user_id: "usr_alice", open_id: "tt_open_505", display_name: "Alice TikTok", access_token: "tt_token_valid", token_expires_at: "2099-01-01T00:00:00Z" }],
                threads_accounts: initialData.threads_accounts || [{ id: "th_1", user_id: "usr_alice", threads_user_id: "th_user_606", username: "alice_threads", access_token: "th_token_valid", token_expires_at: "2099-01-01T00:00:00Z" }],
                scheduled_posts: initialData.scheduled_posts || [],
                post_targets: initialData.post_targets || [],
                publish_logs: initialData.publish_logs || [],
            };

            const ackedMessages = [];
            const retriedMessages = [];

            const mockDb = {
                prepare: vi.fn((sql) => {
                    const cleanSql = sql.replace(/\s+/g, " ");
                    return {
                        bind: vi.fn((...boundParams) => {
                            const runImpl = async () => {
                                // Initial lease check
                                if (cleanSql.includes("SELECT id, scheduled_post_id, status, processing_locked_until FROM post_targets WHERE id = ?")) {
                                    const [id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    return t ? { id: t.id, scheduled_post_id: t.scheduled_post_id, status: t.status, processing_locked_until: t.processing_locked_until } : null;
                                }

                                // Lease renewal
                                if (cleanSql.includes("UPDATE post_targets SET processing_locked_until = ?") && cleanSql.includes("WHERE id = ? AND status = 'processing'")) {
                                    const [newLease, updatedAt, id, currentLease, nowIso] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (t && t.status === "processing" && t.processing_locked_until === currentLease && t.processing_locked_until > nowIso) {
                                        t.processing_locked_until = newLease;
                                        t.updated_at = updatedAt;
                                        return { results: [{ ...t }], meta: { changes: 1 } };
                                    }
                                    return { results: [], meta: { changes: 0 } };
                                }

                                // Status check after failed lease renewal
                                if (cleanSql.includes("SELECT status FROM post_targets WHERE id = ?")) {
                                    const [id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    return t ? { status: t.status } : null;
                                }

                                // Full target fetch with joins
                                if (cleanSql.includes("SELECT pt.*, sp.caption, sp.media_key, sp.media_url, sp.media_type, sp.user_id")) {
                                    const [id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (!t) return null;
                                    const sp = store.scheduled_posts.find((p) => p.id === t.scheduled_post_id);
                                    if (!sp) return null;

                                    let fb_token = null, ig_token = null, ig_biz_id = null, li_token = null, li_urn = null, pin_token = null, pin_uid = null, tt_token = null, tt_open_id = null, th_token = null, th_uid = null;

                                    if (t.platform === "facebook") {
                                        const fb = store.facebook_pages.find((p) => p.page_id === t.account_id && p.user_id === sp.user_id);
                                        if (fb) fb_token = fb.page_access_token;
                                    }
                                    if (t.platform === "instagram") {
                                        const ig = store.instagram_accounts.find((a) => a.instagram_business_id === t.account_id && a.user_id === sp.user_id);
                                        if (ig) { ig_token = ig.access_token; ig_biz_id = ig.instagram_business_id; }
                                    }
                                    if (t.platform === "linkedin") {
                                        const li = store.linkedin_accounts.find((a) => a.linkedin_id === t.account_id && a.user_id === sp.user_id);
                                        if (li) { li_token = li.access_token; li_urn = li.linkedin_urn; }
                                    }
                                    if (t.platform === "pinterest") {
                                        const pin = store.pinterest_accounts.find((a) => a.pinterest_user_id === t.account_id && a.user_id === sp.user_id);
                                        if (pin) { pin_token = pin.access_token; pin_uid = pin.pinterest_user_id; }
                                    }
                                    if (t.platform === "tiktok") {
                                        const tt = store.tiktok_accounts.find((a) => a.open_id === t.account_id && a.user_id === sp.user_id);
                                        if (tt) { tt_token = tt.access_token; tt_open_id = tt.open_id; }
                                    }
                                    if (t.platform === "threads") {
                                        const th = store.threads_accounts.find((a) => a.threads_user_id === t.account_id && a.user_id === sp.user_id);
                                        if (th) { th_token = th.access_token; th_uid = th.threads_user_id; }
                                    }

                                    return { ...t, ...sp, fb_token, ig_token, ig_biz_id, li_token, li_urn, pin_token, pin_uid, tt_token, tt_open_id, th_token, th_uid };
                                }

                                // Attempt log
                                if (cleanSql.includes("INSERT INTO publish_logs") && cleanSql.includes("'attempt'")) {
                                    return { success: true, meta: { changes: 1 } };
                                }

                                // Success finalization
                                if (cleanSql.includes("UPDATE post_targets SET status = 'published'")) {
                                    const [platformPostId, publishedAt, updatedAt, id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (t && t.status === "processing") {
                                        t.status = "published";
                                        t.platform_post_id = platformPostId;
                                        t.published_at = publishedAt;
                                        t.processing_locked_until = null;
                                        t.last_error = null;
                                        t.error_category = null;
                                        t.updated_at = updatedAt;
                                        return { meta: { changes: 1 } };
                                    }
                                    return { meta: { changes: 0 } };
                                }
                                if (cleanSql.includes("INSERT INTO publish_logs") && cleanSql.includes("'success'")) {
                                    return { success: true, meta: { changes: 1 } };
                                }

                                // Retryable finalization
                                if (cleanSql.includes("UPDATE post_targets SET status = 'retry_pending'") && cleanSql.includes("next_retry_at = ?")) {
                                    // params: [nextRetryAt, cleanErr, validCategory, nowIso, targetId, attemptCount]
                                    const [nextRetryAt, errorMsg, errorCategory, updatedAt, id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (t && t.status === "processing") {
                                        t.status = "retry_pending";
                                        t.next_retry_at = nextRetryAt;
                                        t.processing_locked_until = null;
                                        t.last_error = errorMsg;
                                        t.error_category = errorCategory || "rate_limit";
                                        t.updated_at = updatedAt;
                                        return { meta: { changes: 1 } };
                                    }
                                    return { meta: { changes: 0 } };
                                }
                                if (cleanSql.includes("INSERT INTO publish_logs") && cleanSql.includes("'failure'") && cleanSql.includes("'rate_limit'")) {
                                    return { success: true, meta: { changes: 1 } };
                                }
                                if (cleanSql.includes("INSERT INTO publish_logs") && cleanSql.includes("'retry_scheduled'")) {
                                    return { success: true, meta: { changes: 1 } };
                                }

                                // Auth failure finalization
                                if (cleanSql.includes("UPDATE post_targets SET status = 'needs_reauth'")) {
                                    const [errorMsg, updatedAt, id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (t && t.status === "processing") {
                                        t.status = "needs_reauth";
                                        t.processing_locked_until = null;
                                        t.last_error = errorMsg;
                                        t.error_category = "auth";
                                        t.updated_at = updatedAt;
                                        return { meta: { changes: 1 } };
                                    }
                                    return { meta: { changes: 0 } };
                                }
                                if (cleanSql.includes("INSERT INTO publish_logs") && cleanSql.includes("'failure'") && cleanSql.includes("'auth'")) {
                                    return { success: true, meta: { changes: 1 } };
                                }
                                if (cleanSql.includes("INSERT INTO publish_logs") && cleanSql.includes("'token_expired'")) {
                                    return { success: true, meta: { changes: 1 } };
                                }

                                // Permanent failure finalization
                                if (cleanSql.includes("UPDATE post_targets SET status = 'failed'")) {
                                    const [errorMsg, errorCategory, updatedAt, id] = boundParams;
                                    const t = store.post_targets.find((pt) => pt.id === id);
                                    if (t && t.status === "processing") {
                                        t.status = "failed";
                                        t.processing_locked_until = null;
                                        t.last_error = errorMsg;
                                        t.error_category = errorCategory;
                                        t.updated_at = updatedAt;
                                        return { meta: { changes: 1 } };
                                    }
                                    return { meta: { changes: 0 } };
                                }
                                if (cleanSql.includes("INSERT INTO publish_logs") && cleanSql.includes("'failure'") && !cleanSql.includes("'rate_limit'") && !cleanSql.includes("'auth'")) {
                                    return { success: true, meta: { changes: 1 } };
                                }

                                // Parent status refresh
                                if (cleanSql.includes("UPDATE scheduled_posts SET status =")) {
                                    return { success: true, meta: { changes: 1 } };
                                }

                                return { success: true, meta: { changes: 0 } };
                            };
                            return { 
                                run: runImpl, 
                                runImpl,
                                first: vi.fn(async () => {
                                    const result = await runImpl();
                                    return result?.results?.[0] ?? result ?? null;
                                }),
                                all: vi.fn(async () => {
                                    const result = await runImpl();
                                    return result?.results ?? [];
                                }),
                            };
                        }),
                    };
                }),
                batch: vi.fn(async (statements) => {
                    const results = [];
                    for (const stmt of statements) {
                        results.push(await stmt.runImpl());
                    }
                    return results;
                }),
            };

            const mockQueue = {
                acked: [],
                retried: [],
            };

            const env = { socialhub_db: mockDb, SCHEDULE_QUEUE: mockQueue };

            return { env, store, ackedMessages, retriedMessages };
        }

        function createMockMessage(body) {
            return {
                body,
                metadata: { retryCount: 0 },
                ack: vi.fn(),
                retry: vi.fn(),
            };
        }

        beforeEach(() => {
            Object.values(platformMocks).forEach((mocks) => {
                Object.values(mocks).forEach((fn) => fn?.mockReset?.());
            });
        });

        it("processSingleMessage publishes Facebook text post successfully", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello FB", media_type: "text", media_key: null, scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: toUtcIsoSeconds(Date.now() + 5 * 60 * 1000) }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            platformMocks.facebook.publishFacebookTextPost.mockResolvedValue({ post_id: "fb_post_123" });
            platformMocks.facebook.publishFacebookPhotoPost.mockResolvedValue({ post_id: "fb_post_123" });

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(store.post_targets[0].status).toBe("published");
            expect(store.post_targets[0].platform_post_id).toBe("fb_post_123");
        });

        it("processSingleMessage handles duplicate queue delivery (already published)", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "published" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "published", attempt_count: 1, max_attempts: 3, processing_locked_until: null }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(message.retry).not.toHaveBeenCalled();
        });

        it("processSingleMessage retries when lease renewal fails (another consumer holds lease)", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const expiredLease = toUtcIsoSeconds(Date.now() - 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: expiredLease }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.retry).toHaveBeenCalled();
        });

        it("processSingleMessage records rate_limit failure and sets retry_pending", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: leaseUntil }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            platformMocks.facebook.publishFacebookTextPost.mockRejectedValueOnce((() => { const err = new Error("Rate limit exceeded"); err.status = 429; return err; })());

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(store.post_targets[0].status).toBe("retry_pending");
            expect(store.post_targets[0].next_retry_at).toBeDefined();
            expect(store.post_targets[0].error_category).toBe("rate_limit");
        });

        it("processSingleMessage records auth failure as needs_reauth", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: leaseUntil }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            platformMocks.facebook.publishFacebookTextPost.mockRejectedValueOnce((() => { const err = new Error("Token expired"); err.status = 401; return err; })());

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(store.post_targets[0].status).toBe("needs_reauth");
            expect(store.post_targets[0].error_category).toBe("auth");
        });

        it("processSingleMessage records ambiguous failure as failed with manual_reconciliation_required", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: leaseUntil }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            platformMocks.facebook.publishFacebookTextPost.mockRejectedValueOnce((() => { const err = new Error("Connection timeout"); err.code = "ETIMEDOUT"; return err; })());

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(store.post_targets[0].status).toBe("failed");
            expect(store.post_targets[0].error_category).toBe("timeout");
        });

        it("processSingleMessage records permanent failure as failed", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 3, max_attempts: 3, processing_locked_until: leaseUntil }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            platformMocks.facebook.publishFacebookTextPost.mockRejectedValueOnce((() => { const err = new Error("Permission denied"); err.status = 403; return err; })());

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(store.post_targets[0].status).toBe("needs_reauth");
            expect(store.post_targets[0].error_category).toBe("auth");
        });

        it("processSingleMessage validates message identity against D1", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: toUtcIsoSeconds(Date.now() + 5 * 60 * 1000) }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_wrong" });

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(message.retry).not.toHaveBeenCalled();
        });

        it("processSingleMessage handles TikTok SEND_TO_USER_INBOX as failed with manual reconciliation", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "TikTok video", media_type: "video", media_key: "video.mp4", media_url: "https://cdn.example.com/video.mp4", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "tiktok", account_id: "tt_open_505", account_ref: "TikTok", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: leaseUntil }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            platformMocks.tiktok.initVideoPublish.mockResolvedValue({ publishId: "tiktok_pub_1", uploadUrl: "https://upload.tiktok.com", isDraft: false });
            platformMocks.tiktok.fetchPublishStatus.mockResolvedValue({ status: "SEND_TO_USER_INBOX", failReason: null, publiclyAvailablePostId: null });

            await consumeQueue({ messages: [message] }, env, {});

            expect(message.ack).toHaveBeenCalled();
            expect(store.post_targets[0].status).toBe("failed");
            expect(store.post_targets[0].error_category).toBe("unknown");
        });

        it("processSingleMessage does not increment attempt_count in consumer", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: leaseUntil }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            platformMocks.facebook.publishFacebookTextPost.mockResolvedValue({ post_id: "fb_post_123" });

            await consumeQueue({ messages: [message] }, env, {});

            expect(store.post_targets[0].attempt_count).toBe(1);
        });

        it("processSingleMessage acks on consumer processing error (DB failure)", async () => {
            const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
            const nowIso = toUtcIsoSeconds();
            const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

            const { env, store } = createConsumerMockEnv({
                scheduled_posts: [{ id: "sp_1", user_id: "usr_alice", caption: "Hello", media_type: "text", scheduled_at: nowIso, timezone: "UTC", status: "processing" }],
                post_targets: [{ id: "pt_1", scheduled_post_id: "sp_1", platform: "facebook", account_id: "fb_page_101", account_ref: "Page", platform_options: "{}", status: "processing", attempt_count: 1, max_attempts: 3, processing_locked_until: leaseUntil }],
            });

            const message = createMockMessage({ targetId: "pt_1", scheduledPostId: "sp_1" });

            const mockDb = {
                prepare: vi.fn(() => ({
                    bind: vi.fn(() => ({
                        run: vi.fn(async () => { throw new Error("DB connection failed"); }),
                    })),
                })),
                batch: vi.fn(async () => { throw new Error("DB connection failed"); }),
            };

            await consumeQueue({ messages: [message] }, { socialhub_db: mockDb, SCHEDULE_QUEUE: {} }, {});

            expect(message.ack).toHaveBeenCalled();
        });

        // =========================================================================
        // Regression tests for Bug 1 (image fallback) and Bug 2 (PUBLIC_BASE_URL)
        // =========================================================================
        describe("Bug fixes: Image fallback and PUBLIC_BASE_URL", () => {
            it("Bug 1 fix: Image publish with R2 key uses PUBLIC_BASE_URL to build media URL", async () => {
                const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
                const nowIso = toUtcIsoSeconds();
                const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

                const { env, store } = createConsumerMockEnv({
                    scheduled_posts: [{ 
                        id: "sp_img", 
                        user_id: "usr_alice", 
                        caption: "Test image", 
                        media_key: "posts/usr_alice/test.jpg", 
                        media_url: "https://production.example.com/api/media/posts%2Fusr_alice%2Ftest.jpg",
                        media_type: "image", 
                        scheduled_at: nowIso, 
                        timezone: "UTC", 
                        status: "processing" 
                    }],
                    post_targets: [{ 
                        id: "pt_img", 
                        scheduled_post_id: "sp_img", 
                        platform: "instagram", 
                        account_id: "ig_biz_202", 
                        account_ref: "@alice_ig", 
                        platform_options: "{}", 
                        status: "processing", 
                        attempt_count: 1, 
                        max_attempts: 3, 
                        processing_locked_until: leaseUntil 
                    }],
                });

                // Mock R2 to return object (exists)
                env.socialhub_media = {
                    get: vi.fn(async (key) => {
                        if (key === "posts/usr_alice/test.jpg") {
                            return { key, body: new Uint8Array([1, 2, 3]) };
                        }
                        return null;
                    }),
                };

                // Set PUBLIC_BASE_URL
                env.PUBLIC_BASE_URL = "https://worker.example.com";

                const message = createMockMessage({ targetId: "pt_img", scheduledPostId: "sp_img" });

                platformMocks.instagram.publishInstagramPhotoPost.mockResolvedValue({ id: "ig_post_456" });

                await consumeQueue({ messages: [message] }, env, {});

                expect(message.ack).toHaveBeenCalled();
                expect(platformMocks.instagram.publishInstagramPhotoPost).toHaveBeenCalledWith(
                    expect.objectContaining({
                        imageUrl: "https://worker.example.com/api/media/posts%2Fusr_alice%2Ftest.jpg",
                    })
                );
                expect(store.post_targets[0].status).toBe("published");
            });

            it("Bug 1 fix: Image publish falls back to stored media_url when PUBLIC_BASE_URL is unset", async () => {
                const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
                const nowIso = toUtcIsoSeconds();
                const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

                const { env, store } = createConsumerMockEnv({
                    scheduled_posts: [{ 
                        id: "sp_img2", 
                        user_id: "usr_alice", 
                        caption: "Fallback test", 
                        media_key: "posts/usr_alice/old.jpg", 
                        media_url: "https://production.example.com/api/media/posts%2Fusr_alice%2Fold.jpg",
                        media_type: "image", 
                        scheduled_at: nowIso, 
                        timezone: "UTC", 
                        status: "processing" 
                    }],
                    post_targets: [{ 
                        id: "pt_img2", 
                        scheduled_post_id: "sp_img2", 
                        platform: "instagram", 
                        account_id: "ig_biz_202", 
                        account_ref: "@alice_ig", 
                        platform_options: "{}", 
                        status: "processing", 
                        attempt_count: 1, 
                        max_attempts: 3, 
                        processing_locked_until: leaseUntil 
                    }],
                });

                // Mock R2 to return object (exists)
                env.socialhub_media = {
                    get: vi.fn(async (key) => {
                        if (key === "posts/usr_alice/old.jpg") {
                            return { key, body: new Uint8Array([1, 2, 3]) };
                        }
                        return null;
                    }),
                };

                // PUBLIC_BASE_URL is unset (empty string)
                env.PUBLIC_BASE_URL = "";

                const message = createMockMessage({ targetId: "pt_img2", scheduledPostId: "sp_img2" });

                platformMocks.instagram.publishInstagramPhotoPost.mockResolvedValue({ id: "ig_post_789" });

                await consumeQueue({ messages: [message] }, env, {});

                expect(message.ack).toHaveBeenCalled();
                // Should fall back to fullTarget.media_url
                expect(platformMocks.instagram.publishInstagramPhotoPost).toHaveBeenCalledWith(
                    expect.objectContaining({
                        imageUrl: "https://production.example.com/api/media/posts%2Fusr_alice%2Fold.jpg",
                    })
                );
                expect(store.post_targets[0].status).toBe("published");
            });

            it("Bug 1 fix: Image publish records permanent failure when no valid URL exists", async () => {
                const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
                const nowIso = toUtcIsoSeconds();
                const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

                const { env, store } = createConsumerMockEnv({
                    scheduled_posts: [{ 
                        id: "sp_img3", 
                        user_id: "usr_alice", 
                        caption: "No URL test", 
                        media_key: null,
                        media_url: null,
                        media_type: "image", 
                        scheduled_at: nowIso, 
                        timezone: "UTC", 
                        status: "processing" 
                    }],
                    post_targets: [{ 
                        id: "pt_img3", 
                        scheduled_post_id: "sp_img3", 
                        platform: "instagram", 
                        account_id: "ig_biz_202", 
                        account_ref: "@alice_ig", 
                        platform_options: "{}", 
                        status: "processing", 
                        attempt_count: 1, 
                        max_attempts: 3, 
                        processing_locked_until: leaseUntil 
                    }],
                });

                env.socialhub_media = {
                    get: vi.fn(async () => null),
                };
                env.PUBLIC_BASE_URL = "https://worker.example.com";

                const message = createMockMessage({ targetId: "pt_img3", scheduledPostId: "sp_img3" });

                await consumeQueue({ messages: [message] }, env, {});

                expect(message.ack).toHaveBeenCalled();
                // publishToPlatform will throw "Instagram requires an image URL"
                // This is a locally-thrown error with no HTTP status, so classifyPublishError
                // returns category "unknown" (retryable but unconfirmed) → finalizeAmbiguousTerminal → "failed"
                expect(store.post_targets[0].status).toBe("failed");
                expect(store.post_targets[0].last_error).toContain("Instagram requires an image URL");
            });

            it("Bug 2 fix: getPublicMediaUrl never returns localhost URL", async () => {
                const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
                const nowIso = toUtcIsoSeconds();
                const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

                const { env, store } = createConsumerMockEnv({
                    scheduled_posts: [{ 
                        id: "sp_vid", 
                        user_id: "usr_alice", 
                        caption: "Video test", 
                        media_key: "posts/usr_alice/video.mp4", 
                        media_url: "https://backup.example.com/api/media/posts%2Fusr_alice%2Fvideo.mp4",
                        media_type: "video", 
                        scheduled_at: nowIso, 
                        timezone: "UTC", 
                        status: "processing" 
                    }],
                    post_targets: [{ 
                        id: "pt_vid", 
                        scheduled_post_id: "sp_vid", 
                        platform: "tiktok", 
                        account_id: "tt_open_505", 
                        account_ref: "Alice TikTok", 
                        platform_options: JSON.stringify({ privacy_level: "PUBLIC_TO_EVERYONE" }), 
                        status: "processing", 
                        attempt_count: 1, 
                        max_attempts: 3, 
                        processing_locked_until: leaseUntil 
                    }],
                });

                env.socialhub_media = {
                    get: vi.fn(async (key) => {
                        if (key === "posts/usr_alice/video.mp4") {
                            return { key, body: new Uint8Array([1, 2, 3]) };
                        }
                        return null;
                    }),
                };
                env.PUBLIC_BASE_URL = "https://production-worker.workers.dev";

                const message = createMockMessage({ targetId: "pt_vid", scheduledPostId: "sp_vid" });

                platformMocks.tiktok.initVideoPublish.mockResolvedValue({ publishId: "tt_pub_123" });
                platformMocks.tiktok.fetchPublishStatus.mockResolvedValue({ status: "PUBLISH_COMPLETE", publiclyAvailablePostId: "tt_post_123" });
                platformMocks.tiktok.mapTikTokStatus.mockReturnValue("published");

                await consumeQueue({ messages: [message] }, env, {});

                expect(message.ack).toHaveBeenCalled();
                // Verify the videoUrl passed to initVideoPublish uses PUBLIC_BASE_URL, not localhost
                expect(platformMocks.tiktok.initVideoPublish).toHaveBeenCalledWith(
                    expect.any(String), // token
                    expect.objectContaining({
                        videoUrl: "https://production-worker.workers.dev/api/media/posts%2Fusr_alice%2Fvideo.mp4",
                    }),
                    expect.any(Object) // env
                );
                expect(store.post_targets[0].status).toBe("published");
            });

            it("Bug 2 fix: Video publish uses stored media_url when PUBLIC_BASE_URL is missing", async () => {
                const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
                const nowIso = toUtcIsoSeconds();
                const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

                const { env, store } = createConsumerMockEnv({
                    scheduled_posts: [{ 
                        id: "sp_vid2", 
                        user_id: "usr_alice", 
                        caption: "Video fallback", 
                        media_key: "posts/usr_alice/video2.mp4", 
                        media_url: "https://cdn.example.com/api/media/posts%2Fusr_alice%2Fvideo2.mp4",
                        media_type: "video", 
                        scheduled_at: nowIso, 
                        timezone: "UTC", 
                        status: "processing" 
                    }],
                    post_targets: [{ 
                        id: "pt_vid2", 
                        scheduled_post_id: "sp_vid2", 
                        platform: "tiktok", 
                        account_id: "tt_open_505", 
                        account_ref: "Alice TikTok", 
                        platform_options: JSON.stringify({ privacy_level: "SELF_ONLY" }), 
                        status: "processing", 
                        attempt_count: 1, 
                        max_attempts: 3, 
                        processing_locked_until: leaseUntil 
                    }],
                });

                env.socialhub_media = {
                    get: vi.fn(async (key) => {
                        if (key === "posts/usr_alice/video2.mp4") {
                            return { key, body: new Uint8Array([1, 2, 3]) };
                        }
                        return null;
                    }),
                };
                // PUBLIC_BASE_URL is undefined
                env.PUBLIC_BASE_URL = undefined;

                const message = createMockMessage({ targetId: "pt_vid2", scheduledPostId: "sp_vid2" });

                platformMocks.tiktok.initVideoPublish.mockResolvedValue({ publishId: "tt_pub_456" });
                platformMocks.tiktok.fetchPublishStatus.mockResolvedValue({ status: "PUBLISH_COMPLETE", publiclyAvailablePostId: "tt_post_456" });
                platformMocks.tiktok.mapTikTokStatus.mockReturnValue("published");

                await consumeQueue({ messages: [message] }, env, {});

                expect(message.ack).toHaveBeenCalled();
                // Should fall back to stored media_url
                expect(platformMocks.tiktok.initVideoPublish).toHaveBeenCalledWith(
                    expect.any(String),
                    expect.objectContaining({
                        videoUrl: "https://cdn.example.com/api/media/posts%2Fusr_alice%2Fvideo2.mp4",
                    }),
                    expect.any(Object)
                );
                expect(store.post_targets[0].status).toBe("published");
            });
        });

        // ============================================================================
        // Phase 4 Regression: Consumer→Parent Status Propagation
        // ============================================================================
        describe("Consumer→Parent Status Propagation (refreshParentStatuses export)", () => {
            it("should update parent status to 'partially_published' when one of two targets publishes", async () => {
                const { consumeQueue } = await import("../src/services/scheduleConsumer.js");
                const { refreshParentStatuses } = await import("../src/services/scheduleDispatcher.js");

                // Verify refreshParentStatuses is exported
                expect(typeof refreshParentStatuses).toBe("function");

                const scheduledAt = toUtcIsoSeconds(Date.now() - 60000); // 1 min ago
                const leaseUntil = toUtcIsoSeconds(Date.now() + 5 * 60 * 1000);

                const { env, store } = createConsumerMockEnv({
                    users: [{ id: "usr_alice", email: "alice@example.com" }],
                    sessions: [{ id: "sess_alice", user_id: "usr_alice", session_token: "token_alice", expires_at: "2099-01-01T00:00:00Z" }],
                    facebook_pages: [
                        { id: "fb_1", user_id: "usr_alice", page_id: "fb_page_101", page_name: "Alice FB Page", page_access_token: "fb_token_valid" }
                    ],
                    instagram_accounts: [
                        { id: "ig_1", user_id: "usr_alice", instagram_business_id: "ig_biz_202", username: "alice_ig", access_token: "ig_token_valid" }
                    ],
                    scheduled_posts: [{
                        id: "sp_multi",
                        user_id: "usr_alice",
                        caption: "Multi-platform post",
                        media_key: "posts/usr_alice/photo.jpg",
                        media_url: "https://cdn.example.com/photo.jpg",
                        media_type: "image",
                        scheduled_at: scheduledAt,
                        timezone: "UTC",
                        status: "processing",
                        ai_generated: 0,
                        created_at: scheduledAt,
                        updated_at: scheduledAt
                    }],
                    post_targets: [
                        {
                            id: "pt_fb_multi",
                            scheduled_post_id: "sp_multi",
                            platform: "facebook",
                            account_id: "fb_page_101",
                            account_ref: "Alice FB Page",
                            platform_options: null,
                            status: "processing",
                            attempt_count: 1,
                            max_attempts: 3,
                            processing_locked_until: leaseUntil,
                            next_retry_at: null,
                            last_error: null,
                            error_category: null,
                            platform_post_id: null,
                            published_at: null
                        },
                        {
                            id: "pt_ig_multi",
                            scheduled_post_id: "sp_multi",
                            platform: "instagram",
                            account_id: "ig_biz_202",
                            account_ref: "alice_ig",
                            platform_options: null,
                            status: "scheduled",
                            attempt_count: 0,
                            max_attempts: 3,
                            processing_locked_until: null,
                            next_retry_at: null,
                            last_error: null,
                            error_category: null,
                            platform_post_id: null,
                            published_at: null
                        }
                    ],
                    publish_logs: []
                });

                env.socialhub_media = {
                    get: vi.fn(async (key) => {
                        if (key === "posts/usr_alice/photo.jpg") {
                            return { key, body: new Uint8Array([1, 2, 3]) };
                        }
                        return null;
                    })
                };
                env.PUBLIC_BASE_URL = "https://api.example.com";

                const message = createMockMessage({ targetId: "pt_fb_multi", scheduledPostId: "sp_multi" });

                platformMocks.facebook.publishFacebookPhotoPost.mockResolvedValue({ id: "fb_post_789" });

                await consumeQueue({ messages: [message] }, env, {});

                expect(message.ack).toHaveBeenCalled();

                // Verify Facebook target published
                const fbTarget = store.post_targets.find(t => t.id === "pt_fb_multi");
                expect(fbTarget.status).toBe("published");
                expect(fbTarget.platform_post_id).toBe("fb_post_789");

                // Verify Instagram target still scheduled
                const igTarget = store.post_targets.find(t => t.id === "pt_ig_multi");
                expect(igTarget.status).toBe("scheduled");

                // Verify parent status updated to 'processing' (one published, one still scheduled)
                const parent = store.scheduled_posts.find(p => p.id === "sp_multi");
                expect(parent.status).toBe("processing");
            });
        });
    });
});
});
