/**
 * Combo Studio 自定义组合 API：
 *  - 读取 /api/models（在盘底模 / LoRA 清单）；
 *  - 把当前槽位草稿构造成完整的用户 recipe definition；
 *  - 保存到后端用户组合库（POST /api/recipes → templates(kind='recipe')，builtin=false）。
 *
 * 约束：
 *  - 不修改内置 recipe；id 统一 `rcp_` 前缀；
 *  - 自定义底模/LoRA 仍走 resolver + validator，C01/C08/C09/C13 等硬规则不会被绕过；
 *  - 保存失败（409/网络）由调用方降级到本地「我的组合」并如实提示。
 */
import { apiRequest, isApiError } from './client'
import { listModels } from './endpoints'
import type { LoraSpec, ModelInfo, PlanDraft, Recipe, SlotKey } from './types'
import { loraName, normalizeLoras, shortModelName } from '../lib/format'
import {
  VIDEO_LORA_BAD_FAMILIES,
  estimateVideoSeconds,
  findModel,
  findRecipe,
  modelAvailable,
  modelFamilyOf,
  modelFile,
  modelStatus,
} from '../lib/planEngine'

export type CustomRecipeKind = 'video' | 'image'

const DEFAULT_H3_CLIP = 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'
const DEFAULT_H3_VAE = 'minimax_h3_video_vae_fp16.safetensors'
const DEFAULT_H3_AUDIO_VAE = 'minimax_h3_audio_vae_fp32.safetensors'

/** 拉取 /api/models 全量清单（diffusion_model / lora / clip / vae ...）。 */
export function loadComboModels(): Promise<ModelInfo[]> {
  return listModels()
}

/** 生成用户 recipe id（`rcp_` 前缀；与内置 R-* 不冲突）。 */
export function newCustomRecipeId(kind: CustomRecipeKind): string {
  const rand = Math.random().toString(36).slice(2, 6)
  return `rcp_${kind === 'video' ? 'v' : 'i'}_${Date.now().toString(36)}_${rand}`
}

function pickModelFile(models: ModelInfo[] | undefined, pred: (m: ModelInfo) => boolean): string {
  if (!models || !models.length) return ''
  const hit = models.find((m) => pred(m) && modelAvailable(m))
  return hit ? modelFile(hit) : ''
}

function modeFromPromptTemplate(promptTemplate: string, fallback: unknown): string {
  const t = String(promptTemplate || '').toUpperCase()
  if (t.includes('REF2VA')) return 'ref2va'
  if (t.includes('FL2VA')) return 'fl2va'
  if (t.includes('I2VA')) return 'i2va'
  const f = String(fallback || '')
  return f || 'ref2va'
}

function cleanLoras(loras: LoraSpec[]): { name: string; strength: number }[] {
  return normalizeLoras(loras)
    .map((l) => {
      const raw = l.strength ?? l.weight
      const strength = typeof raw === 'number' && Number.isFinite(raw) ? raw : 1.0
      return { name: loraName(l), strength }
    })
    .filter((l) => Boolean(l.name))
}

export interface BuildCustomRecipeArgs {
  kind: CustomRecipeKind
  id: string
  name: string
  draft: PlanDraft
  recipes: Recipe[]
  models?: ModelInfo[]
  locks?: SlotKey[]
}

/** 把当前草稿构造为完整 recipe definition（可直接 POST /api/recipes）。 */
export function buildCustomRecipe(args: BuildCustomRecipeArgs): Record<string, unknown> {
  const { kind, id, name: rawName } = args
  const name = rawName.trim()
  if (!name) throw new Error('组合名称不能为空')
  if (!/^rcp_[a-z0-9_]+$/i.test(id)) throw new Error(`自定义 recipe id 非法：${id}`)
  if (kind === 'image') return buildImageRecipe({ ...args, name })
  return buildVideoRecipe({ ...args, name })
}

function buildVideoRecipe(args: BuildCustomRecipeArgs & { name: string }): Record<string, unknown> {
  const { id, name, draft, recipes, models } = args
  const srcRecipe = findRecipe(recipes, draft.video_recipe)
  const src = (srcRecipe?.video ?? {}) as Record<string, unknown>
  const base = draft.video_base
  const loras = cleanLoras(draft.video_loras)
  const [w, h] = draft.video_size
  const shift = [draft.video_shift_video, draft.video_shift_audio]
  const clip = String(src.clip ?? '') || pickModelFile(models, (m) => m.kind === 'clip' && modelFamilyOf(m) === 'h3') || DEFAULT_H3_CLIP
  const vae = String(src.vae ?? '') || pickModelFile(models, (m) => m.kind === 'vae' && modelFamilyOf(m) === 'h3' && !/audio/i.test(modelFile(m))) || DEFAULT_H3_VAE
  const audioVae = String(src.audio_vae ?? '') || pickModelFile(models, (m) => m.kind === 'vae' && modelFamilyOf(m) === 'h3' && /audio/i.test(modelFile(m))) || DEFAULT_H3_AUDIO_VAE
  const mode = modeFromPromptTemplate(draft.prompt_template, src.mode)
  const srcBase = String(src.base ?? '')
  const corrector = srcBase === base && src.corrector ? JSON.parse(JSON.stringify(src.corrector)) : null

  const video: Record<string, unknown> = {
    recipe_id: id,
    base,
    clip,
    clip_type: String(src.clip_type ?? 'minimax'),
    vae,
    audio_vae: audioVae,
    accelerator_kind: draft.video_accelerator,
    loras,
    steps: draft.video_steps,
    cfg: draft.video_cfg,
    sampler: draft.video_sampler,
    scheduler: draft.video_scheduler,
    shift,
    shift_video: shift[0],
    shift_audio: shift[1],
    size: [w, h],
    max_frames: 362,
    fps: draft.fps,
    mode,
    duration_default: draft.segment_seconds,
    duration_max: 15.0,
    negative: String(src.negative ?? 'none_cfg1_empty_clip'),
    quality_profile: draft.quality_profile,
    refmod: draft.video_refmod === 'on' ? true : draft.video_refmod === 'auto' ? 'auto' : false,
    pass: String(src.pass ?? 'single'),
    corrector,
  }
  // resolver 在 aspect=9:16 时会用 vertical 覆盖 size；仅当草稿确实是竖屏尺寸时写入，
  // 避免用户自定义横屏/方形尺寸被 vertical 抢回。
  if (draft.aspect === '9:16' && h > w) video.vertical = [w, h]

  const warnings: string[] = []
  const baseMeta = findModel(models, base)
  if (models && models.length) {
    if (!baseMeta) warnings.push(`底模未在模型清单登记：${base}（C08）`)
    else if (!modelAvailable(baseMeta)) warnings.push(`底模缺件/不可用：${base}（C08）`)
    else if (modelFamilyOf(baseMeta) !== 'h3') warnings.push(`底模不是 H3 视频模型（family=${modelFamilyOf(baseMeta)}，C09）`)
  }
  for (const l of loras) {
    const meta = findModel(models, l.name)
    if (models && models.length && !meta) warnings.push(`LoRA 未登记：${l.name}（C08）`)
    else if (meta && !modelAvailable(meta)) warnings.push(`LoRA 缺件/不可用：${l.name}（C08）`)
    else if (meta && VIDEO_LORA_BAD_FAMILIES.includes(modelFamilyOf(meta))) {
      warnings.push(`非 H3 视频 LoRA：${l.name}（family=${modelFamilyOf(meta)}，C09）`)
    }
  }

  return {
    schema_version: 1,
    id,
    name,
    kind: 'video',
    status: 'custom',
    builtin: false,
    mvp: false,
    toolchain: draft.toolchain,
    content_rating: draft.content_rating,
    motion: draft.motion,
    style_hints: [draft.style].filter(Boolean),
    prompt_template: draft.prompt_template,
    quality_profile: draft.quality_profile,
    accelerator_kind: draft.video_accelerator,
    estimated_seconds: estimateVideoSeconds(draft, recipes),
    video,
    constraints: {
      custom: true,
      min_megapixels: 0.7,
      max_megapixels: 1.0,
      min_steps: draft.video_steps,
      content_rating: draft.content_rating,
      pika_exclusive: true,
      size_note: '自定义组合：底模/LoRA/步数/采样/尺寸以本 recipe 为准；C 规则仍由 validator 校验。',
    },
    provenance: {
      app: 'manju-workbench',
      custom: true,
      source: 'Combo Studio',
      created_at: new Date().toISOString(),
      based_on: draft.video_recipe || null,
      based_on_base: srcBase || null,
      style: draft.style,
      toolchain: draft.toolchain,
      license_note: '用户自定义组合；底模/LoRA 许可沿用各自来源，商用前请核对。',
    },
    ui: {
      label: name,
      group: 'video',
      badge: '自定义',
      badges: ['自定义'],
      summary: `${shortModelName(base)} · ${draft.video_steps} 步 ${draft.video_sampler}/${draft.video_scheduler} · ${w}×${h} · LoRA ${loras.length} 个 · 加速 ${draft.video_accelerator}`,
      warnings,
    },
    tags: ['custom', 'user', 'combo-studio', 'video', draft.style, draft.motion, draft.video_accelerator].filter(Boolean),
  }
}

function buildImageRecipe(args: BuildCustomRecipeArgs & { name: string }): Record<string, unknown> {
  const { id, name, draft, recipes } = args
  const srcRecipe = findRecipe(recipes, draft.image_recipe)
  if (!srcRecipe || !srcRecipe.image) {
    throw new Error(`当前图像 recipe 不存在，无法另存：${draft.image_recipe || '（空）'}`)
  }
  const block = JSON.parse(JSON.stringify(srcRecipe.image)) as Record<string, unknown>
  block.recipe_id = id
  const steps = block.steps ?? '—'
  const engine = block.engine ?? block.builder ?? 'image'
  return {
    schema_version: 1,
    id,
    name,
    kind: 'image',
    status: 'custom',
    builtin: false,
    mvp: false,
    toolchain: srcRecipe.toolchain ?? draft.toolchain,
    content_rating: srcRecipe.content_rating ?? draft.content_rating,
    motion: srcRecipe.motion ?? draft.motion,
    style_hints: Array.isArray(srcRecipe.style_hints) && srcRecipe.style_hints.length ? [...srcRecipe.style_hints] : [draft.style].filter(Boolean),
    prompt_template: srcRecipe.prompt_template ?? draft.prompt_template,
    image: block,
    constraints: {
      ...(srcRecipe.constraints && typeof srcRecipe.constraints === 'object' ? srcRecipe.constraints : {}),
      custom: true,
      source_recipe: srcRecipe.id,
    },
    provenance: {
      app: 'manju-workbench',
      custom: true,
      source: 'Combo Studio',
      created_at: new Date().toISOString(),
      based_on: srcRecipe.id,
      style: draft.style,
      license_note: '用户自定义图像组合（当前图像 recipe 副本）；底模/LoRA 许可沿用来源，商用前请核对。',
    },
    ui: {
      label: name,
      group: 'image',
      badge: '自定义',
      badges: ['自定义'],
      summary: `基于 ${srcRecipe.id} 的图像组合副本 · ${String(engine)} · ${String(steps)} 步`,
      warnings: [],
    },
    tags: ['custom', 'user', 'combo-studio', 'image', draft.style].filter(Boolean),
  }
}

/** 直接保存（不重试）；definition 需含 id/kind/name。 */
export async function saveCustomRecipe(definition: Record<string, unknown>): Promise<Recipe> {
  return apiRequest<Recipe>('/recipes', { method: 'POST', body: definition, timeoutMs: 10000 })
}

/**
 * 生成新 id 并保存；若 409（id 撞车）自动换 id 重试一次。
 * 内置 id 冲突不会发生（`rcp_` 前缀），409 仅可能来自并发保存。
 */
export async function saveNewCustomRecipe(
  kind: CustomRecipeKind,
  build: (id: string) => Record<string, unknown>,
): Promise<Recipe> {
  let lastErr: unknown = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const id = newCustomRecipeId(kind)
    try {
      return await saveCustomRecipe(build(id))
    } catch (e) {
      lastErr = e
      if (attempt === 0 && isApiError(e) && e.status === 409) continue
      throw e
    }
  }
  throw lastErr ?? new Error('保存自定义组合失败')
}

/** 组合库（后端）中的用户 recipe：builtin=false。 */
export function customRecipesOf(recipes: Recipe[]): Recipe[] {
  return recipes.filter((r) => r.builtin === false)
}

/** 当前选中的底模/LoRA 对应的模型清单条目（供 SlotEditor 展示缺件/家族提示）。 */
export function describeModel(models: ModelInfo[] | undefined, ident: string | undefined | null): {
  found: boolean
  file: string
  family: string
  status: string
  available: boolean
} {
  const meta = findModel(models, ident)
  return {
    found: Boolean(meta),
    file: modelFile(meta) || String(ident ?? ''),
    family: modelFamilyOf(meta),
    status: modelStatus(meta),
    available: meta ? modelAvailable(meta) : false,
  }
}
