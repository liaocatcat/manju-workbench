import { apiRequest } from './client'
import {
  estimateRecipeSeconds,
  recipeBadges,
  recipeDefaultSummary,
  styleEngine,
  styleLang,
} from '../lib/format'
import type {
  Asset,
  Clip,
  ComfyStatus,
  CompilePromptsResp,
  DeliveriesResp,
  EffectivePlan,
  EnqueueResp,
  EventItem,
  FinishGetResp,
  FinishRunResp,
  GateResult,
  HealthResponse,
  Impact,
  ImportPreview,
  ImportReport,
  Job,
  JobsResponse,
  Keyframe,
  KeyframeRefOptions,
  ModelInfo,
  MusicGenerateResp,
  MusicListResp,
  MusicPlan,
  PlanErrorItem,
  PlanGetResponse,
  PlanPreviewResponse,
  PlanSummaryResponse,
  ProjectDetail,
  ProjectSummary,
  PromptLint,
  QueueInfo,
  Recipe,
  Run,
  Scope,
  ScreenplayImportResult,
  ScreenplayParseApply,
  ScreenplayParsePreview,
  ScreenplayResp,
  SegmentPromptsResp,
  SegmentView,
  SourceResp,
  StatusResponse,
  Style,
  SwitchResponse,
  Template,
  VersionResponse,
} from './types'

// 被页面直接引用的响应类型统一从 endpoints 再导出，避免页面依赖两种导入路径。
export type { EnqueueResp } from './types'

/* ----------------------------------------------------------- 归一化（兼容 registry 原始形状） */

function normalizeStyle(s: Style): Style {
  const urls = Array.isArray(s.fourview_urls) ? s.fourview_urls : []
  return {
    ...s,
    engine: styleEngine(s),
    lang: styleLang(s),
    fourview_urls: urls,
    fourview_status: s.fourview_status ?? (urls.length ? 'available' : 'missing'),
  }
}

function normalizeRecipe(r: Recipe): Recipe {
  const ui = { ...(r.ui ?? {}) } as NonNullable<Recipe['ui']>
  const label = ui.label || r.name || r.id
  const summary = ui.summary || recipeDefaultSummary(r)
  const badges = recipeBadges(r)
  const est = Number(r.estimated_seconds ?? 0) > 0 ? Number(r.estimated_seconds) : estimateRecipeSeconds(r)
  const rating = Array.isArray(r.content_rating)
    ? (r.content_rating as unknown[]).includes('adult')
      ? 'adult'
      : 'sfw'
    : r.content_rating
  return {
    ...r,
    name: r.name || label,
    content_rating: rating,
    estimated_seconds: est,
    ui: { ...ui, label, summary, badges },
  }
}

function mapStageState(v: unknown): string {
  switch (String(v ?? '')) {
    case 'ready':
    case 'done':
      return 'done'
    case 'missing':
    case 'pending':
    case '':
      return 'pending'
    case 'stale':
      return 'stale'
    case 'failed':
      return 'failed'
    case 'running':
      return 'running'
    default:
      return String(v)
  }
}

function normalizeSegment(seg: SegmentView): SegmentView {
  const rawStages = (seg.stage_states ?? {}) as Record<string, unknown>
  const stage_states: Record<string, string> = {}
  for (const k of ['prompts', 'assets', 'keyframes', 'video', 'finish']) stage_states[k] = mapStageState(rawStages[k])
  let status = String(seg.status ?? 'pending')
  if (status === 'draft' || status === 'pending') {
    if (seg.selected?.clip_id) status = 'done'
    else status = 'pending'
  }
  if (status === 'ready') status = 'done'
  return {
    ...seg,
    status,
    stage_states,
    stale: Array.isArray(seg.stale) ? seg.stale : [],
    selected: seg.selected ?? {},
    overrides_count: Number(seg.overrides_count ?? 0),
  }
}

function normalizeProject(p: ProjectSummary & { defaults?: Record<string, unknown>; episode_count?: number }): ProjectSummary {
  const defaults = (p.defaults ?? {}) as Record<string, unknown>
  const style = String(p.style ?? defaults.style ?? '')
  const eps = p.episodes
  const episodes =
    typeof eps === 'number' ? eps : Array.isArray(eps) ? eps.length : Number(p.episode_count ?? 0) || 1
  return { ...p, style, episodes }
}

function normalizeModel(m: ModelInfo): ModelInfo {
  return { ...m, name: m.name ?? m.file ?? m.id, notes: m.notes ?? '' }
}

/* ----------------------------------------------------------- 容错提取工具 */

function pickItems<T>(data: unknown, keys: string[] = ['items', 'projects', 'styles', 'recipes', 'templates', 'models', 'segments']): T[] {
  if (Array.isArray(data)) return data as T[]
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as T[]
    }
    // dict-of-objects
    const vals = Object.values(obj).filter((v) => v && typeof v === 'object' && !Array.isArray(v))
    if (vals.length && Object.keys(obj).every((k) => k !== 'total' && k !== 'ok' && k !== 'version')) {
      const list = vals as T[]
      if (list.length && list.every((v) => typeof (v as { id?: unknown }).id === 'string')) return list
    }
  }
  return []
}

function pickPlan(data: unknown): EffectivePlan | null {
  if (!data || typeof data !== 'object') return null
  const obj = data as Record<string, unknown>
  if (obj.effective_plan && typeof obj.effective_plan === 'object') return obj.effective_plan as EffectivePlan
  if (obj.plan && typeof obj.plan === 'object') return obj.plan as EffectivePlan
  if (Array.isArray(obj.plans) && obj.plans.length) {
    const p = obj.plans[0] as { plan?: EffectivePlan }
    if (p?.plan) return p.plan
  }
  if ('video' in obj || 'image_recipe' in obj || 'style' in obj) return obj as EffectivePlan
  return null
}

export function normalizeValidationItems(
  validation: { errors?: PlanErrorItem[]; warns?: PlanErrorItem[] } | undefined | null,
): { errors: PlanErrorItem[]; warns: PlanErrorItem[] } {
  const errors = (validation?.errors ?? []).map((e) => ({ ...e, level: e.level ?? 'error' }))
  const warns = (validation?.warns ?? []).map((w) => ({ ...w, level: w.level ?? 'warn' }))
  return { errors, warns }
}

export { pickPlan }

/* ------------------------------------------------------------------ 系统 */

export function getHealth(): Promise<HealthResponse> {
  return apiRequest<HealthResponse>('/health', { timeoutMs: 3500 })
}

export function getVersion(): Promise<VersionResponse> {
  return apiRequest<VersionResponse>('/version', { timeoutMs: 4000 })
}

export function getStatus(): Promise<StatusResponse> {
  // /api/status 会探测 ComfyUI/tela/DSH；GPU 满载时偶发 2–5s，别让 6s 超时把灯误判成离线。
  return apiRequest<StatusResponse>('/status', { timeoutMs: 15000 })
}

export function runDoctor(): Promise<Record<string, unknown>> {
  return apiRequest<Record<string, unknown>>('/doctor', { timeoutMs: 12000 })
}

/* ------------------------------------------------------------ 注册表读 */

export async function listStyles(): Promise<Style[]> {
  const data = await apiRequest<unknown>('/styles', { timeoutMs: 8000 })
  return pickItems<Style>(data, ['items', 'styles']).map(normalizeStyle)
}

export async function listRecipes(params?: { kind?: string; status?: string }): Promise<Recipe[]> {
  const data = await apiRequest<unknown>('/recipes', { query: params, timeoutMs: 8000 })
  return pickItems<Recipe>(data, ['items', 'recipes']).map(normalizeRecipe)
}

export async function listTemplates(): Promise<Template[]> {
  const data = await apiRequest<unknown>('/templates', { timeoutMs: 8000 })
  return pickItems<Template>(data, ['items', 'templates']).map((t) => ({
    ...t,
    name: t.name || String(t.ui?.label ?? t.id),
  }))
}

export async function listModels(params?: { kind?: string }): Promise<ModelInfo[]> {
  const data = await apiRequest<unknown>('/models', { query: params, timeoutMs: 8000 })
  return pickItems<ModelInfo>(data, ['items', 'models']).map(normalizeModel)
}

/* ------------------------------------------------------------------ 项目 */

export interface CreateProjectPayload {
  title: string
  type?: string
  template?: string
  profile?: string
  content_rating?: string
  episodes?: number
  aspect?: string
  fps?: number
  segment_seconds?: number
  style?: string
  motion?: string
  image_recipe?: string
  video_recipe?: string
  toolchain?: string
  defaults?: Record<string, unknown>
  create_mode?: 'project_only'
  adult_consent?: { confirmed: true; version?: string }
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const data = await apiRequest<unknown>('/projects', { timeoutMs: 8000 })
  return pickItems<ProjectSummary>(data, ['items', 'projects']).map((p) => normalizeProject(p as never))
}

export async function getProject(pid: string): Promise<ProjectDetail> {
  const data = await apiRequest<ProjectDetail>(`/projects/${encodeURIComponent(pid)}`, { timeoutMs: 8000 })
  if (!data || typeof data !== 'object') return {}
  const raw = (data.project ?? {}) as ProjectSummary & { defaults?: Record<string, unknown> }
  const episodes = Array.isArray((data as { episodes?: unknown[] }).episodes)
    ? ((data as { episodes?: unknown[] }).episodes as unknown[]).length
    : raw.episodes
  const project = normalizeProject({
    ...raw,
    episodes,
    segment_count: Number((data as { segment_count?: number }).segment_count ?? raw.segment_count ?? 0),
  })
  return { ...data, project }
}

export async function createProject(payload: CreateProjectPayload): Promise<{ project: ProjectSummary; plan?: EffectivePlan }> {
  const data = await apiRequest<{ project?: ProjectSummary; plan?: EffectivePlan; summary?: unknown } | ProjectSummary>('/projects', {
    method: 'POST',
    body: payload,
    timeoutMs: 12000,
  })
  const obj = (data ?? {}) as { project?: ProjectSummary; plan?: EffectivePlan; summary?: { episode_count?: number; segment_count?: number } }
  if (obj.project) {
    const p = normalizeProject({
      ...obj.project,
      episode_count: obj.summary?.episode_count,
      segment_count: obj.summary?.segment_count ?? obj.project.segment_count,
    })
    return { project: p, plan: obj.plan }
  }
  return { project: normalizeProject(data as ProjectSummary), plan: obj.plan }
}

export function patchProject(pid: string, body: { title?: string; notes?: string }): Promise<unknown> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}`, { method: 'PATCH', body })
}

/* ------------------------------------------------------------ 段 / 计划 */

export async function listSegments(pid: string): Promise<SegmentView[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/segments`, { timeoutMs: 8000 })
  return pickItems<SegmentView>(data, ['items', 'segments']).map(normalizeSegment)
}

export function patchSegment(sid: string, body: Record<string, unknown>): Promise<unknown> {
  return apiRequest(`/segments/${encodeURIComponent(sid)}`, { method: 'PATCH', body, timeoutMs: 8000 })
}

export async function listProjectEvents(pid: string, opts?: { afterId?: number; limit?: number }): Promise<EventItem[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/events`, {
    query: { after_id: opts?.afterId, limit: opts?.limit ?? 80 },
    timeoutMs: 8000,
  })
  return pickItems<EventItem>(data, ['items', 'events'])
}

export async function getPlanSummary(pid: string): Promise<PlanSummaryResponse> {
  const data = await apiRequest<PlanSummaryResponse>(`/projects/${encodeURIComponent(pid)}/plan/summary`, {
    timeoutMs: 8000,
  })
  return data ?? {}
}

export async function getPlan(pid: string, query?: { ep?: number; seg?: number }): Promise<{ plan: EffectivePlan | null; revision?: number; raw: PlanGetResponse }> {
  const data = await apiRequest<PlanGetResponse>(`/projects/${encodeURIComponent(pid)}/plan`, {
    query,
    timeoutMs: 8000,
  })
  return { plan: pickPlan(data), revision: data?.revision, raw: data ?? {} }
}

export interface PreviewPayload {
  scope: Scope
  patch: Record<string, unknown>
  base_revision?: number
}

export async function previewPlan(pid: string, payload: PreviewPayload, signal?: AbortSignal): Promise<PlanPreviewResponse> {
  const data = await apiRequest<PlanPreviewResponse>(`/projects/${encodeURIComponent(pid)}/plan/preview`, {
    method: 'POST',
    body: payload,
    timeoutMs: 9000,
    signal,
  })
  return data
}

export interface SwitchPayload {
  scope: Scope
  patch: Record<string, unknown>
  apply: 'rerun' | 'plan'
  apply_to: 'existing' | 'future'
  base_revision?: number
  expected_plan_hash?: string
  confirm?: boolean | Record<string, unknown>
  ack_warnings?: string[]
  adult_consent?: { confirmed: true; version?: string }
}

export async function switchPlan(pid: string, payload: SwitchPayload): Promise<SwitchResponse> {
  const data = await apiRequest<SwitchResponse>(`/projects/${encodeURIComponent(pid)}/switch`, {
    method: 'POST',
    body: payload,
    timeoutMs: 15000,
  })
  return data ?? {}
}

/* ------------------------------------------------------------ 队列 / 任务 */

export async function getQueue(): Promise<QueueInfo> {
  const data = await apiRequest<QueueInfo>('/queue', { timeoutMs: 10000 })
  return data ?? {}
}

export async function pauseQueue(): Promise<{ paused?: boolean }> {
  return apiRequest<{ paused?: boolean }>('/queue/pause', { method: 'POST', timeoutMs: 6000 })
}

export async function resumeQueue(): Promise<{ paused?: boolean }> {
  return apiRequest<{ paused?: boolean }>('/queue/resume', { method: 'POST', timeoutMs: 6000 })
}

export async function listJobs(): Promise<JobsResponse> {
  const data = await apiRequest<JobsResponse>('/jobs', { timeoutMs: 4500 })
  return data ?? {}
}

export async function listProjectJobs(pid: string, params?: { status?: string; stage?: string; limit?: number }): Promise<Job[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/jobs`, {
    query: { status: params?.status, stage: params?.stage, limit: params?.limit ?? 120 },
    timeoutMs: 7000,
  })
  return pickItems<Job>(data, ['items', 'jobs'])
}

export async function getJob(jid: string): Promise<Job> {
  return apiRequest<Job>(`/jobs/${encodeURIComponent(jid)}`, { timeoutMs: 6000 })
}

export async function cancelJob(jid: string): Promise<unknown> {
  return apiRequest(`/jobs/${encodeURIComponent(jid)}/cancel`, { method: 'POST', timeoutMs: 8000 })
}

/** Cancel every queued/running job of one project. Requires confirm:true when active jobs exist. */
export async function cancelProjectJobs(pid: string, confirm = true): Promise<{ cancelled?: number; job_ids?: string[]; requested?: number; requested_job_ids?: string[]; errors?: unknown[] }> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/jobs/cancel`, {
    method: 'POST',
    body: { confirm },
    timeoutMs: 30000,
  })
}

export async function retryJob(jid: string): Promise<Job | Record<string, unknown>> {
  return apiRequest(`/jobs/${encodeURIComponent(jid)}/retry`, { method: 'POST', timeoutMs: 10000 })
}

export async function listRuns(pid: string, limit = 30): Promise<Run[]> {
  const data = await apiRequest<unknown>('/runs', { query: { project: pid, limit }, timeoutMs: 7000 })
  return pickItems<Run>(data, ['items', 'runs'])
}

export async function getRun(rid: string): Promise<Run> {
  return apiRequest<Run>(`/runs/${encodeURIComponent(rid)}`, { timeoutMs: 6000 })
}

export async function cancelRun(rid: string): Promise<unknown> {
  return apiRequest(`/runs/${encodeURIComponent(rid)}/cancel`, { method: 'POST', timeoutMs: 8000 })
}

export async function generateVideo(pid: string, body: Record<string, unknown>): Promise<EnqueueResp> {
  return apiRequest<EnqueueResp>(`/projects/${encodeURIComponent(pid)}/video/generate`, { method: 'POST', body, timeoutMs: 15000 })
}

export async function generateSegmentVideo(sid: string, body: Record<string, unknown> = {}): Promise<EnqueueResp> {
  return apiRequest<EnqueueResp>(`/segments/${encodeURIComponent(sid)}/video/generate`, { method: 'POST', body, timeoutMs: 15000 })
}

/** 继续生产：逐阶段推进（资产 → 关键帧 → 视频）；返回 `{stage, run_id, job_ids, done, message}`。 */
export async function continueProduction(pid: string, body: Record<string, unknown>): Promise<EnqueueResp> {
  return apiRequest<EnqueueResp>(`/projects/${encodeURIComponent(pid)}/continue`, {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
}

/* ------------------------------------------------------ M3：原文/剧本/提示词 */

export async function getSource(pid: string): Promise<SourceResp> {
  return apiRequest<SourceResp>(`/projects/${encodeURIComponent(pid)}/source`, { timeoutMs: 8000 })
}

export async function putSource(pid: string, text: string): Promise<{ chars?: number; path?: string }> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/source`, { method: 'PUT', body: { text }, timeoutMs: 8000 })
}

export async function getScreenplay(pid: string): Promise<ScreenplayResp> {
  return apiRequest<ScreenplayResp>(`/projects/${encodeURIComponent(pid)}/screenplay`, { timeoutMs: 8000 })
}

export async function putScreenplay(pid: string, screenplay: Record<string, unknown>): Promise<{ shots?: number; path?: string }> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/screenplay`, { method: 'PUT', body: { screenplay }, timeoutMs: 8000 })
}

export interface ScreenplaySegmentInput {
  ep?: number
  seg?: number
  title?: string
  duration_sec?: number
  motion?: string
  mode?: string
  notes?: string
  dialogue?: string[]
  /** 进 segment.meta：镜头/运镜/说话人/在场角色等（原样保留） */
  meta?: Record<string, unknown>
  shot?: string
  camera?: string
  speaker?: string
  who?: string
  /** 可选手写提示词：导入时直接保存为选中 manual 提示词版本 */
  prompt_text?: string
  prompt?: string
  dialect?: string
  format?: string
  template_id?: string
  style?: string
  content_rating?: string
}

export async function importScreenplaySegments(pid: string, segments: ScreenplaySegmentInput[]): Promise<ScreenplayImportResult> {
  const data = await apiRequest<ScreenplayImportResult>(`/projects/${encodeURIComponent(pid)}/screenplay/import`, {
    method: 'POST',
    body: { segments },
    // 一次导入 100+ 段 + 提示词版本，10s 不够用
    timeoutMs: 120000,
  })
  return data ?? { added: 0, skipped: 0, items: [] }
}

export async function addSegments(pid: string, items: Record<string, unknown>[]): Promise<SegmentView[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/segments`, {
    method: 'POST',
    body: { items },
    timeoutMs: 10000,
  })
  return pickItems<SegmentView>(data, ['items', 'segments'])
}

export async function deleteSegment(sid: string, confirm = false): Promise<unknown> {
  return apiRequest(`/segments/${encodeURIComponent(sid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 10000,
  })
}

/** 删除生成资产（全部版本）/ 单个资产版本；仅平台 owner 可用。 */
export async function deleteAsset(aid: string, confirm = true): Promise<unknown> {
  return apiRequest(`/assets/${encodeURIComponent(aid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 15000,
  })
}

export async function deleteAssetVersion(aid: string, vid: string, confirm = true): Promise<unknown> {
  return apiRequest(`/assets/${encodeURIComponent(aid)}/versions/${encodeURIComponent(vid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 15000,
  })
}

/** 删除生成关键帧（含文件与引用）；仅平台 owner 可用。 */
export async function deleteKeyframe(kid: string, confirm = true): Promise<unknown> {
  return apiRequest(`/keyframes/${encodeURIComponent(kid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 15000,
  })
}

/** 删除生成视频版本（含文件）；仅平台 owner 可用。 */
export async function deleteClip(cid: string, confirm = true): Promise<unknown> {
  return apiRequest(`/clips/${encodeURIComponent(cid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 15000,
  })
}

/** 删除成片/交付记录与生成文件；仅平台 owner 可用。 */
export async function deleteDelivery(pid: string, did: string, confirm = true): Promise<unknown> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/deliveries/${encodeURIComponent(did)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 30000,
  })
}

/** 删除生成提示词版本；仅平台 owner 可用。 */
export async function deletePromptVersion(sid: string, pvid: string, confirm = true): Promise<unknown> {
  return apiRequest(`/segments/${encodeURIComponent(sid)}/prompts/${encodeURIComponent(pvid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 10000,
  })
}

/** 删除工作流运行记录与输出目录；仅平台 owner 可用。 */
export async function deleteWorkflowRun(wid: string, rid: string, confirm = true): Promise<unknown> {
  return apiRequest(`/workflows/${encodeURIComponent(wid)}/runs/${encodeURIComponent(rid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 15000,
  })
}

export async function patchEpisode(eid: string, body: { title?: string; summary?: string }): Promise<unknown> {
  return apiRequest(`/episodes/${encodeURIComponent(eid)}`, { method: 'PATCH', body, timeoutMs: 8000 })
}

export interface ScreenplayParsePayload {
  text?: string
  apply?: boolean
  replace?: boolean
  confirm?: boolean
  auto_prompts?: boolean
  ep?: number
  default_duration?: number
}

export async function parseScreenplay(
  pid: string,
  body: ScreenplayParsePayload,
): Promise<ScreenplayParsePreview | ScreenplayParseApply> {
  const data = await apiRequest<ScreenplayParsePreview | ScreenplayParseApply>(`/projects/${encodeURIComponent(pid)}/screenplay/parse`, {
    method: 'POST',
    body,
    timeoutMs: 30000,
  })
  return data ?? {}
}

export interface CompilePromptsPayload {
  ep?: number
  segs?: (number | { ep?: number; seg?: number })[]
  force?: boolean
  auto?: boolean
  prompts?: Record<string, string>
  dialogues?: Record<string, string[]>
}

export async function compilePrompts(pid: string, body: CompilePromptsPayload = {}): Promise<CompilePromptsResp> {
  const data = await apiRequest<CompilePromptsResp>(`/projects/${encodeURIComponent(pid)}/prompts/compile`, {
    method: 'POST',
    body,
    timeoutMs: 20000,
  })
  return data ?? { items: [], total: 0 }
}

export async function getSegmentPrompts(sid: string): Promise<SegmentPromptsResp> {
  const data = await apiRequest<SegmentPromptsResp>(`/segments/${encodeURIComponent(sid)}/prompts`, { timeoutMs: 8000 })
  return data ?? { segment_id: sid, items: [] }
}

export async function putSegmentPrompt(
  sid: string,
  promptText: string,
  opts: { dialect?: string; format?: string; select?: boolean } = {},
): Promise<Record<string, unknown>> {
  return apiRequest(`/segments/${encodeURIComponent(sid)}/prompts`, {
    method: 'PUT',
    body: { prompt_text: promptText, ...opts },
    timeoutMs: 10000,
  })
}

export async function lintSegmentPrompt(sid: string, promptText?: string): Promise<PromptLint> {
  const data = await apiRequest<PromptLint>(`/segments/${encodeURIComponent(sid)}/prompts/lint`, {
    method: 'POST',
    body: promptText != null ? { prompt_text: promptText } : {},
    timeoutMs: 8000,
  })
  return data ?? {}
}

/* --------------------------------------------------- M2：资产 / 关键帧 / 片段 */

export async function listAssets(pid: string): Promise<Asset[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/assets`, { timeoutMs: 9000 })
  return pickItems<Asset>(data, ['items', 'assets'])
}

export async function createAsset(
  pid: string,
  body: { kind: string; name: string; role?: string; visual?: string; meta?: Record<string, unknown> },
): Promise<Asset> {
  return apiRequest<Asset>(`/projects/${encodeURIComponent(pid)}/assets`, { method: 'POST', body, timeoutMs: 9000 })
}

export async function updateAsset(
  aid: string,
  body: { name?: string; role?: string; visual?: string },
): Promise<Record<string, unknown>> {
  return apiRequest(`/assets/${encodeURIComponent(aid)}`, { method: 'PATCH', body, timeoutMs: 9000 })
}

export async function generateAssets(
  pid: string,
  body: {
    targets?: {
      asset_id: string; role?: string; prompt?: string
      source_image?: string; refs?: string[]; images?: Record<string, string>
    }[]
    force?: boolean; confirm?: boolean; prompt?: string
    mode?: 't2i' | 'i2i' | 'auto'; workflow_id?: string
  },
): Promise<EnqueueResp> {
  return apiRequest<EnqueueResp>(`/projects/${encodeURIComponent(pid)}/assets/generate`, {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
}

export async function selectAssetVersion(aid: string, versionId: string): Promise<{ asset_id?: string; selected_version_id?: string }> {
  return apiRequest(`/assets/${encodeURIComponent(aid)}/select`, { method: 'POST', body: { version_id: versionId }, timeoutMs: 8000 })
}

export async function listKeyframes(pid: string): Promise<Keyframe[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/keyframes`, { timeoutMs: 9000 })
  return pickItems<Keyframe>(data, ['items', 'keyframes'])
}

export async function getKeyframeRefOptions(
  sid: string,
  opts?: { mode?: string; workflow_id?: string; prompt?: string },
): Promise<KeyframeRefOptions> {
  return apiRequest<KeyframeRefOptions>(`/segments/${encodeURIComponent(sid)}/keyframe-refs`, {
    query: {
      mode: opts?.mode || undefined,
      workflow_id: opts?.workflow_id || undefined,
      prompt: opts?.prompt || undefined,
    },
    timeoutMs: 9000,
  })
}

export async function generateKeyframes(
  pid: string,
  body: {
    ep?: number; segs?: (number | { ep?: number; seg?: number } | string)[]
    segment_ids?: string[]; card_ids?: string[]
    force?: boolean; confirm?: boolean; prompt?: string
    mode?: 't2i' | 'i2i' | 'auto'; workflow_id?: string
    prompts?: Record<string, string>
  },
): Promise<EnqueueResp> {
  return apiRequest<EnqueueResp>(`/projects/${encodeURIComponent(pid)}/keyframes/generate`, {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
}

export async function selectKeyframe(kid: string, segmentId?: string): Promise<{ keyframe_id?: string; segments?: string[] }> {
  return apiRequest(`/keyframes/${encodeURIComponent(kid)}/select`, {
    method: 'POST',
    body: segmentId ? { segment_id: segmentId } : {},
    timeoutMs: 8000,
  })
}

/** 手动新增一个关键帧候选：复制已有 keyframe 或从资产版本图复制。 */
export async function createKeyframe(
  pid: string,
  body: {
    segment_id: string
    card_id?: string
    title?: string
    source_keyframe_id?: string
    asset_version_id?: string
    image_path?: string
    prompt_text?: string
    note?: string
    role?: string
    select?: boolean
  },
): Promise<Keyframe> {
  return apiRequest<Keyframe>(`/projects/${encodeURIComponent(pid)}/keyframes`, {
    method: 'POST',
    body,
    timeoutMs: 20000,
  })
}

/** 编辑单个关键帧：prompt_text / note / role / segment_id / select。 */
export async function updateKeyframe(
  kid: string,
  body: {
    prompt_text?: string
    note?: string
    role?: string
    segment_id?: string
    select?: boolean
  },
): Promise<Keyframe> {
  return apiRequest<Keyframe>(`/keyframes/${encodeURIComponent(kid)}`, {
    method: 'PATCH',
    body,
    timeoutMs: 15000,
  })
}

export async function listClips(pid: string): Promise<Clip[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/clips`, { timeoutMs: 9000 })
  return pickItems<Clip>(data, ['items', 'clips'])
}

/** 把某个既有视频版本设为该段当前版本（回滚/前进），旧版保留。 */
export async function selectClip(cid: string): Promise<{
  clip_id: string
  segment_id: string
  project_id: string
  version: number
  status: string
  stale_segments?: number
}> {
  return apiRequest(`/clips/${encodeURIComponent(cid)}/select`, { method: 'POST', body: {}, timeoutMs: 8000 })
}

export async function listGates(pid: string, params?: { gate?: string; status?: string }): Promise<GateResult[]> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/gates`, { query: params, timeoutMs: 8000 })
  return pickItems<GateResult>(data, ['items', 'gates'])
}

export async function confirmGate(gid: string, acceptedWarnings: string[] = ['*']): Promise<unknown> {
  return apiRequest(`/gates/${encodeURIComponent(gid)}/confirm`, {
    method: 'POST',
    body: { accepted_warnings: acceptedWarnings },
    timeoutMs: 8000,
  })
}

/* ------------------------------------------------------ 导入旧项目 */

export async function importPreview(source: string): Promise<ImportPreview> {
  return apiRequest<ImportPreview>('/import/preview', { method: 'POST', body: { source }, timeoutMs: 20000 })
}

export async function importApply(source: string, opts: { confirmAdult?: boolean } = {}): Promise<ImportReport> {
  return apiRequest<ImportReport>('/import/apply', {
    method: 'POST',
    body: { source, confirm_adult: Boolean(opts.confirmAdult) },
    timeoutMs: 60000,
  })
}

/* ------------------------------------------------------ M5：成片 / 交付 */

export async function getFinish(pid: string): Promise<FinishGetResp> {
  return apiRequest<FinishGetResp>(`/projects/${encodeURIComponent(pid)}/finish`, { timeoutMs: 10000 })
}

export interface FinishPayload {
  ep?: number
  template?: string
  confirm?: boolean
  subtitles?: boolean
  music?: string
}

export async function runFinish(pid: string, body: FinishPayload): Promise<FinishRunResp> {
  return apiRequest<FinishRunResp>(`/projects/${encodeURIComponent(pid)}/finish`, {
    method: 'POST',
    body,
    // 长片（120+ 段）分块拼接 + 1.25× 转码可能要十几分钟；不要用 3 分钟的旧超时。
    timeoutMs: 1800000,
  })
}

export interface FinishValidateResp {
  ok: boolean
  delivery_id?: string | null
  ep?: number
  status?: string
  checks?: { name: string; ok: boolean; detail?: string }[]
  warnings?: string[]
  passed?: number
  failed?: number
  checked_at?: string
}

export async function validateFinish(
  pid: string,
  body: { ep?: number; delivery_id?: string } = {},
): Promise<FinishValidateResp> {
  return apiRequest<FinishValidateResp>(`/projects/${encodeURIComponent(pid)}/finish/validate`, {
    method: 'POST',
    body,
    // 验收会完整解码 1x + 1.25x；11 分钟成片需要更久。
    timeoutMs: 900000,
  })
}

/* ------------------------------------------------------ ACE-Step 配乐 */

export interface MusicPlanPayload {
  ep?: number
  tags?: string
  bpm?: number
  duration_sec?: number
  keyscale?: string
  timesignature?: string
  language?: string
  preset?: string
  seed?: number
  instrumental?: boolean
  lyrics?: string
  force?: boolean
  base_revision?: number
}

export async function listMusic(pid: string, ep?: number): Promise<MusicListResp> {
  return apiRequest<MusicListResp>(`/projects/${encodeURIComponent(pid)}/music`, {
    query: { ep },
    timeoutMs: 10000,
  })
}

export async function getMusicPlan(pid: string, ep = 1): Promise<MusicPlan> {
  return apiRequest<MusicPlan>(`/projects/${encodeURIComponent(pid)}/music/plan`, {
    query: { ep },
    timeoutMs: 15000,
  })
}

export async function previewMusicPlan(pid: string, body: MusicPlanPayload): Promise<MusicPlan> {
  return apiRequest<MusicPlan>(`/projects/${encodeURIComponent(pid)}/music/plan`, {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
}

export async function generateMusic(pid: string, body: MusicPlanPayload): Promise<MusicGenerateResp> {
  return apiRequest<MusicGenerateResp>(`/projects/${encodeURIComponent(pid)}/music/generate`, {
    method: 'POST',
    body,
    // 只入队，不等待 GPU；但确认/计划构建仍给足时间。
    timeoutMs: 30000,
  })
}

export async function deliverProject(pid: string, body: { ep?: number; delivery_id?: string } = {}): Promise<Record<string, unknown>> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/deliver`, { method: 'POST', body, timeoutMs: 30000 })
}

export async function listDeliveries(pid: string): Promise<DeliveriesResp> {
  const data = await apiRequest<DeliveriesResp>(`/projects/${encodeURIComponent(pid)}/deliveries`, { timeoutMs: 10000 })
  return data ?? {}
}

export type { ComfyStatus, Impact }
