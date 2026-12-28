/** 漫剧工坊前端 API 类型（对齐 v2 §11.2 与 M1 后端契约，容错读取）。 */

export type ProfileId = 'red' | 'huang' | 'custom'
export type ContentRating = 'sfw' | 'adult' | 'mixed'
export type MotionId = 'dialogue' | 'action' | 'intimate' | 'high_dynamic' | 'hero' | 'custom'
export type ToolchainId = 'comfy' | 'tela' | 'remote'
export type QualityProfile = 'draft' | 'standard' | 'production' | 'hero'
export type RefModMode = 'off' | 'auto' | 'on'
export type ScopeKind = 'project' | 'episode' | 'episode_range' | 'from_segment' | 'segment'

export interface Scope {
  kind: ScopeKind
  ep?: number
  ep_from?: number
  ep_to?: number
  seg?: number
  from_seg?: number
  stages?: string[]
}

export interface ApiErrorPayload {
  code: string
  message: string
  fix?: string
  details?: unknown
}

/** 统一 envelope：`{ok:true,data}` / `{ok:false,error}` */
export interface Envelope<T> {
  ok: boolean
  data?: T
  error?: ApiErrorPayload
}

export interface LoraSpec {
  name: string
  strength?: number
  weight?: number
  pass?: string
  role?: string
  [k: string]: unknown
}

export interface ImageRecipeBlock {
  recipe_id?: string
  engine?: string
  base?: string
  alt_base?: string
  clip?: string
  clip_type?: string
  vae?: string
  loras?: LoraSpec[]
  steps?: number
  cfg?: number
  sampler?: string
  scheduler?: string
  size?: number[] | { width: number; height: number }
  vertical?: number[]
  horizontal?: number[]
  fourview?: number[]
  sizes?: Record<string, number[]>
  min_mp?: Record<string, number>
  lang?: string
  prompt_family?: string
  negative?: string
  pe?: string
  [k: string]: unknown
}

export interface VideoRecipeBlock {
  recipe_id?: string
  base?: string
  base_by_task?: Record<string, string>
  clip?: string
  vae?: string
  audio_vae?: string
  accelerator_kind?: string
  accelerator?: string
  loras?: LoraSpec[]
  style_loras?: Record<string, LoraSpec[]>
  action_loras?: Record<string, LoraSpec[]>
  steps?: number
  cfg?: number
  sampler?: string
  scheduler?: string
  shift?: number[] | { video?: number; audio?: number }
  shift_video?: number
  shift_audio?: number
  size?: number[] | { width: number; height: number }
  vertical?: number[]
  horizontal?: number[]
  frames?: number
  max_frames?: number
  corrector?: unknown
  refmod?: boolean | string
  quality_profile?: string
  passes?: unknown
  [k: string]: unknown
}

export interface Style {
  id: string
  name: string
  aliases?: string[]
  prompt_family?: string
  prompt_language?: string
  image_preferred?: string[]
  image_alternatives?: string[]
  video_preferred?: string[]
  video_alternatives?: string[]
  sizes?: Record<string, number[] | number>
  seed?: Record<string, number>
  fourview_assets?: string[]
  fourview_urls?: string[]
  fourview_status?: string
  pitfalls?: string[]
  gates?: string[]
  tags?: string[]
  status?: string
  source?: string
  description?: string
  engine?: string
  lang?: string
  [k: string]: unknown
}

export interface Recipe {
  id: string
  name: string
  kind: string
  status?: string
  mvp?: boolean
  available?: boolean
  motion?: string[] | string
  content_rating?: string
  style_hints?: string[]
  toolchain?: string
  accelerator_kind?: string
  quality_profile?: string
  prompt_template?: string
  video?: VideoRecipeBlock
  image?: ImageRecipeBlock
  constraints?: Record<string, unknown>
  estimated_seconds?: number
  provenance?: Record<string, unknown>
  ui?: {
    label?: string
    summary?: string
    group?: string
    order?: number
    badge?: string
    badges?: string[]
    warnings?: string[]
    hidden?: boolean
    [k: string]: unknown
  }
  [k: string]: unknown
}

export interface Template {
  id: string
  name: string
  kind?: string
  profile?: string
  content_rating?: string
  description?: string
  style?: string
  motion?: string
  image_recipe?: string
  video_recipe?: string
  toolchain?: string
  episodes?: number
  aspect?: string
  segment_seconds?: number
  fps?: number
  definition?: Record<string, unknown>
  ui?: Record<string, unknown>
  [k: string]: unknown
}

export interface ModelInfo {
  id: string
  name?: string
  file?: string
  kind?: string
  family?: string
  status?: string
  available?: boolean
  notes?: string
  [k: string]: unknown
}

export interface ProjectSummary {
  id: string
  title: string
  type?: string
  profile?: string
  content_rating?: string
  style?: string
  status?: string
  episodes?: number | unknown[]
  segment_count?: number
  completed_segments?: number
  stale_count?: number
  failed_count?: number
  progress?: { done?: number; total?: number; percent?: number }
  created_at?: string
  updated_at?: string
  cover_url?: string | null
  notes?: string
  [k: string]: unknown
}

export interface ProjectDetail {
  project?: ProjectSummary
  defaults?: Record<string, unknown>
  overrides?: unknown[]
  segments_summary?: unknown
  [k: string]: unknown
}

export interface PlanErrorItem {
  code: string
  level?: string
  blocking?: boolean
  forceable?: boolean
  ackable?: boolean
  message: string
  fix?: string
  source?: string
  rule_id?: string
  [k: string]: unknown
}

export interface ValidationBlock {
  errors?: PlanErrorItem[]
  warns?: PlanErrorItem[]
  [k: string]: unknown
}

export interface EffectivePlan {
  project?: string
  branch?: string
  scope?: { ep?: number | null; seg?: number | null }
  profile?: string
  content_rating?: string
  style?: string
  motion?: string
  aspect?: string
  fps?: number
  segment_seconds?: number
  mode?: string
  playback_rate?: number
  image_recipe?: string
  video_recipe?: string
  keyframe_recipe?: string
  finish_recipe?: string
  prompt_template?: string
  prompt_dialect?: string
  toolchain?: string
  keyframe_policy?: string
  quality_profile?: string
  image?: ImageRecipeBlock
  video?: VideoRecipeBlock
  keyframe?: Record<string, unknown>
  finish?: Record<string, unknown>
  refmods?: unknown[]
  policy?: Record<string, unknown>
  sources?: Record<string, unknown>
  validation?: ValidationBlock
  warnings?: PlanErrorItem[]
  plan_hash?: string
  stage_plan_hashes?: Record<string, string>
  adult_consent_at?: string | null
  adult_consent_version?: string | null
  [k: string]: unknown
}

export interface SegmentStale {
  stage: string
  reasons: string[]
}

export interface VideoContinuityInfo {
  enabled: boolean
  target: string
  target_label: string
  mode: string
  compatible: boolean
  prev_segment_id?: string | null
  prev_segment_code?: string | null
  prev_segment_idx?: number | null
  prev_segment_ep?: number | null
  prev_clip_id?: string | null
  prev_clip_version?: number | null
  prev_clip_sha256?: string | null
  prev_video_path?: string | null
  prev_ready: boolean
  warnings?: string[]
}

export interface SegmentView {
  id: string
  ep: number
  idx: number
  code: string
  title?: string
  duration_sec?: number
  mode?: string
  motion?: string
  style?: string
  content_rating?: string
  status?: string
  approved?: boolean
  approved_at?: string | null
  approved_by?: string | null
  stage_states?: Record<string, string>
  stale?: SegmentStale[]
  effective?: {
    image_recipe?: string
    video_recipe?: string
    keyframe_recipe?: string
    finish_recipe?: string
    [k: string]: unknown
  }
  selected?: {
    prompt_version?: number | string
    keyframe_id?: string | null
    clip_id?: string | null
    [k: string]: unknown
  }
  first_frame_url?: string | null
  video_continuity?: VideoContinuityInfo
  overrides_count?: number
  notes?: string
  keyframe_prompt?: string
  keyframe_refs?: string[]
  [k: string]: unknown
}

export interface PlanSummaryItem {
  ep: number
  seg: number
  code: string
  status?: string
  image_recipe?: string
  video_recipe?: string
  plan_hash?: string
  stage_plan_hashes?: Record<string, string>
  stale?: SegmentStale[]
  [k: string]: unknown
}

export interface PlanSummaryResponse {
  project_id?: string
  revision?: number
  plan_hash?: string
  summary?: PlanSummaryItem[]
  counts?: {
    segments?: number
    stale?: number
    failed?: number
    done?: number
    [k: string]: number | undefined
  }
  [k: string]: unknown
}

export interface ImpactItem {
  ep: number
  seg: number
  stages: string[]
  reasons?: string[]
  [k: string]: unknown
}

export interface Impact {
  affected?: ImpactItem[]
  unchanged?: ImpactItem[] | unknown[]
  requires_confirm?: boolean
  confirm_reasons?: string[]
  estimated_seconds?: number
  estimated_jobs?: number | Record<string, number>
  estimated_total_jobs?: number
  [k: string]: unknown
}

export interface PlanPreviewResponse {
  effective_plan: EffectivePlan
  plans?: { ep: number; seg: number; plan: EffectivePlan }[]
  validation?: ValidationBlock
  impact?: Impact
  revision?: number
  [k: string]: unknown
}

export interface SwitchResponse {
  revision?: number
  applied?: string
  plan?: EffectivePlan
  plans?: { ep: number; seg: number; plan: EffectivePlan }[]
  impact?: Impact
  run_id?: string | null
  job_ids?: string[]
  [k: string]: unknown
}

export interface PlanGetResponse {
  effective_plan?: EffectivePlan
  plan?: EffectivePlan
  plans?: { ep: number; seg: number; plan: EffectivePlan }[]
  revision?: number
  [k: string]: unknown
}

export interface ComfyStatus {
  url?: string
  online?: boolean
  detail?: unknown
}

export interface TelaStatus {
  url?: string
  online?: boolean
  exe_exists?: boolean
}

export interface DshStatus {
  url?: string | null
  connected?: boolean
}

export interface StatusResponse {
  app_version?: string
  rules_version?: string
  registry_version?: string
  home?: string
  projects_dir?: string
  registry_dir?: string
  comfy?: ComfyStatus
  tela?: TelaStatus
  dsh?: DshStatus
  disk?: { total_gb?: number; free_gb?: number } | null
  web_dist_exists?: boolean
  [k: string]: unknown
}

export interface HealthResponse {
  ok?: boolean
  status?: string
  version?: string
  [k: string]: unknown
}

export interface VersionResponse {
  app_version?: string
  rules_version?: string
  registry_version?: string
  home?: string
  [k: string]: unknown
}

export interface QueueJob {
  id?: string
  job_id?: string
  type?: string
  kind?: string
  status?: string
  progress?: number
  segment?: string
  segment_code?: string
  project_id?: string
  eta_seconds?: number
  started_at?: string
  title?: string
  [k: string]: unknown
}

export interface QueueResponse {
  items?: QueueJob[]
  running?: QueueJob | null
  queued?: QueueJob[]
  paused?: boolean
  [k: string]: unknown
}

export interface JobsResponse {
  items?: QueueJob[]
  total?: number
  [k: string]: unknown
}

export interface ModelListResponse {
  items?: ModelInfo[]
  total?: number
  [k: string]: unknown
}

export interface EventItem {
  id: number
  project_id?: string | null
  ts?: string
  type: string
  actor?: string
  run_id?: string | null
  job_id?: string | null
  branch_id?: string | null
  target_type?: string | null
  target_id?: string | null
  payload?: Record<string, unknown>
  [k: string]: unknown
}

/* ---------------------------------------------------- M2/M3/M5 新增 DTO */

export interface AssetVersion {
  id: string
  asset_id: string
  version: number
  recipe_id?: string | null
  engine?: string | null
  role?: string
  params?: Record<string, unknown>
  prompt_text?: string | null
  image_path?: string | null
  sha256?: string | null
  status?: string
  seed?: number | null
  created_at?: string
  [k: string]: unknown
}

export interface Asset {
  id: string
  project_id: string
  kind: string
  name: string
  role?: string
  locked?: number | boolean
  meta?: { visual?: string; [k: string]: unknown }
  selected_version_id?: string | null
  selected_version?: AssetVersion | null
  versions?: AssetVersion[]
  created_at?: string
  updated_at?: string
  [k: string]: unknown
}

export interface KeyframeLink {
  segment_id: string
  seg: number
  ep: number
  code?: string
}

export interface Keyframe {
  id: string
  project_id: string
  segment_id?: string | null
  shot_id?: string | null
  role?: string
  idx?: number
  version?: number
  recipe_id?: string | null
  engine?: string | null
  params?: Record<string, unknown>
  prompt_text?: string | null
  source_refs?: unknown[]
  base_role?: string | null
  image_path?: string | null
  sha256?: string | null
  status?: string
  seed?: number | null
  links?: KeyframeLink[]
  created_at?: string
  [k: string]: unknown
}

export interface KeyframeRefItem {
  id: string
  kind: string
  name: string
  role: string
  path?: string | null
  available: boolean
  selected_version?: number | string | null
  checked: boolean
  order?: number | null
  is_base?: boolean
}

export interface KeyframePlaceholder {
  order: number
  asset_id: string
  name: string
  kind: string
  path?: string | null
  token: string
}

export interface KeyframeRefOptions {
  segment_id: string
  project_id: string
  stored_refs: string[]
  auto_refs: string[]
  effective_refs: string[]
  base_role: string
  auto_base_role: string
  mode?: string
  refs_mode?: string
  engine?: string
  placeholder_style?: string
  placeholders?: KeyframePlaceholder[]
  prompt?: string
  prompt_source?: string
  prompt_is_final?: boolean
  workflow_id?: string | null
  workflow_image_slots?: number
  chars_max: number
  refs_max: number
  items: KeyframeRefItem[]
  warnings?: string[]
}

export interface Clip {
  id: string
  project_id: string
  segment_id?: string | null
  kind?: string
  version?: number
  recipe_id?: string | null
  combo_hash?: string | null
  plan_hash?: string | null
  mode?: string | null
  params?: Record<string, unknown>
  video_path?: string | null
  sha256?: string | null
  duration_sec?: number | null
  frames?: number | null
  fps?: number | null
  width?: number | null
  height?: number | null
  prompt_hash?: string | null
  refs?: unknown[]
  deps?: Record<string, unknown>
  qc?: Record<string, unknown>
  run_id?: string | null
  job_id?: string | null
  seed?: number | null
  status?: string
  seg?: number
  ep?: number
  seg_code?: string
  created_at?: string
  [k: string]: unknown
}

export interface Job {
  id: string
  run_id?: string | null
  project_id: string
  branch_id?: string | null
  stage: string
  target_type: string
  target_id: string
  engine?: string | null
  recipe_id?: string | null
  combo_hash?: string | null
  params?: Record<string, unknown>
  status: string
  attempts?: number
  max_attempts?: number
  progress?: { polls?: number; blocked_by_external?: boolean; [k: string]: unknown }
  result?: Record<string, unknown>
  error_code?: string | null
  error_message?: string | null
  created_at?: string
  started_at?: string | null
  finished_at?: string | null
  heartbeat_at?: string | null
  cancel_requested_at?: string | null
  [k: string]: unknown
}

export interface Run {
  id: string
  project_id: string
  kind: string
  scope?: Record<string, unknown>
  plan_hash?: string | null
  status: string
  triggered_by?: string
  summary?: Record<string, unknown>
  created_at?: string
  started_at?: string | null
  finished_at?: string | null
  [k: string]: unknown
}

export interface ComfyQueueState {
  busy?: boolean
  running_count?: number
  pending_count?: number
  running?: unknown[]
  pending?: unknown[]
  [k: string]: unknown
}

export interface QueueInfo {
  worker?: {
    id?: string | null
    alive?: boolean
    current_job_id?: string | null
    paused?: boolean
    started_at?: string | null
    last_error?: string | null
    idle_free?: {
      enabled?: boolean
      grace_seconds?: number
      interval_seconds?: number
      count?: number
      last_at?: string | null
      last_ok?: boolean | null
      last_error?: string | null
    }
  }
  counts?: Record<string, number>
  comfy?: {
    url?: string
    online?: boolean | null
    queue?: ComfyQueueState | null
    detail?: unknown
    /** Prompt ids recorded on our active jobs (worker-owned). */
    own_prompt_ids?: string[]
    own_running?: string[]
    own_pending?: string[]
    /** True when our worker/current job or our prompt is occupying ComfyUI. */
    own_busy?: boolean
    /** True only when ComfyUI is busy with a prompt we do not own. */
    external_busy?: boolean
    external_running_count?: number
    external_pending_count?: number
  }
  [k: string]: unknown
}

export interface SourceResp {
  project_id?: string
  text?: string
  exists?: boolean
}

export interface ScreenplayResp {
  project_id?: string
  screenplay?: Record<string, unknown>
  exists?: boolean
}

export interface ScreenplayImportResult {
  added: number
  skipped: number
  items: SegmentView[]
  /** 导入时按 item.prompt_text 保存的 manual 提示词版本数 */
  prompts_saved?: number
}

export interface ParsedSegmentItem {
  ep: number
  seg: number
  title: string
  duration_sec: number
  mode?: string
  motion?: string
  notes?: string
  dialogue?: string[]
}

export interface ScreenplayParsePreview {
  segments?: ParsedSegmentItem[]
  total?: number
  dialogue_lines?: number
  duration_sec?: number
  existing_segments?: number
  replace_will_delete?: number
  [k: string]: unknown
}

export interface ScreenplayParseApply {
  applied?: boolean
  added?: number
  deleted?: number
  items?: SegmentView[]
  prompts_compiled?: number
  [k: string]: unknown
}

export interface LintIssue {
  code?: string
  message: string
  fix?: string
}

export interface PromptLint {
  ok?: boolean
  errors?: LintIssue[]
  warns?: LintIssue[]
  stats?: Record<string, unknown>
  [k: string]: unknown
}

export interface PromptVersionItem {
  id: string
  segment_id?: string
  version: number
  format?: string
  dialect?: string
  template_id?: string
  prompt_text?: string
  prompt_hash?: string
  compiler?: string
  lint?: PromptLint
  deps?: Record<string, unknown>
  created_at?: string
  selected?: boolean
  [k: string]: unknown
}

export interface SegmentPromptsResp {
  segment_id: string
  ep?: number
  seg?: number
  selected_version?: number | null
  items: PromptVersionItem[]
  total?: number
}

export interface CompilePromptItem {
  segment_id: string
  version?: number
  prompt_text?: string
  dialect?: string
  format?: string
  lint?: PromptLint
  reused?: boolean
  selected?: boolean
  prompt_hash?: string
  [k: string]: unknown
}

export interface CompilePromptsResp {
  items: CompilePromptItem[]
  total: number
}

export interface EnqueueResp {
  run_id?: string | null
  job_ids?: string[]
  reused?: boolean
  reused_jobs?: Job[]
  run?: Run | null
  stage?: string | null
  done?: boolean
  message?: string
  prompts_compiled?: number
  [k: string]: unknown
}

export interface GateResult {
  id: string
  project_id?: string
  target_type?: string
  target_id?: string
  gate: string
  status: string
  level?: string
  source?: string
  errors?: LintIssue[]
  warns?: LintIssue[]
  details?: Record<string, unknown>
  evidence?: Record<string, unknown>
  accepted_warnings?: unknown[]
  confirmed_by?: string | null
  confirmed_at?: string | null
  created_at?: string
  [k: string]: unknown
}

export interface ImportMapping {
  profile?: string
  content_rating?: string
  style?: string
  style_conflict?: boolean
  requires_confirmation?: boolean
  segments?: number
  shots?: number
  keyframe_refs?: number
  keyframe_links?: number
  assets?: number
  assets_declared?: number
  mode?: string | null
  [k: string]: unknown
}

export interface ImportPreview {
  ok?: boolean
  source?: string
  project_id?: string
  mapping?: ImportMapping
  counts?: Record<string, number>
  legacy?: Record<string, unknown>
  conflicts?: unknown[]
  missing?: { in_fixture?: string[]; in_legacy?: string[]; [k: string]: unknown }
  warnings?: string[]
  errors?: string[]
  legacy_gate_statuses?: Record<string, string>
  [k: string]: unknown
}

export interface ImportReport {
  project_id?: string
  source?: string
  target?: string
  warnings?: string[]
  counts?: Record<string, number>
  mapped?: Record<string, unknown>
  conflicts?: unknown[]
  missing?: Record<string, unknown>
  legacy_models?: unknown[]
  legacy_param_mismatch?: unknown[]
  legacy_gate_statuses?: Record<string, string>
  do_not_auto_rerun?: boolean
  [k: string]: unknown
}

export interface FinishCardsInfo {
  requested?: boolean
  applied?: boolean
  count?: number
  version?: number | null
  warnings?: string[]
  cards?: Array<Record<string, unknown>>
  [k: string]: unknown
}

export interface FinishFile {
  tier: string
  label?: string
  rel_path?: string
  url?: string
  size_bytes?: number
  sha256?: string
  duration_sec?: number
  width?: number
  height?: number
  [k: string]: unknown
}

export interface FinishDelivery {
  id?: string
  delivery_id?: string
  ep?: number
  status?: string
  files?: FinishFile[]
  subtitles?: { cues?: number; srt_path?: string; [k: string]: unknown }
  cards?: FinishCardsInfo
  report?: Record<string, unknown>
  duration_sec?: number
  created_at?: string
  [k: string]: unknown
}

export interface FinishGetResp {
  available?: boolean
  latest?: FinishDelivery | null
  deliveries?: FinishDelivery[]
  [k: string]: unknown
}

export interface FinishRunResp {
  delivery_id?: string
  ep?: number
  status?: string
  files?: FinishFile[]
  subtitles?: { cues?: number; srt_path?: string; [k: string]: unknown }
  cards?: FinishCardsInfo
  report?: Record<string, unknown>
  duration_sec?: number
  [k: string]: unknown
}

/* ------------------------------------------------------ ACE-Step 配乐 */

export interface MusicPresetOption {
  id: string
  label?: string
  unet?: string
  clip1?: string
  clip2?: string
  steps?: number
  approx_vram_gb?: number
  [k: string]: unknown
}

export interface MusicCue {
  index?: number
  start_sec?: number
  end_sec?: number
  duration_sec?: number
  mood?: string
  music_function?: string
  bpm?: number
  tags?: string
  segments?: number[]
  codes?: string[]
  why?: string
  [k: string]: unknown
}

export interface MusicPlan {
  project_id?: string
  ep?: number
  mode?: string
  cue_sheet_applied?: boolean
  instrumental?: boolean
  tags?: string
  lyrics?: string
  bpm?: number
  duration_sec?: number
  keyscale?: string
  timesignature?: string
  language?: string
  preset?: string
  seed?: number
  model?: Record<string, unknown>
  dominant_mood?: string
  dominant_mood_label?: string
  moods?: { mood: string; score: number }[]
  signals?: Record<string, unknown>
  context?: Record<string, unknown>
  cue_sheet?: MusicCue[]
  rationale?: string[]
  warnings?: string[]
  standard_entry?: string
  available_presets?: MusicPresetOption[]
  context_hash?: string
  plan_hash?: string
  note?: string
  [k: string]: unknown
}

export interface MusicItem {
  id?: string
  music_id?: string
  project_id?: string
  ep?: number
  version?: number
  title?: string
  path?: string
  rel_path?: string
  url?: string
  filename?: string
  size_bytes?: number
  sha256?: string
  mime?: string
  created_at?: string
  tags?: string
  lyrics?: string
  bpm?: number
  duration_sec?: number
  keyscale?: string
  timesignature?: string
  language?: string
  preset?: string
  seed?: number
  instrumental?: boolean
  model?: Record<string, unknown>
  prompt_id?: string
  job_id?: string
  run_id?: string
  context_hash?: string
  dominant_mood?: string
  plan_path?: string
  plan_rel_path?: string
  plan_url?: string
  exists?: boolean
  missing?: boolean
  status?: string
  [k: string]: unknown
}

export interface MusicListResp {
  items?: MusicItem[]
  total?: number
  ep?: number
  [k: string]: unknown
}

export interface MusicGenerateResp {
  run_id?: string
  job_ids?: string[]
  reused?: boolean
  plan?: MusicPlan
  [k: string]: unknown
}

export interface DeliveriesResp {
  items?: FinishDelivery[]
  total?: number
  [k: string]: unknown
}

/** 前端草稿（扁平槽位，便于锁定 / diff / patch 映射）。 */
export interface PlanDraft {
  profile: string
  content_rating: string
  style: string
  image_recipe: string
  video_recipe: string
  motion: string
  toolchain: string
  quality_profile: string
  prompt_template: string
  aspect: string
  fps: number
  segment_seconds: number
  video_base: string
  video_accelerator: string
  video_loras: LoraSpec[]
  video_steps: number
  video_cfg: number
  video_sampler: string
  video_scheduler: string
  video_shift_video: number
  video_shift_audio: number
  video_size: [number, number]
  video_refmod: RefModMode
}

export type SlotKey = keyof PlanDraft

/** 校验项（UI 统一模型；服务端与本地校验共用）。 */
export interface ValidationItem {
  code: string
  level: 'error' | 'warn' | 'info'
  message: string
  fix?: string
  /** 机械修复（仅草稿内、可撤销） */
  fixAction?: FixAction
  /** 可 ack 的 warn 需要用户勾选确认 */
  ackable?: boolean
  blocking?: boolean
  source?: string
  rule_id?: string
  origin?: 'local' | 'server'
}

export type FixAction =
  | { type: 'remove-lora'; name: string }
  | { type: 'set'; key: SlotKey; value: unknown }
  | { type: 'apply-video-recipe'; recipeId: string }
  | { type: 'apply-image-recipe'; recipeId: string }
  | { type: 'snap-duration'; seconds: number }
  | { type: 'remove-pika' }
  | { type: 'remove-adult-loras' }

/** 影响模型（由服务端 impact 或本地计算归一化而来）。 */
export interface ImpactView {
  affected: ImpactItem[]
  unchanged: { ep: number; seg: number; stages?: string[] }[]
  requiresConfirm: boolean
  confirmReasons: string[]
  estimatedSeconds: number
  estimatedJobs: number
  source: 'server' | 'local'
}

export interface StageInfo {
  key: string
  label: string
  icon: string
}

export type ToastTone = 'info' | 'success' | 'warn' | 'danger'

export interface ToastItem {
  id: number
  tone: ToastTone
  title: string
  detail?: string
  scope?: string
}

export interface SavedCombo {
  id: string
  name: string
  createdAt: string
  baseRecipe?: string
  locks: SlotKey[]
  draft: PlanDraft
  patch: Record<string, unknown>
  note?: string
}
