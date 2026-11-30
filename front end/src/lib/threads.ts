const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8787";

// Threads OAuth MUST use the production backend URL for HTTPS compliance.
// Meta rejects all HTTP redirect URLs, so both the /auth initiation and /callback
// must run on the same HTTPS workers.dev backend so the CSRF state/nonce round-trips correctly.
const THREADS_BACKEND_URL =
    import.meta.env.VITE_THREADS_BACKEND_URL ||
    "https://socialhub-backend.hilalhussain1049.workers.dev";

export const connectThreads = (): void => {
    // Pass the current frontend origin so the production backend can redirect back here after OAuth
    const frontendOrigin = window.location.origin;
    window.location.href = `${THREADS_BACKEND_URL}/api/auth/threads/connect?origin=${encodeURIComponent(frontendOrigin)}`;
};
