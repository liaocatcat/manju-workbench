/**
 * 技能与经验引用选择器（AI 助手共用）。
 *
 * - `KnowledgePicker`：弹窗里搜索 + 类型页签 + 勾选，最多引用 8 条技能/经验；
 *   确认后把选中的 `KnowledgeEntry[]` 交回页面，页面发送时只传 `knowledge_ids`，
 *   正文由后端 `knowledge_refs()` 解析并注入助手上下文（`context.knowledge`）。
 * - `KnowledgeRefChips`：已引用 chips（标题 + 来源，可带移除按钮），
 *   同时用于输入框上方与用户消息气泡里的引用摘要。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { errorText } from '../api/client'
import { listKnowledge, type KnowledgeEntry, type KnowledgeList } from '../api/knowledge'
import { cls } from '../lib/format'
import { Button, Checkbox, InlineNote, Modal, Spinner, Tabs, TextInput } from './ui/ui'
import { Icon } from './ui/Icon'
import '../styles/knowledge.css'

/** 单条消息最多引用的技能/经验条数（与后端 KNOWLEDGE_REF_MAX 对齐）。 */
export const KNOWLEDGE_REF_MAX = 8

const KIND_FALLBACK: Record<string, string> = {
  skill: '技能',
  spec: '规范',
  reference: '参考',
  note: '我的经验',
  doc: '平台文档',
}

const KIND_TABS = ['all', 'skill', 'spec', 'reference', 'note', 'doc']

/* ------------------------------------------------------------ 引用 chips */

export interface KnowledgeRefChipsProps {
  refs?: Array<{ id: string; title: string; kind?: string; source?: string }>
  /** 传入时每条 chip 显示移除按钮（输入框上方用；消息气泡里不传）。 */
  onRemove?: (id: string) => void
  className?: string
  ariaLabel?: string
}

export function KnowledgeRefChips({
  refs,
  onRemove,
  className,
  ariaLabel = '引用的技能与经验',
}: KnowledgeRefChipsProps): JSX.Element | null {
  const list = Array.isArray(refs) ? refs : []
  if (!list.length) return null
  return (
    <span className={cls('kp-chips', className)} aria-label={ariaLabel}>
      {list.map((ref, i) => (
        <span key={`${ref.id}-${i}`} className="kp-chip" title={`${ref.title}${ref.source ? ` · ${ref.source}` : ''}`}>
          <Icon name="book" size={11} />
          <span className="kp-chip__title">{ref.title}</span>
          {ref.source ? <span className="kp-chip__src">{ref.source}</span> : null}
          {onRemove ? (
            <button
              type="button"
              className="kp-chip__x"
              onClick={() => onRemove(ref.id)}
              aria-label={`取消引用：${ref.title}`}
              title="取消引用"
            >
              <Icon name="x" size={11} />
            </button>
          ) : null}
        </span>
      ))}
    </span>
  )
}

/* --------------------------------------------------------------- Picker */

export interface KnowledgePickerProps {
  open: boolean
  onClose: () => void
  /** 当前已引用的条目（打开弹窗时作为初始勾选）。 */
  selected: KnowledgeEntry[]
  /** 确认选择；返回按勾选顺序排列的条目（最多 max 条）。 */
  onConfirm: (entries: KnowledgeEntry[]) => void
  max?: number
  title?: string
}

export function KnowledgePicker({
  open,
  onClose,
  selected,
  onConfirm,
  max = KNOWLEDGE_REF_MAX,
  title = '引用技能与经验',
}: KnowledgePickerProps): JSX.Element {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('all')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<KnowledgeList | null>(null)
  const [picked, setPicked] = useState<KnowledgeEntry[]>([])
  const [limitHit, setLimitHit] = useState(false)
  const reqRef = useRef(0)

  // Open: snapshot the current selection as the initial checked set.
  // Close: reset the search/type filters so the next open starts clean.
  useEffect(() => {
    if (open) {
      setPicked(Array.isArray(selected) ? selected.slice(0, max) : [])
      setLimitHit(false)
    } else {
      setQ('')
      setKind('all')
      setError(null)
      setData(null)
      setLimitHit(false)
    }
  }, [open, selected, max])

  // Debounced list fetch (mirrors KnowledgePage search behavior).
  useEffect(() => {
    if (!open) return
    const seq = ++reqRef.current
    let cancelled = false
    setLoading(true)
    setError(null)
    const timer = window.setTimeout(
      () => {
        listKnowledge({ q: q.trim(), kind: kind === 'all' ? '' : kind })
          .then((res) => {
            if (cancelled || seq !== reqRef.current) return
            setData(res)
          })
          .catch((e) => {
            if (cancelled || seq !== reqRef.current) return
            setError(errorText(e))
          })
          .finally(() => {
            if (!cancelled && seq === reqRef.current) setLoading(false)
          })
      },
      q.trim() ? 220 : 0,
    )
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, q, kind])

  const items = data?.items ?? []
  const counts = data?.counts ?? {}
  const kinds = data?.kinds ?? {}

  const kindTabs = useMemo(
    () =>
      KIND_TABS.map((key) => ({
        key,
        label: key === 'all' ? '全部' : (kinds[key] ?? KIND_FALLBACK[key] ?? key),
        count: key === 'all' ? (counts.all ?? items.length) : (counts[key] ?? 0),
      })),
    [kinds, counts, items.length],
  )

  const pickedIds = useMemo(() => new Set(picked.map((p) => p.id)), [picked])

  const toggle = (entry: KnowledgeEntry) => {
    if (picked.some((p) => p.id === entry.id)) {
      setPicked(picked.filter((p) => p.id !== entry.id))
      setLimitHit(false)
      return
    }
    if (picked.length >= max) {
      setLimitHit(true)
      return
    }
    setPicked([...picked, entry])
    setLimitHit(false)
  }

  const confirm = () => {
    onConfirm(picked.slice(0, max))
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      subtitle={`选择要带给 AI 助手的技能/经验；最多 ${max} 条，正文随消息注入助手上下文（过长会截断，助手可按需读取全文）`}
      icon="book"
      size="md"
      className="kp-modal"
      footer={
        <div className="kp-foot">
          <span className="kp-foot__info">
            已选 {picked.length}/{max} 条{picked.length ? ' · 发送后自动清空引用' : ''}
          </span>
          <span className="kp-foot__actions">
            {picked.length ? (
              <Button size="sm" variant="ghost" icon="x" onClick={() => setPicked([])}>
                清空
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button size="sm" variant="primary" icon="check" onClick={confirm}>
              确定引用
            </Button>
          </span>
        </div>
      }
    >
      <div className="kp-body">
        <div className="kp-toolbar">
          <div className="kp-search">
            <Icon name="search" size={14} />
            <TextInput
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索技能/规范/经验：标题、正文、标签…"
              aria-label="搜索技能与经验"
              className="kp-search__input"
              data-autofocus="true"
            />
            {q ? (
              <button type="button" className="kp-search__clear" onClick={() => setQ('')} aria-label="清空搜索" title="清空搜索">
                <Icon name="x" size={13} />
              </button>
            ) : null}
          </div>
        </div>
        <Tabs variant="underline" ariaLabel="按类型筛选" value={kind} onChange={setKind} items={kindTabs} />
        {error ? (
          <InlineNote tone="danger" icon="alertTriangle">
            读取技能与经验失败：{error}
          </InlineNote>
        ) : null}
        <div className="kp-list" role="group" aria-label="技能与经验列表">
          {loading && items.length === 0 ? (
            <div className="kp-empty">
              <Spinner size={14} /> 正在读取技能与经验…
            </div>
          ) : items.length === 0 ? (
            <div className="kp-empty">{error ? '读取失败，请稍后重试' : '没有匹配的技能/经验；换个关键词或类型试试'}</div>
          ) : (
            items.map((e) => {
              const checked = pickedIds.has(e.id)
              const full = !checked && picked.length >= max
              return (
                <div key={e.id} className={cls('kp-item', checked && 'is-picked', full && 'is-full')}>
                  <Checkbox
                    checked={checked}
                    onChange={() => toggle(e)}
                    disabled={full}
                    ariaLabel={`引用：${e.title}`}
                    className="kp-item__check"
                  />
                  <button
                    type="button"
                    className="kp-item__main"
                    onClick={() => toggle(e)}
                    title={full ? `最多引用 ${max} 条，请先取消一条` : '点击选择 / 取消'}
                  >
                    <span className="kp-item__row">
                      <span className="kp-item__title">{e.title}</span>
                      <span className="kp-item__kind">{e.kind_label ?? KIND_FALLBACK[e.kind] ?? e.kind}</span>
                    </span>
                    <span className="kp-item__meta">
                      {e.source}
                      {e.category ? ` · ${e.category}` : ''}
                      {e.pinned ? ' · 置顶' : ''}
                    </span>
                    {e.excerpt ? <span className="kp-item__excerpt">{e.excerpt}</span> : null}
                  </button>
                </div>
              )
            })
          )}
        </div>
        {limitHit ? (
          <div className="kp-warn" role="status">
            <Icon name="info" size={12} /> 最多引用 {max} 条，请先取消一条再选
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
