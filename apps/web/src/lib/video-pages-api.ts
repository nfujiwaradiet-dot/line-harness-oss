// 動画ページ（フォーク独自）の管理画面用 API。本家の api.ts には足さず別ファイルにしている
import { fetchApi } from './api'

export interface VideoPage {
  id: string
  account_id: string | null
  title: string
  slug: string
  status: 'draft' | 'active' | 'archived'
  video_prefix: string | null
  duration_seconds: number
  expire_hours: number | null
  start_scenario_id: string | null
  cta_at_seconds: number | null
  cta_label: string | null
  cta_url: string | null
  expired_message: string | null
  created_at: string
  updated_at: string
}

export interface VideoPageInput {
  accountId?: string | null
  title?: string
  slug?: string
  status?: VideoPage['status']
  videoPrefix?: string | null
  durationSeconds?: number
  expireHours?: number | null
  startScenarioId?: string | null
  ctaAtSeconds?: number | null
  ctaLabel?: string | null
  ctaUrl?: string | null
  expiredMessage?: string | null
}

export interface VideoPageAnalytics {
  page: VideoPage
  shareUrl: string | null
  stats: {
    viewers: number
    avg_max_position: number
    avg_watched_seconds: number
    reached_cta: number
    cta_clicks: number
    completed: number
  }
  dropoff: Array<{ percent: number; viewers: number }>
  viewers: Array<{
    friend_id: string
    friend_name: string | null
    first_opened_at: string
    last_opened_at: string
    open_count: number
    max_position_seconds: number
    watched_seconds: number
    cta_clicked_at: string | null
    completed_at: string | null
  }>
}

export const videoPageApi = {
  list: () => fetchApi<{ data: VideoPage[] }>('/api/video-pages'),
  get: (id: string) => fetchApi<{ data: VideoPage }>(`/api/video-pages/${id}`),
  create: (input: VideoPageInput) =>
    fetchApi<{ data: VideoPage }>('/api/video-pages', { method: 'POST', body: JSON.stringify(input) }),
  update: (id: string, input: VideoPageInput) =>
    fetchApi<{ data: VideoPage }>(`/api/video-pages/${id}`, { method: 'PUT', body: JSON.stringify(input) }),
  analytics: (id: string) => fetchApi<{ data: VideoPageAnalytics }>(`/api/video-pages/${id}/analytics`),
}
