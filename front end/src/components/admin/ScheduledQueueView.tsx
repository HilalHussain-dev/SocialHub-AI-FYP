import React, { useState, useEffect } from "react"
import {
  Calendar,
  Loader2,
  AlertCircle,
  FileText,
  X,
  Clock,
} from "lucide-react"
import {
  FaFacebook,
  FaInstagram,
  FaLinkedinIn,
  FaThreads,
  FaPinterestP,
  FaTiktok,
} from "react-icons/fa6"

interface PostTarget {
  id: string
  platform:
    | "facebook"
    | "instagram"
    | "linkedin"
    | "pinterest"
    | "tiktok"
    | "threads"
  account_id: string
  status:
    | "scheduled"
    | "processing"
    | "retry_pending"
    | "published"
    | "failed"
    | "cancelled"
    | "needs_reauth"
    | "missed"
  published_at: string | null
  platform_post_id: string | null
  attempt_count: number
}

interface ScheduledPost {
  id: string
  caption: string | null
  media_url: string | null
  media_type: "text" | "image" | "video"
  scheduled_at: string
  timezone: string
  status:
    | "draft"
    | "scheduled"
    | "processing"
    | "published"
    | "partially_published"
    | "failed"
    | "cancelled"
    | "missed"
  ai_generated: 0 | 1
  created_at: string
  targets: PostTarget[]
}

interface ScheduledQueueViewProps {
  apiUrl: string
  onCreatePost: () => void
}

export function ScheduledQueueView({
  apiUrl,
  onCreatePost,
}: ScheduledQueueViewProps) {
  const [posts, setPosts] = useState<ScheduledPost[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [activeFilter, setActiveFilter] = useState<string>("scheduled")
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [rescheduleTime, setRescheduleTime] = useState<string>("")
  const [rescheduling, setRescheduling] = useState(false)

  const loadScheduled = async () => {
    setLoading(true)
    setError(null)
    try {
      const statusParam = activeFilter !== "all" ? `status=${activeFilter}` : ""
      const res = await fetch(
        `${apiUrl}/api/schedule?${statusParam}&limit=50&_t=${Date.now()}`,
        { credentials: "include", cache: "no-store" },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Failed to load")
      setPosts(data.data || [])
    } catch (e: any) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadScheduled()
  }, [activeFilter])

  const handleCancel = async (id: string) => {
    if (
      !window.confirm(
        "Cancel this scheduled post? This cannot be undone and will stop all pending publications.",
      )
    ) {
      return
    }

    setCancellingId(id)
    setActionError(null)
    try {
      const res = await fetch(`${apiUrl}/api/schedule/${id}/cancel`, {
        method: "POST",
        credentials: "include",
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Cancel failed")

      // Optimistic update: replace post status in local state
      setPosts((prev) =>
        prev.map((p) => (p.id === id ? { ...p, status: "cancelled" } : p)),
      )
    } catch (e: any) {
      setActionError(e.message)
    } finally {
      setCancellingId(null)
    }
  }

  const startEdit = (post: ScheduledPost) => {
    setEditingId(post.id)
    // Convert UTC ISO string to local datetime-local format
    const utcDate = new Date(post.scheduled_at)
    const localIso = new Date(
      utcDate.getTime() - utcDate.getTimezoneOffset() * 60000,
    )
      .toISOString()
      .slice(0, 16)
    setRescheduleTime(localIso)
    setActionError(null)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setRescheduleTime("")
  }

  const handleReschedule = async (id: string) => {
    if (!rescheduleTime) {
      setActionError("Please select a date and time")
      return
    }

    setRescheduling(true)
    setActionError(null)
    try {
      // Convert local datetime-local to UTC ISO string
      const localDate = new Date(rescheduleTime)
      const utcIso = new Date(
        localDate.getTime() + localDate.getTimezoneOffset() * 60000,
      ).toISOString()

      const res = await fetch(`${apiUrl}/api/schedule/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ scheduled_at: utcIso }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Reschedule failed")

      // Update local state
      setPosts((prev) =>
        prev.map((p) =>
          p.id === id ? { ...p, scheduled_at: data.data.scheduled_at } : p,
        ),
      )
      setEditingId(null)
      setRescheduleTime("")
    } catch (e: any) {
      setActionError(e.message)
    } finally {
      setRescheduling(false)
    }
  }

  const getPlatformIcon = (platform: string) => {
    switch (platform) {
      case "facebook":
        return <FaFacebook className="text-[#1877F2]" />
      case "instagram":
        return <FaInstagram className="text-[#E1306C]" />
      case "linkedin":
        return <FaLinkedinIn className="text-[#0A66C2]" />
      case "threads":
        return <FaThreads className="text-black" />
      case "pinterest":
        return <FaPinterestP className="text-[#E60023]" />
      case "tiktok":
        return <FaTiktok className="text-black" />
      default:
        return null
    }
  }

  const getStatusBadgeClasses = (
    status: string,
  ): { bg: string; text: string; border: string } => {
    switch (status) {
      case "scheduled":
        return {
          bg: "bg-blue-50",
          text: "text-blue-700",
          border: "border-blue-200",
        }
      case "processing":
        return {
          bg: "bg-amber-50",
          text: "text-amber-700",
          border: "border-amber-200",
        }
      case "published":
        return {
          bg: "bg-emerald-50",
          text: "text-emerald-700",
          border: "border-emerald-200",
        }
      case "partially_published":
        return {
          bg: "bg-yellow-50",
          text: "text-yellow-700",
          border: "border-yellow-200",
        }
      case "failed":
        return {
          bg: "bg-rose-50",
          text: "text-rose-700",
          border: "border-rose-200",
        }
      case "cancelled":
        return {
          bg: "bg-gray-100",
          text: "text-gray-500",
          border: "border-gray-200",
        }
      case "missed":
        return {
          bg: "bg-orange-50",
          text: "text-orange-700",
          border: "border-orange-200",
        }
      case "draft":
        return {
          bg: "bg-gray-50",
          text: "text-gray-600",
          border: "border-gray-200",
        }
      default:
        return {
          bg: "bg-gray-50",
          text: "text-gray-600",
          border: "border-gray-200",
        }
    }
  }

  const formatScheduledDate = (isoString: string, timezone: string) => {
    try {
      const date = new Date(isoString)
      const formatted = new Intl.DateTimeFormat("en-GB", {
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: timezone,
      }).format(date)
      return `${formatted} · ${timezone}`
    } catch (e) {
      return isoString
    }
  }

  const filters = [
    { label: "Upcoming", value: "scheduled" },
    { label: "Processing", value: "processing" },
    { label: "Published", value: "published" },
    { label: "Failed", value: "failed" },
    { label: "Cancelled", value: "cancelled" },
    { label: "All", value: "all" },
  ]

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <Loader2 className="w-8 h-8 text-gray-400 animate-spin mb-3" />
        <p className="text-sm text-gray-500">Loading scheduled posts…</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="bg-rose-50 border border-rose-200 rounded-2xl p-6 flex flex-col items-center justify-center text-center">
        <AlertCircle className="w-10 h-10 text-rose-500 mb-3" />
        <p className="text-sm font-semibold text-rose-700 mb-2">
          Failed to load scheduled posts
        </p>
        <p className="text-xs text-rose-600 mb-4">{error}</p>
        <button
          onClick={loadScheduled}
          className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white text-sm font-medium rounded-xl transition cursor-pointer"
        >
          Try again
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Filter bar */}
      <div className="flex flex-wrap gap-2">
        {filters.map((filter) => (
          <button
            key={filter.value}
            onClick={() => setActiveFilter(filter.value)}
            className={`px-4 py-2 text-xs font-semibold transition cursor-pointer ${
              activeFilter === filter.value
                ? "bg-gray-900 text-white rounded-full"
                : "bg-white border border-gray-200 text-gray-600 hover:bg-gray-50 rounded-full"
            }`}
          >
            {filter.label}
          </button>
        ))}
      </div>

      {/* Action error banner */}
      {actionError && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 flex items-center justify-between text-xs text-rose-700">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button
            onClick={() => setActionError(null)}
            className="text-rose-500 hover:text-rose-700 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Posts list */}
      {posts.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-200 p-12 shadow-sm flex flex-col items-center justify-center text-center">
          <div className="w-12 h-12 bg-gray-100 rounded-2xl flex items-center justify-center text-gray-300 mb-3">
            <Calendar className="w-6 h-6 stroke-[1.5]" />
          </div>
          <p className="text-sm font-semibold text-gray-500 mb-1">
            No posts in this queue
          </p>
          <p className="text-xs text-gray-400 mb-4">
            Create a scheduled post to see it here
          </p>
          <button
            onClick={onCreatePost}
            className="px-4 py-2 bg-[#a6e59a] hover:bg-[#95d489] text-gray-950 font-bold rounded-2xl text-sm transition cursor-pointer"
          >
            Create a post
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {posts.map((post) => {
            const statusClasses = getStatusBadgeClasses(post.status)
            const isEditable =
              post.status === "scheduled" || post.status === "draft"
            const isCancellable =
              post.status === "scheduled" || post.status === "draft"

            return (
              <div
                key={post.id}
                className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5"
              >
                <div className="flex gap-4">
                  {/* Thumbnail */}
                  <div className="shrink-0">
                    {post.media_url ? (
                      <img
                        src={post.media_url}
                        alt="Post media"
                        className="w-14 h-14 object-cover rounded-xl bg-gray-100"
                      />
                    ) : (
                      <div className="w-14 h-14 bg-gray-100 rounded-xl flex items-center justify-center text-gray-400">
                        <FileText className="w-6 h-6" />
                      </div>
                    )}
                  </div>

                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    {/* Caption and status badge row */}
                    <div className="flex items-start justify-between gap-3 mb-2">
                      <p className="text-sm text-gray-800 line-clamp-2 flex-1">
                        {post.caption ? (
                          post.caption
                        ) : (
                          <span className="text-gray-400 italic">
                            (no caption)
                          </span>
                        )}
                      </p>
                      <span
                        className={`text-[11px] font-semibold px-2.5 py-0.5 rounded-full border shrink-0 ${statusClasses.bg} ${statusClasses.text} ${statusClasses.border}`}
                      >
                        {post.status.replace("_", " ")}
                      </span>
                    </div>

                    {/* Date */}
                    <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-3">
                      <Calendar className="w-3.5 h-3.5" />
                      <span>
                        {formatScheduledDate(post.scheduled_at, post.timezone)}
                      </span>
                    </div>

                    {/* Platform icons */}
                    <div className="flex items-center gap-2 mb-3">
                      {post.targets.map((target) => (
                        <div
                          key={target.id}
                          title={`${target.platform}: ${target.status}`}
                          className="w-6 h-6 flex items-center justify-center text-sm"
                        >
                          {getPlatformIcon(target.platform)}
                        </div>
                      ))}
                    </div>

                    {/* Actions */}
                    {editingId !== post.id && (
                      <div className="flex items-center gap-2">
                        {isCancellable && (
                          <button
                            onClick={() => handleCancel(post.id)}
                            disabled={cancellingId === post.id}
                            className="px-3 py-1.5 bg-white border border-gray-300 rounded-xl text-xs font-semibold text-gray-700 hover:bg-gray-50 transition cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                          >
                            {cancellingId === post.id ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Cancelling...
                              </>
                            ) : (
                              "Cancel"
                            )}
                          </button>
                        )}
                        {isEditable && (
                          <button
                            onClick={() => startEdit(post)}
                            className="px-3 py-1.5 bg-white border border-gray-300 rounded-xl text-xs font-semibold text-gray-700 hover:bg-gray-50 transition cursor-pointer"
                          >
                            Reschedule
                          </button>
                        )}
                      </div>
                    )}

                    {/* Inline reschedule form */}
                    {editingId === post.id && (
                      <div className="mt-3 p-3 bg-gray-50 border border-gray-200 rounded-xl space-y-2">
                        <label className="block text-xs font-semibold text-gray-700">
                          New Date & Time:
                        </label>
                        <input
                          type="datetime-local"
                          value={rescheduleTime}
                          onChange={(e) => setRescheduleTime(e.target.value)}
                          className="w-full px-3 py-2 text-sm border border-gray-200 rounded-xl bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => handleReschedule(post.id)}
                            disabled={rescheduling}
                            className="px-3 py-1.5 bg-[#a6e59a] hover:bg-[#95d489] text-gray-950 font-bold rounded-xl text-xs transition cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                          >
                            {rescheduling ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Saving...
                              </>
                            ) : (
                              "Save"
                            )}
                          </button>
                          <button
                            onClick={cancelEdit}
                            disabled={rescheduling}
                            className="px-3 py-1.5 bg-white border border-gray-300 rounded-xl text-xs font-semibold text-gray-700 hover:bg-gray-50 transition cursor-pointer disabled:opacity-50"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
