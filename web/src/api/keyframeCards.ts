import { apiRequest } from './client'
import type { Keyframe } from './types'

/** Keyframe card (material) API.  One card has at most one generated image. */
export interface KeyframeCard {
  id: string
  project_id: string
  segment_id?: string | null
  title: string
  prompt_text: string
  refs?: unknown[]
  params?: Record<string, unknown>
  note?: string
  idx?: number
  created_at?: string
  updated_at?: string
  image?: Keyframe | null
  image_id?: string | null
  segment?: { id: string; idx: number; code: string; title?: string; ep?: number } | null
}

export interface KeyframeCardListResp {
  items: KeyframeCard[]
  total: number
  counts?: { cards: number; with_image: number; without_image: number; images: number }
}

export async function listKeyframeCards(
  pid: string,
  params: { q?: string; segment_id?: string; has_image?: boolean; status?: string } = {},
): Promise<KeyframeCardListResp> {
  const data = await apiRequest<KeyframeCardListResp>(`/projects/${encodeURIComponent(pid)}/keyframe-cards`, {
    query: {
      q: params.q,
      segment_id: params.segment_id,
      has_image: params.has_image === undefined ? undefined : String(params.has_image),
      status: params.status,
    },
    timeoutMs: 15000,
  })
  return data ?? { items: [], total: 0 }
}

export async function createKeyframeCard(pid: string, body: Record<string, unknown>): Promise<KeyframeCard> {
  return apiRequest<KeyframeCard>(`/projects/${encodeURIComponent(pid)}/keyframe-cards`, {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
}

export async function updateKeyframeCard(cid: string, body: Record<string, unknown>): Promise<KeyframeCard> {
  return apiRequest<KeyframeCard>(`/keyframe-cards/${encodeURIComponent(cid)}`, {
    method: 'PATCH',
    body,
    timeoutMs: 15000,
  })
}

export async function deleteKeyframeCard(cid: string, confirm = true): Promise<Record<string, unknown>> {
  return apiRequest(`/keyframe-cards/${encodeURIComponent(cid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 20000,
  })
}

export async function generateKeyframeCards(
  pid: string,
  cardIds: string[],
  body: Record<string, unknown> = {},
): Promise<{ run_id?: string; job_ids?: string[]; reused?: boolean }> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/keyframe-cards/generate`, {
    method: 'POST',
    body: { ...body, card_ids: cardIds, confirm: true },
    timeoutMs: 30000,
  })
}

export async function batchKeyframeCards(
  pid: string,
  body: {
    action: string
    card_ids?: string[]
    segment_ids?: string[]
    items?: Array<Record<string, unknown>>
    [k: string]: unknown
  },
): Promise<Record<string, unknown>> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/keyframe-cards/batch`, {
    method: 'POST',
    body,
    timeoutMs: 30000,
  })
}

export async function batchKeyframes(
  pid: string,
  body: { action: string; image_ids: string[]; [k: string]: unknown },
): Promise<Record<string, unknown>> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/keyframes/batch`, {
    method: 'POST',
    body,
    timeoutMs: 30000,
  })
}

export async function addKeyframeCardImage(
  pid: string,
  cid: string,
  body: Record<string, unknown>,
): Promise<Keyframe> {
  return apiRequest<Keyframe>(`/projects/${encodeURIComponent(pid)}/keyframe-cards/${encodeURIComponent(cid)}/image`, {
    method: 'POST',
    body,
    timeoutMs: 20000,
  })
}
