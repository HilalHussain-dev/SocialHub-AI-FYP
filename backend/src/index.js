import {
	facebookAuth,
	facebookCallback,
	selectFacebookPage,
	activateFacebookPage,
	getFacebookPagesForUser,
	handleFacebookPost,
	handleGetPosts,
} from "./routes/facebook.js";
import {
	instagramAuth,
	instagramCallback,
	selectInstagramAccount,
	activateInstagramAccount,
	getInstagramAccountsForUser,
	syncInstagramDirectToken,
	handleInstagramPost,
} from "./routes/instagram.js";
import {
	pinterestAuth,
	pinterestCallback,
	getPinterestAccountsForUser,
	getPinterestBoardsForUser,
	createPinterestBoardForUser,
	activatePinterestAccount,
	handlePinterestPost,
} from "./routes/pinterest.js";
import {
	linkedinAuth,
	linkedinCallback,
	getLinkedInAccountsForUser,
	activateLinkedInAccount,
	handleLinkedInPost,
} from "./routes/linkedin.js";
import {
	tiktokAuth,
	tiktokCallback,
	getTikTokAccountsForUser,
	activateTikTokAccount,
	disconnectTikTokAccount,
	refreshTikTokTokenHandler,
	handleTikTokPost,
	handleTikTokStatus,
	handleTikTokRefreshStatus,
} from "./routes/tiktok.js";
import {
	threadsAuth,
	threadsCallback,
	getThreadsAccountsForUser,
	activateThreadsAccount,
	disconnectThreadsAccount,
	refreshThreadsTokenHandler,
	handleThreadsPost,
} from "./routes/threads.js";
import {
    handleRegister,
    handleLogin,
    handleMe,
    handleLogout
} from "./routes/auth.js";
import {
    handleCreateSchedule,
    handleListSchedule,
    handleGetSchedule,
    handleUpdateSchedule,
    handleCancelSchedule,
    handleDeleteSchedule,
} from "./routes/schedule.js";
import { processDueTargets } from "./services/scheduleDispatcher.js";
import { consumeQueue } from "./services/scheduleConsumer.js";

// Cloudflare Worker entry point for SocialHub AI
import { handleOptions, withCors } from "./utils/cors.js";


export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		if (request.method === "OPTIONS") {
			return handleOptions(request);
		}

		// Auth Routes
		if (request.method === "POST" && url.pathname === "/api/auth/register") {
			return handleRegister(request, env);
		}
		if (request.method === "POST" && url.pathname === "/api/auth/login") {
			return handleLogin(request, env);
		}
		if (request.method === "POST" && url.pathname === "/api/auth/logout") {
			return handleLogout(request, env);
		}
		if (request.method === "GET" && url.pathname === "/api/auth/me") {
			return handleMe(request, env);
		}

		// Facebook OAuth Start
		if (
			request.method === "GET" &&
			(url.pathname === "/api/facebook/auth" || url.pathname === "/api/auth/facebook/connect" || url.pathname === "/api/auth/facebook")
		) {
			return await facebookAuth(request, env);
		}

		// Facebook OAuth callback from Facebook redirect
		if (
			request.method === "GET" &&
			(url.pathname === "/api/facebook/callback" || url.pathname === "/api/auth/facebook/callback")
		) {
			return await facebookCallback(request, env);
		}

		// Get connected Facebook Pages
		if (
			request.method === "GET" &&
			(url.pathname === "/api/facebook/pages" || url.pathname === "/api/auth/facebook/pages")
		) {
			return await getFacebookPagesForUser(request, env);
		}

		// Post to Facebook
		if (
			request.method === "POST" &&
			(url.pathname === "/api/facebook/post" || url.pathname === "/api/auth/facebook/post")
		) {
			return await handleFacebookPost(request, env);
		}

		// Select Facebook Page (after OAuth picker)
		if (
			request.method === "POST" &&
			url.pathname === "/api/facebook/pages/select"
		) {
			return await selectFacebookPage(request, env);
		}

		// Activate / Switch Facebook Page
		if (
			request.method === "POST" &&
			url.pathname === "/api/facebook/pages/activate"
		) {
			return await activateFacebookPage(request, env);
		}

		// Instagram OAuth Start
		if (
			request.method === "GET" &&
			(url.pathname === "/api/instagram/auth" || url.pathname === "/api/auth/instagram/connect" || url.pathname === "/api/auth/instagram")
		) {
			return await instagramAuth(request, env);
		}

		// Instagram OAuth callback from Meta redirect
		if (
			request.method === "GET" &&
			(url.pathname === "/api/instagram/callback" || url.pathname === "/api/auth/instagram/callback")
		) {
			return await instagramCallback(request, env);
		}

		// Get connected Instagram Business accounts
		if (
			request.method === "GET" &&
			(url.pathname === "/api/instagram/accounts" || url.pathname === "/api/auth/instagram/accounts")
		) {
			return await getInstagramAccountsForUser(request, env);
		}

		// Connect / Sync Instagram account directly via Access Token
		if (
			request.method === "POST" &&
			(url.pathname === "/api/instagram/sync-token" || url.pathname === "/api/instagram/connect-direct" || url.pathname === "/api/auth/instagram/sync-token")
		) {
			return await syncInstagramDirectToken(request, env);
		}

		// Post to Instagram
		if (
			request.method === "POST" &&
			(url.pathname === "/api/instagram/post" || url.pathname === "/api/auth/instagram/post")
		) {
			return await handleInstagramPost(request, env);
		}

		// Select Instagram Account (after OAuth picker)
		if (
			request.method === "POST" &&
			url.pathname === "/api/instagram/accounts/select"
		) {
			return await selectInstagramAccount(request, env);
		}

		// Activate / Switch Instagram Account
		if (
			request.method === "POST" &&
			url.pathname === "/api/instagram/accounts/activate"
		) {
			return await activateInstagramAccount(request, env);
		}

		// Pinterest OAuth Start
		if (
			request.method === "GET" &&
			(url.pathname === "/api/pinterest/auth" || url.pathname === "/api/auth/pinterest/connect" || url.pathname === "/api/auth/pinterest")
		) {
			return await pinterestAuth(request, env);
		}

		// Pinterest OAuth callback from Pinterest redirect
		if (
			request.method === "GET" &&
			(url.pathname === "/api/pinterest/callback" || url.pathname === "/api/auth/pinterest/callback")
		) {
			return await pinterestCallback(request, env);
		}

		// Get connected Pinterest accounts
		if (
			request.method === "GET" &&
			(url.pathname === "/api/pinterest/accounts" || url.pathname === "/api/auth/pinterest/accounts")
		) {
			return await getPinterestAccountsForUser(request, env);
		}

		// Get Pinterest boards
		if (
			request.method === "GET" &&
			(url.pathname === "/api/pinterest/boards" || url.pathname === "/api/auth/pinterest/boards")
		) {
			return await getPinterestBoardsForUser(request, env);
		}

		// Create Pinterest board
		if (
			request.method === "POST" &&
			(url.pathname === "/api/pinterest/boards" || url.pathname === "/api/auth/pinterest/boards")
		) {
			return await createPinterestBoardForUser(request, env);
		}

		// Activate / Switch Pinterest Account
		if (
			request.method === "POST" &&
			url.pathname === "/api/pinterest/accounts/activate"
		) {
			return await activatePinterestAccount(request, env);
		}

		// Post / Publish Pin to Pinterest
		if (
			request.method === "POST" &&
			(url.pathname === "/api/pinterest/post" || url.pathname === "/api/auth/pinterest/post")
		) {
			return await handlePinterestPost(request, env);
		}

		// LinkedIn OAuth Start
		if (
			request.method === "GET" &&
			(url.pathname === "/api/linkedin/auth" || url.pathname === "/api/auth/linkedin/connect" || url.pathname === "/api/auth/linkedin")
		) {
			return await linkedinAuth(request, env);
		}

		// LinkedIn OAuth callback from LinkedIn redirect
		if (
			request.method === "GET" &&
			(url.pathname === "/api/linkedin/callback" || url.pathname === "/api/auth/linkedin/callback")
		) {
			return await linkedinCallback(request, env);
		}

		// Get connected LinkedIn accounts
		if (
			request.method === "GET" &&
			(url.pathname === "/api/linkedin/accounts" || url.pathname === "/api/auth/linkedin/accounts")
		) {
			return await getLinkedInAccountsForUser(request, env);
		}

		// Activate / Switch LinkedIn Account
		if (
			request.method === "POST" &&
			url.pathname === "/api/linkedin/accounts/activate"
		) {
			return await activateLinkedInAccount(request, env);
		}

		// Post to LinkedIn
		if (
			request.method === "POST" &&
			(url.pathname === "/api/linkedin/post" || url.pathname === "/api/auth/linkedin/post")
		) {
			return await handleLinkedInPost(request, env);
		}

		// TikTok OAuth Start
		if (
			request.method === "GET" &&
			(url.pathname === "/api/tiktok/auth" || url.pathname === "/api/auth/tiktok/connect" || url.pathname === "/api/auth/tiktok")
		) {
			return await tiktokAuth(request, env);
		}

		// TikTok OAuth callback from TikTok redirect
		if (
			request.method === "GET" &&
			(url.pathname === "/api/tiktok/callback" || url.pathname === "/api/auth/tiktok/callback")
		) {
			return await tiktokCallback(request, env);
		}

		// Get connected TikTok accounts
		if (
			request.method === "GET" &&
			(url.pathname === "/api/tiktok/accounts" || url.pathname === "/api/auth/tiktok/accounts")
		) {
			return await getTikTokAccountsForUser(request, env);
		}

		// Activate / Switch TikTok Account
		if (
			request.method === "POST" &&
			url.pathname === "/api/tiktok/accounts/activate"
		) {
			return await activateTikTokAccount(request, env);
		}

		// Disconnect TikTok Account
		if (
			(request.method === "POST" && (url.pathname === "/api/tiktok/disconnect" || url.pathname === "/api/auth/tiktok/disconnect")) ||
			(request.method === "DELETE" && (url.pathname === "/api/tiktok/accounts" || url.pathname.startsWith("/api/tiktok/accounts/")))
		) {
			return await disconnectTikTokAccount(request, env);
		}

		// Refresh TikTok Token
		if (
			request.method === "POST" &&
			(url.pathname === "/api/tiktok/token/refresh" || url.pathname === "/api/auth/tiktok/token/refresh")
		) {
			return await refreshTikTokTokenHandler(request, env);
		}

		// Post / Publish video to TikTok
		if (
			request.method === "POST" &&
			(url.pathname === "/api/tiktok/post" || url.pathname === "/api/auth/tiktok/post")
		) {
			return await handleTikTokPost(request, env, ctx);
		}

		// Check TikTok Video Publish Status
		if (
			request.method === "GET" &&
			(url.pathname === "/api/tiktok/status" || url.pathname === "/api/auth/tiktok/status")
		) {
			return await handleTikTokStatus(request, env);
		}

		// Refresh TikTok Video Publish Status for Pending Posts
		if (
			request.method === "POST" &&
			(url.pathname === "/api/tiktok/refresh-status" || url.pathname === "/api/auth/tiktok/refresh-status")
		) {
			return await handleTikTokRefreshStatus(request, env);
		}

		// Threads OAuth Start
		if (
			request.method === "GET" &&
			(url.pathname === "/api/threads/auth" || url.pathname === "/api/auth/threads/connect" || url.pathname === "/api/auth/threads")
		) {
			return await threadsAuth(request, env);
		}

		// Threads OAuth callback from Meta redirect
		if (
			request.method === "GET" &&
			(url.pathname === "/api/threads/callback" || url.pathname === "/api/auth/threads/callback")
		) {
			return await threadsCallback(request, env);
		}

		// Get connected Threads accounts
		if (
			request.method === "GET" &&
			(url.pathname === "/api/threads/accounts" || url.pathname === "/api/auth/threads/accounts")
		) {
			return await getThreadsAccountsForUser(request, env);
		}

		// Activate / Switch Threads Account
		if (
			request.method === "POST" &&
			url.pathname === "/api/threads/accounts/activate"
		) {
			return await activateThreadsAccount(request, env);
		}

		// Disconnect Threads Account
		if (
			(request.method === "POST" && (url.pathname === "/api/threads/disconnect" || url.pathname === "/api/auth/threads/disconnect")) ||
			(request.method === "DELETE" && (url.pathname === "/api/threads/accounts" || url.pathname.startsWith("/api/threads/accounts/")))
		) {
			return await disconnectThreadsAccount(request, env);
		}

		// Refresh Threads Token
		if (
			request.method === "POST" &&
			(url.pathname === "/api/threads/token/refresh" || url.pathname === "/api/auth/threads/token/refresh")
		) {
			return await refreshThreadsTokenHandler(request, env);
		}

		// Post / Publish to Threads
		if (
			request.method === "POST" &&
			(url.pathname === "/api/threads/post" || url.pathname === "/api/auth/threads/post")
		) {
			return await handleThreadsPost(request, env);
		}

		// Get Post History from D1 database
		if (
			request.method === "GET" &&
			url.pathname === "/api/posts"
		) {
			return await handleGetPosts(request, env);
		}

		// =========================================================================
		// Scheduler Engine Routes (Phase 2: Scheduler API)
		// =========================================================================

		// Cancel scheduled post
		if (
			request.method === "POST" &&
			url.pathname.startsWith("/api/schedule/") &&
			url.pathname.endsWith("/cancel")
		) {
			return await handleCancelSchedule(request, env);
		}

		// Create scheduled post (draft or scheduled)
		if (
			request.method === "POST" &&
			(url.pathname === "/api/schedule" || url.pathname === "/api/schedule/")
		) {
			return await handleCreateSchedule(request, env);
		}

		// List scheduled posts (paginated, filtered)
		if (
			request.method === "GET" &&
			(url.pathname === "/api/schedule" || url.pathname === "/api/schedule/")
		) {
			return await handleListSchedule(request, env);
		}

		// Get single scheduled post with targets and logs
		if (
			request.method === "GET" &&
			url.pathname.startsWith("/api/schedule/")
		) {
			return await handleGetSchedule(request, env);
		}

		// Edit scheduled post
		if (
			(request.method === "PUT" || request.method === "PATCH") &&
			url.pathname.startsWith("/api/schedule/")
		) {
			return await handleUpdateSchedule(request, env);
		}

		// Delete draft post
		if (
			request.method === "DELETE" &&
			url.pathname.startsWith("/api/schedule/")
		) {
			return await handleDeleteSchedule(request, env);
		}

		// Serve Media from Cloudflare R2 bucket (socialhub-media)
		if (
			request.method === "GET" &&
			url.pathname.startsWith("/api/media/")
		) {
			const key = decodeURIComponent(url.pathname.replace(/^\/api\/media\//, ""));
			if (!env.socialhub_media) {
				return withCors(new Response("R2 storage not configured", { status: 500 }), request);
			}
			const object = await env.socialhub_media.get(key);
			if (!object) {
				return withCors(new Response("Media not found", { status: 404 }), request);
			}
			const headers = new Headers();
			object.writeHttpMetadata(headers);
			headers.set("etag", object.httpEtag);
			headers.set("Cache-Control", "public, max-age=31536000, immutable");
			return withCors(new Response(object.body, { headers }), request);
		}

		// Health check
		if (
			request.method === "GET" &&
			url.pathname === "/api/health"
		) {
			return withCors(Response.json({
				success: true,
				service: "SocialHub AI Backend",
				status: "running",
			}), request);
		}

		return withCors(new Response("Not Found", {
			status: 404,
		}), request);
	},

	async scheduled(event, env, ctx) {
		console.log(`[Scheduler] Cron trigger fired at ${new Date(event.scheduledTime).toISOString()}`);
		const result = await processDueTargets(env);
		console.log(`[Scheduler] Cron completed:`, result);
		return result;
	},

	async queue(batch, env, ctx) {
		console.log(`[Queue] Processing batch of ${batch.messages.length} message(s)`);
		await consumeQueue(batch, env, ctx);
	},
};