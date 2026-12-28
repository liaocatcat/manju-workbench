/**
 * 本地计划引擎：槽位草稿 ↔ EffectivePlan / patch、实时校验（C 规则子集）、
 * 影响与 ETA 估算、机械修复。
 *
 * 真实后端可用时以 `/plan/preview`、`/switch` 为准；本模块负责：
 *  1) 演示模式（无后端）下的完整三栏交互；
 *  2) 后端预览失败时的本地兜底；
 *  3) 槽位锁定 / 草稿 diff / 一键修复等纯前端交互。
 */
import type {
  EffectivePlan,
  Impact,
  ImpactItem,
  ImpactView,
  LoraSpec,
  ModelInfo,
  PlanDraft,
  PlanErrorItem,
  Recipe,
  RefModMode,
  Scope,
  SegmentView,
  SlotKey,
  Style,
  ValidationItem,
} from '../api/types'
import {
  ACCELERATOR_OPTIONS,
  DURATION_OPTIONS,
  FPS_OPTIONS,
  MOTION_LABELS,
  PROFILE_LABELS,
  PROMPT_TEMPLATE_OPTIONS,
  QUALITY_LABELS,
  RATING_LABELS,
  SAMPLER_OPTIONS,
  SCHEDULER_OPTIONS,
  TOOLCHAIN_LABELS,
  VIDEO_SIZE_PRESETS,
  loraName,
  loraStrength,
  motionLabel,
  normalizeLoras,
  recipeIsCandidate,
  recipeIsMissing,
  recipeIsMvp,
  recipeLabel,
  shortModelName,
  styleLabel,
} from './format'

export const AUTO_CONFIRM_MAX_SEGS = 3
export const STAGE_KEYS = ['prompts', 'assets', 'keyframes', 'video', 'finish'] as const

/* ------------------------------------------------------------------ 元数据 */

export interface LoraOption {
  name: string
  label: string
  group: string
  weight: number
  adult?: boolean
  missing?: boolean
  pika?: boolean
  turbo?: boolean
  action?: boolean
  family?: string
  status?: string
  available?: boolean
  source?: 'recipe' | 'catalog'
}

/** 公开 starter registry 的示例 LoRA；仅在没有 recipe / 模型清单时作为兜底候选。 */
export const LORA_CATALOG: LoraOption[] = [
  { name: 'minimax_h3_image_style_lora.safetensors', label: 'H3 Image 风格 LoRA', group: '风格', weight: 0.85 },
  { name: 'pika_h3_flex_ref2va_v1_bf16.safetensors', label: 'Pika H3 Flex · 加速', group: '加速', weight: 1.0, pika: true },
  { name: 'minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors', label: 'H3 Ref2V Turbo 8step', group: '加速', weight: 1.0, turbo: true },
]

/** 公开 starter registry 的示例视频底模；仅在没有 recipe / 模型清单时作为兜底候选。 */
export const BASE_MODELS: { value: string; label: string; hint: string }[] = [
  { value: 'minimax_h3_ref2va_pruned_int8_convrot.safetensors', label: 'minimax_h3_ref2va_pruned_int8_convrot.safetensors', hint: 'Ref2VA · 无加速 · 可挂 Pika / Turbo' },
  { value: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors', label: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors', hint: '首帧 / 首尾帧 · 无加速' },
]

export const STYLE_IMAGE_MAP: Record<string, { preferred: string; allowed: string[] }> = {
  real_a: { preferred: 'R-IMG-H3-REAL', allowed: ['R-IMG-H3-REAL'] },
  real_b: { preferred: 'R-IMG-H3-REAL', allowed: ['R-IMG-H3-REAL'] },
  d25_a: { preferred: 'R-IMG-25D-V1', allowed: ['R-IMG-25D-V1'] },
  d25_b: { preferred: 'R-IMG-25D-V1', allowed: ['R-IMG-25D-V1'] },
  d25_c: { preferred: 'R-IMG-25D-V1', allowed: ['R-IMG-25D-V1'] },
  d25_d: { preferred: 'R-IMG-25D-V1', allowed: ['R-IMG-25D-V1'] },
  d25_e: { preferred: 'R-IMG-25DE', allowed: ['R-IMG-25DE'] },
  anime: { preferred: 'R-IMG-ANIME-V1', allowed: ['R-IMG-ANIME-V1'] },
}

export const SLOT_GROUPS: { key: 'image' | 'video' | 'global'; label: string; icon: string }[] = [
  { key: 'image', label: '画面', icon: 'image' },
  { key: 'video', label: '视频', icon: 'video' },
  { key: 'global', label: '全局', icon: 'sliders' },
]

export interface SlotDef {
  key: SlotKey
  group: 'image' | 'video' | 'global'
  label: string
  hint?: string
  control: 'select' | 'number' | 'loras' | 'size' | 'refmod' | 'duration' | 'fps'
  advanced?: boolean
  options?: { value: string; label: string }[]
}

export const SLOT_DEFS: SlotDef[] = [
  { key: 'style', group: 'image', label: '画风', control: 'select', hint: '切换画风会带出推荐配方（锁定槽位保留）' },
  { key: 'image_recipe', group: 'image', label: '图像 recipe', control: 'select' },
  { key: 'video_recipe', group: 'video', label: '视频 recipe', control: 'select' },
  { key: 'video_base', group: 'video', label: '底模', control: 'select', hint: 'Pika 与 TURBO / Merge 等加速底模互斥（C01）' },
  { key: 'video_accelerator', group: 'video', label: '加速类型', control: 'select', options: ACCELERATOR_OPTIONS },
  { key: 'video_loras', group: 'video', label: 'LoRA', control: 'loras', hint: '动作 LoRA ≤2；一采挂、二采卸（C04）' },
  { key: 'video_steps', group: 'video', label: '步数', control: 'number', hint: '≥ 加速 LoRA 声明步数（C02）' },
  { key: 'video_size', group: 'video', label: '尺寸 / MP', control: 'size', hint: '身份/参考验收 ≥0.7MP；32 的倍数（C03/C10）' },
  { key: 'segment_seconds', group: 'video', label: '单段时长', control: 'duration' },
  { key: 'video_refmod', group: 'video', label: 'RefMod', control: 'refmod', hint: '仅 production、≥0.7MP' },
  { key: 'video_cfg', group: 'video', label: 'CFG', control: 'number', advanced: true },
  { key: 'video_sampler', group: 'video', label: '采样器', control: 'select', advanced: true, options: SAMPLER_OPTIONS },
  { key: 'video_scheduler', group: 'video', label: '调度器', control: 'select', advanced: true, options: SCHEDULER_OPTIONS },
  { key: 'video_shift_video', group: 'video', label: 'Shift · 视频', control: 'number', advanced: true },
  { key: 'video_shift_audio', group: 'video', label: 'Shift · 音频', control: 'number', advanced: true },
  { key: 'fps', group: 'video', label: '帧率', control: 'fps', advanced: true },
  { key: 'motion', group: 'global', label: '运动类型', control: 'select' },
  { key: 'content_rating', group: 'global', label: '内容分级', control: 'select', hint: '唯一内容闸门；adult 分级需 18+ 确认（C13）' },
  { key: 'profile', group: 'global', label: '内容档 profile', control: 'select', hint: '仅默认 + 闸门预设，不决定内容，也不覆盖已显式设置的字段' },
  { key: 'toolchain', group: 'global', label: '工具链', control: 'select' },
  { key: 'quality_profile', group: 'global', label: '质量档', control: 'select' },
  { key: 'prompt_template', group: 'global', label: '提示词模板', control: 'select', advanced: true, options: PROMPT_TEMPLATE_OPTIONS },
]

export const ALL_SLOT_KEYS: SlotKey[] = SLOT_DEFS.map((s) => s.key)

export const MOTION_OPTIONS = Object.entries(MOTION_LABELS).map(([value, label]) => ({ value, label }))
export const RATING_OPTIONS = Object.entries(RATING_LABELS).map(([value]) => ({
  value,
  label: value === 'sfw' ? 'SFW（公开向）' : value === 'adult' ? '18+（需确认）' : '混合（按段）',
}))
export const PROFILE_OPTIONS = Object.entries(PROFILE_LABELS).map(([value]) => ({
  value,
  label: value === 'red' ? 'SFW 默认档' : value === 'huang' ? '18+ 分级档' : '自定义',
}))
export const TOOLCHAIN_OPTIONS = [
  { value: 'comfy', label: 'ComfyUI 8188（本机）' },
]
export const QUALITY_OPTIONS = Object.entries(QUALITY_LABELS).map(([value, label]) => ({ value, label }))

/* ------------------------------------------------------------------ 工具 */

export function isAdultStyle(style?: Style | null): boolean {
  if (!style) return false
  if (style.content_rating === 'adult') return true
  return (style.tags ?? []).some((t) => /18\+|adult/i.test(String(t)))
}

export function isAdultRecipe(recipe?: Recipe | null): boolean {
  if (!recipe) return false
  return recipe.content_rating === 'adult'
}

export function inferAccelerator(base: string, loras: (LoraSpec | string)[]): string {
  const b = (base || '').toLowerCase()
  const names = loras.map((l) => loraName(l).toLowerCase())
  if (b.includes('merge')) return 'merged_turbo'
  if (/turbo|8step|4step|fast/.test(b)) return 'turbo'
  if (names.some((n) => n.includes('pika'))) return 'pika'
  if (names.some((n) => /turbo|8step|4step/.test(n))) return 'turbo'
  return 'none'
}

export function normalizeRefmod(v: unknown, fallback: RefModMode = 'auto'): RefModMode {
  if (v === true || v === 'on' || v === 'true' || v === '1') return 'on'
  if (v === false || v === 'off' || v === 'false' || v === '0') return 'off'
  if (v === 'auto') return 'auto'
  return fallback
}

export function readShiftFrom(obj: Record<string, unknown> | undefined | null): [number, number] {
  if (!obj) return [12, 3]
  const shift = obj.shift
  if (Array.isArray(shift)) return [Number(shift[0] ?? 12), Number(shift[1] ?? 3)]
  if (shift && typeof shift === 'object') {
    const s = shift as Record<string, unknown>
    return [Number(s.video ?? s.v ?? obj.shift_video ?? 12), Number(s.audio ?? s.a ?? obj.shift_audio ?? 3)]
  }
  return [Number(obj.shift_video ?? 12), Number(obj.shift_audio ?? 3)]
}

export function readSizeFrom(obj: Record<string, unknown> | undefined | null): [number, number] {
  if (!obj) return [1152, 640]
  const size = obj.size
  if (Array.isArray(size) && size.length >= 2) return [Number(size[0]), Number(size[1])]
  if (size && typeof size === 'object') {
    const s = size as Record<string, unknown>
    return [Number(s.width ?? s.w ?? 1152), Number(s.height ?? s.h ?? 640)]
  }
  return [1152, 640]
}

export function refmodToPatch(mode: RefModMode): boolean | 'auto' {
  if (mode === 'on') return true
  if (mode === 'auto') return 'auto'
  return false
}

export function findStyle(styles: Style[], id: string): Style | undefined {
  return styles.find((s) => s.id === id)
}

export function findRecipe(recipes: Recipe[], id: string): Recipe | undefined {
  return recipes.find((r) => r.id === id)
}

/* ------------------------------------------------- 模型清单（/api/models）工具 */

/** 模型条目的实际文件名（recipes 的 base / loras 用文件名；缺 file 时退回 id）。 */
export function modelFile(m: ModelInfo | undefined | null): string {
  if (!m) return ''
  return String(m.file ?? m.id ?? '')
}

export function modelStatus(m: ModelInfo | undefined | null): string {
  return String(m?.status ?? '')
}

export function modelFamilyOf(m: ModelInfo | undefined | null): string {
  return String(m?.family ?? '')
}

export function modelAvailable(m: ModelInfo | undefined | null): boolean {
  if (!m) return false
  if (m.available === false) return false
  return !['missing', 'deprecated'].includes(modelStatus(m))
}

/** 在 /api/models 清单中按 file / id / 去扩展名匹配（与后端 reg.model 行为一致）。 */
export function findModel(models: ModelInfo[] | undefined, ident: string | undefined | null): ModelInfo | undefined {
  if (!models || !models.length || !ident) return undefined
  const key = String(ident).trim()
  if (!key) return undefined
  const stem = key.replace(/\.(safetensors|pth|ckpt|bin)$/i, '')
  return models.find((m) => {
    const id = String(m.id ?? '')
    const file = String(m.file ?? '')
    return id === key || file === key || (!!file && file.replace(/\.(safetensors|pth|ckpt|bin)$/i, '') === stem)
  })
}

export function isVideoBaseModel(m: ModelInfo): boolean {
  if (String(m.kind ?? '') !== 'diffusion_model') return false
  const fam = modelFamilyOf(m)
  if (fam === 'h3') return true
  // 图像/音频/姿态模型即使 tasks 里误标 video 也不进视频底模清单。
  if (['qwen', 'moss', 'flux2', 'zimage', 'h3_image', 'h3_image_ph3', 'pose', 'audio'].includes(fam)) return false
  const tasks = Array.isArray(m.tasks) ? (m.tasks as unknown[]).map(String) : []
  return tasks.includes('video')
}

export function isLoraModel(m: ModelInfo): boolean {
  return String(m.kind ?? '') === 'lora'
}

/** 视频 LoRA 的家族约束：H3 视频只用 H3 视频 LoRA（C09）。 */
export const VIDEO_LORA_BAD_FAMILIES = ['qwen', 'moss', 'flux2', 'zimage', 'h3_image']

const VIDEO_ORDER = [
  'R-VID-NORMAL-TURBO8',
  'R-VID-NORMAL-PIKA',
  'R-VID-REF2VA',
  'R-VID-FL2VA',
]
const IMAGE_ORDER = [
  'R-IMG-25D-V1',
  'R-IMG-H3-REAL',
  'R-IMG-ANIME-V1',
  'R-IMG-25DE',
]

function orderRank(id: string, order: string[]): number {
  const i = order.indexOf(id)
  return i >= 0 ? i : 100
}

export function videoRecipes(recipes: Recipe[]): Recipe[] {
  return recipes
    .filter((r) => r.kind === 'video')
    .sort(
      (a, b) =>
        orderRank(a.id, VIDEO_ORDER) - orderRank(b.id, VIDEO_ORDER) ||
        Number(Boolean(b.mvp)) - Number(Boolean(a.mvp)) ||
        a.id.localeCompare(b.id),
    )
}

export function imageRecipes(recipes: Recipe[]): Recipe[] {
  return recipes
    .filter((r) => r.kind === 'image')
    .sort(
      (a, b) =>
        orderRank(a.id, IMAGE_ORDER) - orderRank(b.id, IMAGE_ORDER) ||
        Number(Boolean(b.mvp)) - Number(Boolean(a.mvp)) ||
        a.id.localeCompare(b.id),
    )
}

/* -------------------------------------------------------- plan ↔ draft */

export function planToDraft(plan: EffectivePlan, recipes: Recipe[]): PlanDraft {
  const vid = (plan.video ?? {}) as Record<string, unknown>
  const vidRecipe = findRecipe(recipes, String(plan.video_recipe ?? vid.recipe_id ?? ''))
  const fallback = (vidRecipe?.video ?? {}) as Record<string, unknown>
  const merged = { ...fallback, ...vid }
  const base = String(merged.base ?? '')
  const loras = normalizeLoras(merged.loras)
  const [sv, sa] = readShiftFrom(merged)
  const [w, h] = readSizeFrom(merged)
  const accelerator = String(
    merged.accelerator_kind ?? merged.accelerator ?? inferAccelerator(base, loras) ?? 'none',
  )
  const promptTemplate = String(
    plan.prompt_template ?? vidRecipe?.prompt_template ?? 'PT-H3-REF2VA-BASE',
  )
  return {
    profile: String(plan.profile ?? 'red'),
    content_rating: String(plan.content_rating ?? 'sfw'),
    style: String(plan.style ?? 'd25_c'),
    image_recipe: String(plan.image_recipe ?? plan.image?.recipe_id ?? ''),
    video_recipe: String(plan.video_recipe ?? vid.recipe_id ?? vidRecipe?.id ?? ''),
    motion: String(plan.motion ?? 'dialogue'),
    toolchain: String(plan.toolchain ?? 'comfy'),
    quality_profile: String(plan.quality_profile ?? merged.quality_profile ?? 'production'),
    prompt_template: promptTemplate,
    aspect: String(plan.aspect ?? '9:16'),
    fps: Number(plan.fps ?? 24),
    segment_seconds: Number(plan.segment_seconds ?? 8),
    video_base: base,
    video_accelerator: accelerator,
    video_loras: loras,
    video_steps: Number(merged.steps ?? 20),
    video_cfg: Number(merged.cfg ?? 1),
    video_sampler: String(merged.sampler ?? 'euler'),
    video_scheduler: String(merged.scheduler ?? 'simple'),
    video_shift_video: sv,
    video_shift_audio: sa,
    video_size: [w, h],
    video_refmod: normalizeRefmod(merged.refmod, 'auto'),
  }
}

export interface PlanCtx {
  recipes: Recipe[]
  styles: Style[]
  /** /api/models 全量清单（可选；缺失/演示时退回 recipe 派生 + 内置 catalog） */
  models?: ModelInfo[]
}

export function slotValue(draft: PlanDraft, key: SlotKey): unknown {
  return draft[key]
}

export function baseSlotValue(basePlan: EffectivePlan, key: SlotKey, ctx: PlanCtx): unknown {
  return planToDraft(basePlan, ctx.recipes)[key]
}

export function sameSlotValue(key: SlotKey, a: unknown, b: unknown): boolean {
  if (key === 'video_loras') {
    const norm = (v: unknown) =>
      normalizeLoras(v)
        .map((l) => `${loraName(l)}@${loraStrength(l) ?? ''}`)
        .sort()
        .join('|')
    return norm(a) === norm(b)
  }
  if (key === 'video_size') return JSON.stringify(a) === JSON.stringify(b)
  return JSON.stringify(a) === JSON.stringify(b)
}

export function formatSlotValue(key: SlotKey, value: unknown, ctx: PlanCtx): string {
  switch (key) {
    case 'style':
      return styleLabel(ctx.styles, String(value))
    case 'image_recipe':
    case 'video_recipe': {
      const id = String(value || '')
      const label = recipeLabel(ctx.recipes, id)
      return label && label !== id ? `${label}（${id}）` : id || '—'
    }
    case 'motion':
      return motionLabel(String(value))
    case 'profile':
      return PROFILE_LABELS[String(value)] ?? String(value)
    case 'content_rating':
      return RATING_LABELS[String(value)] ?? String(value)
    case 'toolchain':
      return TOOLCHAIN_LABELS[String(value)] ?? String(value)
    case 'quality_profile':
      return QUALITY_LABELS[String(value)] ?? String(value)
    case 'prompt_template':
      return String(value || '—')
    case 'aspect':
      return String(value)
    case 'fps':
      return `${value} fps`
    case 'segment_seconds':
      return `${value}s`
    case 'video_base':
      return String(value || '—')
    case 'video_accelerator': {
      const opt = ACCELERATOR_OPTIONS.find((o) => o.value === value)
      return opt?.label ?? String(value)
    }
    case 'video_loras': {
      const list = normalizeLoras(value)
      if (!list.length) return '无'
      return list.map((l) => `${loraName(l)}${loraStrength(l) != null ? `@${loraStrength(l)}` : ''}`).join('、')
    }
    case 'video_steps':
      return `${value} 步`
    case 'video_cfg':
      return `cfg ${value}`
    case 'video_sampler':
    case 'video_scheduler':
      return String(value)
    case 'video_shift_video':
    case 'video_shift_audio':
      return String(value)
    case 'video_size': {
      const [w, h] = (Array.isArray(value) ? value : [0, 0]) as number[]
      const mp = ((w * h) / 1e6).toFixed(2)
      return `${w}×${h}（${mp}MP）`
    }
    case 'video_refmod':
      return value === 'on' ? '开启' : value === 'auto' ? '自动（production 有卡才开）' : '关闭'
    default:
      return String(value)
  }
}

export interface SlotDiff {
  key: SlotKey
  label: string
  before: string
  after: string
  beforeRaw: unknown
  afterRaw: unknown
}

export function diffSlots(draft: PlanDraft, basePlan: EffectivePlan, ctx: PlanCtx): SlotDiff[] {
  const base = planToDraft(basePlan, ctx.recipes)
  const out: SlotDiff[] = []
  for (const def of SLOT_DEFS) {
    if (!sameSlotValue(def.key, draft[def.key], base[def.key])) {
      out.push({
        key: def.key,
        label: def.label,
        before: formatSlotValue(def.key, base[def.key], ctx),
        after: formatSlotValue(def.key, draft[def.key], ctx),
        beforeRaw: base[def.key],
        afterRaw: draft[def.key],
      })
    }
  }
  return out
}

/** 将草稿变化转成后端 `/plan/preview`、`/switch` 的扁平 patch。 */
export function buildPatch(draft: PlanDraft, basePlan: EffectivePlan, ctx: PlanCtx): Record<string, unknown> {
  const base = planToDraft(basePlan, ctx.recipes)
  const patch: Record<string, unknown> = {}
  const video: Record<string, unknown> = {}
  for (const key of ALL_SLOT_KEYS) {
    if (sameSlotValue(key, draft[key], base[key])) continue
    switch (key) {
      case 'style':
      case 'profile':
      case 'content_rating':
      case 'image_recipe':
      case 'video_recipe':
      case 'motion':
      case 'toolchain':
      case 'quality_profile':
      case 'prompt_template':
      case 'aspect':
      case 'fps':
      case 'segment_seconds':
        patch[key] = draft[key]
        break
      case 'video_base':
        video.base = draft.video_base
        break
      case 'video_accelerator':
        video.accelerator_kind = draft.video_accelerator
        video.accelerator = draft.video_accelerator
        break
      case 'video_loras':
        video.loras = draft.video_loras
        break
      case 'video_steps':
        video.steps = draft.video_steps
        break
      case 'video_cfg':
        video.cfg = draft.video_cfg
        break
      case 'video_sampler':
        video.sampler = draft.video_sampler
        break
      case 'video_scheduler':
        video.scheduler = draft.video_scheduler
        break
      case 'video_shift_video':
        video.shift_video = draft.video_shift_video
        video.shift_audio = draft.video_shift_audio
        video.shift = [draft.video_shift_video, draft.video_shift_audio]
        break
      case 'video_shift_audio':
        video.shift_video = draft.video_shift_video
        video.shift_audio = draft.video_shift_audio
        video.shift = [draft.video_shift_video, draft.video_shift_audio]
        break
      case 'video_size':
        video.size = draft.video_size
        break
      case 'video_refmod':
        video.refmod = refmodToPatch(draft.video_refmod)
        break
      default:
        break
    }
  }
  if (Object.keys(video).length) patch.video = video
  return patch
}

function simpleHash(input: unknown): string {
  const s = JSON.stringify(input)
  let h = 2166136261
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** 本地把草稿应用回计划（演示/兜底用，不写后端）。 */
export function draftToPlan(basePlan: EffectivePlan, draft: PlanDraft, ctx: PlanCtx): EffectivePlan {
  const imgRecipe = findRecipe(ctx.recipes, draft.image_recipe)
  const vidRecipe = findRecipe(ctx.recipes, draft.video_recipe)
  const baseVideo = (basePlan.video ?? {}) as Record<string, unknown>
  const baseImage = (basePlan.image ?? {}) as Record<string, unknown>
  const recipeVideo = (vidRecipe?.video ?? {}) as Record<string, unknown>
  const recipeImage = (imgRecipe?.image ?? {}) as Record<string, unknown>
  const videoSource = draft.video_recipe === basePlan.video_recipe ? baseVideo : recipeVideo
  const imageSource = draft.image_recipe === basePlan.image_recipe ? baseImage : recipeImage
  const video: Record<string, unknown> = {
    ...recipeVideo,
    ...videoSource,
    recipe_id: draft.video_recipe,
    base: draft.video_base,
    accelerator_kind: draft.video_accelerator,
    loras: draft.video_loras,
    steps: draft.video_steps,
    cfg: draft.video_cfg,
    sampler: draft.video_sampler,
    scheduler: draft.video_scheduler,
    shift: [draft.video_shift_video, draft.video_shift_audio],
    size: draft.video_size,
    frames: Math.ceil(draft.segment_seconds * draft.fps),
    refmod: refmodToPatch(draft.video_refmod),
  }
  const image: Record<string, unknown> = {
    ...recipeImage,
    ...imageSource,
    recipe_id: draft.image_recipe,
  }
  const changed = diffSlots(draft, basePlan, ctx)
  const sources: Record<string, unknown> = { ...(basePlan.sources ?? {}) }
  for (const d of changed) {
    if (d.key.startsWith('video_')) continue
    sources[d.key] = { value: draft[d.key], source: 'explicit', layer: 10 }
  }
  if (changed.some((d) => d.key.startsWith('video_'))) {
    sources.video = {
      ...(typeof sources.video === 'object' && sources.video ? (sources.video as Record<string, unknown>) : {}),
      recipe_id: draft.video_recipe,
      overrides: ['explicit'],
    }
  }
  let mode = String(basePlan.mode ?? 'i2va')
  if (draft.prompt_template.includes('REF2VA')) mode = 'ref2va'
  else if (draft.prompt_template.includes('FL2VA')) mode = 'fl2va'
  else if (draft.prompt_template.includes('I2VA')) mode = 'i2va'
  let dialect = 'zh'
  if (draft.motion === 'action' || draft.motion === 'high_dynamic') dialect = 'en'
  const plan: EffectivePlan = {
    ...basePlan,
    profile: draft.profile,
    content_rating: draft.content_rating,
    style: draft.style,
    image_recipe: draft.image_recipe,
    video_recipe: draft.video_recipe,
    motion: draft.motion,
    toolchain: draft.toolchain,
    quality_profile: draft.quality_profile,
    prompt_template: draft.prompt_template,
    aspect: draft.aspect,
    fps: draft.fps,
    segment_seconds: draft.segment_seconds,
    mode,
    prompt_dialect: dialect,
    image,
    video,
    sources,
  }
  plan.plan_hash = `local-${simpleHash({ base: basePlan.plan_hash, draft })}`
  plan.stage_plan_hashes = {
    prompts: `local-${simpleHash({ k: 'prompts', draft })}`,
    assets: `local-${simpleHash({ k: 'assets', draft })}`,
    keyframes: `local-${simpleHash({ k: 'keyframes', draft })}`,
    video: `local-${simpleHash({ k: 'video', draft })}`,
    finish: `local-${simpleHash({ k: 'finish', draft })}`,
  }
  return plan
}

/* -------------------------------------------------------- 卡片/模板套用 */

export interface ApplyResult {
  draft: PlanDraft
  changed: SlotKey[]
  skipped: SlotKey[]
}

function applyLocked<T>(
  draft: PlanDraft,
  key: SlotKey,
  value: T,
  locks: Set<SlotKey>,
  changed: SlotKey[],
  skipped: SlotKey[],
): void {
  const cur = draft[key]
  if (sameSlotValue(key, cur, value)) return
  if (locks.has(key)) {
    skipped.push(key)
    return
  }
  ;(draft as unknown as Record<string, unknown>)[key] = value
  changed.push(key)
}

function unique<T>(arr: T[]): T[] {
  return Array.from(new Set(arr))
}

function presetLoraNames(v: Record<string, unknown>): Set<string> {
  const out = new Set<string>()
  const walk = (value: unknown): void => {
    if (!value) return
    if (Array.isArray(value)) {
      for (const x of value) walk(x)
      return
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>
      if (typeof obj.name === 'string') {
        out.add(obj.name)
        return
      }
      for (const x of Object.values(obj)) walk(x)
    }
  }
  for (const key of ['style_loras', 'action_loras', 'fl2va_loras']) walk(v[key])
  return out
}

export function applyVideoRecipe(draftIn: PlanDraft, recipe: Recipe, locks: Set<SlotKey>, ctx: PlanCtx): ApplyResult {
  const draft: PlanDraft = { ...draftIn, video_loras: [...draftIn.video_loras] }
  const changed: SlotKey[] = []
  const skipped: SlotKey[] = []
  const v = (recipe.video ?? {}) as Record<string, unknown>
  const base = String(v.base ?? draft.video_base)
  const explicitLoras = normalizeLoras(v.loras)
  // Recipes such as R-VID-ACTION-COB / R-VID-ANY-COB carry action/style LoRA
  // presets (action_loras / style_loras) instead of a flat `loras` list. When
  // the draft already holds only preset LoRAs (e.g. injected by a template),
  // selecting the recipe card must not wipe them. Explicit `loras` still wins.
  const presetNames = presetLoraNames(v)
  let loras = explicitLoras
  if (!explicitLoras.length && presetNames.size) {
    const kept = draftIn.video_loras.filter((l) => presetNames.has(loraName(l)))
    const others = draftIn.video_loras.filter((l) => !presetNames.has(loraName(l)))
    if (kept.length && !others.length) loras = kept
  }
  const accel = String(recipe.accelerator_kind ?? v.accelerator_kind ?? v.accelerator ?? inferAccelerator(base, loras))
  const [sv, sa] = readShiftFrom(v)
  const [w, h] = readSizeFrom(v)
  applyLocked(draft, 'video_recipe', recipe.id, locks, changed, skipped)
  applyLocked(draft, 'video_base', base, locks, changed, skipped)
  applyLocked(draft, 'video_accelerator', accel, locks, changed, skipped)
  applyLocked(draft, 'video_loras', loras, locks, changed, skipped)
  applyLocked(draft, 'video_steps', Number(v.steps ?? draft.video_steps), locks, changed, skipped)
  applyLocked(draft, 'video_cfg', Number(v.cfg ?? draft.video_cfg), locks, changed, skipped)
  applyLocked(draft, 'video_sampler', String(v.sampler ?? draft.video_sampler), locks, changed, skipped)
  applyLocked(draft, 'video_scheduler', String(v.scheduler ?? draft.video_scheduler), locks, changed, skipped)
  applyLocked(draft, 'video_shift_video', sv, locks, changed, skipped)
  applyLocked(draft, 'video_shift_audio', sa, locks, changed, skipped)
  applyLocked(draft, 'video_size', [w, h], locks, changed, skipped)
  applyLocked(draft, 'video_refmod', normalizeRefmod(v.refmod, 'auto'), locks, changed, skipped)
  if (recipe.prompt_template) applyLocked(draft, 'prompt_template', recipe.prompt_template, locks, changed, skipped)
  const qp = String(v.quality_profile ?? recipe.quality_profile ?? '')
  if (qp) applyLocked(draft, 'quality_profile', qp, locks, changed, skipped)
  if (recipe.toolchain) applyLocked(draft, 'toolchain', recipe.toolchain, locks, changed, skipped)
  void ctx
  return { draft, changed: unique(changed), skipped: unique(skipped) }
}

export function applyImageRecipe(draftIn: PlanDraft, recipe: Recipe, locks: Set<SlotKey>): ApplyResult {
  const draft: PlanDraft = { ...draftIn }
  const changed: SlotKey[] = []
  const skipped: SlotKey[] = []
  applyLocked(draft, 'image_recipe', recipe.id, locks, changed, skipped)
  return { draft, changed, skipped }
}

export function applyStyle(draftIn: PlanDraft, style: Style, locks: Set<SlotKey>, ctx: PlanCtx): ApplyResult {
  const draft: PlanDraft = { ...draftIn, video_loras: [...draftIn.video_loras] }
  const changed: SlotKey[] = []
  const skipped: SlotKey[] = []
  if (locks.has('style')) {
    return { draft: draftIn, changed: [], skipped: ['style'] }
  }
  applyLocked(draft, 'style', style.id, locks, changed, skipped)
  if (isAdultStyle(style) && draft.content_rating === 'sfw') {
    applyLocked(draft, 'content_rating', 'adult', locks, changed, skipped)
  }
  const prefImg = (style.image_preferred ?? [])[0]
  if (prefImg && prefImg !== draft.image_recipe) {
    applyLocked(draft, 'image_recipe', prefImg, locks, changed, skipped)
  }
  const prefVid = (style.video_preferred ?? [])[0]
  if (prefVid && prefVid !== draft.video_recipe) {
    const r = findRecipe(ctx.recipes, prefVid)
    if (r) {
      const res = applyVideoRecipe(draft, r, locks, ctx)
      Object.assign(draft, res.draft)
      changed.push(...res.changed)
      skipped.push(...res.skipped)
    } else {
      applyLocked(draft, 'video_recipe', prefVid, locks, changed, skipped)
    }
  }
  return { draft, changed: unique(changed), skipped: unique(skipped) }
}

export interface TemplateLike {
  id?: string
  name?: string
  profile?: string
  content_rating?: string
  style?: string
  motion?: string
  image_recipe?: string
  video_recipe?: string
  toolchain?: string
  aspect?: string
  fps?: number
  segment_seconds?: number
}

export function applyTemplate(draftIn: PlanDraft, tpl: TemplateLike, locks: Set<SlotKey>, ctx: PlanCtx): ApplyResult {
  let draft: PlanDraft = { ...draftIn, video_loras: [...draftIn.video_loras] }
  const changed: SlotKey[] = []
  const skipped: SlotKey[] = []
  if (tpl.style) {
    const style = findStyle(ctx.styles, tpl.style)
    if (style) {
      const res = applyStyle(draft, style, locks, ctx)
      draft = res.draft
      changed.push(...res.changed)
      skipped.push(...res.skipped)
    } else {
      applyLocked(draft, 'style', tpl.style, locks, changed, skipped)
    }
  }
  if (tpl.image_recipe && tpl.image_recipe !== draft.image_recipe) {
    applyLocked(draft, 'image_recipe', tpl.image_recipe, locks, changed, skipped)
  }
  if (tpl.video_recipe && tpl.video_recipe !== draft.video_recipe) {
    const r = findRecipe(ctx.recipes, tpl.video_recipe)
    if (r) {
      const res = applyVideoRecipe(draft, r, locks, ctx)
      draft = res.draft
      changed.push(...res.changed)
      skipped.push(...res.skipped)
    } else {
      applyLocked(draft, 'video_recipe', tpl.video_recipe, locks, changed, skipped)
    }
  }
  if (tpl.motion) applyLocked(draft, 'motion', tpl.motion, locks, changed, skipped)
  if (tpl.toolchain) applyLocked(draft, 'toolchain', tpl.toolchain, locks, changed, skipped)
  if (tpl.profile) applyLocked(draft, 'profile', tpl.profile, locks, changed, skipped)
  if (tpl.content_rating) applyLocked(draft, 'content_rating', tpl.content_rating, locks, changed, skipped)
  if (tpl.aspect) applyLocked(draft, 'aspect', tpl.aspect, locks, changed, skipped)
  if (tpl.fps) applyLocked(draft, 'fps', tpl.fps, locks, changed, skipped)
  if (tpl.segment_seconds) applyLocked(draft, 'segment_seconds', tpl.segment_seconds, locks, changed, skipped)
  return { draft, changed: unique(changed), skipped: unique(skipped) }
}

/* ------------------------------------------------------------ 本地校验 */

export interface ValidateCtx extends PlanCtx {
  hasAdultConsent?: boolean
}

/** 本地校验项可附带模型名，供 mapServerValidation 与服务端条目去重。 */
type LocalValidationItem = ValidationItem & { model?: string }

/**
 * 18+ LoRA 的通用识别：优先使用 registry 模型元数据（`group` = restricted/adult、
 * `adult` 标记、tags），名称正则仅作为无元数据时的通用兜底（不枚举具体模型名）。
 */
const ADULT_LORA_RE = /restricted|adult|18\+/i

export function isAdultLoraName(name: string): boolean {
  return ADULT_LORA_RE.test(name)
}

function loraNamesOf(loras: (LoraSpec | string)[]): string[] {
  return loras.map((l) => loraName(l))
}

function loraIsAdult(ctx: PlanCtx, name: string): boolean {
  const meta = findModel(ctx.models, name)
  if (meta) {
    if (meta.adult === true) return true
    const group = String(meta.group ?? '').toLowerCase()
    if (group === 'restricted' || group === 'adult') return true
    const tags = Array.isArray(meta.tags) ? (meta.tags as unknown[]) : []
    if (tags.some((t) => /restricted|18\+|adult/i.test(String(t)))) return true
  }
  return isAdultLoraName(name)
}

export function adultSelected(draft: PlanDraft, ctx: PlanCtx): boolean {
  const style = findStyle(ctx.styles, draft.style)
  const img = findRecipe(ctx.recipes, draft.image_recipe)
  const vid = findRecipe(ctx.recipes, draft.video_recipe)
  return (
    draft.content_rating === 'adult' ||
    isAdultStyle(style) ||
    isAdultRecipe(img) ||
    isAdultRecipe(vid) ||
    loraNamesOf(draft.video_loras).some((n) => loraIsAdult(ctx, n))
  )
}

/** 本地 C 规则子集（与 §5.7 对齐；提示词/内容文本级 gate 由提示词页与后端负责）。 */
export function localValidate(draft: PlanDraft, ctx: ValidateCtx): ValidationItem[] {
  const items: ValidationItem[] = []
  const { styles, recipes } = ctx
  const style = findStyle(styles, draft.style)
  const imgRecipe = findRecipe(recipes, draft.image_recipe)
  const vidRecipe = findRecipe(recipes, draft.video_recipe)
  const names = loraNamesOf(draft.video_loras)
  const lower = (s: string) => s.toLowerCase()
  const base = draft.video_base
  const baseLower = lower(base)
  const hasPikaLora = names.some((n) => lower(n).includes('pika'))
  const hasPika = hasPikaLora || draft.video_accelerator === 'pika'
  const turboBase = /merge|turbo|8step|4step|fast/.test(baseLower)
  const turboLora = names.some((n) => /turbo|8step|4step|fast/i.test(n) && !/pika/i.test(n))
  const hasTurbo = turboBase || turboLora
  const [vw, vh] = draft.video_size
  const mp = (vw * vh) / 1e6
  const dur = draft.segment_seconds
  const frames = Math.ceil(dur * draft.fps)
  // /api/models 清单可用时，额外校验「自定义底模/LoRA」是否登记、在盘、家族匹配。
  const catalogReady = Boolean(ctx.models && ctx.models.length)
  const baseMeta = catalogReady ? findModel(ctx.models, base) : undefined
  const loraMeta = (name: string): ModelInfo | undefined => (catalogReady ? findModel(ctx.models, name) : undefined)

  /* C01 Pika × 加速 */
  if (hasPika && hasTurbo) {
    items.push({
      code: 'C01',
      level: 'error',
      blocking: true,
      message: `Pika 与加速基座/LoRA 互斥：当前底模 ${base || '—'}${turboLora ? ' + 加速 LoRA' : ''} 不能与 Pika 同挂。`,
      fix: hasPikaLora
        ? '移除 Pika LoRA（或换用非加速底模，见迁移向导）'
        : '把加速类型改回与底模匹配（TURBO / Merge / 无）',
      fixAction: hasPikaLora ? { type: 'remove-pika' } : { type: 'set', key: 'video_accelerator', value: 'none' },
      ackable: false,
      origin: 'local',
    })
  }

  /* C02 步数 */
  let minSteps = 0
  for (const n of names) {
    const declared = Number(loraMeta(n)?.declared_min_steps ?? 0)
    if (Number.isFinite(declared) && declared > 0) minSteps = Math.max(minSteps, declared)
    if (/pika/i.test(n)) minSteps = Math.max(minSteps, draft.video_sampler === 'lcm' ? 6 : 8)
    if (/turbo|8step/i.test(n) && !/pika/i.test(n)) minSteps = Math.max(minSteps, 8)
    if (/4step/i.test(n)) minSteps = Math.max(minSteps, 4)
  }
  if (hasTurbo) minSteps = Math.max(minSteps, 8)
  if (hasPika) minSteps = Math.max(minSteps, draft.video_sampler === 'lcm' ? 6 : 8)
  if (minSteps > 0 && draft.video_steps < minSteps) {
    items.push({
      code: 'C02',
      level: 'error',
      blocking: true,
      message: `步数不足：当前 ${draft.video_steps} 步，所选加速/采样要求 ≥ ${minSteps} 步（${draft.video_sampler === 'lcm' ? 'Pika lcm6' : hasTurbo ? 'TURBO/加速 LoRA' : 'Pika euler'}）。`,
      fix: `抬到 ${minSteps} 步`,
      fixAction: { type: 'set', key: 'video_steps', value: minSteps },
      origin: 'local',
    })
  }

  /* C03 / C10 分辨率 */
  const portraitSize = vh > vw
  const fixSize: [number, number] = portraitSize ? [640, 1152] : [1152, 640]
  if (mp < 0.7 && draft.quality_profile !== 'draft') {
    items.push({
      code: 'C03',
      level: 'error',
      blocking: true,
      message: `视频 ${vw}×${vh} = ${mp.toFixed(2)}MP，低于身份/参考验收下限 0.7MP（仅 draft 档允许）。`,
      fix: `改为 ${fixSize[0]}×${fixSize[1]}（0.74MP，保持${portraitSize ? '竖屏' : '横屏'}方向）`,
      fixAction: { type: 'set', key: 'video_size', value: fixSize },
      origin: 'local',
    })
  } else if (mp < 0.7 && draft.quality_profile === 'draft') {
    items.push({
      code: 'C03',
      level: 'warn',
      ackable: true,
      message: `草稿档允许 ${mp.toFixed(2)}MP < 0.7MP，但不得用于身份验收；RefMod 必须关闭。`,
      fix: '出片前切回 ≥0.7MP；仅草稿可用',
      origin: 'local',
    })
  }
  if (mp > 1.0 && draft.quality_profile !== 'hero') {
    items.push({
      code: 'C10',
      level: 'warn',
      ackable: true,
      message: `视频 ${vw}×${vh} = ${mp.toFixed(2)}MP，超出 0.7–1.0MP 建议区间（耗时/显存上升）。`,
      fix: `改为 ${fixSize[0]}×${fixSize[1]}（0.7MP）`,
      fixAction: { type: 'set', key: 'video_size', value: fixSize },
      origin: 'local',
    })
  }
  if (vw % 32 !== 0 || vh % 32 !== 0) {
    const snapW = Math.round(vw / 32) * 32
    const snapH = Math.round(vh / 32) * 32
    items.push({
      code: 'C10',
      level: 'error',
      blocking: true,
      message: `视频尺寸 ${vw}×${vh} 需为 32 的倍数（H3 约束）。`,
      fix: `吸附到 ${snapW}×${snapH}`,
      fixAction: { type: 'set', key: 'video_size', value: [snapW, snapH] },
      origin: 'local',
    })
  }

  /* C04 动作 LoRA */
  const actionNames = names.filter(
    (n) => /action|motion|speed/i.test(n) || String(loraMeta(n)?.group ?? '') === 'action',
  )
  if (actionNames.length > 2) {
    const removeName = actionNames[actionNames.length - 1]
    items.push({
      code: 'C04',
      level: 'error',
      blocking: true,
      message: `动作 LoRA 最多 2 个（当前 ${actionNames.length} 个：${actionNames.join('、')}）。`,
      fix: `移除最低权重动作 LoRA：${removeName}`,
      fixAction: { type: 'remove-lora', name: removeName },
      origin: 'local',
    })
  }

  /* C05 画风 × LoRA */
  const is25d = draft.style.startsWith('d25')
  const hasAdultLora = names.some((n) => loraIsAdult(ctx, n))
  if (is25d && hasAdultLora) {
    items.push({
      code: 'C05',
      level: 'warn',
      ackable: true,
      message: '2.5D 画风挂了 18+ 主 LoRA，可能造成风格冲突（需勾选「我了解」）。',
      fix: '确认可接受，或移除 18+ LoRA',
      origin: 'local',
    })
  }

  /* C06 / C07 / C18 工具链与 RefMod */
  if (draft.video_refmod !== 'off') {
    if (draft.quality_profile !== 'production') {
      items.push({
        code: 'C06',
        level: 'error',
        blocking: true,
        message: `RefMod 仅 production 档可用（当前 ${QUALITY_LABELS[draft.quality_profile] ?? draft.quality_profile}）。`,
        fix: '关闭 RefMod 或切到 production',
        fixAction: { type: 'set', key: 'video_refmod', value: 'off' },
        origin: 'local',
      })
    }
    if (draft.toolchain === 'tela') {
      items.push({
        code: 'C07',
        level: 'error',
        blocking: true,
        message: 'tela 工具链不支持 RefMod（仅 ComfyUI production 可用）。',
        fix: '关闭 RefMod 或切回 ComfyUI 8188',
        fixAction: { type: 'set', key: 'video_refmod', value: 'off' },
        origin: 'local',
      })
    }
  }
  if (draft.toolchain === 'remote') {
    items.push({
      code: 'C18',
      level: 'error',
      blocking: true,
      message: '远程工具链未启用：工坊只连本机 8188 或 tela。',
      fix: '切回 ComfyUI 8188',
      fixAction: { type: 'set', key: 'toolchain', value: 'comfy' },
      origin: 'local',
    })
  }

  /* C08 缺件 / 模型清单（自定义底模/LoRA） */
  if (vidRecipe && recipeIsMissing(vidRecipe)) {
    items.push({
      code: 'C08',
      level: 'error',
      blocking: true,
      message: `视频组合 ${vidRecipe.id} 缺件（${vidRecipe.ui?.summary ?? '缺模型/LoRA'}），不能出片。`,
      fix: '换用可用组合：R-VID-REF2VA / R-VID-NORMAL-PIKA / R-VID-NORMAL-TURBO8',
      origin: 'local',
    })
  }
  if (imgRecipe && recipeIsMissing(imgRecipe)) {
    items.push({
      code: 'C08',
      level: 'error',
      blocking: true,
      message: `图像组合 ${imgRecipe.id} 缺件，不能出图。`,
      fix: '换用可用图像组合',
      origin: 'local',
    })
  }
  if (catalogReady && base) {
    if (!baseMeta) {
      items.push({
        code: 'C08',
        level: 'error',
        blocking: true,
        message: `视频底模未在模型清单登记：${base}`,
        fix: '从模型清单选择已登记底模，或刷新 /api/models',
        origin: 'local',
        model: base,
      } as LocalValidationItem)
    } else if (!modelAvailable(baseMeta)) {
      items.push({
        code: 'C08',
        level: 'error',
        blocking: true,
        message: `视频底模缺件/不可用：${base}（${modelStatus(baseMeta) || 'missing'}）`,
        fix: '换用已落盘底模，或补齐权重后刷新模型清单',
        origin: 'local',
        model: base,
      } as LocalValidationItem)
    }
  } else if (catalogReady && !base) {
    items.push({
      code: 'C08',
      level: 'error',
      blocking: true,
      message: '未选择视频底模',
      fix: '从底模槽位选择 H3 视频底模',
      origin: 'local',
      model: '(empty)',
    } as LocalValidationItem)
  }
  for (const l of draft.video_loras) {
    const n = loraName(l)
    const meta = loraMeta(n)
    if (catalogReady && !meta) {
      items.push({
        code: 'C08',
        level: 'error',
        blocking: true,
        message: `LoRA 未在模型清单登记：${n}`,
        fix: '从模型清单选择已登记 LoRA，或刷新 /api/models',
        origin: 'local',
        model: n,
      } as LocalValidationItem)
      continue
    }
    if (meta && !modelAvailable(meta)) {
      items.push({
        code: 'C08',
        level: 'error',
        blocking: true,
        message: `LoRA 缺件/不可用：${n}（${modelStatus(meta) || 'missing'}）`,
        fix: `移除缺件 LoRA：${n}`,
        fixAction: { type: 'remove-lora', name: n },
        origin: 'local',
        model: n,
      } as LocalValidationItem)
      continue
    }
  }

  /* C09 架构/家族匹配（模型清单补充；clip 细节以后端校验为准） */
  if (catalogReady && baseMeta) {
    const fam = modelFamilyOf(baseMeta)
    const tasks = Array.isArray(baseMeta.tasks) ? (baseMeta.tasks as unknown[]).map(String) : []
    const videoCapable = fam === 'h3' || tasks.includes('video')
    if (!videoCapable || fam !== 'h3') {
      items.push({
        code: 'C09',
        level: 'error',
        blocking: true,
        message: `视频底模不是 H3 视频模型：${base}（family=${fam || 'unknown'}）`,
        fix: '改用 Ref2VA / FL2VA / Turbo 8step 等 H3 视频底模',
        origin: 'local',
        model: base,
      } as LocalValidationItem)
    }
    for (const l of draft.video_loras) {
      const n = loraName(l)
      const meta = loraMeta(n)
      const lfam = modelFamilyOf(meta)
      if (lfam && VIDEO_LORA_BAD_FAMILIES.includes(lfam)) {
        items.push({
          code: 'C09',
          level: 'error',
          blocking: true,
          message: `H3 视频组合挂了非 H3 视频 LoRA：${n}（family=${lfam}）`,
          fix: '视频只用 H3 视频 LoRA（加速/动作/风格/质感）；图像 LoRA 留给图像 recipe',
          origin: 'local',
          model: n,
        } as LocalValidationItem)
      }
    }
  }

  /* C09 / C11 画风 × 图像配方 */
  const styleImg = STYLE_IMAGE_MAP[draft.style]
  if (styleImg && !styleImg.allowed.includes(draft.image_recipe)) {
    if (draft.style === 'd25_e') {
      items.push({
        code: 'C09',
        level: 'error',
        blocking: true,
        message: `2.5D E 仅支持 moss 配方 R-IMG-25DE（当前 ${draft.image_recipe}）。`,
        fix: '改用 R-IMG-25DE',
        fixAction: { type: 'set', key: 'image_recipe', value: 'R-IMG-25DE' },
        origin: 'local',
      })
    } else {
      items.push({
        code: 'C11',
        level: 'warn',
        ackable: true,
        message: `画风「${style?.name ?? draft.style}」与图像配方 ${draft.image_recipe} 不匹配（推荐 ${styleImg.preferred}），可能引擎/语言错配。`,
        fix: `改用 ${styleImg.preferred}`,
        fixAction: { type: 'set', key: 'image_recipe', value: styleImg.preferred },
        origin: 'local',
      })
    }
  }

  /* C13 内容分级 */
  const adultRecipeSel =
    isAdultRecipe(imgRecipe) || isAdultRecipe(vidRecipe) || isAdultStyle(style)
  const adultLoraSel = hasAdultLora
  if (draft.content_rating === 'sfw' && (adultRecipeSel || adultLoraSel)) {
    const parts: string[] = []
    if (adultRecipeSel) parts.push('18+ 组合/画风')
    if (adultLoraSel) parts.push('18+ LoRA')
    items.push({
      code: 'C13',
      level: 'error',
      blocking: true,
      message: `SFW 分级禁止 18+ recipe / LoRA / 画风（当前：${parts.join('、')}）。`,
      fix: adultRecipeSel ? '改为 adult 分级（应用时需 18+ 确认）' : '移除 18+ LoRA',
      fixAction: adultRecipeSel
        ? { type: 'set', key: 'content_rating', value: 'adult' }
        : { type: 'remove-adult-loras' },
      origin: 'local',
    })
  }
  if (draft.content_rating === 'adult' && !ctx.hasAdultConsent) {
    items.push({
      code: 'C13',
      level: 'info',
      message: '18+ 内容：应用切换前需在确认弹窗勾选 18+ 声明（写入 adult_consent 与事件）。',
      fix: '应用时勾选「我已年满 18 周岁」',
      origin: 'local',
    })
  }

  /* C14 时长 / 帧数 */
  let minDur = 4
  let maxDur = 15.08
  if (draft.motion === 'action') {
    maxDur = 10
  } else if (draft.motion === 'intimate') {
    minDur = 10
    maxDur = 15
  } else if (draft.motion === 'high_dynamic') {
    maxDur = 15.08
  } else if (draft.motion === 'hero') {
    maxDur = 10
  } else if (draft.motion === 'custom') {
    minDur = 2
  }
  if (dur < minDur || dur > maxDur) {
    const snapped = Math.min(maxDur, Math.max(minDur, dur))
    items.push({
      code: 'C14',
      level: 'error',
      blocking: true,
      message: `时长 ${dur}s 超出「${motionLabel(draft.motion)}」合法范围（${minDur}–${maxDur}s）。`,
      fix: `吸附到 ${snapped}s`,
      fixAction: { type: 'snap-duration', seconds: snapped },
      origin: 'local',
    })
  } else if (frames > 362) {
    items.push({
      code: 'C14',
      level: 'error',
      blocking: true,
      message: `请求帧数 ${frames}（${dur}s × ${draft.fps}fps）超过上限 362 帧（15.08s @24fps）。`,
      fix: '缩短时长到 ≤15s 或降到 24fps',
      fixAction: { type: 'snap-duration', seconds: 15 },
      origin: 'local',
    })
  }

  /* C16 候选 / 参考组合 */
  if (vidRecipe && recipeIsCandidate(vidRecipe)) {
    items.push({
      code: 'C16',
      level: 'warn',
      ackable: true,
      message: `视频组合 ${vidRecipe.id} 为候选/参考组合，未经完整验证（需勾选「我了解」）。`,
      fix: '可继续（勾选我了解），或换用 MVP 组合',
      origin: 'local',
    })
  }
  if (imgRecipe && recipeIsCandidate(imgRecipe) && !recipeIsMvp(imgRecipe)) {
    items.push({
      code: 'C16',
      level: 'warn',
      ackable: true,
      message: `图像组合 ${imgRecipe.id} 为候选/参考组合，未经完整验证。`,
      fix: '可继续（勾选我了解），或换用 MVP 组合',
      origin: 'local',
    })
  }

  /* C17 许可提示（info，不阻断） */
  if (imgRecipe && /qwen/i.test(`${imgRecipe.image?.engine ?? ''} ${imgRecipe.image?.base ?? ''}`)) {
    items.push({
      code: 'C17',
      level: 'info',
      message: '许可提示：Qwen-Image 2.1 为 Qwen Research License（非商用）；第三方底模 / LoRA 的来源与许可请自行核对，商用前请确认并写入 manifest。',
      fix: '写入 manifest / 交付清单',
      origin: 'local',
    })
  }

  /* C22 耗时 / 显存风险 */
  if (
    baseLower.includes('merge') ||
    draft.quality_profile === 'hero' ||
    draft.video_steps > 30 ||
    mp > 0.95 ||
    (draft.toolchain === 'tela' && draft.video_refmod !== 'off')
  ) {
    items.push({
      code: 'C22',
      level: 'warn',
      ackable: true,
      message: '耗时/显存风险：当前组合预计较慢或显存占用偏高（单卡串行，估算）。',
      fix: '可继续（勾选我了解），或降低分辨率/步数',
      origin: 'local',
    })
  }

  /* 排序 & 去重 */
  const order = { error: 0, warn: 1, info: 2 } as const
  const seen = new Set<string>()
  return items
    .filter((it) => {
      const k = `${it.code}|${it.message}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .sort((a, b) => order[a.level] - order[b.level])
}

/* ------------------------------------------------------------ 机械修复 */

export function applyFixToDraft(draftIn: PlanDraft, item: ValidationItem, ctx: PlanCtx): { draft: PlanDraft; applied: boolean; note?: string } {
  const action = item.fixAction
  if (!action) return { draft: draftIn, applied: false }
  const draft: PlanDraft = { ...draftIn, video_loras: [...draftIn.video_loras] }
  switch (action.type) {
    case 'remove-pika': {
      const before = draft.video_loras.length
      draft.video_loras = draft.video_loras.filter((l) => !loraName(l).toLowerCase().includes('pika'))
      if (draft.video_accelerator === 'pika') {
        const base = draft.video_base.toLowerCase()
        const hasTurboLora = draft.video_loras.some((l) => /turbo|8step/i.test(loraName(l)))
        if (base.includes('merge')) draft.video_accelerator = 'merged_turbo'
        else if (/turbo|8step|4step|fast/.test(base) || hasTurboLora) draft.video_accelerator = 'turbo'
        else draft.video_accelerator = 'none'
      }
      return {
        draft,
        applied: draft.video_loras.length !== before,
        note: '已移除 Pika LoRA（可撤销）',
      }
    }
    case 'remove-lora': {
      const before = draft.video_loras.length
      draft.video_loras = draft.video_loras.filter((l) => loraName(l) !== action.name)
      return { draft, applied: draft.video_loras.length !== before, note: `已移除 LoRA：${action.name}` }
    }
    case 'remove-adult-loras': {
      const before = draft.video_loras.length
      draft.video_loras = draft.video_loras.filter((l) => !loraIsAdult(ctx, loraName(l)))
      return { draft, applied: draft.video_loras.length !== before, note: '已移除 18+ LoRA' }
    }
    case 'set': {
      ;(draft as unknown as Record<string, unknown>)[action.key] = action.value
      return { draft, applied: true, note: `已更新 ${action.key}` }
    }
    case 'snap-duration': {
      draft.segment_seconds = action.seconds
      return { draft, applied: true, note: `时长吸附到 ${action.seconds}s` }
    }
    case 'apply-video-recipe': {
      const r = findRecipe(ctx.recipes, action.recipeId)
      if (!r) return { draft: draftIn, applied: false }
      const res = applyVideoRecipe(draft, r, new Set(), ctx)
      return { draft: res.draft, applied: true, note: `已改用 ${action.recipeId}` }
    }
    case 'apply-image-recipe': {
      draft.image_recipe = action.recipeId
      return { draft, applied: true, note: `已改用 ${action.recipeId}` }
    }
    default:
      return { draft: draftIn, applied: false }
  }
}

export function applyAllFixes(draftIn: PlanDraft, items: ValidationItem[], ctx: PlanCtx): { draft: PlanDraft; applied: number; notes: string[] } {
  let draft = draftIn
  let applied = 0
  const notes: string[] = []
  for (const item of items) {
    if (item.level !== 'error' || !item.fixAction) continue
    const res = applyFixToDraft(draft, item, ctx)
    if (res.applied) {
      draft = res.draft
      applied += 1
      if (res.note) notes.push(res.note)
    }
  }
  return { draft, applied, notes }
}

/** 迁移向导：识别 Pika × 加速冲突，给出合法候选（不含 Pika）。 */
export interface MigrationOption {
  recipe: Recipe
  why: string
}

export function migrationOptions(_draft: PlanDraft, ctx: PlanCtx): MigrationOption[] {
  const preferred = ['R-VID-NORMAL-PIKA', 'R-VID-REF2VA', 'R-VID-NORMAL-TURBO8']
  const others = ctx.recipes
    .filter((r) => r.kind === 'video' && r.content_rating !== 'adult' && !recipeIsMissing(r))
    .map((r) => r.id)
  const ids = Array.from(new Set([...preferred, ...others]))
  const out: MigrationOption[] = []
  for (const id of ids) {
    const r = findRecipe(ctx.recipes, id)
    if (!r) continue
    let why = r.ui?.summary ?? r.name
    if (id.endsWith('PIKA')) {
      why = '保留 Pika 加速：换成非加速底模 + 干净 Pika 路径（无 TURBO/Merge）'
    } else if (id.endsWith('TURBO') || id.endsWith('TURBO8')) {
      why = '保留 TURBO 加速：移除 Pika（无 Pika LoRA）'
    } else if (id === 'R-VID-REF2VA') {
      why = '换用 Ref2VA 20 步：无 Pika、无 TURBO 冲突，最稳'
    }
    out.push({ recipe: r, why })
  }
  return out
}

/* ------------------------------------------------------ 影响 / ETA 估算 */

export function segmentsInScope(segments: SegmentView[], scope: Scope): SegmentView[] {
  const ep = scope.ep ?? 1
  switch (scope.kind) {
    case 'project':
      return segments
    case 'episode':
      return segments.filter((s) => s.ep === ep)
    case 'episode_range':
      return segments.filter((s) => s.ep >= (scope.ep_from ?? 1) && s.ep <= (scope.ep_to ?? scope.ep_from ?? 1))
    case 'from_segment':
      return segments.filter((s) => s.ep === ep && s.idx >= (scope.from_seg ?? 1))
    case 'segment':
      return segments.filter((s) => s.ep === ep && s.idx === (scope.seg ?? 1))
    default:
      return segments
  }
}

export function scopeLabel(scope: Scope, segments?: SegmentView[]): string {
  const segText = (ep: number, idx: number): string => {
    const seg = segments?.find((s) => s.ep === ep && s.idx === idx)
    return seg ? `seg${String(idx).padStart(2, '0')}` : `ep${ep}·seg${idx}`
  }
  switch (scope.kind) {
    case 'project':
      return '项目默认（全片）'
    case 'episode':
      return `第 ${scope.ep ?? 1} 集`
    case 'episode_range':
      return `第 ${scope.ep_from ?? 1}–${scope.ep_to ?? scope.ep_from ?? 1} 集`
    case 'from_segment':
      return `第 ${scope.ep ?? 1} 集 · 从 ${segText(scope.ep ?? 1, scope.from_seg ?? 1)} 起`
    case 'segment':
      return `第 ${scope.ep ?? 1} 集 · ${segText(scope.ep ?? 1, scope.seg ?? 1)}（仅此段）`
    default:
      return '—'
  }
}

export function stagesForChanges(keys: SlotKey[]): string[] {
  const set = new Set<string>()
  const has = (...ks: SlotKey[]) => ks.some((k) => keys.includes(k))
  if (has('style')) {
    set.add('prompts')
    set.add('assets')
    set.add('keyframes')
    set.add('video')
    set.add('finish')
  }
  if (has('image_recipe')) {
    set.add('assets')
    set.add('keyframes')
    set.add('video')
    set.add('finish')
  }
  if (
    has(
      'video_recipe',
      'video_base',
      'video_accelerator',
      'video_loras',
      'video_steps',
      'video_cfg',
      'video_sampler',
      'video_scheduler',
      'video_shift_video',
      'video_shift_audio',
      'video_size',
      'video_refmod',
      'toolchain',
      'quality_profile',
    )
  ) {
    set.add('video')
    set.add('finish')
  }
  if (has('motion', 'segment_seconds', 'fps', 'prompt_template')) {
    set.add('prompts')
    set.add('video')
    set.add('finish')
  }
  if (has('content_rating')) {
    set.add('assets')
    set.add('keyframes')
    set.add('video')
    set.add('finish')
  }
  return STAGE_KEYS.filter((s) => set.has(s))
}

export function estimateVideoSeconds(draft: PlanDraft, recipes: Recipe[]): number {
  const r = findRecipe(recipes, draft.video_recipe)
  const est = Number(r?.estimated_seconds ?? 0)
  if (est > 0) return est
  const mp = (draft.video_size[0] * draft.video_size[1]) / 1e6
  const base = draft.video_base.toLowerCase()
  let sec = 300
  if (base.includes('merge')) sec = 460
  else if (/ref2va|fl2va/.test(base)) sec = draft.video_accelerator === 'turbo' ? 180 : 240
  else sec = 480
  sec *= Math.max(0.6, mp / 0.737)
  sec *= Math.max(0.6, draft.video_steps / 20)
  return Math.round(sec)
}

function localEstimate(draft: PlanDraft, keys: SlotKey[], count: number, ctx: PlanCtx): { seconds: number; jobs: number } {
  if (!keys.length || count <= 0) return { seconds: 0, jobs: 0 }
  const stages = stagesForChanges(keys)
  let seconds = 0
  let jobs = 0
  if (stages.includes('prompts')) seconds += count * 5
  if (stages.includes('assets')) {
    seconds += count * 35
    jobs += 1
  }
  if (stages.includes('keyframes')) {
    seconds += count * 45
    jobs += 1
  }
  if (stages.includes('video')) {
    seconds += count * estimateVideoSeconds(draft, ctx.recipes)
    jobs += count
  }
  if (stages.includes('finish')) {
    seconds += 90
    jobs += 1
  }
  return { seconds, jobs }
}

function reasonForDiff(d: SlotDiff): string {
  if (d.key === 'video_loras') return `LoRA 变更：${d.before} → ${d.after}`
  return `${d.label}：${d.before} → ${d.after}`
}

export function computeLocalImpact(
  basePlan: EffectivePlan,
  draft: PlanDraft,
  scope: Scope,
  segments: SegmentView[],
  ctx: PlanCtx,
): ImpactView {
  const diffs = diffSlots(draft, basePlan, ctx)
  const keys = diffs.map((d) => d.key)
  const inScope = segmentsInScope(segments, scope)
  const outScope = segments.filter((s) => !inScope.includes(s))
  if (keys.length === 0) {
    return {
      affected: [],
      unchanged: segments.map((s) => ({ ep: s.ep, seg: s.idx })),
      requiresConfirm: false,
      confirmReasons: [],
      estimatedSeconds: 0,
      estimatedJobs: 0,
      source: 'local',
    }
  }
  const stages = stagesForChanges(keys)
  const reasons = diffs.slice(0, 3).map(reasonForDiff)
  if (diffs.length > 3) reasons.push(`等 ${diffs.length} 项改动`)
  const affected: ImpactItem[] = inScope.map((s) => ({ ep: s.ep, seg: s.idx, stages, reasons }))
  const unchanged = outScope.map((s) => ({ ep: s.ep, seg: s.idx }))
  const { seconds, jobs } = localEstimate(draft, keys, inScope.length, ctx)
  const confirmReasons: string[] = []
  if (affected.length > AUTO_CONFIRM_MAX_SEGS) {
    confirmReasons.push(`本次影响 ${affected.length} 段，超过自动确认上限 ${AUTO_CONFIRM_MAX_SEGS} 段`)
  }
  if (scope.kind === 'project') confirmReasons.push('作用域为项目默认（全片）')
  if (scope.kind === 'episode') confirmReasons.push('作用域为整集')
  const styleDiff = diffs.find((d) => d.key === 'style')
  if (styleDiff) confirmReasons.push(`画风变更：${styleDiff.before} → ${styleDiff.after}`)
  const profileDiff = diffs.find((d) => d.key === 'profile')
  if (profileDiff) confirmReasons.push(`profile 切换：${profileDiff.before} → ${profileDiff.after}（默认闸门）`)
  const ratingDiff = diffs.find((d) => d.key === 'content_rating')
  if (ratingDiff) confirmReasons.push(`内容分级变更：${ratingDiff.before} → ${ratingDiff.after}`)
  if (adultSelected(draft, ctx)) confirmReasons.push('18+ 内容：应用前需 18+ 确认')
  const highRisk =
    affected.length > AUTO_CONFIRM_MAX_SEGS ||
    scope.kind === 'project' ||
    scope.kind === 'episode' ||
    !!styleDiff ||
    !!profileDiff ||
    !!ratingDiff ||
    adultSelected(draft, ctx)
  return {
    affected,
    unchanged,
    requiresConfirm: highRisk,
    confirmReasons,
    estimatedSeconds: seconds,
    estimatedJobs: jobs,
    source: 'local',
  }
}

export function normalizeServerImpact(raw: Impact | undefined, local: ImpactView): ImpactView {
  if (!raw || typeof raw !== 'object') return local
  const rawAffected = Array.isArray(raw.affected) ? raw.affected : []
  const affected: ImpactItem[] = rawAffected
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      ep: Number((a as ImpactItem).ep ?? 1),
      seg: Number((a as ImpactItem).seg ?? 0),
      stages: Array.isArray((a as ImpactItem).stages) ? (a as ImpactItem).stages : [],
      reasons: Array.isArray((a as ImpactItem).reasons) ? (a as ImpactItem).reasons : undefined,
    }))
  const unchanged: { ep: number; seg: number; stages?: string[] }[] = []
  if (Array.isArray(raw.unchanged)) {
    for (const u of raw.unchanged) {
      if (u && typeof u === 'object' && 'ep' in (u as Record<string, unknown>) && 'seg' in (u as Record<string, unknown>)) {
        const o = u as Record<string, unknown>
        unchanged.push({
          ep: Number(o.ep ?? 1),
          seg: Number(o.seg ?? 0),
          stages: Array.isArray(o.stages) ? (o.stages as string[]) : undefined,
        })
      }
    }
  }
  if (!unchanged.length) unchanged.push(...local.unchanged)
  const confirmReasons = [...(Array.isArray(raw.confirm_reasons) ? raw.confirm_reasons : [])]
  for (const r of local.confirmReasons) {
    if (!confirmReasons.includes(r)) confirmReasons.push(r)
  }
  if (affected.length > AUTO_CONFIRM_MAX_SEGS && !confirmReasons.some((r) => r.includes('自动确认上限'))) {
    confirmReasons.push(`本次影响 ${affected.length} 段，超过自动确认上限 ${AUTO_CONFIRM_MAX_SEGS} 段`)
  }
  const highRiskLocal = local.requiresConfirm
  const requiresConfirm = Boolean(raw.requires_confirm) || highRiskLocal || confirmReasons.length > 0
  let estJobs = local.estimatedJobs
  if (typeof raw.estimated_total_jobs === 'number') estJobs = raw.estimated_total_jobs
  else if (typeof raw.estimated_jobs === 'number') estJobs = raw.estimated_jobs
  else if (raw.estimated_jobs && typeof raw.estimated_jobs === 'object') {
    estJobs = Object.values(raw.estimated_jobs).reduce((a, b) => a + Number(b || 0), 0)
  }
  return {
    affected,
    unchanged,
    requiresConfirm,
    confirmReasons,
    estimatedSeconds: Number(raw.estimated_seconds ?? local.estimatedSeconds ?? 0),
    estimatedJobs: estJobs,
    source: 'server',
  }
}

/** 服务端校验项 → UI 校验项（附上本地可用的机械修复）。 */
export function mapServerValidation(
  validation: { errors?: PlanErrorItem[]; warns?: PlanErrorItem[] } | undefined,
  draft: PlanDraft,
  ctx: ValidateCtx,
): ValidationItem[] {
  if (!validation) return []
  const local = localValidate(draft, ctx)
  const localByCode = new Map<string, ValidationItem>()
  for (const it of local) {
    if (!localByCode.has(it.code)) localByCode.set(it.code, it)
  }
  const toItem = (raw: PlanErrorItem, level: 'error' | 'warn'): ValidationItem => {
    const code = String(raw.code ?? 'C??')
    const isInfo = raw.level === 'info'
    const localMatch = localByCode.get(code)
    const ackable =
      level === 'warn' &&
      !isInfo &&
      (raw.ackable ?? (['C05', 'C11', 'C16', 'C17', 'C22'].includes(code) || Boolean(localMatch?.ackable)))
    return {
      code,
      level: isInfo ? 'info' : level,
      message: raw.message || code,
      fix: raw.fix,
      fixAction: localMatch?.fixAction,
      ackable,
      blocking: raw.blocking,
      source: raw.source,
      rule_id: raw.rule_id,
      origin: 'server',
    }
  }
  const items: ValidationItem[] = []
  for (const e of validation.errors ?? []) items.push(toItem(e, 'error'))
  for (const w of validation.warns ?? []) items.push(toItem(w, 'warn'))

  // 模型清单（自定义底模/LoRA）的 C08/C09/C13 是前端补充守卫：
  // 后端已报同一模型的同类错误时不重复；后端遗漏的家族/缺件问题仍会被拦下，
  // 避免「自定义模型组合」静默通过（例如 Moss/Flux2 LoRA 挂到 H3 视频）。
  const serverHasModel = (code: string, model: string): boolean =>
    items.some((s) => s.code === code && s.message.includes(model))
  const serverHasCode = (code: string): boolean => items.some((s) => s.code === code)
  const extra: ValidationItem[] = []
  for (const it of local) {
    const model = (it as LocalValidationItem).model
    if (it.code === 'C08' && model && !serverHasModel('C08', model)) extra.push({ ...it, origin: 'local' })
    else if (it.code === 'C09' && model && !serverHasModel('C09', model)) extra.push({ ...it, origin: 'local' })
    else if (it.code === 'C09' && !model && it.message.includes('2.5D E') && !items.some((s) => s.code === 'C09' && s.message.includes('2.5D E'))) {
      extra.push({ ...it, origin: 'local' })
    } else if (it.code === 'C13' && !serverHasCode('C13')) extra.push({ ...it, origin: 'local' })
  }
  items.push(...extra)

  const order = { error: 0, warn: 1, info: 2 } as const
  return items.sort((a, b) => order[a.level] - order[b.level])
}

export interface LocalPreviewResult {
  plan: EffectivePlan
  validation: ValidationItem[]
  impact: ImpactView
}

export function computeLocalPreview(
  basePlan: EffectivePlan,
  draft: PlanDraft,
  scope: Scope,
  segments: SegmentView[],
  ctx: ValidateCtx,
): LocalPreviewResult {
  const plan = draftToPlan(basePlan, draft, ctx)
  const validation = localValidate(draft, ctx)
  const impact = computeLocalImpact(basePlan, draft, scope, segments, ctx)
  return { plan, validation, impact }
}

export function baseValidateCtx(ctx: PlanCtx, hasAdultConsent = false): ValidateCtx {
  return { ...ctx, hasAdultConsent }
}

/* ------------------------------------------------- 可选 LoRA / 底模（从 registry 推导） */

export interface LoraChoice {
  name: string
  label: string
  weight: number
  group: string
  adult?: boolean
  missing?: boolean
  pika?: boolean
  turbo?: boolean
  action?: boolean
  family?: string
  status?: string
  available?: boolean
  source?: 'recipe' | 'catalog'
}

/** 递归收集 recipe 的 loras / style_loras / action_loras / fl2va_loras 预设。 */
function collectBlockLoras(block: Record<string, unknown> | undefined): LoraSpec[] {
  const out: LoraSpec[] = []
  const seen = new Set<string>()
  const push = (spec: LoraSpec): void => {
    const name = loraName(spec)
    if (!name || seen.has(name)) return
    seen.add(name)
    out.push(spec)
  }
  for (const l of normalizeLoras(block?.loras)) push(l)
  const walk = (value: unknown): void => {
    if (!value) return
    if (Array.isArray(value)) {
      for (const x of value) walk(x)
      return
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>
      if (typeof obj.name === 'string') {
        push({ ...obj, name: obj.name } as LoraSpec)
        return
      }
      for (const x of Object.values(obj)) walk(x)
    }
  }
  for (const key of ['style_loras', 'action_loras', 'fl2va_loras']) walk(block?.[key])
  return out
}

const LORA_GROUP_ORDER = ['加速', '18+', '动作', '风格', '质感', '姿势', '其他', '缺件']

function inferLoraGroup(name: string, model?: ModelInfo, missing = false): string {
  if (missing) return '缺件'
  const low = name.toLowerCase()
  const mg = String(model?.group ?? '').toLowerCase()
  if (/pika/i.test(low) || mg === 'accel') return '加速'
  if (/turbo|8step|4step|pdd_acc/i.test(low)) return '加速'
  if (mg === 'restricted' || mg === 'adult' || isAdultLoraName(name)) return '18+'
  if (mg === 'action' || /action|motion|speed/i.test(name)) return '动作'
  if (mg === 'pose') return '姿势'
  if (mg === 'texture' || /质感|texture|film/i.test(name)) return '质感'
  if (mg === 'style') return '风格'
  return '其他'
}

export function loraChoices(ctx: PlanCtx): LoraChoice[] {
  const map = new Map<string, LoraChoice>()
  const recipeNames: string[] = []
  const add = (spec: LoraSpec, source: 'recipe' | 'catalog'): void => {
    const name = loraName(spec)
    if (!name) return
    const model = findModel(ctx.models, name)
    const missing = model ? !modelAvailable(model) : false
    const pika = /pika/i.test(name)
    const turbo = /turbo|8step|4step/i.test(name) && !pika
    const action = /action|motion|speed/i.test(name) || String(model?.group ?? '') === 'action'
    const adult = isAdultLoraName(name) || ['restricted', 'adult'].includes(String(model?.group ?? '').toLowerCase())
    const prev = map.get(name)
    const weight = loraStrength(spec) ?? prev?.weight ?? 1.0
    const group = missing ? '缺件' : prev && prev.group !== '缺件' ? prev.group : inferLoraGroup(name, model, missing)
    map.set(name, {
      name,
      label: prev?.label ?? shortModelName(name),
      weight: Number.isFinite(weight) ? weight : 1.0,
      group,
      adult: Boolean(prev?.adult || adult),
      missing: Boolean(prev ? prev.missing || missing : missing),
      pika: Boolean(prev?.pika || pika),
      turbo: Boolean(prev?.turbo || turbo),
      action: Boolean(prev?.action || action),
      family: modelFamilyOf(model) || prev?.family,
      status: modelStatus(model) || prev?.status,
      available: model ? modelAvailable(model) : prev?.available,
      source: prev?.source === 'recipe' || source === 'recipe' ? 'recipe' : 'catalog',
    })
  }
  for (const r of ctx.recipes) {
    for (const l of collectBlockLoras(r.video as Record<string, unknown> | undefined)) {
      recipeNames.push(loraName(l))
      add(l, 'recipe')
    }
  }
  const hasCatalog = Boolean(ctx.models && ctx.models.length)
  if (hasCatalog) {
    for (const m of ctx.models ?? []) {
      if (!isLoraModel(m)) continue
      const name = modelFile(m)
      if (name) add({ name, strength: 1.0 }, 'catalog')
    }
  }
  if (!recipeNames.length && !hasCatalog) {
    for (const c of LORA_CATALOG) {
      if (!map.has(c.name)) map.set(c.name, { ...c, source: 'catalog' })
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const ga = LORA_GROUP_ORDER.indexOf(a.group)
    const gb = LORA_GROUP_ORDER.indexOf(b.group)
    if (ga !== gb) return (ga < 0 ? 99 : ga) - (gb < 0 ? 99 : gb)
    return a.label.localeCompare(b.label)
  })
}

export interface BaseChoice {
  value: string
  label: string
  hint: string
  group: string
  source: 'recipe' | 'catalog' | 'current' | 'default'
  family?: string
  status?: string
  available?: boolean
}

export function baseChoices(ctx: PlanCtx, current: string): BaseChoice[] {
  const seen = new Map<string, BaseChoice>()
  const recipeBases: string[] = []
  for (const r of ctx.recipes) {
    if (r.kind !== 'video') continue
    const b = String(r.video?.base ?? '')
    if (!b) continue
    recipeBases.push(b)
    if (seen.has(b)) continue
    const low = b.toLowerCase()
    let tag = r.ui?.label ?? r.name ?? r.id
    if (low.includes('merge')) tag = 'Merge 含 8step turbo · 不与 Pika 同挂'
    else if (/turbo|8step|4step/.test(low)) tag = 'TURBO · 不与 Pika 同挂'
    else if (low.includes('ref2va')) tag = 'Pika / TURBO 常用'
    else if (low.includes('fl2va')) tag = '首帧 / 首尾帧'
    const meta = findModel(ctx.models, b)
    seen.set(b, {
      value: b,
      label: shortModelName(b),
      hint: tag,
      group: '配方底模',
      source: 'recipe',
      family: modelFamilyOf(meta) || undefined,
      status: modelStatus(meta) || undefined,
      available: meta ? modelAvailable(meta) : undefined,
    })
  }
  const hasCatalog = Boolean(ctx.models && ctx.models.length)
  if (hasCatalog) {
    for (const m of ctx.models ?? []) {
      if (!isVideoBaseModel(m)) continue
      const value = modelFile(m)
      if (!value || seen.has(value)) continue
      const avail = modelAvailable(m)
      const fam = modelFamilyOf(m)
      const st = modelStatus(m)
      const acc = String(m.accelerator_kind ?? '')
      const hint = [fam, st, acc && acc !== 'none' ? `加速 ${acc}` : ''].filter(Boolean).join(' · ') || '模型清单'
      seen.set(value, {
        value,
        label: shortModelName(value),
        hint,
        group: avail ? '模型清单（在盘）' : '缺件（选择后 C08 拦截）',
        source: 'catalog',
        family: fam,
        status: st,
        available: avail,
      })
    }
  } else if (!recipeBases.some((n) => /\.safetensors$/i.test(n))) {
    for (const b of BASE_MODELS) {
      if (!seen.has(b.value)) {
        seen.set(b.value, { value: b.value, label: shortModelName(b.value), hint: b.hint, group: '默认底模', source: 'default' })
      }
    }
  }
  if (current && !seen.has(current)) {
    const meta = findModel(ctx.models, current)
    seen.set(current, {
      value: current,
      label: shortModelName(current),
      hint: '当前底模（不在清单）',
      group: '当前底模',
      source: 'current',
      family: modelFamilyOf(meta) || undefined,
      status: modelStatus(meta) || undefined,
      available: meta ? modelAvailable(meta) : undefined,
    })
  }
  const order = ['配方底模', '模型清单（在盘）', '缺件（选择后 C08 拦截）', '默认底模', '当前底模']
  return Array.from(seen.values()).sort((a, b) => {
    const oa = order.indexOf(a.group)
    const ob = order.indexOf(b.group)
    if (oa !== ob) return (oa < 0 ? 99 : oa) - (ob < 0 ? 99 : ob)
    return a.label.localeCompare(b.label)
  })
}

export { ACCELERATOR_OPTIONS, DURATION_OPTIONS, FPS_OPTIONS, VIDEO_SIZE_PRESETS, MOTION_OPTIONS as MOTION_OPTS }
