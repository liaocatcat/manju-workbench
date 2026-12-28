import { apiRequest } from './client'
import type { VideoContinuityInfo } from './types'

export interface VideoRefItem {
  id: string
  token: string
  kind: string
  name: string
  role?: string
  path?: string | null
  visual?: string
  available?: boolean
  selectable?: boolean
  is_keyframe?: boolean
  checked?: boolean
  order?: number | null
  placeholder?: string | null
}

export interface VideoRefPlaceholder {
  order: number
  token?: string
  id?: string | null
  name?: string
  kind?: string
  path?: string | null
  is_keyframe?: boolean
  placeholder: string
  is_last?: boolean
  /** Synthetic placeholder for the previous segment's last frame (continuity). */
  synthetic?: boolean
  source_segment?: string | null
}

export interface VideoRefOptions {
  segment_id: string
  project_id?: string
  mode: string
  refs_mode?: string
  max_refs?: number
  stored_refs: string[]
  auto_refs: string[]
  effective_refs: string[]
  explicit: boolean
  refs_sha?: string
  items: VideoRefItem[]
  placeholders: VideoRefPlaceholder[]
  warnings?: string[]
  continuity?: VideoContinuityInfo
  changed?: boolean
  saved?: { enabled: boolean; target: string }
}

export async function getVideoRefOptions(sid: string): Promise<VideoRefOptions> {
  const data = await apiRequest<VideoRefOptions>(`/segments/${encodeURIComponent(sid)}/video-refs`, {
    timeoutMs: 12000,
  })
  return data ?? {
    segment_id: sid, mode: 'ref2va', stored_refs: [], auto_refs: [], effective_refs: [],
    explicit: false, items: [], placeholders: [], warnings: [],
  }
}

export async function putVideoRefs(
  sid: string,
  body: { refs?: string[]; auto?: boolean },
): Promise<VideoRefOptions> {
  const data = await apiRequest<VideoRefOptions>(`/segments/${encodeURIComponent(sid)}/video-refs`, {
    method: 'PUT',
    body,
    timeoutMs: 15000,
  })
  return data ?? {
    segment_id: sid, mode: 'ref2va', stored_refs: [], auto_refs: [], effective_refs: [],
    explicit: false, items: [], placeholders: [], warnings: [],
  }
}

// ------------------------------------------------------- 接上一段尾帧（视频连贯）
export type VideoContinuityTarget = 'off' | 'first_frame' | 'reference' | 'auto'

export interface VideoContinuityInput {
  enabled?: boolean
  target?: VideoContinuityTarget
  mode?: VideoContinuityTarget
}

export interface VideoContinuityBatchUpdated {
  segment_id: string
  code?: string
  mode?: string
  enabled: boolean
  target: string
  changed: boolean
  warnings?: string[]
}

export interface VideoContinuityBatchResult {
  updated: VideoContinuityBatchUpdated[]
  skipped: Array<{ segment_id: string; code?: string; reason: string; fix?: string | null }>
  failed: Array<{ segment_id: string; code?: string; error: string }>
  total: number
}

/** 设置/关闭某一段的「接上一段尾帧」（首帧或最优先参考图）；返回最新 refs/continuity 选项。 */
export async function putVideoContinuity(
  sid: string,
  body: VideoContinuityInput,
): Promise<VideoRefOptions> {
  const data = await apiRequest<VideoRefOptions>(`/segments/${encodeURIComponent(sid)}/video-continuity`, {
    method: 'PUT',
    body,
    timeoutMs: 15000,
  })
  return data ?? {
    segment_id: sid, mode: 'ref2va', stored_refs: [], auto_refs: [], effective_refs: [],
    explicit: false, items: [], placeholders: [], warnings: [],
  }
}

/** 批量设置「接上一段尾帧」；target=auto 时按每段视频模式自动选首帧/最优先参考图。 */
export async function batchVideoContinuity(
  pid: string,
  body: { segment_ids: string[]; enabled?: boolean; target?: VideoContinuityTarget },
): Promise<VideoContinuityBatchResult> {
  const data = await apiRequest<VideoContinuityBatchResult>(
    `/projects/${encodeURIComponent(pid)}/video-continuity/batch`,
    { method: 'POST', body, timeoutMs: 30000 },
  )
  return data ?? { updated: [], skipped: [], failed: [], total: 0 }
}
