import type { LoraSpec, ProjectSummary, Recipe, SegmentView, Style, Template } from '../api/types'

export function cls(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

export function fmtRelative(iso?: string | null): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  const diff = Date.now() - t
  if (diff < 0) return fmtDateTime(iso)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day === 1) return '昨天'
  if (day < 7) return `${day} 天前`
  return fmtDateTime(iso)
}

export function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function fmtClock(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 估算耗时（秒）→ 人类可读。 */
export function fmtEta(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '—'
  if (seconds < 60) return `${Math.round(seconds)} 秒`
  const min = seconds / 60
  if (min < 10) {
    const lo = Math.max(1, Math.floor(min))
    const hi = Math.ceil(min + 0.8)
    return lo === hi ? `约 ${lo} 分钟` : `约 ${lo}–${hi} 分钟`
  }
  if (min < 60) return `约 ${Math.round(min)} 分钟`
  const h = Math.floor(min / 60)
  const m = Math.round(min % 60)
  return m > 0 ? `约 ${h} 小时 ${m} 分` : `约 ${h} 小时`
}

export function fmtEtaLong(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '—'
  if (seconds < 60) return `${Math.round(seconds)} 秒`
  const min = Math.floor(seconds / 60)
  const sec = Math.round(seconds % 60)
  if (min < 60) return `${min} 分 ${String(sec).padStart(2, '0')} 秒`
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`
}

export function completionClock(seconds?: number | null): string {
  if (!seconds || seconds <= 0) return '—'
  return fmtClock(new Date(Date.now() + seconds * 1000).toISOString())
}

export function fmtPercent(n?: number | null): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return `${Math.round(n)}%`
}

export function episodeCount(p: Pick<ProjectSummary, 'episodes'> | null | undefined): number {
  const v = p?.episodes
  if (typeof v === 'number') return v
  if (Array.isArray(v)) return v.length
  return 0
}

export function projectProgress(p: ProjectSummary): { done: number; total: number; percent: number } {
  const pr = p.progress
  const total = pr?.total ?? p.segment_count ?? 0
  const done = pr?.done ?? p.completed_segments ?? 0
  const percent = pr?.percent ?? (total > 0 ? Math.round((done / total) * 100) : 0)
  return { done, total, percent: Math.max(0, Math.min(100, Math.round(percent))) }
}

export function loraName(l: LoraSpec | string): string {
  if (typeof l === 'string') return l.replace(/@[\d.]+$/, '')
  return String(l.name ?? '')
}

export function loraStrength(l: LoraSpec | string): number | undefined {
  if (typeof l === 'string') {
    const m = l.match(/@([\d.]+)$/)
    return m ? Number(m[1]) : undefined
  }
  const v = l.strength ?? l.weight
  return typeof v === 'number' ? v : undefined
}

export function normalizeLoras(loras: unknown): LoraSpec[] {
  if (!Array.isArray(loras)) return []
  const out: LoraSpec[] = []
  for (const raw of loras) {
    if (typeof raw === 'string') {
      const m = raw.match(/^(.+?)@([\d.]+)$/)
      if (m) out.push({ name: m[1], strength: Number(m[2]) })
      else out.push({ name: raw })
    } else if (raw && typeof raw === 'object') {
      const r = raw as Record<string, unknown>
      const name = String(r.name ?? r.lora ?? r.id ?? '')
      if (name) out.push({ ...r, name } as LoraSpec)
    }
  }
  return out
}

export function loraLabel(l: LoraSpec | string): string {
  const name = loraName(l)
  const w = loraStrength(l)
  return w != null ? `${name} @${w}` : name
}

export function recipeShort(id?: string | null): string {
  if (!id) return '—'
  return id.replace(/^R-(VID|IMG|KF|FIN)-/, '')
}

export function recipeLabel(recipes: Recipe[], id?: string | null): string {
  if (!id) return '—'
  const r = recipes.find((x) => x.id === id)
  return r?.ui?.label || r?.name || recipeShort(id)
}

export function styleLabel(styles: Style[], id?: string | null): string {
  if (!id) return '—'
  const s = styles.find((x) => x.id === id)
  return s?.name || id
}

export function templateDef(tpl: Template): Record<string, unknown> {
  const def = tpl.definition && typeof tpl.definition === 'object' ? tpl.definition : {}
  return { ...tpl, ...def }
}

export function isProjectTemplate(tpl: Template): boolean {
  return tpl.kind === 'project' || tpl.id.startsWith('T-PROJ-')
}

export function recipeIsMvp(r?: Recipe | null): boolean {
  if (!r) return false
  return Boolean(r.mvp) || r.status === 'mvp' || r.status === 'active'
}

export function recipeIsMissing(r?: Recipe | null): boolean {
  if (!r) return false
  if (r.status === 'missing' || r.available === false) return true
  const badge = String(r.ui?.badge ?? '')
  if (/缺件|missing/i.test(badge)) return true
  const c = r.constraints as { missing_loras?: unknown[]; missing?: unknown[] } | undefined
  if (Array.isArray(c?.missing_loras) && c.missing_loras.length) return true
  if (Array.isArray(c?.missing) && c.missing.length) return true
  return false
}

export function recipeIsCandidate(r?: Recipe | null): boolean {
  if (!r || recipeIsMvp(r) || recipeIsMissing(r)) return false
  return ['candidate', 'reference', 'experimental', 'optional'].includes(String(r.status))
}

export function shortModelName(name?: string | null): string {
  if (!name) return '—'
  return String(name).replace(/\.(safetensors|pth|ckpt|bin)$/i, '')
}

export function shortLoraName(name?: string | null): string {
  return shortModelName(name)
}

export function styleEngine(style?: Style | null): string {
  if (!style) return '—'
  if (style.engine) return String(style.engine)
  const fam = `${style.prompt_family ?? ''} ${(style.image_preferred ?? []).join(' ')}`.toLowerCase()
  if (fam.includes('moss')) return 'moss'
  if (fam.includes('h3')) return 'H3 Image'
  if (fam.includes('qwen') || fam.includes('25d') || fam.includes('anime')) return 'Qwen Image 2.1'
  return '—'
}

export function styleLang(style?: Style | null): string {
  if (!style) return '—'
  if (style.lang) return String(style.lang)
  const pl = String(style.prompt_language ?? '').toLowerCase()
  const fam = String(style.prompt_family ?? '').toLowerCase()
  if (pl === 'zh') return fam.includes('anime') || fam.includes('cel') ? '中文赛璐璐' : '中文'
  if (pl === 'en') return fam.includes('moss') ? '英文长描述' : '英文'
  return pl || '—'
}

export function recipeBadges(r: Recipe): string[] {
  const out: string[] = []
  const uiBadge = String(r.ui?.badge ?? '')
  for (const part of uiBadge.split('·').map((s) => s.trim()).filter(Boolean)) {
    if (['MVP', 'pilot', '缺件', '候选', '参考', '实验', '可选'].includes(part)) out.push(part)
    else if (/^reference|^candidate/i.test(part)) out.push(/reference/i.test(part) ? '参考' : '候选')
  }
  if (recipeIsMvp(r) && !out.includes('MVP')) out.push('MVP')
  if (r.content_rating === 'adult' && !out.includes('18+')) out.push('18+')
  const accel = String(r.accelerator_kind ?? r.video?.accelerator_kind ?? '')
  const loras = normalizeLoras(r.video?.loras)
  if (accel === 'pika' || loras.some((l) => /pika/i.test(loraName(l)))) out.push('Pika')
  if (accel === 'turbo' || accel === 'merged_turbo' || loras.some((l) => /turbo|8step/i.test(loraName(l)) && !/pika/i.test(loraName(l)))) out.push('TURBO')
  if (recipeIsMissing(r) && !out.includes('缺件')) out.push('缺件')
  if (recipeIsCandidate(r) && !out.includes('候选') && !out.includes('参考')) out.push('参考')
  return Array.from(new Set(out))
}

export function estimateRecipeSeconds(r: Recipe): number {
  if (r.kind === 'image') {
    const steps = Number(r.image?.steps ?? 18)
    return Math.max(20, Math.round(steps * 4))
  }
  if (r.kind === 'video') {
    const v = r.video ?? {}
    const base = String(v.base ?? '').toLowerCase()
    const size = Array.isArray(v.size) ? v.size : [1152, 640]
    const mp = (Number(size[0]) * Number(size[1])) / 1e6
    const steps = Number(v.steps ?? 20)
    let sec = 300
    if (base.includes('merge')) sec = 460
    else if (/ref2va|fl2va/.test(base)) sec = String(v.accelerator_kind ?? '') === 'turbo' ? 180 : 240
    else sec = 480
    sec *= Math.max(0.6, mp / 0.737)
    sec *= Math.max(0.6, steps / 20)
    return Math.round(sec)
  }
  return 90
}

export function recipeDefaultSummary(r: Recipe): string {
  if (r.kind === 'video') {
    const v = r.video ?? {}
    const size = Array.isArray(v.size) ? `${v.size[0]}×${v.size[1]}` : '—'
    const accel = String(r.accelerator_kind ?? v.accelerator_kind ?? 'none')
    return `${shortModelName(v.base)} · ${v.steps ?? '—'} 步 ${v.sampler ?? '—'}/${v.scheduler ?? '—'} · ${size} · 加速 ${accel}`
  }
  const img = r.image ?? {}
  return `${img.engine ?? '—'} · ${shortModelName(img.base)} · ${img.steps ?? '—'} 步 cfg ${img.cfg ?? '—'} · ${img.lang ?? '—'}`
}

export function templateName(tpl: Template): string {
  return tpl.name || String(tpl.ui?.label ?? tpl.id)
}

export function templateSummary(tpl: Template): string {
  return String(tpl.description ?? tpl.ui?.summary ?? '')
}

export function segmentCode(seg: Pick<SegmentView, 'code' | 'idx'>): string {
  return seg.code || `seg${String(seg.idx).padStart(3, '0')}`
}

export function shortSeg(seg: Pick<SegmentView, 'code' | 'idx'>): string {
  const c = segmentCode(seg)
  const m = c.match(/(\d+)$/)
  return m ? m[1].padStart(2, '0') : String(seg.idx).padStart(2, '0')
}

export const STAGE_LABELS: Record<string, string> = {
  script: '剧本',
  screenplay: '分镜',
  prompts: '提示词',
  assets: '资产',
  keyframes: '关键帧',
  video: '视频',
  finish: '成片',
  validate: '校验',
  deliver: '交付',
}

export function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? stage
}

export const STAGE_ORDER = ['prompts', 'assets', 'keyframes', 'video', 'finish'] as const

export const MOTION_LABELS: Record<string, string> = {
  dialogue: '对话',
  action: '动作',
  intimate: '亲密',
  high_dynamic: '高动态',
  hero: '英雄',
  custom: '自定义',
}

export function motionLabel(m?: string | null): string {
  return MOTION_LABELS[m ?? ''] ?? m ?? '—'
}

export const PROFILE_LABELS: Record<string, string> = {
  red: 'SFW 默认档',
  huang: '18+ 分级档',
  custom: '自定义',
}

export const RATING_LABELS: Record<string, string> = {
  sfw: 'SFW',
  adult: '18+',
  mixed: '混合',
}

export const TOOLCHAIN_LABELS: Record<string, string> = {
  comfy: 'ComfyUI 8188',
  tela: 'tela（离线批量）',
  remote: '远程',
}

export const QUALITY_LABELS: Record<string, string> = {
  draft: '草稿',
  standard: '标准',
  production: '生产',
  hero: '英雄 / 高保真',
}

export const SAMPLER_OPTIONS = [
  { value: 'euler', label: 'euler' },
  { value: 'res_multistep', label: 'res_multistep' },
  { value: 'lcm', label: 'lcm（Pika 6 步）' },
  { value: 'dpmpp_2m', label: 'dpmpp_2m' },
]

export const SCHEDULER_OPTIONS = [
  { value: 'simple', label: 'simple' },
  { value: 'beta', label: 'beta' },
  { value: 'normal', label: 'normal' },
  { value: 'karras', label: 'karras' },
]

export const ACCELERATOR_OPTIONS = [
  { value: 'none', label: '无加速' },
  { value: 'pika', label: 'Pika（lcm6 / 8 步）' },
  { value: 'turbo', label: 'TURBO / 8step' },
  { value: 'fast', label: 'Fast（快速档）' },
  { value: 'merged_turbo', label: 'Merge（含 8step turbo）' },
]

export const VIDEO_SIZE_PRESETS: { value: string; label: string; size: [number, number]; mp: number }[] = [
  { value: '640x1152', label: '0.7MP · 640×1152（9:16 竖屏默认）', size: [640, 1152], mp: 0.737 },
  { value: '672x1216', label: '0.8MP · 672×1216（9:16 竖屏 · Pika 常用）', size: [672, 1216], mp: 0.817 },
  { value: '768x1376', label: '1.0MP · 768×1376（9:16 竖屏 · 更慢）', size: [768, 1376], mp: 1.057 },
  { value: '1152x640', label: '0.7MP · 1152×640（16:9 横屏默认）', size: [1152, 640], mp: 0.737 },
  { value: '1216x672', label: '0.8MP · 1216×672（16:9 横屏 · Pika 常用）', size: [1216, 672], mp: 0.817 },
  { value: '1376x768', label: '1.0MP · 1376×768（16:9 横屏 · 更慢）', size: [1376, 768], mp: 1.057 },
  { value: '1024x576', label: '0.59MP · 1024×576（横屏草稿，仅 draft）', size: [1024, 576], mp: 0.59 },
  { value: '576x1024', label: '0.59MP · 576×1024（竖屏草稿，仅 draft）', size: [576, 1024], mp: 0.59 },
]

export const ASPECT_OPTIONS = [
  { value: '9:16', label: '9:16 竖屏（短剧/漫剧默认）' },
  { value: '16:9', label: '16:9 横屏' },
  { value: '3:4', label: '3:4 竖版' },
  { value: '1:1', label: '1:1 方形' },
]

export const FPS_OPTIONS = [
  { value: '24', label: '24 fps（默认，ComfyUI 请求帧 = ceil(秒×24)）' },
  { value: '25', label: '25 fps' },
  { value: '30', label: '30 fps' },
]

export const DURATION_OPTIONS = [
  { value: '4', label: '4 秒' },
  { value: '5', label: '5 秒' },
  { value: '6', label: '6 秒' },
  { value: '8', label: '8 秒（默认）' },
  { value: '10', label: '10 秒（动作上限）' },
  { value: '12', label: '12 秒' },
  { value: '15', label: '15 秒（对话/亲密上限）' },
]

export const PROMPT_TEMPLATE_OPTIONS = [
  { value: 'PT-H3-REF2VA-BASE', label: 'PT-H3-REF2VA-BASE（参考生视频）' },
  { value: 'PT-H3-I2VA-BASE', label: 'PT-H3-I2VA-BASE（首帧图生视频）' },
  { value: 'PT-H3-FL2VA-BASE', label: 'PT-H3-FL2VA-BASE（首尾帧）' },
  { value: 'PT-H3-ACTION-BASE', label: 'PT-H3-ACTION-BASE（动作 / 高动态）' },
  { value: 'PT-H3IMAGE-5SECTION', label: 'PT-H3IMAGE-5SECTION（H3 Image 五段式定妆）' },
]

export const STAGE_LABEL_TO_KEY: Record<string, string> = {
  剧本: 'prompts',
  分镜: 'prompts',
  提示词: 'prompts',
  资产: 'assets',
  关键帧: 'keyframes',
  视频: 'video',
  成片: 'finish',
}
