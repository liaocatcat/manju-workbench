import { ApiError, apiRequest } from './client'

/**
 * 字幕台 / 悬浮卡片 API 客户端。
 *
 * 契约见 docs/创作工作台-设计.md §3、§4：
 * - kind=subtitles, scope=ep:N
 * - kind=cards, scope=ep:N
 *
 * 所有响应统一走 apiRequest（自动解包 {ok,data}）；后端未就绪（404/405）时
 * 原样抛 ApiError，由页面展示错误态，绝不伪造成功。
 */

/* ------------------------------------------------------------------ 类型 */

export interface SubtitleCue {
  id: string
  /** 开始时间（秒） */
  start: number
  /** 结束时间（秒） */
  end: number
  text: string
  speaker: string
}

export interface SubtitleStyle {
  font: string
  font_size: number
  color: string
  outline: number
  outline_color: string
  position: string
  margin_v: number
  alignment: number
}

export interface SubtitleDoc {
  schema_version: number
  ep: number
  cues: SubtitleCue[]
  style: SubtitleStyle
}

export interface SubtitlesResp {
  doc: SubtitleDoc
  version: number
}

export interface CardStyle {
  font: string
  font_size: number
  color: string
  background: string
  border_radius: number
  padding: number
  align: string
}

export interface CardFade {
  in: number
  out: number
}

export interface SubtitleCard {
  id: string
  kind: string
  title: string
  text: string
  start: number
  end: number
  anchor: { x: number; y: number }
  size: [number, number]
  style: CardStyle
  fade: CardFade
  visible: boolean
}

export interface CardsDoc {
  schema_version: number
  ep: number
  canvas: [number, number]
  pad: number
  cards: SubtitleCard[]
}

export interface CardsResp {
  doc: CardsDoc
  version: number
}

export interface SrtExport {
  srt: string
  count: number
  cues: SubtitleCue[]
}

export type SubtitleOp =
  | { op: 'add_cue'; start: number; end: number; text: string; speaker?: string }
  | { op: 'update_cue'; id: string; patch: Partial<Pick<SubtitleCue, 'start' | 'end' | 'text' | 'speaker'>> }
  | { op: 'delete_cue'; id: string }
  | { op: 'split_cue'; id: string; at: number }
  | { op: 'merge_cues'; ids: string[] }
  | { op: 'set_style'; style: Partial<SubtitleStyle> }
  | { op: 'replace_cues'; cues: SubtitleCue[] }

export type CardOp =
  | {
      op: 'add_card'
      kind?: string
      title?: string
      text: string
      start: number
      end: number
      anchor?: { x: number; y: number }
      size?: [number, number]
      style?: Partial<CardStyle>
      fade?: Partial<CardFade>
      visible?: boolean
    }
  | { op: 'update_card'; id: string; patch: Partial<SubtitleCard> }
  | { op: 'delete_card'; id: string }
  | { op: 'set_canvas'; canvas?: [number, number]; pad?: number }

/* ------------------------------------------------------------------ 默认值 */

export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  font: 'Microsoft YaHei',
  font_size: 48,
  color: '#FFFFFF',
  outline: 2,
  outline_color: '#000000',
  position: 'bottom',
  margin_v: 80,
  alignment: 2,
}

export const DEFAULT_CARD_STYLE: CardStyle = {
  font: 'Microsoft YaHei',
  font_size: 36,
  color: '#FFFFFF',
  background: 'rgba(0,0,0,0.55)',
  border_radius: 18,
  padding: 18,
  align: 'left',
}

export const DEFAULT_CARD_FADE: CardFade = { in: 0.25, out: 0.3 }

export const DEFAULT_CANVAS: [number, number] = [1088, 1920]
export const DEFAULT_CARD_PAD = 96

export function emptySubtitleDoc(ep: number): SubtitleDoc {
  return { schema_version: 1, ep, cues: [], style: { ...DEFAULT_SUBTITLE_STYLE } }
}

export function emptyCardsDoc(ep: number): CardsDoc {
  return {
    schema_version: 1,
    ep,
    canvas: [...DEFAULT_CANVAS] as [number, number],
    pad: DEFAULT_CARD_PAD,
    cards: [],
  }
}

/* ------------------------------------------------------------------ 工具 */

function asNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function asString(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value
  if (value == null) return fallback
  return String(value)
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function newCueId(): string {
  return `cue_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

export function newCardId(): string {
  return `card_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

export function normalizeCueList(raw: unknown): SubtitleCue[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => {
    const c = asObject(item)
    return {
      ...c,
      id: asString(c.id, '') || newCueId(),
      start: asNumber(c.start, 0),
      end: asNumber(c.end, 0),
      text: asString(c.text, ''),
      speaker: asString(c.speaker, ''),
    } as SubtitleCue
  })
}

export function normalizeSubtitleStyle(raw: unknown): SubtitleStyle {
  const s = asObject(raw)
  return {
    font: asString(s.font, DEFAULT_SUBTITLE_STYLE.font),
    font_size: asNumber(s.font_size, DEFAULT_SUBTITLE_STYLE.font_size),
    color: asString(s.color, DEFAULT_SUBTITLE_STYLE.color),
    outline: asNumber(s.outline, DEFAULT_SUBTITLE_STYLE.outline),
    outline_color: asString(s.outline_color, DEFAULT_SUBTITLE_STYLE.outline_color),
    position: asString(s.position, DEFAULT_SUBTITLE_STYLE.position),
    margin_v: asNumber(s.margin_v, DEFAULT_SUBTITLE_STYLE.margin_v),
    alignment: asNumber(s.alignment, DEFAULT_SUBTITLE_STYLE.alignment),
  }
}

export function normalizeSubtitleDoc(raw: unknown, ep: number): SubtitleDoc {
  const d = asObject(raw)
  return {
    ...d,
    schema_version: asNumber(d.schema_version, 1),
    ep: asNumber(d.ep, ep),
    cues: normalizeCueList(d.cues),
    style: normalizeSubtitleStyle(d.style),
  } as SubtitleDoc
}

export function normalizeCardStyle(raw: unknown): CardStyle {
  const s = asObject(raw)
  return {
    font: asString(s.font, DEFAULT_CARD_STYLE.font),
    font_size: asNumber(s.font_size, DEFAULT_CARD_STYLE.font_size),
    color: asString(s.color, DEFAULT_CARD_STYLE.color),
    background: asString(s.background, DEFAULT_CARD_STYLE.background),
    border_radius: asNumber(s.border_radius, DEFAULT_CARD_STYLE.border_radius),
    padding: asNumber(s.padding, DEFAULT_CARD_STYLE.padding),
    align: asString(s.align, DEFAULT_CARD_STYLE.align),
  }
}

export function normalizeCard(raw: unknown): SubtitleCard {
  const c = asObject(raw)
  const anchor = asObject(c.anchor)
  const size = Array.isArray(c.size) ? c.size : []
  const fade = asObject(c.fade)
  return {
    ...c,
    id: asString(c.id, '') || newCardId(),
    kind: asString(c.kind, 'text'),
    title: asString(c.title, ''),
    text: asString(c.text, ''),
    start: asNumber(c.start, 0),
    end: asNumber(c.end, 0),
    anchor: {
      x: asNumber(anchor.x, 60),
      y: asNumber(anchor.y, 120),
    },
    size: [asNumber(size[0], 360), asNumber(size[1], 140)] as [number, number],
    style: normalizeCardStyle(c.style),
    fade: {
      in: asNumber(fade.in, DEFAULT_CARD_FADE.in),
      out: asNumber(fade.out, DEFAULT_CARD_FADE.out),
    },
    visible: c.visible !== false,
  } as SubtitleCard
}

export function normalizeCardList(raw: unknown): SubtitleCard[] {
  if (!Array.isArray(raw)) return []
  return raw.map(normalizeCard)
}

export function normalizeCardsDoc(raw: unknown, ep: number): CardsDoc {
  const d = asObject(raw)
  const canvas = Array.isArray(d.canvas) ? d.canvas : []
  return {
    ...d,
    schema_version: asNumber(d.schema_version, 1),
    ep: asNumber(d.ep, ep),
    canvas: [asNumber(canvas[0], DEFAULT_CANVAS[0]), asNumber(canvas[1], DEFAULT_CANVAS[1])] as [number, number],
    pad: asNumber(d.pad, DEFAULT_CARD_PAD),
    cards: normalizeCardList(d.cards),
  } as CardsDoc
}

/* ------------------------------------------------------------ 响应解析 */

function readVersion(obj: Record<string, unknown>): number {
  const raw = obj.version ?? obj.doc_version
  const n = Number(raw)
  return Number.isFinite(n) ? n : 0
}

function looksLikeSubtitleDoc(obj: Record<string, unknown>): boolean {
  return 'cues' in obj || 'style' in obj
}

function looksLikeCardsDoc(obj: Record<string, unknown>): boolean {
  return 'cards' in obj || 'canvas' in obj
}

function parseSubtitleResp(data: unknown, ep: number, fallbackDoc?: SubtitleDoc): SubtitlesResp {
  const obj = asObject(data)
  const nested = obj.doc
  const rawDoc = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : looksLikeSubtitleDoc(obj) ? obj : null
  if (!rawDoc) {
    if (fallbackDoc) return { doc: fallbackDoc, version: readVersion(obj) }
    throw new ApiError('E_BAD_RESPONSE', '字幕接口返回格式异常：缺少 doc')
  }
  return { doc: normalizeSubtitleDoc(rawDoc, ep), version: readVersion(obj) }
}

function parseCardsResp(data: unknown, ep: number, fallbackDoc?: CardsDoc): CardsResp {
  const obj = asObject(data)
  const nested = obj.doc
  const rawDoc = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : looksLikeCardsDoc(obj) ? obj : null
  if (!rawDoc) {
    if (fallbackDoc) return { doc: fallbackDoc, version: readVersion(obj) }
    throw new ApiError('E_BAD_RESPONSE', '悬浮卡片接口返回格式异常：缺少 doc')
  }
  return { doc: normalizeCardsDoc(rawDoc, ep), version: readVersion(obj) }
}

function basePath(pid: string, tail: string): string {
  return `/projects/${encodeURIComponent(pid)}/${tail}`
}

function versionedBody(ep: number, doc: unknown, baseVersion?: number): Record<string, unknown> {
  const body: Record<string, unknown> = { ep, doc }
  if (baseVersion != null) body.base_version = baseVersion
  return body
}

/* ------------------------------------------------------------ 字幕 API */

export async function getSubtitles(pid: string, ep: number): Promise<SubtitlesResp> {
  const data = await apiRequest<unknown>(basePath(pid, 'subtitles'), { query: { ep }, timeoutMs: 9000 })
  return parseSubtitleResp(data, ep)
}

export async function saveSubtitles(
  pid: string,
  ep: number,
  doc: SubtitleDoc,
  baseVersion?: number,
): Promise<SubtitlesResp> {
  const data = await apiRequest<unknown>(basePath(pid, 'subtitles'), {
    method: 'PUT',
    body: versionedBody(ep, doc, baseVersion),
    timeoutMs: 15000,
  })
  const res = parseSubtitleResp(data, ep, normalizeSubtitleDoc(doc, ep))
  return { doc: res.doc, version: res.version || baseVersion || 0 }
}

export async function subtitlesOps(
  pid: string,
  ep: number,
  ops: SubtitleOp[],
  baseVersion?: number,
): Promise<SubtitlesResp & { created_ids?: string[] }> {
  const body: Record<string, unknown> = { ep, ops }
  if (baseVersion != null) body.base_version = baseVersion
  const data = await apiRequest<unknown>(basePath(pid, 'subtitles/ops'), {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
  const res = parseSubtitleResp(data, ep)
  const created = asObject(data).created_ids
  return { ...res, created_ids: Array.isArray(created) ? created.map(String) : undefined }
}

/** 从项目段表生成 cues（不得改写台词）。 */
export async function subtitlesFromSegments(pid: string, ep: number): Promise<SubtitlesResp> {
  const data = await apiRequest<unknown>(basePath(pid, 'subtitles/from-segments'), {
    method: 'POST',
    body: { ep },
    timeoutMs: 30000,
  })
  return parseSubtitleResp(data, ep)
}

/** 导入 SRT（替换 cues）。格式错误由后端返回 422。 */
export async function importSrtText(pid: string, ep: number, text: string): Promise<SubtitlesResp> {
  const data = await apiRequest<unknown>(basePath(pid, 'subtitles/import-srt'), {
    method: 'POST',
    body: { ep, text },
    timeoutMs: 20000,
  })
  return parseSubtitleResp(data, ep)
}

export async function exportSubtitlesSrt(pid: string, ep: number): Promise<SrtExport> {
  const data = await apiRequest<unknown>(basePath(pid, 'subtitles/export'), { query: { ep }, timeoutMs: 12000 })
  const obj = asObject(data)
  if (typeof obj.srt !== 'string') {
    throw new ApiError('E_BAD_RESPONSE', '字幕导出接口返回格式异常：缺少 srt')
  }
  const cues = normalizeCueList(obj.cues)
  return { srt: obj.srt, count: asNumber(obj.count, cues.length), cues }
}

/* ------------------------------------------------------------ 卡片 API */

export async function getCards(pid: string, ep: number): Promise<CardsResp> {
  const data = await apiRequest<unknown>(basePath(pid, 'cards'), { query: { ep }, timeoutMs: 9000 })
  return parseCardsResp(data, ep)
}

export async function saveCards(pid: string, ep: number, doc: CardsDoc, baseVersion?: number): Promise<CardsResp> {
  const data = await apiRequest<unknown>(basePath(pid, 'cards'), {
    method: 'PUT',
    body: versionedBody(ep, doc, baseVersion),
    timeoutMs: 15000,
  })
  const res = parseCardsResp(data, ep, normalizeCardsDoc(doc, ep))
  return { doc: res.doc, version: res.version || baseVersion || 0 }
}

export async function cardsOps(
  pid: string,
  ep: number,
  ops: CardOp[],
  baseVersion?: number,
): Promise<CardsResp & { created_ids?: string[] }> {
  const body: Record<string, unknown> = { ep, ops }
  if (baseVersion != null) body.base_version = baseVersion
  const data = await apiRequest<unknown>(basePath(pid, 'cards/ops'), {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
  const res = parseCardsResp(data, ep)
  const created = asObject(data).created_ids
  return { ...res, created_ids: Array.isArray(created) ? created.map(String) : undefined }
}

/* ------------------------------------------------------------ 校验 */

export interface ValidationIssue {
  id?: string
  message: string
}

export interface ValidationResult {
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
}

/** 与后端 subtitle_doc.validate_style / cards_doc.validate_card_style 对齐。 */
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

export function validateSubtitleDoc(doc: SubtitleDoc | null): ValidationResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  if (!doc) return { errors, warnings }
  const cues = Array.isArray(doc.cues) ? doc.cues : []
  const seen = new Set<string>()
  let unsorted = false
  let overlapCount = 0

  cues.forEach((cue, i) => {
    const label = `第 ${i + 1} 条`
    if (!cue.id) errors.push({ id: cue.id, message: `${label}：缺少 id` })
    else if (seen.has(cue.id)) errors.push({ id: cue.id, message: `${label}：id 重复` })
    seen.add(cue.id)
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end)) {
      errors.push({ id: cue.id, message: `${label}：时间必须是数字` })
    } else {
      if (cue.start < 0) errors.push({ id: cue.id, message: `${label}：开始时间不能小于 0` })
      if (cue.end <= cue.start) {
        errors.push({ id: cue.id, message: `${label}：结束时间必须大于开始时间（${cue.start} → ${cue.end}）` })
      }
    }
    if (!cue.text || !cue.text.trim()) errors.push({ id: cue.id, message: `${label}：文本不能为空` })
    if (i > 0) {
      const prev = cues[i - 1]
      if (cue.start < prev.start) unsorted = true
      if (cue.start < prev.end && cue.end > prev.start) overlapCount += 1
    }
  })

  if (unsorted) warnings.push({ message: 'cue 未按开始时间排序，保存时会自动按开始时间排序' })
  if (overlapCount > 0) warnings.push({ message: `存在 ${overlapCount} 处时间重叠（渲染时可能同时显示）` })

  const style = doc.style
  if (!style) {
    errors.push({ message: '样式：缺少 style' })
    return { errors, warnings }
  }
  if (!String(style.font ?? '').trim()) errors.push({ message: '样式：字体不能为空' })
  if (!(Number(style.font_size) > 0)) errors.push({ message: '样式：字号必须大于 0' })
  if (!HEX_COLOR_RE.test(String(style.color ?? ''))) errors.push({ message: '样式：颜色必须是 #RGB 或 #RRGGBB' })
  if (!(Number(style.outline) >= 0)) errors.push({ message: '样式：描边不能为负' })
  if (!HEX_COLOR_RE.test(String(style.outline_color ?? ''))) {
    errors.push({ message: '样式：描边颜色必须是 #RGB 或 #RRGGBB' })
  }
  if (!['bottom', 'top', 'middle'].includes(String(style.position ?? ''))) {
    errors.push({ message: '样式：位置只能是 bottom/top/middle' })
  }
  if (!(Number(style.margin_v) >= 0)) errors.push({ message: '样式：边距不能为负' })
  const alignment = Number(style.alignment)
  if (!Number.isInteger(alignment) || alignment < 1 || alignment > 9) {
    errors.push({ message: '样式：对齐必须是 1–9 的整数' })
  }

  return { errors, warnings }
}

export function validateCardDoc(doc: CardsDoc | null): ValidationResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  if (!doc) return { errors, warnings }

  if (!Array.isArray(doc.canvas) || doc.canvas.length !== 2 || !(doc.canvas[0] > 0) || !(doc.canvas[1] > 0)) {
    errors.push({ message: '画布：宽高必须为正数' })
  }
  if (!(Number(doc.pad) >= 0)) errors.push({ message: '画布：pad 不能为负' })

  const cards = Array.isArray(doc.cards) ? doc.cards : []
  cards.forEach((card, i) => {
    const label = `第 ${i + 1} 张卡片`
    if (!['character', 'scene', 'text'].includes(String(card.kind ?? ''))) {
      errors.push({ id: card.id, message: `${label}：kind 只能是 character/scene/text` })
    }
    if (!Number.isFinite(card.start) || !Number.isFinite(card.end)) {
      errors.push({ id: card.id, message: `${label}：时间必须是数字` })
    } else {
      if (card.start < 0) errors.push({ id: card.id, message: `${label}：开始时间不能小于 0` })
      if (card.end <= card.start) {
        errors.push({ id: card.id, message: `${label}：结束时间必须大于开始时间（${card.start} → ${card.end}）` })
      }
    }
    if (!card.text || !card.text.trim()) errors.push({ id: card.id, message: `${label}：文本不能为空` })
    if (!card.anchor || !Number.isFinite(card.anchor.x) || !Number.isFinite(card.anchor.y)) {
      errors.push({ id: card.id, message: `${label}：anchor 必须是数字` })
    }
    if (!Array.isArray(card.size) || card.size.length !== 2 || !(card.size[0] > 0) || !(card.size[1] > 0)) {
      errors.push({ id: card.id, message: `${label}：size 宽高必须为正数` })
    }
    if (!card.fade || !(Number(card.fade.in) >= 0) || !(Number(card.fade.out) >= 0)) {
      errors.push({ id: card.id, message: `${label}：淡入/淡出不能为负` })
    }
    const st = card.style
    if (!st) {
      errors.push({ id: card.id, message: `${label}：缺少 style` })
      return
    }
    if (!String(st.font ?? '').trim()) errors.push({ id: card.id, message: `${label}：字体不能为空` })
    if (!(Number(st.font_size) > 0)) errors.push({ id: card.id, message: `${label}：字号必须大于 0` })
    if (!HEX_COLOR_RE.test(String(st.color ?? ''))) {
      errors.push({ id: card.id, message: `${label}：文字颜色必须是 #RGB 或 #RRGGBB` })
    }
    if (!String(st.background ?? '').trim()) errors.push({ id: card.id, message: `${label}：背景不能为空` })
    if (!(Number(st.border_radius) >= 0)) errors.push({ id: card.id, message: `${label}：圆角不能为负` })
    if (!(Number(st.padding) >= 0)) errors.push({ id: card.id, message: `${label}：内边距不能为负` })
    if (!['left', 'center', 'right'].includes(String(st.align ?? ''))) {
      errors.push({ id: card.id, message: `${label}：对齐只能是 left/center/right` })
    }
  })

  return { errors, warnings }
}

/* ------------------------------------------------------------ 本地 SRT */

function srtTime(sec: number): string {
  const total = Math.max(0, Math.round((Number.isFinite(sec) ? sec : 0) * 1000))
  const ms = total % 1000
  const s = Math.floor(total / 1000) % 60
  const m = Math.floor(total / 60000) % 60
  const h = Math.floor(total / 3600000)
  const p = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`
}

/** 本地生成 SRT（UTF-8 LF，块间空行，最后换行）；服务端导出不可用时的兜底。 */
export function buildSrt(cues: SubtitleCue[]): string {
  const sorted = [...(cues ?? [])].sort((a, b) => a.start - b.start || a.end - b.end)
  const blocks = sorted.map((cue, i) => {
    const text = String(cue.text ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
    return `${i + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${text}`
  })
  return blocks.length ? `${blocks.join('\n\n')}\n` : ''
}
