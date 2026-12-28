import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, errorText, isApiError } from '../api/client'
import {
  batchKnowledge,
  createKnowledgeEntry,
  deleteKnowledgeEntry,
  getKnowledge,
  listKnowledge,
  parseKnowledgeTags,
  updateKnowledgeEntry,
  type KnowledgeBatchFields,
  type KnowledgeBatchResult,
  type KnowledgeDetail,
  type KnowledgeEntry,
  type KnowledgeEntryInput,
  type KnowledgeKind,
  type KnowledgeList,
} from '../api/knowledge'
import { useApp } from '../state/AppContext'
import { renderMarkdown } from '../lib/markdown'
import { navigate } from '../lib/router'
import { cls, fmtRelative } from '../lib/format'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import { Badge, Button, Checkbox, EmptyState, ErrorCard, Field, Modal, Select, Skeleton, Tabs, TextInput, Textarea } from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'

interface EntryEditor {
  mode: 'create' | 'edit'
  id?: string
  kind: KnowledgeKind
  title: string
  category: string
  description: string
  tags: string
  content: string
  pinned: boolean
}

const KIND_TONE: Record<string, 'neutral' | 'accent' | 'success' | 'warn' | 'info' | 'violet' | 'stale'> = {
  note: 'accent',
  skill: 'info',
  spec: 'violet',
  reference: 'success',
  doc: 'neutral',
}

const KINDS: KnowledgeKind[] = ['note', 'skill', 'spec', 'reference', 'doc']

const KIND_META: Record<KnowledgeKind, { label: string; category: string; createHint: string; saveHint: string }> = {
  note: {
    label: '我的经验',
    category: '经验',
    createHint: '保存为「我的经验」笔记（本机数据库），可随时编辑、置顶、删除；不改任何项目。',
    saveHint: '只保存在本机数据库；不会改技能/规范文件、项目或模型。',
  },
  skill: {
    label: 'DSH 技能',
    category: 'DSH SKILL',
    createHint: '将在 DSH 技能目录新建 <slug>/SKILL.md（带 frontmatter）；后续 DSH 会话可发现该技能，平台知识库同步可见。',
    saveHint: '保存时写回源 SKILL.md（含同名重复副本），编辑前自动备份到 data/knowledge_backups。',
  },
  spec: {
    label: '规范',
    category: '规范',
    createHint: '将在 08-参考技能与规范/<分类>/ 下新建 Markdown 文件；分类会作为目录名。',
    saveHint: '保存时写回 08-参考技能与规范 下的源文件（含同名重复副本），编辑前自动备份。',
  },
  reference: {
    label: '参考',
    category: '参考',
    createHint: '将在 08-参考技能与规范/<分类>/ 下新建 Markdown 文件；分类会作为目录名。',
    saveHint: '保存时写回 08-参考技能与规范 下的源文件（含同名重复副本），编辑前自动备份。',
  },
  doc: {
    label: '平台文档',
    category: '平台',
    createHint: '将在工坊 docs/ 下新建 Markdown 文档，并加入知识库。',
    saveHint: '保存时写回 docs/ 下的源文件（含同名重复副本），编辑前自动备份。',
  },
}

const KIND_CREATE_OPTIONS = KINDS.map((k) => ({ value: k, label: KIND_META[k].label }))

const CATEGORY_OPTIONS = [
  '经验', '踩坑', '提示词', '动作', '流程', '工具', '模型', '其他',
  'DSH SKILL', '规范', '参考', '平台',
]

function asKind(value: string | undefined): KnowledgeKind {
  return KINDS.includes(value as KnowledgeKind) ? (value as KnowledgeKind) : 'note'
}

function countOf(value: unknown): number {
  if (Array.isArray(value)) return value.length
  return typeof value === 'number' ? value : 0
}

function batchFailureText(res: KnowledgeBatchResult): string {
  const failed = Array.isArray(res.failed) ? res.failed : []
  return failed.slice(0, 3).map((f: { id?: string; message?: string; error?: string } | string) => {
    if (typeof f === 'string') return f
    const msg = f.message || (typeof f.error === 'string' ? f.error : '')
    return [f.id, msg].filter(Boolean).join('：')
  }).filter(Boolean).join('；')
}

export function KnowledgePage(): JSX.Element {
  const app = useApp()
  useShellScope({ scopeLabel: '技能与经验' })
  const [data, setData] = useState<KnowledgeList | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('all')
  const [source, setSource] = useState('')
  const [activeId, setActiveId] = useState('')
  const [detail, setDetail] = useState<KnowledgeDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<ApiError | null>(null)
  const [editor, setEditor] = useState<EntryEditor | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<ApiError | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchModal, setBatchModal] = useState<'category' | 'tags' | null>(null)
  const [batchValue, setBatchValue] = useState('')
  const [batchError, setBatchError] = useState<ApiError | null>(null)
  const listReq = useRef(0)
  const detailReq = useRef(0)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const load = useCallback(async () => {
    const seq = ++listReq.current
    setLoading(true)
    try {
      const res = await listKnowledge({ q: q.trim(), kind, source })
      if (!mounted.current || seq !== listReq.current) return
      setData(res)
      setError(null)
      setActiveId((prev) => {
        if (prev && res.items.some((it) => it.id === prev)) return prev
        return res.items[0]?.id ?? ''
      })
    } catch (e) {
      if (!mounted.current || seq !== listReq.current) return
      setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current && seq === listReq.current) setLoading(false)
    }
  }, [q, kind, source])

  useEffect(() => {
    const t = window.setTimeout(() => void load(), q ? 260 : 0)
    return () => window.clearTimeout(t)
  }, [load, q])

  useEffect(() => {
    if (!activeId) {
      setDetail(null)
      setDetailError(null)
      return
    }
    const seq = ++detailReq.current
    setDetailLoading(true)
    setDetailError(null)
    getKnowledge(activeId)
      .then((res) => {
        if (!mounted.current || seq !== detailReq.current) return
        setDetail(res)
      })
      .catch((e) => {
        if (!mounted.current || seq !== detailReq.current) return
        setDetail(null)
        setDetailError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
      })
      .finally(() => {
        if (mounted.current && seq === detailReq.current) setDetailLoading(false)
      })
  }, [activeId])

  const items = data?.items ?? []
  const counts = data?.counts ?? {}
  const kinds = data?.kinds ?? {}
  const allIds = items.map((it) => it.id)
  const selection = useBatchSelection(allIds)
  const selectedEntries = items.filter((it) => selection.selected.has(it.id))
  const sourceOptions = Object.entries(data?.sources ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => ({ value: name, label: `${name}（${n}）` }))

  const categoryOptions = Array.from(new Set([
    ...CATEGORY_OPTIONS,
    ...items.map((it) => it.category || '').filter(Boolean),
  ]))

  const openCreate = (defaultKind: KnowledgeKind = 'note') => {
    setSaveError(null)
    setEditor({
      mode: 'create',
      kind: defaultKind,
      title: '',
      category: KIND_META[defaultKind].category,
      description: '',
      tags: '',
      content: '',
      pinned: false,
    })
  }

  const openEdit = async (entry: KnowledgeEntry) => {
    setSaveError(null)
    try {
      const full = detail && detail.id === entry.id ? detail : await getKnowledge(entry.id)
      const k = asKind(full.kind)
      setEditor({
        mode: 'edit',
        id: full.id,
        kind: k,
        title: full.title,
        category: full.category || KIND_META[k].category,
        description: k === 'note' ? '' : (full.description || ''),
        tags: (full.tags ?? []).join(', '),
        content: full.content ?? '',
        pinned: Boolean(full.pinned),
      })
    } catch (e) {
      app.toast('读取内容失败', { tone: 'danger', detail: errorText(e) })
    }
  }

  const changeEditorKind = (next: KnowledgeKind) => {
    setEditor((prev) => {
      if (!prev) return prev
      const oldDefault = KIND_META[prev.kind].category
      const nextCategory = !prev.category || prev.category === oldDefault
        ? KIND_META[next].category
        : prev.category
      return { ...prev, kind: next, category: nextCategory }
    })
  }

  const closeEditor = () => {
    if (saving) return
    setEditor(null)
    setSaveError(null)
  }

  const doSave = async () => {
    if (!editor || saving) return
    if (!editor.title.trim()) {
      setSaveError(new ApiError('E_VALIDATION', '标题不能为空'))
      return
    }
    if (!editor.content.trim()) {
      setSaveError(new ApiError('E_VALIDATION', '内容不能为空'))
      return
    }
    setSaving(true)
    setSaveError(null)
    try {
      const payload: KnowledgeEntryInput = {
        title: editor.title.trim(),
        category: editor.category.trim() || KIND_META[editor.kind].category,
        tags: parseKnowledgeTags(editor.tags),
        content: editor.content,
      }
      const wasCreate = editor.mode === 'create'
      const savedKind = editor.kind
      if (savedKind === 'note') payload.pinned = editor.pinned
      else payload.description = editor.description.trim()
      const saved = wasCreate
        ? await createKnowledgeEntry({ ...payload, kind: savedKind })
        : await updateKnowledgeEntry(editor.id ?? '', payload)
      setEditor(null)
      setSaveError(null)
      setDetail(saved)
      setActiveId(saved.id)
      // Ensure a newly created entry isn't hidden by the current filter/search.
      const hasFilter = Boolean(q.trim()) || Boolean(source) || kind !== 'all'
      if (wasCreate && hasFilter) {
        setQ('')
        setSource('')
        setKind('all')
      } else {
        await load()
      }
      const where = saved.note_id
        ? '我的经验（本机数据库）'
        : (saved.path || saved.source)
      app.toast(wasCreate ? '已新增' : '已保存修改', {
        tone: 'success',
        detail: saved.note_id ? `${saved.title} · ${where}` : `已写回源文件并备份 · ${where}`,
      })
    } catch (e) {
      setSaveError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setSaving(false)
    }
  }

  const doDelete = async () => {
    if (!detail || deleting) return
    const isFile = !detail.note_id
    const msg = isFile
      ? `删除「${detail.title}」？\n\n来源文件：${detail.path ?? detail.source}\n将把源文件（含同名重复副本）移入平台回收站 data/knowledge_trash，并从技能/经验库隐藏；编辑备份在 data/knowledge_backups。\n\nDSH / AI 助手之后不再引用它，确认继续？`
      : `删除经验「${detail.title}」？\n\n仅删除这条平台经验笔记，不影响技能/规范文件和任何项目。不可恢复。`
    if (!window.confirm(msg)) return
    setDeleting(true)
    try {
      const res = await deleteKnowledgeEntry(detail.id, true)
      app.toast(isFile ? '已移入回收站' : '经验已删除', {
        tone: 'success',
        detail: isFile && res.moved_to?.length
          ? `${detail.title} · 已移动 ${res.moved_to.length} 个文件/目录`
          : detail.title,
      })
      setDetail(null)
      setActiveId('')
      await load()
    } catch (e) {
      app.toast('删除失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setDeleting(false)
    }
  }

  const copyContent = async () => {
    if (!detail) return
    try {
      await navigator.clipboard.writeText(detail.content)
      app.toast('已复制内容', { tone: 'success', detail: detail.title })
    } catch {
      app.toast('复制失败', { tone: 'warn', detail: '浏览器未授权剪贴板；可手动选择正文复制' })
    }
  }

  const openBatchCategory = () => {
    if (!selection.selectedIds.length) return
    const first = selectedEntries[0]?.category || '经验'
    setBatchValue(first)
    setBatchError(null)
    setBatchModal('category')
  }

  const openBatchTags = () => {
    if (!selection.selectedIds.length) return
    setBatchValue('')
    setBatchError(null)
    setBatchModal('tags')
  }

  const closeBatchModal = () => {
    if (batchBusy) return
    setBatchModal(null)
    setBatchError(null)
    setBatchValue('')
  }

  const doBatchDelete = async () => {
    const ids = selection.selectedIds
    if (!ids.length || batchBusy) return
    const hasFile = selectedEntries.some((it) => !it.note_id)
    const msg = `批量删除选中的 ${ids.length} 条技能/经验？` +
      (hasFile
        ? '\n\n其中文件来源条目（技能/规范/参考/文档）会把源文件（含同名重复副本）移入 data/knowledge_trash，可到磁盘恢复。'
        : '') +
      '\n\n不可从列表直接撤销；确认继续？'
    if (!window.confirm(msg)) return
    setBatchBusy(true)
    try {
      const res = await batchKnowledge({ action: 'delete', ids, confirm: true })
      const deleted = countOf(res.deleted)
      const failed = countOf(res.failed)
      const skipped = countOf(res.skipped)
      const failedText = batchFailureText(res)
      if (failed) {
        app.toast('批量删除部分完成', {
          tone: 'warn',
          detail: `${deleted} 条已删除，${failed} 条失败，${skipped} 条跳过${failedText ? `：${failedText}` : ''}`,
        })
      } else {
        app.toast('批量删除完成', {
          tone: 'success',
          detail: `${deleted} 条已删除${skipped ? `，${skipped} 条跳过` : ''}`,
        })
      }
      const activeDeleted = Boolean(detail && ids.includes(detail.id))
      selection.clear()
      if (activeDeleted) {
        setDetail(null)
        setActiveId('')
      }
      await load()
    } catch (e) {
      app.toast('批量删除失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setBatchBusy(false)
    }
  }

  const submitBatchUpdate = async () => {
    if (!batchModal || !selection.selectedIds.length || batchBusy) return
    const ids = selection.selectedIds
    let fields: KnowledgeBatchFields
    if (batchModal === 'category') {
      const category = batchValue.trim()
      if (!category) {
        setBatchError(new ApiError('E_VALIDATION', '分类不能为空'))
        return
      }
      fields = { category }
    } else {
      const tags = parseKnowledgeTags(batchValue)
      if (!tags.length) {
        setBatchError(new ApiError('E_VALIDATION', '请输入至少一个标签'))
        return
      }
      fields = { add_tags: tags }
    }
    setBatchBusy(true)
    setBatchError(null)
    try {
      const res = await batchKnowledge({ action: 'update', ids, fields })
      const updated = countOf(res.updated)
      const failed = countOf(res.failed)
      const skipped = countOf(res.skipped)
      const failedText = batchFailureText(res)
      const activeWasSelected = detail && ids.includes(detail.id) ? detail.id : ''
      setBatchModal(null)
      setBatchValue('')
      selection.clear()
      if (failed) {
        app.toast('批量编辑部分完成', {
          tone: 'warn',
          detail: `${updated} 条已更新，${failed} 条失败，${skipped} 条跳过${failedText ? `：${failedText}` : ''}`,
        })
      } else {
        app.toast(batchModal === 'category' ? '批量改分类完成' : '批量加标签完成', {
          tone: 'success',
          detail: `${updated} 条已更新${skipped ? `，${skipped} 条跳过` : ''}`,
        })
      }
      await load()
      if (activeWasSelected) {
        try {
          setDetail(await getKnowledge(activeWasSelected))
        } catch {
          // list refresh already reflects the stored state; ignore detail refresh race
        }
      }
    } catch (e) {
      setBatchError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setBatchBusy(false)
    }
  }

  const kindTabs = ['all', 'skill', 'spec', 'reference', 'note', 'doc'].map((key) => ({
    key,
    label: key === 'all' ? '全部' : (kinds[key] ?? { skill: '技能', spec: '规范', reference: '参考', note: '我的经验', doc: '平台文档' }[key] ?? key),
    count: key === 'all' ? (counts.all ?? items.length) : (counts[key] ?? 0),
  }))

  const editorMeta = editor ? KIND_META[editor.kind] : null
  const batchCategoryOptionList = Array.from(new Set([...categoryOptions, batchValue || '经验'])).map((v) => ({ value: v, label: v }))
  const selectedNames = selectedEntries.slice(0, 3).map((it) => it.title).join('、')
    + (selectedEntries.length > 3 ? ` 等 ${selectedEntries.length} 条` : '')

  return (
    <div className="page knowledge-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="book" size={13} /> 工作台
            <span className="eyebrow__sep">/</span> 技能与经验
          </div>
          <h1 className="page-title">
            技能与经验
            <span className="page-title__badges">
              <Badge tone="info">{counts.skill ?? 0} 技能</Badge>
              <Badge tone="violet">{counts.spec ?? 0} 规范</Badge>
              <Badge tone="success">{counts.reference ?? 0} 参考</Badge>
              <Badge tone="accent">{counts.note ?? 0} 我的经验</Badge>
              <Badge tone="neutral">{counts.doc ?? 0} 平台文档</Badge>
            </span>
          </h1>
          <div className="page-sub">
            集中管理散落在 DSH 技能、08 参考技能与规范、平台文档和「我的经验」里的知识。所有条目都可查看、引用到 AI 助手，也可在平台内新增、编辑、删除：我的经验写数据库；技能/规范/参考/文档写回对应源文件（编辑前自动备份、重复副本同步，删除移入回收站）。不参与生产任务，也不会改动项目或模型。
          </div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => void load()} loading={loading}>
            刷新
          </Button>
          <Button size="sm" variant="primary" icon="plus" onClick={() => openCreate('note')}>
            新增技能/经验
          </Button>
        </div>
      </div>

      <div className="card knowledge-filter">
        <div className="knowledge-filter__row">
          <div className="knowledge-search">
            <Icon name="search" size={14} />
            <TextInput
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索技能/规范/经验：标题、正文、标签…"
              aria-label="搜索技能与经验"
              className="knowledge-search__input"
            />
            {q ? (
              <button type="button" className="icon-btn icon-btn--ghost icon-btn--sm" onClick={() => setQ('')} aria-label="清空搜索" title="清空搜索">
                <Icon name="x" size={14} />
              </button>
            ) : null}
          </div>
          <div className="knowledge-source">
            <Select
              size="sm"
              value={source}
              onChange={setSource}
              options={[{ value: '', label: '全部来源' }, ...sourceOptions]}
              aria-label="按来源筛选"
            />
          </div>
        </div>
        <Tabs
          variant="underline"
          ariaLabel="按类型筛选"
          value={kind}
          onChange={setKind}
          items={kindTabs}
        />
      </div>

      <BatchBar
        count={selection.selected.size}
        total={items.length}
        label="条"
        names={selectedNames}
        actions={[
          { key: 'delete', label: '批量删除', icon: 'trash', variant: 'danger', onClick: doBatchDelete, loading: batchBusy, disabled: batchBusy },
          { key: 'category', label: '批量改分类', icon: 'folder', onClick: openBatchCategory, disabled: batchBusy },
          { key: 'tags', label: '批量加标签', icon: 'star', onClick: openBatchTags, disabled: batchBusy },
        ]}
        onClear={selection.clear}
        onSelectAll={selection.selectAll}
        allSelected={selection.allSelected}
        someSelected={selection.someSelected}
        hint="文件来源条目会同步写回/移入回收站（含重复副本）；我的经验只改数据库。"
      />

      {error ? (
        <ErrorCard title="加载技能与经验失败" error={error} onRetry={() => void load()} />
      ) : (
        <div className="knowledge-layout">
          <div className="card knowledge-list">
            <div className="knowledge-list__head">
              <span>
                <Icon name="list" size={13} /> 共 {data?.total ?? 0} 条
                {q ? ` · 搜索“${q}”` : ''}
              </span>
              <span className="knowledge-list__head-actions">
                <Checkbox
                  checked={selection.allSelected}
                  indeterminate={selection.someSelected && !selection.allSelected}
                  onChange={(v) => { if (v) selection.selectAll(); else selection.clear() }}
                  label={items.length ? `全选（${items.length}）` : '全选'}
                  ariaLabel="全选当前列表"
                />
              </span>
            </div>
            {loading && !data ? (
              <div className="knowledge-list__skeletons">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="knowledge-skel">
                    <Skeleton width="65%" height={14} />
                    <Skeleton width="90%" height={11} />
                    <Skeleton width="40%" height={11} />
                  </div>
                ))}
              </div>
            ) : items.length === 0 ? (
              <EmptyState
                compact
                icon="book"
                title={q || kind !== 'all' || source ? '没有匹配的技能/经验' : '还没有技能与经验'}
                description={
                  q || kind !== 'all' || source
                    ? '换一个关键词或筛选条件；也可以点「新增技能/经验」创建一条。'
                    : '点右上「新增技能/经验」写经验笔记，或新建 DSH 技能/规范/参考/平台文档。'
                }
                action={
                  q || kind !== 'all' || source ? (
                    <Button size="sm" variant="secondary" icon="refresh" onClick={() => { setQ(''); setKind('all'); setSource('') }}>
                      清空筛选
                    </Button>
                  ) : (
                    <Button size="sm" variant="primary" icon="plus" onClick={() => openCreate('note')}>新增技能/经验</Button>
                  )
                }
              />
            ) : (
              <div className="knowledge-list__items" role="list">
                {items.map((it) => (
                  <div key={it.id} role="listitem" className="knowledge-row">
                    <span className="knowledge-row__check">
                      <Checkbox
                        checked={selection.selected.has(it.id)}
                        onChange={(v) => selection.toggle(it.id, v)}
                        ariaLabel={`选择 ${it.title}`}
                      />
                    </span>
                    <button
                      type="button"
                      className={cls('knowledge-item', it.id === activeId && 'is-active')}
                      onClick={() => setActiveId(it.id)}
                    >
                      <div className="knowledge-item__top">
                        {it.pinned ? <Icon name="pin" size={12} /> : null}
                        <span className="knowledge-item__title">{it.title}</span>
                        <Badge tone={KIND_TONE[it.kind] ?? 'neutral'} size="sm">{it.kind_label ?? it.kind}</Badge>
                      </div>
                      <div className="knowledge-item__meta">
                        <span>{it.source}</span>
                        {it.category ? <><span className="dot">·</span><span>{it.category}</span></> : null}
                        {it.updated_at ? <><span className="dot">·</span><span>{fmtRelative(it.updated_at)}</span></> : null}
                      </div>
                      {it.excerpt ? <div className="knowledge-item__excerpt">{it.excerpt}</div> : null}
                      {it.tags?.length ? (
                        <div className="knowledge-item__tags">
                          {it.tags.slice(0, 4).map((t) => <span key={t} className="knowledge-tag">#{t}</span>)}
                        </div>
                      ) : null}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card knowledge-reader">
            {detailLoading && !detail ? (
              <div className="knowledge-reader__loading">
                <Skeleton width="50%" height={22} />
                <Skeleton width="80%" height={13} />
                <Skeleton height={12} />
                <Skeleton height={12} />
                <Skeleton width="70%" height={12} />
              </div>
            ) : detailError ? (
              <ErrorCard compact title="读取内容失败" error={detailError} onRetry={() => setActiveId((v) => v)} />
            ) : detail ? (
              <>
                <div className="knowledge-reader__head">
                  <div>
                    <div className="knowledge-reader__badges">
                      <Badge tone={KIND_TONE[detail.kind] ?? 'neutral'} size="sm">{detail.kind_label ?? detail.kind}</Badge>
                      <Badge tone="neutral" size="sm">{detail.source}</Badge>
                      {detail.category ? <Badge tone="outline" size="sm">{detail.category}</Badge> : null}
                      {detail.pinned ? <Badge tone="warn" size="sm">置顶</Badge> : null}
                    </div>
                    <h2 className="knowledge-reader__title">{detail.title}</h2>
                    <div className="knowledge-reader__meta">
                      {detail.updated_at ? <span>更新 {fmtRelative(detail.updated_at)}</span> : null}
                      {detail.path ? <span className="mono" title={detail.path}>{detail.path}</span> : null}
                    </div>
                  </div>
                  <div className="knowledge-reader__actions">
                    <Button
                      size="sm"
                      variant="primary"
                      icon="sparkles"
                      onClick={() => navigate(`/assistant?knowledge=${encodeURIComponent(detail.id)}`)}
                      title="在 AI 助手中引用这条技能/经验：打开助手并自动挂为引用，发送消息时正文随上下文带给助手"
                    >
                      引用到 AI 助手
                    </Button>
                    <Button size="sm" variant="secondary" icon="copy" onClick={() => void copyContent()}>
                      复制正文
                    </Button>
                    <Button size="sm" variant="secondary" icon="fileText" onClick={() => void openEdit(detail)}>
                      编辑
                    </Button>
                    <Button size="sm" variant="danger" icon="trash" onClick={() => void doDelete()} loading={deleting}>
                      删除
                    </Button>
                  </div>
                </div>
                {detail.related_files?.length ? (
                  <div className="knowledge-related">
                    <Icon name="link" size={12} /> 同目录资料：
                    {detail.related_files.slice(0, 8).map((f) => <code key={f}>{f}</code>)}
                    {detail.related_files.length > 8 ? <span className="muted">… 共 {detail.related_files.length} 个</span> : null}
                  </div>
                ) : null}
                <div
                  className="md-body knowledge-markdown"
                  // input is escaped by renderMarkdown before a safe subset is emitted
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(detail.content) }}
                />
                <div className="knowledge-reader__foot">
                  <Icon name="info" size={12} /> {detail.note_id
                    ? '我的经验：保存在本机数据库；可编辑、置顶、删除，删除不影响任何技能/规范文件或项目。'
                    : `来源文件：${detail.path ?? detail.source}。编辑会写回源文件并同步同名重复副本（先备份到 data/knowledge_backups）；删除会把源文件/技能目录移入 data/knowledge_trash。`}
                </div>
              </>
            ) : (
              <EmptyState
                icon="book"
                title="选择左侧一条技能/经验"
                description="这里会显示完整正文；所有条目都支持编辑、删除和「引用到 AI 助手」。"
              />
            )}
          </div>
        </div>
      )}

      <Modal
        open={editor !== null}
        onClose={closeEditor}
        dismissible={!saving}
        size="lg"
        title={editor?.mode === 'edit' ? '编辑技能/经验' : '新增技能/经验'}
        subtitle={editor?.mode === 'edit'
          ? (editor.kind === 'note'
            ? '只修改这条平台经验笔记，不影响技能/规范文件和任何项目。'
            : `正在编辑「${KIND_META[editor.kind].label}」：${KIND_META[editor.kind].saveHint}`)
          : (editorMeta?.createHint ?? '选择类型并填写内容。')}
        icon="fileText"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeEditor} disabled={saving}>取消</Button>
            <Button variant="primary" icon="save" onClick={() => void doSave()} loading={saving}>
              {editor?.mode === 'edit' ? '保存修改' : '创建并保存'}
            </Button>
          </div>
        }
      >
        {editor ? (
          <div className="kf-form">
            {saveError ? <ErrorCard compact title="保存失败" error={{ code: saveError.code, message: saveError.message, fix: saveError.fix }} /> : null}
            <Field label="类型" required={editor.mode === 'create'} hint={editor.mode === 'edit' ? '类型创建后不可修改；如需换类型请新建后删除旧条目。' : '不同存储位置：经验写数据库；技能/规范/参考/文档写回对应源文件夹。'}>
              {editor.mode === 'create' ? (
                <Select
                  value={editor.kind}
                  onChange={(v) => changeEditorKind(asKind(v))}
                  options={KIND_CREATE_OPTIONS}
                />
              ) : (
                <div className="knowledge-editor__kind">
                  <Badge tone={KIND_TONE[editor.kind] ?? 'neutral'}>{KIND_META[editor.kind].label}</Badge>
                  <span className="muted">{editor.kind === 'note' ? '我的经验 · 本机数据库' : (editor.id ? '文件来源 · 写回源文件' : '')}</span>
                </div>
              )}
            </Field>
            <Field
              label="标题"
              required
              hint={editor.kind === 'skill'
                ? '技能会保留/生成 ASCII 技能 ID（frontmatter name）；这里的中文或自定义标题写入 display_name 并在列表显示，不影响调用 ID。'
                : undefined}
            >
              <TextInput
                value={editor.title}
                onChange={(e) => setEditor({ ...editor, title: e.target.value })}
                placeholder={editor.kind === 'note'
                  ? '如：Tela 服务常驻出片经验 / 视频参考图选择踩坑'
                  : (editor.kind === 'skill' ? '如：我的自定义动作导演技能' : '如：某类项目的操作规范 / 参考手册')}
                maxLength={160}
                data-autofocus="true"
              />
            </Field>
            {editor.kind !== 'note' ? (
              <Field
                label="描述（可选，用于搜索与技能发现）"
                hint={editor.kind === 'skill'
                  ? 'DSH 技能用 description 做触发/发现；建议写清「什么时候用」。留空则自动取正文摘要。'
                  : '用于知识库搜索与列表摘要；留空则自动取正文摘要。'}
              >
                <Textarea
                  value={editor.description}
                  onChange={(e) => setEditor({ ...editor, description: e.target.value })}
                  rows={2}
                  placeholder="一句话说明这条技能/规范/文档的用途与触发场景…"
                  spellCheck={false}
                />
              </Field>
            ) : null}
            <div className="knowledge-editor__row">
              <Field
                label="分类"
                hint={editor.kind === 'spec' || editor.kind === 'reference'
                  ? '新建规范/参考时，分类会作为 08-参考技能与规范/ 下的子目录名。'
                  : '用于筛选与展示；可输入现有或新的分类名。'}
              >
                <TextInput
                  value={editor.category}
                  onChange={(e) => setEditor({ ...editor, category: e.target.value })}
                  placeholder={`如：经验 / 踩坑 / 动作 / ${KIND_META[editor.kind].category}`}
                  maxLength={40}
                />
              </Field>
              <Field label="标签（逗号分隔，可选）">
                <TextInput
                  value={editor.tags}
                  onChange={(e) => setEditor({ ...editor, tags: e.target.value })}
                  placeholder="如：tela, 性能, 避坑"
                />
              </Field>
            </div>
            <Field
              label="正文（Markdown）"
              required
              hint={editor.kind === 'note'
                ? '支持标题、列表、代码块、表格、链接；只保存在本机数据库。'
                : '只改 Markdown 正文；源文件 frontmatter 中的 name/category/tags 由平台按上方字段安全更新，其它未知字段保持不变。'}
            >
              <Textarea
                value={editor.content}
                onChange={(e) => setEditor({ ...editor, content: e.target.value })}
                rows={13}
                placeholder="写清楚：场景 / 做法 / 坑 / 验证结果 / 适用 recipe…"
                spellCheck={false}
              />
            </Field>
            {editor.kind === 'note' ? (
              <Checkbox
                checked={editor.pinned}
                onChange={(v) => setEditor({ ...editor, pinned: v })}
                label="置顶到「我的经验」最前面"
              />
            ) : (
              <div className="knowledge-editor__note">
                <Icon name="shield" size={13} /> 保存前会把原文件备份到 <code>data/knowledge_backups/</code>；同正文的重复副本（如 DSH 与 08 两份）会一起更新，避免列表出现旧副本。
              </div>
            )}
          </div>
        ) : null}
      </Modal>

      <Modal
        open={batchModal !== null}
        onClose={closeBatchModal}
        dismissible={!batchBusy}
        size="sm"
        title={batchModal === 'category' ? '批量改分类' : '批量加标签'}
        subtitle={`将修改已选 ${selection.selectedIds.length} 条技能/经验（文件来源写回源文件并备份，重复副本同步；我的经验只改数据库）。`}
        icon={batchModal === 'category' ? 'folder' : 'star'}
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeBatchModal} disabled={batchBusy}>取消</Button>
            <Button variant="primary" icon="save" onClick={() => void submitBatchUpdate()} loading={batchBusy}>
              应用到 {selection.selectedIds.length} 条
            </Button>
          </div>
        }
      >
        {batchModal ? (
          <div className="kf-form">
            {batchError ? <ErrorCard compact title="批量修改失败" error={{ code: batchError.code, message: batchError.message, fix: batchError.fix }} /> : null}
            {batchModal === 'category' ? (
              <>
                <Field label="统一分类" required hint="原有分类会被这个值替换；规范/参考文件分类同时写入 frontmatter。">
                  <Select
                    value={batchCategoryOptionList.some((o) => o.value === batchValue) ? batchValue : batchCategoryOptionList[0]?.value ?? '经验'}
                    onChange={setBatchValue}
                    options={batchCategoryOptionList}
                  />
                </Field>
                <Field label="或输入自定义分类">
                  <TextInput
                    value={batchValue}
                    onChange={(e) => setBatchValue(e.target.value)}
                    placeholder="如：动作 / 提示词 / 我的分类"
                    maxLength={40}
                  />
                </Field>
              </>
            ) : (
              <Field label="追加标签（逗号分隔）" required hint="追加到每条已有标签后面并去重（最多 12 个/条）；不会删除已有标签。">
                <TextInput
                  value={batchValue}
                  onChange={(e) => setBatchValue(e.target.value)}
                  placeholder="如：动作, 高动态, 常用"
                  data-autofocus="true"
                />
              </Field>
            )}
            <div className="knowledge-batch-preview">
              <span className="muted">已选条目：</span>
              {selectedEntries.slice(0, 8).map((it) => (
                <span key={it.id} className="knowledge-tag">{it.title}</span>
              ))}
              {selectedEntries.length > 8 ? <span className="muted">… 共 {selectedEntries.length} 条</span> : null}
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  )
}
