import React, { useState } from "react"

import {
  X,
  Plus,
  Store,
  Check,
  Loader2,
  ExternalLink,
  Send,
} from "lucide-react"

import {
  FaFacebookF,
  FaInstagram,
  FaLinkedinIn,
  FaYoutube,
  FaTiktok,
  FaPinterestP,
  FaXTwitter,
} from "react-icons/fa6"

import { SiThreads } from "react-icons/si"

export interface FacebookPage {
  page_id?: string

  id?: string

  page_name?: string

  name?: string

  category?: string
}

export interface InstagramAccount {
  id?: string

  instagram_business_id?: string

  username: string

  name?: string
}

export interface PinterestAccount {
  id?: string

  pinterest_user_id?: string

  username: string

  business_name?: string

  profile_image?: string
}

export interface LinkedInAccount {
  id?: string

  linkedin_id?: string

  linkedin_urn?: string

  name: string

  email?: string

  profile_picture?: string
}

export interface TikTokAccount {
  id?: string

  open_id?: string

  username: string

  display_name?: string

  avatar_url?: string
}

export interface ThreadsAccount {
  id?: string

  threads_user_id?: string

  username: string

  name?: string

  profile_picture_url?: string

  biography?: string

  token_expires_at?: string

  is_token_expired?: boolean
}

interface ConnectNewChannelModalProps {
  isOpen: boolean

  onClose: () => void

  apiUrl: string

  fbPages: FacebookPage[]

  igAccounts: InstagramAccount[]

  pinterestAccounts?: PinterestAccount[]

  linkedinAccounts?: LinkedInAccount[]

  tiktokAccounts?: TikTokAccount[]

  threadsAccounts?: ThreadsAccount[]

  onChannelConnected?: () => void

  onDisconnectThreads?: (accountId?: string) => Promise<void> | void
}

export function ConnectNewChannelModal({
  isOpen,

  onClose,

  apiUrl,

  fbPages,

  igAccounts,

  pinterestAccounts = [],

  linkedinAccounts = [],

  tiktokAccounts = [],

  threadsAccounts = [],

  onChannelConnected,

  onDisconnectThreads,
}: ConnectNewChannelModalProps) {
  const [requestChannelOpen, setRequestChannelOpen] = useState(false)

  const [requestedChannelName, setRequestedChannelName] = useState("")

  const [requestSubmitted, setRequestSubmitted] = useState(false)

  const [infoModal, setInfoModal] = useState<{
    title: string
    subtitle: string
    icon: React.ReactNode
    color: string
  } | null>(null)

  // Switcher modal states

  const [fbSwitcherOpen, setFbSwitcherOpen] = useState(false)

  const [igSwitcherOpen, setIgSwitcherOpen] = useState(false)

  const [pinSwitcherOpen, setPinSwitcherOpen] = useState(false)

  const [linkedinSwitcherOpen, setLinkedinSwitcherOpen] = useState(false)

  const [tiktokSwitcherOpen, setTiktokSwitcherOpen] = useState(false)

  const [threadsSwitcherOpen, setThreadsSwitcherOpen] = useState(false)

  const [activatingId, setActivatingId] = useState<string | null>(null)

  const [disconnectingThreadsId, setDisconnectingThreadsId] =
    useState<string | null>(null)

  const [threadsModalError, setThreadsModalError] = useState<string | null>(
    null,
  )

  if (!isOpen) return null

  const isFbConnected = fbPages.length > 0

  const isIgConnected = igAccounts.length > 0

  const isPinConnected = pinterestAccounts.length > 0

  const isLinkedInConnected = linkedinAccounts.length > 0

  const isTikTokConnected = tiktokAccounts.length > 0

  const isThreadsConnected = threadsAccounts.length > 0

  const handleSelectChannel = (channelId: string) => {
    switch (channelId) {
      case "facebook":
        if (fbPages.length > 1) {
          setFbSwitcherOpen(true)
        } else {
          window.location.href = `${apiUrl}/api/auth/facebook/connect`
        }

        break

      case "instagram":
        if (igAccounts.length > 1) {
          setIgSwitcherOpen(true)
        } else {
          window.location.href = `${apiUrl}/api/auth/instagram/connect`
        }

        break

      case "pinterest":
        if (pinterestAccounts.length > 1) {
          setPinSwitcherOpen(true)
        } else {
          window.location.href = `${apiUrl}/api/auth/pinterest/connect`
        }

        break

      case "linkedin":
        if (linkedinAccounts.length > 1) {
          setLinkedinSwitcherOpen(true)
        } else {
          window.location.href = `${apiUrl}/api/auth/linkedin/connect`
        }

        break

      case "tiktok":
        if (tiktokAccounts.length > 1) {
          setTiktokSwitcherOpen(true)
        } else {
          window.location.href = `${apiUrl}/api/auth/tiktok/connect`
        }

        break

      case "threads":
        if (threadsAccounts.length > 0) {
          setThreadsModalError(null)

          setThreadsSwitcherOpen(true)
        } else {
          window.location.href = `${apiUrl}/api/auth/threads/connect`
        }

        break

      case "request":
        setRequestChannelOpen(true)

        break

      default: {
        const found = channels.find((c) => c.id === channelId)

        if (found) {
          setInfoModal({
            title: found.name,

            subtitle: found.desc,

            icon: found.icon,

            color: found.colorBg,
          })
        }

        break
      }
    }
  }

  const handleActivateFbPage = async (pageId: string) => {
    setActivatingId(pageId)

    try {
      const res = await fetch(`${apiUrl}/api/facebook/pages/activate`, {
        method: "POST",

        credentials: "include",

        headers: { "Content-Type": "application/json" },

        body: JSON.stringify({ pageId }),
      })

      if (res.ok) {
        if (onChannelConnected) onChannelConnected()

        setFbSwitcherOpen(false)
      }
    } catch (err) {
      console.error("Error activating FB page:", err)
    } finally {
      setActivatingId(null)
    }
  }

  const handleActivateIgAccount = async (accountId: string) => {
    setActivatingId(accountId)

    try {
      const res = await fetch(`${apiUrl}/api/instagram/accounts/activate`, {
        method: "POST",

        credentials: "include",

        headers: { "Content-Type": "application/json" },

        body: JSON.stringify({ accountId }),
      })

      if (res.ok) {
        if (onChannelConnected) onChannelConnected()

        setIgSwitcherOpen(false)
      }
    } catch (err) {
      console.error("Error activating IG account:", err)
    } finally {
      setActivatingId(null)
    }
  }

  const handleActivatePinAccount = async (accountId: string) => {
    setActivatingId(accountId)

    try {
      const res = await fetch(`${apiUrl}/api/pinterest/accounts/activate`, {
        method: "POST",

        credentials: "include",

        headers: { "Content-Type": "application/json" },

        body: JSON.stringify({ accountId }),
      })

      if (res.ok) {
        if (onChannelConnected) onChannelConnected()

        setPinSwitcherOpen(false)
      }
    } catch (err) {
      console.error("Error activating Pinterest account:", err)
    } finally {
      setActivatingId(null)
    }
  }

  const handleActivateLinkedInAccount = async (accountId: string) => {
    setActivatingId(accountId)

    try {
      const res = await fetch(`${apiUrl}/api/linkedin/accounts/activate`, {
        method: "POST",

        credentials: "include",

        headers: { "Content-Type": "application/json" },

        body: JSON.stringify({ accountId }),
      })

      if (res.ok) {
        if (onChannelConnected) onChannelConnected()

        setLinkedinSwitcherOpen(false)
      }
    } catch (err) {
      console.error("Error activating LinkedIn account:", err)
    } finally {
      setActivatingId(null)
    }
  }

  const handleActivateTikTokAccount = async (accountId: string) => {
    setActivatingId(accountId)

    try {
      const res = await fetch(`${apiUrl}/api/tiktok/accounts/activate`, {
        method: "POST",

        credentials: "include",

        headers: { "Content-Type": "application/json" },

        body: JSON.stringify({ accountId }),
      })

      if (res.ok) {
        if (onChannelConnected) onChannelConnected()

        setTiktokSwitcherOpen(false)
      }
    } catch (err) {
      console.error("Error activating TikTok account:", err)
    } finally {
      setActivatingId(null)
    }
  }

  const handleActivateThreadsAccount = async (accountId: string) => {
    setActivatingId(accountId)

    setThreadsModalError(null)

    try {
      const res = await fetch(`${apiUrl}/api/threads/accounts/activate`, {
        method: "POST",

        credentials: "include",

        headers: { "Content-Type": "application/json" },

        body: JSON.stringify({ accountId }),
      })

      const data = await res.json().catch(() => ({}))

      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to switch Threads account.")
      }

      if (onChannelConnected) onChannelConnected()

      setThreadsSwitcherOpen(false)
    } catch (err: any) {
      setThreadsModalError(err.message || "Error activating Threads account.")
    } finally {
      setActivatingId(null)
    }
  }

  const handleDisconnectThreadsInModal = async (accountId: string) => {
    setThreadsModalError(null)

    setDisconnectingThreadsId(accountId)

    try {
      if (onDisconnectThreads) {
        await onDisconnectThreads(accountId)
      } else {
        const res = await fetch(`${apiUrl}/api/threads/disconnect`, {
          method: "POST",

          credentials: "include",

          headers: { "Content-Type": "application/json" },

          body: JSON.stringify({ accountId }),
        })

        const data = await res.json().catch(() => ({}))

        if (!res.ok || !data.success) {
          throw new Error(data.error || "Failed to disconnect Threads account.")
        }

        if (onChannelConnected) onChannelConnected()
      }

      if (threadsAccounts.length <= 1) {
        setThreadsSwitcherOpen(false)
      }
    } catch (err: any) {
      setThreadsModalError(
        err.message || "Failed to disconnect Threads account.",
      )
    } finally {
      setDisconnectingThreadsId(null)
    }
  }

  const handleRequestSubmit = (e: React.FormEvent) => {
    e.preventDefault()

    if (!requestedChannelName.trim()) return

    setRequestSubmitted(true)

    setTimeout(() => {
      setRequestSubmitted(false)

      setRequestedChannelName("")

      setRequestChannelOpen(false)
    }, 2000)
  }

  const channels = [
    {
      id: "instagram",

      name: "Instagram",

      desc: "Business, Creator, or Personal",

      icon: <FaInstagram className="w-5 h-5 text-white" />,

      colorBg: "bg-gradient-to-tr from-[#f9ce34] via-[#ee2a7b] to-[#6228d7]",

      connected: isIgConnected,

      connectedLabel: isIgConnected ? `@${igAccounts[0]?.username}` : undefined,
    },

    {
      id: "threads",

      name: "Threads",

      desc: "Profile",

      icon: <SiThreads className="w-5 h-5 text-white" />,

      colorBg: "bg-black text-white",

      connected: isThreadsConnected,

      connectedLabel: isThreadsConnected
        ? `@${threadsAccounts[0]?.username}`
        : undefined,
    },

    {
      id: "linkedin",

      name: "LinkedIn",

      desc: "Page or Profile",

      icon: <FaLinkedinIn className="w-5 h-5 text-white" />,

      colorBg: "bg-[#0A66C2]",

      connected: isLinkedInConnected,

      connectedLabel: isLinkedInConnected
        ? linkedinAccounts[0]?.name
        : undefined,
    },

    {
      id: "facebook",

      name: "Facebook",

      desc: "Page or Group",

      icon: <FaFacebookF className="w-5 h-5 text-white" />,

      colorBg: "bg-[#1877F2]",

      connected: isFbConnected,

      connectedLabel: isFbConnected
        ? fbPages[0]?.page_name || fbPages[0]?.name
        : undefined,
    },

    {
      id: "youtube",

      name: "YouTube",

      desc: "Channel",

      icon: <FaYoutube className="w-5 h-5 text-white" />,

      colorBg: "bg-[#FF0000]",
    },

    {
      id: "tiktok",

      name: "TikTok",

      desc: "Business or Creator",

      icon: <FaTiktok className="w-5 h-5 text-white" />,

      colorBg: "bg-black text-white",

      connected: isTikTokConnected,

      connectedLabel: isTikTokConnected
        ? `@${tiktokAccounts[0]?.username || tiktokAccounts[0]?.display_name}`
        : undefined,
    },

    {
      id: "pinterest",

      name: "Pinterest",

      desc: "Business or Profile",

      icon: <FaPinterestP className="w-5 h-5 text-white" />,

      colorBg: "bg-[#E60023]",

      connected: isPinConnected,

      connectedLabel: isPinConnected
        ? `@${pinterestAccounts[0]?.username}`
        : undefined,
    },

    {
      id: "google-business",

      name: "Google Business",

      desc: "Profile",

      icon: <Store className="w-5 h-5 text-white" />,

      colorBg: "bg-[#4285F4]",
    },

    {
      id: "twitter",

      name: "Twitter / X",

      desc: "Profile",

      icon: <FaXTwitter className="w-5 h-5 text-white" />,

      colorBg: "bg-black text-white",
    },

    {
      id: "request",

      name: "Can't find it?",

      desc: "Request a channel",

      icon: <Plus className="w-5 h-5 text-gray-800 stroke-[2.5]" />,

      colorBg: "bg-gray-100 border border-gray-200",
    },
  ]

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px] animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="bg-white w-full max-w-3xl rounded-3xl shadow-2xl border border-gray-200/80 flex flex-col max-h-[88vh] overflow-hidden transition-all transform scale-100"
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
      >
        {/* Header */}
        <div className="relative px-6 py-5 border-b border-gray-100 flex items-center justify-center shrink-0">
          <h2
            id="modal-title"
            className="text-base sm:text-lg font-bold text-gray-900 tracking-tight text-center"
          >
            Connect a New Channel
          </h2>

          <button
            onClick={onClose}
            className="absolute right-5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg bg-gray-100 hover:bg-gray-200 flex items-center justify-center text-gray-500 hover:text-gray-800 transition cursor-pointer"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4 stroke-[2.5]" />
          </button>
        </div>

        {/* Scrollable Channels Grid */}
        <div className="p-6 sm:p-8 overflow-y-auto flex-1 custom-scrollbar">
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4.5">
            {channels.map((channel) => (
              <div
                key={channel.id}
                onClick={() => handleSelectChannel(channel.id)}
                className="relative bg-white border border-gray-200/90 hover:border-gray-300 rounded-2xl p-6 py-7 flex flex-col items-center justify-center text-center cursor-pointer hover:shadow-md hover:-translate-y-0.5 transition-all duration-150 group"
              >
                {/* Badge */}
                {channel.badge && (
                  <span className="absolute top-3.5 right-3.5 text-[10px] font-bold text-purple-700 bg-purple-100/80 px-2 py-0.5 rounded-full tracking-wide">
                    {channel.badge}
                  </span>
                )}

                {/* Channel Icon Box */}
                <div
                  className={`w-12 h-12 rounded-xl flex items-center justify-center mb-3.5 shadow-xs group-hover:scale-105 transition-transform duration-150 ${channel.colorBg}`}
                >
                  {channel.icon}
                </div>

                {/* Channel Name */}
                <h3 className="text-sm font-bold text-gray-900 group-hover:text-blue-600 transition-colors">
                  {channel.name}
                </h3>

                {/* Channel Description */}
                <p className="text-xs text-gray-500 font-normal leading-snug mt-1">
                  {channel.desc}
                </p>

                {/* Connected status badge if already connected */}
                {channel.connected && (
                  <div className="mt-2.5 flex flex-col items-center gap-1">
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                      <Check className="w-3 h-3 stroke-[3]" />
                      {channel.connectedLabel
                        ? `Connected (${channel.connectedLabel})`
                        : "Connected"}
                    </span>
                    {((channel.id === "facebook" && fbPages.length > 1) ||
                      (channel.id === "instagram" && igAccounts.length > 1) ||
                      (channel.id === "pinterest" &&
                        pinterestAccounts.length > 1) ||
                      (channel.id === "linkedin" &&
                        linkedinAccounts.length > 1)) && (
                      <span className="text-[10px] text-blue-600 font-semibold hover:underline">
                        Switch active (
                        {channel.id === "facebook"
                          ? fbPages.length
                          : channel.id === "instagram"
                            ? igAccounts.length
                            : channel.id === "pinterest"
                              ? pinterestAccounts.length
                              : linkedinAccounts.length}{" "}
                        available)
                      </span>
                    )}
                    {channel.id === "threads" && threadsAccounts.length > 0 && (
                      <span className="text-[10px] text-blue-600 font-semibold hover:underline">
                        {threadsAccounts.length > 1
                          ? `Manage / Switch (${threadsAccounts.length})`
                          : "Manage / Disconnect"}
                      </span>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Facebook Page Switcher Modal */}
      {fbSwitcherOpen && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setFbSwitcherOpen(false)}
        >
          <div
            className="bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl border border-gray-200 space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-[#1877F2] text-white flex items-center justify-center">
                  <FaFacebookF className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-gray-900">
                    Switch Facebook Page
                  </h3>
                  <p className="text-[11px] text-gray-400">
                    Select which connected page you want to use
                  </p>
                </div>
              </div>
              <button
                onClick={() => setFbSwitcherOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* List of Pages */}
            <div className="max-h-60 overflow-y-auto space-y-2 py-1">
              {fbPages.map((page, idx) => {
                const pageId = page.page_id || page.id || ""

                const pageName = page.page_name || page.name || "Unnamed Page"

                const isActive = idx === 0

                const isActivating = activatingId === pageId

                return (
                  <button
                    key={pageId || idx}
                    onClick={() => handleActivateFbPage(pageId)}
                    disabled={isActivating || isActive}
                    className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition ${
                      isActive
                        ? "border-emerald-500 bg-emerald-50/50 text-emerald-950 font-bold"
                        : "border-gray-200 hover:border-blue-400 hover:bg-blue-50/30 text-gray-800"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-8 h-8 rounded-lg bg-[#1877F2] text-white flex items-center justify-center font-bold text-xs shrink-0">
                        {pageName.charAt(0).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs truncate">{pageName}</p>
                        {page.category && (
                          <p className="text-[10px] text-gray-400 truncate">
                            {page.category}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 ml-2">
                      {isActivating ? (
                        <Loader2 className="w-4 h-4 text-blue-600 animate-spin" />
                      ) : isActive ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full font-bold">
                          <Check className="w-3 h-3" /> Active
                        </span>
                      ) : (
                        <span className="text-[11px] text-blue-600 font-semibold hover:underline">
                          Select
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Action buttons */}
            <div className="border-t border-gray-100 pt-3 flex flex-col gap-2">
              <button
                onClick={() => {
                  window.location.href = `${apiUrl}/api/auth/facebook/connect`
                }}
                className="w-full py-2 px-3 border border-gray-200 hover:bg-gray-50 text-gray-700 font-medium text-xs rounded-xl flex items-center justify-center gap-1.5 transition"
              >
                <Plus className="w-3.5 h-3.5" />
                Connect / Authorize more pages with Meta
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Instagram Account Switcher Modal */}
      {igSwitcherOpen && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setIgSwitcherOpen(false)}
        >
          <div
            className="bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl border border-gray-200 space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-[#f9ce34] via-[#ee2a7b] to-[#6228d7] text-white flex items-center justify-center">
                  <FaInstagram className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-gray-900">
                    Switch Instagram Account
                  </h3>
                  <p className="text-[11px] text-gray-400">
                    Select which connected account you want to use
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIgSwitcherOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* List of Accounts */}
            <div className="max-h-60 overflow-y-auto space-y-2 py-1">
              {igAccounts.map((account, idx) => {
                const accountId =
                  account.instagram_business_id || account.id || ""

                const username = account.username

                const isActive = idx === 0

                const isActivating = activatingId === accountId

                return (
                  <button
                    key={accountId || idx}
                    onClick={() => handleActivateIgAccount(accountId)}
                    disabled={isActivating || isActive}
                    className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition ${
                      isActive
                        ? "border-emerald-500 bg-emerald-50/50 text-emerald-950 font-bold"
                        : "border-gray-200 hover:border-pink-400 hover:bg-pink-50/30 text-gray-800"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-[#f9ce34] via-[#ee2a7b] to-[#6228d7] text-white flex items-center justify-center font-bold text-xs shrink-0">
                        {username ? username.charAt(0).toUpperCase() : "I"}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs truncate">@{username}</p>
                        {account.name && (
                          <p className="text-[10px] text-gray-400 truncate">
                            {account.name}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 ml-2">
                      {isActivating ? (
                        <Loader2 className="w-4 h-4 text-pink-600 animate-spin" />
                      ) : isActive ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full font-bold">
                          <Check className="w-3 h-3" /> Active
                        </span>
                      ) : (
                        <span className="text-[11px] text-pink-600 font-semibold hover:underline">
                          Select
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Action buttons */}
            <div className="border-t border-gray-100 pt-3 flex flex-col gap-2">
              <button
                onClick={() => {
                  window.location.href = `${apiUrl}/api/auth/instagram/connect`
                }}
                className="w-full py-2 px-3 border border-gray-200 hover:bg-gray-50 text-gray-700 font-medium text-xs rounded-xl flex items-center justify-center gap-1.5 transition"
              >
                <Plus className="w-3.5 h-3.5" />
                Connect / Authorize more accounts with Meta
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pinterest Account Switcher Modal */}
      {pinSwitcherOpen && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setPinSwitcherOpen(false)}
        >
          <div
            className="bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl border border-gray-200 space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-[#E60023] text-white flex items-center justify-center">
                  <FaPinterestP className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-gray-900">
                    Switch Pinterest Account
                  </h3>
                  <p className="text-[11px] text-gray-400">
                    Select which connected account you want to use
                  </p>
                </div>
              </div>
              <button
                onClick={() => setPinSwitcherOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* List of Pinterest Accounts */}
            <div className="max-h-60 overflow-y-auto space-y-2 py-1">
              {pinterestAccounts.map((account, idx) => {
                const accountId = account.pinterest_user_id || account.id || ""

                const username = account.username

                const isActive = idx === 0

                const isActivating = activatingId === accountId

                return (
                  <button
                    key={accountId || idx}
                    onClick={() => handleActivatePinAccount(accountId)}
                    disabled={isActivating || isActive}
                    className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition ${
                      isActive
                        ? "border-emerald-500 bg-emerald-50/50 text-emerald-950 font-bold"
                        : "border-gray-200 hover:border-red-400 hover:bg-red-50/30 text-gray-800"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-8 h-8 rounded-lg bg-[#E60023] text-white flex items-center justify-center font-bold text-xs shrink-0">
                        {username ? username.charAt(0).toUpperCase() : "P"}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs truncate">@{username}</p>
                        {account.business_name && (
                          <p className="text-[10px] text-gray-400 truncate">
                            {account.business_name}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 ml-2">
                      {isActivating ? (
                        <Loader2 className="w-4 h-4 text-red-600 animate-spin" />
                      ) : isActive ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full font-bold">
                          <Check className="w-3 h-3" /> Active
                        </span>
                      ) : (
                        <span className="text-[11px] text-red-600 font-semibold hover:underline">
                          Select
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Action buttons */}
            <div className="border-t border-gray-100 pt-3 flex flex-col gap-2">
              <button
                onClick={() => {
                  window.location.href = `${apiUrl}/api/auth/pinterest/connect`
                }}
                className="w-full py-2 px-3 border border-gray-200 hover:bg-gray-50 text-gray-700 font-medium text-xs rounded-xl flex items-center justify-center gap-1.5 transition"
              >
                <Plus className="w-3.5 h-3.5" />
                Connect / Authorize more accounts with Pinterest
              </button>
            </div>
          </div>
        </div>
      )}

      {/* LinkedIn Account Switcher Modal */}
      {linkedinSwitcherOpen && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setLinkedinSwitcherOpen(false)}
        >
          <div
            className="bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl border border-gray-200 space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-[#0A66C2] text-white flex items-center justify-center">
                  <FaLinkedinIn className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-gray-900">
                    Switch LinkedIn Account
                  </h3>
                  <p className="text-[11px] text-gray-400">
                    Select which connected account you want to use
                  </p>
                </div>
              </div>
              <button
                onClick={() => setLinkedinSwitcherOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* List of LinkedIn Accounts */}
            <div className="max-h-60 overflow-y-auto space-y-2 py-1">
              {linkedinAccounts.map((account, idx) => {
                const accountId = account.linkedin_id || account.id || ""

                const name = account.name

                const isActive = idx === 0

                const isActivating = activatingId === accountId

                return (
                  <button
                    key={accountId || idx}
                    onClick={() => handleActivateLinkedInAccount(accountId)}
                    disabled={isActivating || isActive}
                    className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition ${
                      isActive
                        ? "border-emerald-500 bg-emerald-50/50 text-emerald-950 font-bold"
                        : "border-gray-200 hover:border-blue-400 hover:bg-blue-50/30 text-gray-800"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-8 h-8 rounded-lg bg-[#0A66C2] text-white flex items-center justify-center font-bold text-xs shrink-0">
                        {name ? name.charAt(0).toUpperCase() : "L"}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs truncate">{name}</p>
                        {account.email && (
                          <p className="text-[10px] text-gray-400 truncate">
                            {account.email}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 ml-2">
                      {isActivating ? (
                        <Loader2 className="w-4 h-4 text-blue-600 animate-spin" />
                      ) : isActive ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full font-bold">
                          <Check className="w-3 h-3" /> Active
                        </span>
                      ) : (
                        <span className="text-[11px] text-blue-600 font-semibold hover:underline">
                          Select
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Action buttons */}
            <div className="border-t border-gray-100 pt-3 flex flex-col gap-2">
              <button
                onClick={() => {
                  window.location.href = `${apiUrl}/api/auth/linkedin/connect`
                }}
                className="w-full py-2 px-3 border border-gray-200 hover:bg-gray-50 text-gray-700 font-medium text-xs rounded-xl flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Connect / Authorize more accounts with LinkedIn
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TikTok Account Switcher Modal */}
      {tiktokSwitcherOpen && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setTiktokSwitcherOpen(false)}
        >
          <div
            className="bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl border border-gray-200 space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-black text-white flex items-center justify-center">
                  <FaTiktok className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-gray-900">
                    Switch TikTok Account
                  </h3>
                  <p className="text-[11px] text-gray-400">
                    Select which connected TikTok account you want to use
                  </p>
                </div>
              </div>
              <button
                onClick={() => setTiktokSwitcherOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* List of TikTok Accounts */}
            <div className="max-h-60 overflow-y-auto space-y-2 py-1">
              {tiktokAccounts.map((account, idx) => {
                const accountId = account.open_id || account.id || ""

                const name = account.display_name || account.username

                const isActive = idx === 0

                const isActivating = activatingId === accountId

                return (
                  <button
                    key={accountId || idx}
                    onClick={() => handleActivateTikTokAccount(accountId)}
                    disabled={isActivating || isActive}
                    className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition ${
                      isActive
                        ? "border-emerald-500 bg-emerald-50/50 text-emerald-950 font-bold"
                        : "border-gray-200 hover:border-gray-400 hover:bg-gray-50/50 text-gray-800"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      {account.avatar_url ? (
                        <img
                          src={account.avatar_url}
                          alt={name}
                          className="w-8 h-8 rounded-full object-cover shrink-0 border border-gray-200"
                        />
                      ) : (
                        <div className="w-8 h-8 rounded-lg bg-black text-white flex items-center justify-center font-bold text-xs shrink-0">
                          <FaTiktok className="w-4 h-4" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <p className="text-xs truncate">{name}</p>
                        {account.username && (
                          <p className="text-[10px] text-gray-400 truncate">
                            @{account.username}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 ml-2">
                      {isActivating ? (
                        <Loader2 className="w-4 h-4 text-black animate-spin" />
                      ) : isActive ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full font-bold">
                          <Check className="w-3 h-3" /> Active
                        </span>
                      ) : (
                        <span className="text-[11px] text-black font-semibold hover:underline">
                          Select
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Action buttons */}
            <div className="border-t border-gray-100 pt-3 flex flex-col gap-2">
              <button
                onClick={() => {
                  window.location.href = `${apiUrl}/api/auth/tiktok/connect`
                }}
                className="w-full py-2 px-3 border border-gray-200 hover:bg-gray-50 text-gray-700 font-medium text-xs rounded-xl flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Connect / Authorize more accounts with TikTok
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Threads Account Switcher / Manager Modal */}
      {threadsSwitcherOpen && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setThreadsSwitcherOpen(false)}
        >
          <div
            className="bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl border border-gray-200 space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-black text-white flex items-center justify-center">
                  <SiThreads className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-gray-900">
                    Threads Accounts
                  </h3>
                  <p className="text-[11px] text-gray-400">
                    Manage connected Threads profiles
                  </p>
                </div>
              </div>
              <button
                onClick={() => setThreadsSwitcherOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {threadsModalError && (
              <div className="p-2.5 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl text-xs font-medium">
                {threadsModalError}
              </div>
            )}

            {/* List of Threads Accounts */}
            <div className="max-h-60 overflow-y-auto space-y-2 py-1">
              {threadsAccounts.map((account, idx) => {
                const accountId = account.threads_user_id || account.id || ""

                const isActive = idx === 0

                const isActivating = activatingId === accountId

                const isDisconnecting = disconnectingThreadsId === accountId

                return (
                  <div
                    key={accountId || idx}
                    className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition ${
                      isActive
                        ? "border-emerald-500 bg-emerald-50/50 text-emerald-950"
                        : "border-gray-200 hover:border-gray-400 hover:bg-gray-50/50 text-gray-800"
                    }`}
                  >
                    <div
                      onClick={() => {
                        if (!isActive && !isActivating)
                          handleActivateThreadsAccount(accountId)
                      }}
                      className={`flex items-center gap-3 min-w-0 flex-1 ${
                        !isActive ? "cursor-pointer" : ""
                      }`}
                    >
                      {account.profile_picture_url ? (
                        <img
                          src={account.profile_picture_url}
                          alt={account.username}
                          className="w-8 h-8 rounded-full object-cover shrink-0 border border-gray-200"
                        />
                      ) : (
                        <div className="w-8 h-8 rounded-lg bg-black text-white flex items-center justify-center font-bold text-xs shrink-0">
                          <SiThreads className="w-4 h-4" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <p className="text-xs font-bold truncate">
                          @{account.username}
                        </p>
                        {account.name && (
                          <p className="text-[10px] text-gray-500 truncate">
                            {account.name}
                          </p>
                        )}
                        {account.is_token_expired && (
                          <p className="text-[10px] text-rose-600 font-semibold">
                            Token expired — reconnect
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 ml-2 flex items-center gap-2">
                      {isActivating ? (
                        <Loader2 className="w-4 h-4 text-black animate-spin" />
                      ) : isActive ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full font-bold">
                          <Check className="w-3 h-3" /> Active
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            handleActivateThreadsAccount(accountId)
                          }
                          className="text-[11px] text-black font-semibold hover:underline cursor-pointer"
                        >
                          Select
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isDisconnecting}
                        onClick={() =>
                          handleDisconnectThreadsInModal(accountId)
                        }
                        className="text-[11px] text-rose-600 hover:text-rose-700 font-semibold px-2 py-1 rounded-lg hover:bg-rose-50 transition cursor-pointer disabled:opacity-50"
                      >
                        {isDisconnecting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          "Disconnect"
                        )}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Action buttons */}
            <div className="border-t border-gray-100 pt-3 flex flex-col gap-2">
              <button
                onClick={() => {
                  window.location.href = `${apiUrl}/api/auth/threads/connect`
                }}
                className="w-full py-2 px-3 border border-gray-200 hover:bg-gray-50 text-gray-700 font-medium text-xs rounded-xl flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Connect / Authorize another Threads account
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Info / Connect Channel Sub-Modal for other channels */}
      {infoModal && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
          onClick={() => setInfoModal(null)}
        >
          <div
            className="bg-white w-full max-w-sm rounded-3xl p-6 shadow-2xl border border-gray-200 text-center space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className={`w-14 h-14 rounded-2xl mx-auto flex items-center justify-center ${infoModal.color}`}
            >
              {infoModal.icon}
            </div>
            <div>
              <h3 className="text-base font-bold text-gray-900">
                {infoModal.title}
              </h3>
              <p className="text-xs text-gray-500 mt-1">{infoModal.subtitle}</p>
            </div>
            <div className="p-3 bg-blue-50/70 border border-blue-100 rounded-xl text-xs text-blue-900 text-left">
              <p className="font-semibold mb-1">Channel Integration</p>
              <p className="text-blue-700 leading-relaxed">
                Connect your {infoModal.title} account to schedule posts,
                analyze engagement, and streamline your workflow directly from
                SocialHub.
              </p>
            </div>
            <div className="flex gap-2 pt-2">
              <button
                onClick={() => setInfoModal(null)}
                className="flex-1 py-2.5 border border-gray-200 hover:bg-gray-50 text-gray-700 font-semibold text-xs rounded-xl transition cursor-pointer"
              >
                Close
              </button>
              <button
                onClick={() => {
                  alert(
                    `${infoModal.title} integration is ready to connect with your API credentials.`,
                  )

                  setInfoModal(null)
                }}
                className="flex-1 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-xs transition cursor-pointer flex items-center justify-center gap-1.5"
              >
                <span>Authorize</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Request Channel Sub-Modal */}
      {requestChannelOpen && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
          onClick={() => setRequestChannelOpen(false)}
        >
          <div
            className="bg-white w-full max-w-sm rounded-3xl p-6 shadow-2xl border border-gray-200 space-y-4 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <h3 className="font-bold text-sm text-gray-900">
                Request a Channel
              </h3>
              <button
                onClick={() => setRequestChannelOpen(false)}
                className="text-gray-400 hover:text-gray-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {requestSubmitted ? (
              <div className="py-6 text-center space-y-2">
                <div className="w-12 h-12 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto">
                  <Check className="w-6 h-6 stroke-[2.5]" />
                </div>
                <h4 className="font-bold text-sm text-gray-900">
                  Request Received!
                </h4>
                <p className="text-xs text-gray-500">
                  Thank you for your feedback. We're continuously adding new
                  channels.
                </p>
              </div>
            ) : (
              <form onSubmit={handleRequestSubmit} className="space-y-4">
                <p className="text-xs text-gray-500">
                  Tell us which social channel or platform you'd like to manage
                  with SocialHub:
                </p>
                <div>
                  <input
                    type="text"
                    required
                    value={requestedChannelName}
                    onChange={(e) => setRequestedChannelName(e.target.value)}
                    placeholder="e.g. WhatsApp, Discord, Reddit, Lemon8..."
                    className="w-full px-3.5 py-2.5 text-xs border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-600 text-gray-900"
                  />
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setRequestChannelOpen(false)}
                    className="flex-1 py-2 border border-gray-200 hover:bg-gray-50 text-gray-700 font-semibold text-xs rounded-xl transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-xs transition cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Submit Request
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
