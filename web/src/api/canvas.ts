/**
 * 无限画布 API 客户端（契约见 docs/创作工作台-设计.md §1）。
 *
 * GET  /api/projects/{pid}/canvas        → { doc, version }
 * PUT  /api/projects/{pid}/canvas        body { doc, base_version? } → { doc, version }
 * POST /api/projects/{pid}/canvas/ops    body { ops, base_version? } → { doc, version, created_ids }
 *
 * 前端页面以整文档 PUT 自动保存为主；ops 类型保留给批量/助手场景使用。
 */
import { ApiError, apiRequest } from './client'

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface CanvasNode {
  id: string
  type: string
  title: string
  ref_id: string | null
  x: number
  y: number
  w: number
  h: number
  color: string
  collapsed: boolean
  data: Record<string, unknown>
  [k: string]: unknown
}

export interface CanvasEdge {
  id: string
  from: string
  from_port: string
  to: string
  to_port: string
  label: string
  style: Record<string, unknown>
  [k: string]: unknown
}

export interface CanvasDoc {
  schema_version: number
  viewport: CanvasViewport
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  [k: string]: unknown
}

export interface CanvasResp {
  doc: CanvasDoc
  version: number
}

export interface CanvasOpsResp extends CanvasResp {
  created_ids?: string[]
}

/** 节点类型（契约：不限制类型，前端未知类型按 note 展示）。 */
export type CanvasNodeType =
  | 'note'
  | 'text'
  | 'image'
  | 'project'
  | 'episode'
  | 'segment'
  | 'asset'
  | 'keyframe'
  | 'clip'
  | 'workflow'
  | 'group'
  | 'subtitle'
  | 'edit'

export type CanvasOp =
  | { op: 'add_node'; node: Partial<CanvasNode> & { type?: string; title?: string } }
  | { op: 'update_node'; id: string; patch: Partial<CanvasNode> }
  | { op: 'delete_node'; id: string }
  | { op: 'add_edge'; edge: Partial<CanvasEdge> & { from: string; to: string } }
  | { op: 'update_edge'; id: string; patch: Partial<CanvasEdge> }
  | { op: 'delete_edge'; id: string }
  | { op: 'set_viewport'; x?: number; y?: number; zoom?: number }

/* ------------------------------------------------------------------ 归一化 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function num(v: unknown, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export function clampZoom(z: number): number {
  return Math.min(3, Math.max(0.2, z))
}

export function createEmptyCanvasDoc(): CanvasDoc {
  return {
    schema_version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [],
    edges: [],
  }
}

export function normalizeViewport(raw: unknown): CanvasViewport {
  const v = isRecord(raw) ? raw : {}
  return { x: num(v.x, 0), y: num(v.y, 0), zoom: clampZoom(num(v.zoom, 1)) }
}

function normalizeNode(raw: unknown, index: number): CanvasNode | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  if (!id) return null
  return {
    ...raw,
    id,
    type: typeof raw.type === 'string' && raw.type ? raw.type : 'note',
    title: typeof raw.title === 'string' ? raw.title : '',
    ref_id: typeof raw.ref_id === 'string' && raw.ref_id ? raw.ref_id : null,
    x: num(raw.x, index * 24),
    y: num(raw.y, index * 24),
    w: Math.max(80, num(raw.w, 240)),
    h: Math.max(40, num(raw.h, 140)),
    color: typeof raw.color === 'string' ? raw.color : '',
    collapsed: Boolean(raw.collapsed),
    data: isRecord(raw.data) ? raw.data : {},
  }
}

function normalizeEdge(raw: unknown, index: number, nodeIds: Set<string>): CanvasEdge | null {
  if (!isRecord(raw)) return null
  const from = typeof raw.from === 'string' ? raw.from : ''
  const to = typeof raw.to === 'string' ? raw.to : ''
  if (!from || !to || !nodeIds.has(from) || !nodeIds.has(to)) return null
  const id = typeof raw.id === 'string' && raw.id ? raw.id : `e_${from}_${to}_${index}`
  return {
    ...raw,
    id,
    from,
    from_port: typeof raw.from_port === 'string' && raw.from_port ? raw.from_port : 'out',
    to_port: typeof raw.to_port === 'string' && raw.to_port ? raw.to_port : 'in',
    to,
    label: typeof raw.label === 'string' ? raw.label : '',
    style: isRecord(raw.style) ? raw.style : {},
  }
}

/** 容错读取服务端文档：缺字段补默认值，过滤掉无 id 的节点/悬空边。 */
export function normalizeCanvasDoc(raw: unknown): CanvasDoc {
  const obj = isRecord(raw) ? raw : {}
  const seen = new Set<string>()
  const nodes: CanvasNode[] = []
  if (Array.isArray(obj.nodes)) {
    obj.nodes.forEach((n, i) => {
      const node = normalizeNode(n, i)
      if (!node || seen.has(node.id)) return
      seen.add(node.id)
      nodes.push(node)
    })
  }
  const edges: CanvasEdge[] = []
  const seenEdges = new Set<string>()
  if (Array.isArray(obj.edges)) {
    obj.edges.forEach((e, i) => {
      const edge = normalizeEdge(e, i, seen)
      if (!edge || seenEdges.has(edge.id)) return
      seenEdges.add(edge.id)
      edges.push(edge)
    })
  }
  return {
    ...obj,
    schema_version: num(obj.schema_version, 1),
    viewport: normalizeViewport(obj.viewport),
    nodes,
    edges,
  }
}

/* ---------------------------------------------------------------------- API */

function pickDoc(data: unknown): unknown {
  if (isRecord(data)) {
    if ('doc' in data) return data.doc
    if ('nodes' in data || 'edges' in data) return data
  }
  throw new ApiError('E_BAD_RESPONSE', '画布接口返回格式异常（缺少 doc）')
}

function readVersion(data: unknown, fallback: number): number {
  if (isRecord(data) && data.version != null) {
    const n = Number(data.version)
    if (Number.isFinite(n)) return n
  }
  return fallback
}

/** GET /api/projects/{pid}/canvas */
export async function getCanvas(pid: string): Promise<CanvasResp> {
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/canvas`, { timeoutMs: 9000 })
  const doc = normalizeCanvasDoc(pickDoc(data))
  return { doc, version: readVersion(data, 0) }
}

/** PUT /api/projects/{pid}/canvas（整文档保存，带乐观版本） */
export async function putCanvas(pid: string, doc: CanvasDoc, baseVersion?: number | null): Promise<CanvasResp> {
  const body: Record<string, unknown> = { doc }
  if (baseVersion != null) body.base_version = baseVersion
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/canvas`, {
    method: 'PUT',
    body,
    timeoutMs: 15000,
  })
  const sent = normalizeCanvasDoc(doc)
  let saved = sent
  try {
    saved = normalizeCanvasDoc(pickDoc(data))
  } catch {
    // 后端只返回 {version} 时沿用本地文档（不伪造数据，只是接受已发送的内容）。
  }
  return { doc: saved, version: readVersion(data, baseVersion ?? 0) }
}

/** POST /api/projects/{pid}/canvas/ops（批量操作；任一失败服务端不写入半成品） */
export async function canvasOps(pid: string, ops: CanvasOp[], baseVersion?: number | null): Promise<CanvasOpsResp> {
  const body: Record<string, unknown> = { ops }
  if (baseVersion != null) body.base_version = baseVersion
  const data = await apiRequest<unknown>(`/projects/${encodeURIComponent(pid)}/canvas/ops`, {
    method: 'POST',
    body,
    timeoutMs: 15000,
  })
  const created = isRecord(data) && Array.isArray(data.created_ids)
    ? (data.created_ids as unknown[]).map((x) => String(x))
    : []
  return { doc: normalizeCanvasDoc(pickDoc(data)), version: readVersion(data, baseVersion ?? 0), created_ids: created }
}
