import { apiRequest } from './client'

export interface KnowledgeEntry {
  id: string
  title: string
  kind: 'note' | 'skill' | 'spec' | 'reference' | 'doc' | string
  kind_label?: string
  source: string
  category?: string
  description?: string
  tags?: string[]
  excerpt?: string
  updated_at?: string
  path?: string | null
  editable?: boolean
  pinned?: boolean
  note_id?: string | null
  related_files?: string[]
  size?: number
}

export interface KnowledgeDetail extends KnowledgeEntry {
  content: string
}

export interface KnowledgeList {
  items: KnowledgeEntry[]
  total: number
  counts: Record<string, number>
  sources: Record<string, number>
  kinds: Record<string, string>
}

export async function listKnowledge(query: { q?: string; kind?: string; source?: string } = {}): Promise<KnowledgeList> {
  const data = await apiRequest<KnowledgeList>('/knowledge', {
    query: { q: query.q, kind: query.kind, source: query.source },
    timeoutMs: 20000,
  })
  return data ?? { items: [], total: 0, counts: {}, sources: {}, kinds: {} }
}

export async function getKnowledge(id: string): Promise<KnowledgeDetail> {
  return apiRequest<KnowledgeDetail>(`/knowledge/${encodeURIComponent(id)}`, { timeoutMs: 20000 })
}

export interface KnowledgeNoteInput {
  title: string
  category?: string
  tags?: string[] | string
  content: string
  pinned?: boolean
}

export async function createKnowledgeNote(body: KnowledgeNoteInput): Promise<KnowledgeDetail> {
  return apiRequest<KnowledgeDetail>('/knowledge/notes', { method: 'POST', body, timeoutMs: 20000 })
}

export async function updateKnowledgeNote(id: string, body: Partial<KnowledgeNoteInput>): Promise<KnowledgeDetail> {
  return apiRequest<KnowledgeDetail>(`/knowledge/notes/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
    timeoutMs: 20000,
  })
}

export async function deleteKnowledgeNote(id: string): Promise<{ id: string; deleted: boolean }> {
  return apiRequest(`/knowledge/notes/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 15000 })
}

// --------------------------------------------------------------------- unified CRUD (all kinds)
// Every library entry (skill / spec / reference / doc / note) is editable now.
// File-backed entries are written back to their source file (with backups and
// duplicate-copy sync); notes stay in SQLite. Existing note functions above are
// kept for backward compatibility.
export type KnowledgeKind = 'note' | 'skill' | 'spec' | 'reference' | 'doc'

export interface KnowledgeEntryInput {
  kind?: KnowledgeKind | string
  title?: string
  category?: string
  tags?: string[] | string
  content?: string
  description?: string
  pinned?: boolean
  slug?: string
}

export interface KnowledgeDeleteResult {
  id: string
  deleted: boolean
  kind?: string
  moved_to?: string[]
  note_id?: string | null
}

export interface KnowledgeBatchFields {
  category?: string
  add_tags?: string[] | string
  remove_tags?: string[] | string
  pinned?: boolean
}

export interface KnowledgeBatchResult {
  action?: string
  deleted?: Array<string | { id: string }>
  updated?: Array<string | { id: string }>
  failed?: Array<{ id: string; message?: string; error?: string }>
  skipped?: Array<{ id: string; reason?: string } | string>
  [key: string]: unknown
}

export async function createKnowledgeEntry(body: KnowledgeEntryInput): Promise<KnowledgeDetail> {
  return apiRequest<KnowledgeDetail>('/knowledge/entries', { method: 'POST', body, timeoutMs: 30000 })
}

export async function updateKnowledgeEntry(
  id: string,
  body: Partial<KnowledgeEntryInput>,
): Promise<KnowledgeDetail> {
  return apiRequest<KnowledgeDetail>(`/knowledge/entries/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
    timeoutMs: 30000,
  })
}

export async function deleteKnowledgeEntry(id: string, confirm = true): Promise<KnowledgeDeleteResult> {
  return apiRequest<KnowledgeDeleteResult>(`/knowledge/entries/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 30000,
  })
}

export async function batchKnowledge(body: {
  action: 'delete' | 'update'
  ids: string[]
  fields?: KnowledgeBatchFields
  confirm?: boolean
}): Promise<KnowledgeBatchResult> {
  return apiRequest<KnowledgeBatchResult>('/knowledge/batch', { method: 'POST', body, timeoutMs: 120000 })
}

/** Split a comma/Chinese-comma/space separated tag string into a clean list. */
export function parseKnowledgeTags(raw: string | string[] | undefined): string[] {
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，;；\s]+/)
  const out: string[] = []
  for (const p of parts) {
    const tag = String(p).trim().replace(/^#+/, '')
    if (tag && !out.includes(tag)) out.push(tag)
    if (out.length >= 12) break
  }
  return out
}
