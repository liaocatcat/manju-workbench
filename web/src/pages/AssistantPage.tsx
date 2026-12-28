import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ApiError, errorText, isApiError } from '../api/client'
import {
  assistantDshUrl,
  cancelAssistant,
  checkHealth,
  createAssistantConversation,
  deleteAssistantConversation,
  getAssistantConversations,
  getAssistantMessages,
  getAssistantStatus,
  importAssistantDshConversation,
  listAssistantDshSessions,
  pollAssistant,
  selectAssistantConversation,
  sendAssistantChat,
  syncAssistantDsh,
  type AssistantChatContext,
  type AssistantConversationSummary,
  type AssistantDshInfo,
  type AssistantDshSession,
  type AssistantKnowledgeRef,
  type AssistantMessage,
  type AssistantMessagesResponse,
  type AssistantPendingQuestion,
  type AssistantProcessItem,
  type AssistantRunStatus,
  type AssistantStatus,
  type AssistantTurnResponse,
} from '../api/assistant'
import { getKnowledge, type KnowledgeEntry } from '../api/knowledge'
import { DEMO_STYLES } from '../api/demoData'
import { batchSummary, runBatch } from '../api/batch'
import { useApp } from '../state/AppContext'
import { useRoute, navigate } from '../lib/router'
import { cls, fmtClock, fmtDateTime, fmtRelative, styleLabel } from '../lib/format'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { Badge, Button, Checkbox, ErrorCard, InlineNote, Kbd, Modal, Select, Skeleton, Spinner } from '../components/ui/ui'
import { Icon, type IconName } from '../components/ui/Icon'
import { AssistantModelSelect, useAssistantModels } from '../components/AssistantModelPicker'
import { BatchBar } from '../components/BatchBar'
import { KNOWLEDGE_REF_MAX, KnowledgePicker, KnowledgeRefChips } from '../components/KnowledgePicker'
import { PendingQuestions } from '../components/PendingQuestions'
import '../styles/assistant.css'

/* ------------------------------------------------------------------ 常量 */

export interface QuickCommand {
  key: string
  label: string
  prompt: string
  icon: IconName
  needsProject?: boolean
}

export const QUICK_COMMANDS: QuickCommand[] = [
  {
    key: 'check',
    label: '只读检查当前项目还缺什么',
    prompt: '只读检查当前项目还缺什么，给出下一步建议；不要生成资产/关键帧/视频，也不要出成片或交付。',
    icon: 'zap',
    needsProject: true,
  },
  {
    key: 'new-project',
    label: '新建 2.5D C 悬疑短剧项目',
    prompt: '帮我新建一个 2.5D C 悬疑短剧项目。',
    icon: 'plus',
  },
  {
    key: 'catalog',
    label: '列出画风、组合与底模/LoRA',
    prompt: '列出所有画风、可用组合与底模/LoRA。',
    icon: 'layers',
  },
  {
    key: 'keyframes',
    label: '规划当前项目的下一步关键帧提示词',
    prompt: '只读分析当前项目，给出下一步关键帧的提示词建议；不要生成资产/关键帧/视频。',
    icon: 'image',
    needsProject: true,
  },
  {
    key: 'finish',
    label: '只读查看当前项目成片/交付状态',
    prompt: '只读查看当前项目成片与交付状态，告诉我缺什么；不要出成片或交付。',
    icon: 'clapper',
    needsProject: true,
  },
  {
    key: 'workflow',
    label: '导入 API JSON 工作流',
    prompt: '导入一个 API JSON 工作流（我会在下一条消息粘贴 JSON 或提供文件路径）。',
    icon: 'upload',
  },
]

const CAPABILITIES: { icon: IconName; title: string; desc: string }[] = [
  { icon: 'plus', title: '新建项目', desc: '选画风 / 模板 / 组合，建集数与段表' },
  { icon: 'book', title: '剧本与提示词', desc: '解析原文、拆分镜、编译并校验提示词' },
  { icon: 'image', title: '资产与关键帧', desc: '规划定妆 / 场景 / 关键帧提示词；实际生成由你在资产页执行' },
  { icon: 'video', title: '视频生成', desc: '查看视频任务、失败原因与建议；实际生成由你在视频页执行' },
  { icon: 'sliders', title: '组合与切换', desc: '查画风 / 组合 / 底模 / LoRA 并给出建议；重跑由你在平台执行' },
  { icon: 'clapper', title: '成片与交付', desc: '查看成片 / 交付缺件；实际成片与交付由你在成片页执行' },
  { icon: 'upload', title: '导入工作流', desc: '导入 / 检查 ComfyUI API JSON；运行工作流由你在平台执行' },
]

const POLL_INTERVAL_MS = 800
const MAX_POLL_FAILURES = 3

/* -------------------------------------------------------------- 工具函数 */

function toApiError(e: unknown): ApiError {
  return isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
}

function formatMessageTime(ts?: string | null): string {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? fmtClock(ts) : fmtDateTime(ts)
}

/** 画风短名（用于上下文 chip）：如 d25_c → 2.5D C。 */
function styleShortName(styleId?: string | null): string {
  if (!styleId) return ''
  const label = styleLabel(DEMO_STYLES, styleId)
  if (!label || label === '—' || label === styleId) return ''
  const m = label.match(/^(2\.5D\s*[A-E]|真人\s*[AB]|日漫赛璐璐)/)
  return m ? m[1].replace(/\s+/g, ' ') : label
}

function shortSessionId(id?: string | null): string {
  if (!id) return '—'
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 回退到 execCommand */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-1000px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/* ------------------------------------------------------------ 轻量 Markdown */

interface MdBlock {
  type: 'text' | 'code'
  content: string
  lang?: string
}

/** 按 ``` 围栏拆分代码块；未闭合的围栏也按代码块渲染（不吞内容）。 */
function parseMarkdownBlocks(content: string): MdBlock[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let textLines: string[] = []
  let codeLines: string[] | null = null
  let lang = ''
  const flushText = () => {
    if (!textLines.length) return
    const text = textLines.join('\n')
    if (text.trim()) blocks.push({ type: 'text', content: text })
    textLines = []
  }
  for (const line of lines) {
    const fence = line.match(/^\s*```(.*)$/)
    if (codeLines === null) {
      if (fence) {
        flushText()
        lang = fence[1].trim()
        codeLines = []
      } else {
        textLines.push(line)
      }
    } else if (/^\s*```\s*$/.test(line)) {
      blocks.push({ type: 'code', content: codeLines.join('\n'), lang })
      codeLines = null
      lang = ''
    } else {
      codeLines.push(line)
    }
  }
  if (codeLines !== null) {
    blocks.push({ type: 'code', content: codeLines.join('\n'), lang })
  } else {
    flushText()
  }
  return blocks
}

/** 普通文本段：识别裸 URL（可点击），保留换行。 */
function renderPlain(text: string, keyPrefix: string): ReactNode[] {
  if (!text) return []
  const out: ReactNode[] = []
  const re = /(https?:\/\/[^\s<>"']+)/g
  let last = 0
  let n = 0
  let match: RegExpExecArray | null
  const pushText = (chunk: string) => {
    if (!chunk) return
    chunk.split('\n').forEach((line, i) => {
      if (i > 0) out.push(<br key={`${keyPrefix}-br${n++}`} />)
      if (line) out.push(<span key={`${keyPrefix}-s${n++}`}>{line}</span>)
    })
  }
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) pushText(text.slice(last, match.index))
    let url = match[1]
    let trailing = ''
    const tail = url.match(/[.,;:!?。，；：！？)）\]】]+$/)
    if (tail) {
      trailing = tail[0]
      url = url.slice(0, -trailing.length)
    }
    if (url) {
      out.push(
        <a key={`${keyPrefix}-u${n++}`} className="assistant-md__link" href={url} target="_blank" rel="noopener noreferrer">
          {url}
        </a>,
      )
    }
    if (trailing) pushText(trailing)
    last = re.lastIndex
  }
  if (last < text.length) pushText(text.slice(last))
  return out
}

/** 行内：`code`、**粗体**、[链接](https?://…)；其余按普通文本处理。 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g
  let last = 0
  let n = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push(...renderPlain(text.slice(last, match.index), `${keyPrefix}-t${n++}`))
    if (match[1]) {
      out.push(
        <code key={`${keyPrefix}-c${n++}`} className="assistant-md__code">
          {match[1].slice(1, -1)}
        </code>,
      )
    } else if (match[2]) {
      out.push(
        <strong key={`${keyPrefix}-b${n++}`} className="assistant-md__strong">
          {match[2].slice(2, -2)}
        </strong>,
      )
    } else if (match[4] && match[5]) {
      out.push(
        <a key={`${keyPrefix}-a${n++}`} className="assistant-md__link" href={match[5]} target="_blank" rel="noopener noreferrer">
          {match[4]}
        </a>,
      )
    }
    last = re.lastIndex
  }
  if (last < text.length) out.push(...renderPlain(text.slice(last), `${keyPrefix}-t${n++}`))
  return out
}

/** 文本块：标题 / 列表 / 引用 / 分隔线 / 段落（保留换行）。 */
function renderTextBlock(text: string, keyPrefix: string): ReactNode[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: ReactNode[] = []
  let para: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  let n = 0

  const flushPara = () => {
    if (!para.length) return
    const idx = n++
    out.push(
      <p key={`${keyPrefix}-p${idx}`} className="assistant-md__p">
        {renderInline(para.join('\n'), `${keyPrefix}-p${idx}`)}
      </p>,
    )
    para = []
  }
  const flushList = () => {
    if (!list) return
    const ordered = list.ordered
    const items = list.items
    list = null
    const idx = n++
    const children = items.map((it, i) => <li key={i}>{renderInline(it, `${keyPrefix}-l${idx}-${i}`)}</li>)
    if (ordered) {
      out.push(
        <ol key={`${keyPrefix}-ol${idx}`} className="assistant-md__list">
          {children}
        </ol>,
      )
    } else {
      out.push(
        <ul key={`${keyPrefix}-ul${idx}`} className="assistant-md__list">
          {children}
        </ul>,
      )
    }
  }

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) {
      flushPara()
      flushList()
      continue
    }
    const heading = line.match(/^\s{0,3}(#{1,4})\s+(.+)$/)
    if (heading) {
      flushPara()
      flushList()
      const idx = n++
      const level = heading[1].length
      out.push(
        <div key={`${keyPrefix}-h${idx}`} className={`assistant-md__h assistant-md__h--${level}`}>
          {renderInline(heading[2], `${keyPrefix}-h${idx}`)}
        </div>,
      )
      continue
    }
    if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara()
      flushList()
      out.push(<hr key={`${keyPrefix}-hr${n++}`} className="assistant-md__hr" />)
      continue
    }
    const quote = line.match(/^\s{0,3}>\s?(.*)$/)
    if (quote) {
      flushPara()
      flushList()
      const idx = n++
      out.push(
        <blockquote key={`${keyPrefix}-q${idx}`} className="assistant-md__quote">
          {renderInline(quote[1], `${keyPrefix}-q${idx}`)}
        </blockquote>,
      )
      continue
    }
    const ul = line.match(/^\s{0,3}[-*•]\s+(.+)$/)
    if (ul) {
      flushPara()
      if (!list || list.ordered) {
        flushList()
        list = { ordered: false, items: [] }
      }
      const cur = list
      if (cur) cur.items.push(ul[1])
      continue
    }
    const ol = line.match(/^\s{0,3}\d+[.)]\s+(.+)$/)
    if (ol) {
      flushPara()
      if (!list || !list.ordered) {
        flushList()
        list = { ordered: true, items: [] }
      }
      const cur = list
      if (cur) cur.items.push(ol[1])
      continue
    }
    if (list && /^\s{2,}\S/.test(raw)) {
      const cur = list
      cur.items[cur.items.length - 1] = `${cur.items[cur.items.length - 1]} ${line.trim()}`
      continue
    }
    flushList()
    para.push(line)
  }
  flushPara()
  flushList()
  return out
}

function CodeBlock({ code, lang }: { code: string; lang: string }): JSX.Element {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (copyState === 'idle') return
    const t = window.setTimeout(() => setCopyState('idle'), 1800)
    return () => window.clearTimeout(t)
  }, [copyState])
  const onCopy = async () => {
    const ok = await copyToClipboard(code)
    setCopyState(ok ? 'copied' : 'failed')
  }
  return (
    <div className="assistant-code">
      <div className="assistant-code__head">
        <span className="assistant-code__lang">{lang || 'code'}</span>
        <button
          type="button"
          className="assistant-code__copy"
          onClick={() => void onCopy()}
          aria-label={copyState === 'copied' ? '已复制代码' : copyState === 'failed' ? '复制失败，请手动选择复制' : '复制代码'}
        >
          <Icon name={copyState === 'copied' ? 'check' : copyState === 'failed' ? 'alertTriangle' : 'copy'} size={12} />
          <span>{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}</span>
        </button>
      </div>
      <pre className="assistant-code__pre" tabIndex={0} aria-label={`${lang || '代码'}代码块`}>
        <code>{code}</code>
      </pre>
    </div>
  )
}

function Markdown({ content }: { content: string }): JSX.Element {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content])
  return (
    <div className="assistant-md">
      {blocks.map((b, i) =>
        b.type === 'code' ? (
          <CodeBlock key={`cb-${i}`} code={b.content} lang={b.lang ?? ''} />
        ) : (
          <div key={`tb-${i}`} className="assistant-md__text">
            {renderTextBlock(b.content, `b${i}`)}
          </div>
        ),
      )}
    </div>
  )
}

/* ------------------------------------------------------------ 展示小组件 */

export function OpenDshLink({ href, label = '在 DSH 中打开' }: { href: string; label?: string }): JSX.Element {
  return (
    <a
      className="btn btn--sm btn--secondary assistant-linkbtn"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={`在浏览器新标签打开 DSH：${href}`}
      aria-label={`${label}（新窗口）`}
    >
      <Icon name="external" size={14} />
      <span className="btn__label">{label}</span>
    </a>
  )
}

/** 过滤掉最终答复正文，避免「最终回复」在过程和正文里重复出现。 */
function visibleProcessItems(msg: AssistantMessage): AssistantProcessItem[] {
  const items = Array.isArray(msg.process) ? msg.process : []
  if (!items.length) return []
  if (msg.status === 'running' || !msg.content) return items
  const finalText = msg.content.trim()
  if (!finalText) return items
  return items.filter((item) => {
    if (item.kind !== 'text') return true
    const text = String(item.text || '').trim()
    return Boolean(text) && !finalText.includes(text)
  })
}

function ReasoningItemView({ item, live, onToggle }: { item: AssistantProcessItem; live: boolean; onToggle?: (opening: boolean) => void }): JSX.Element {
  const text = String(item.text || '')
  const inProgress = item.status === 'streaming' || item.status === 'running'
  // Every thinking block starts folded, including the live one. The collapsed
  // header keeps a spinner + 进行中 marker until the block finishes; clicking
  // the header is always an explicit user choice.
  const [open, setOpen] = useState(false)
  const preRef = useRef<HTMLPreElement | null>(null)
  const preStickRef = useRef(true)
  const wasOpenRef = useRef(false)

  useEffect(() => {
    const el = preRef.current
    if (open && !wasOpenRef.current && el) {
      // On open: live thinking jumps to the newest line; finished thinking
      // starts at the beginning for reading. (Finishing while open does not
      // jump the user back to the top.)
      if (inProgress) {
        el.scrollTop = el.scrollHeight
        preStickRef.current = true
      } else {
        el.scrollTop = 0
        preStickRef.current = false
      }
    }
    wasOpenRef.current = open
  }, [open, inProgress])

  useEffect(() => {
    if (!open || !inProgress) return
    const el = preRef.current
    if (!el || !preStickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [text, open, inProgress])

  const toggle = () => {
    const next = !open
    setOpen(next)
    onToggle?.(next)
  }

  const handlePreScroll = () => {
    const el = preRef.current
    if (!el) return
    preStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32
  }

  return (
    <div className={cls('assistant-process__item', 'assistant-process__item--reasoning', live && 'is-live', !open && 'is-collapsed')}>
      <button
        type="button"
        className="assistant-process__item-head assistant-process__item-head--toggle"
        onClick={toggle}
        aria-expanded={open}
      >
        <span className="assistant-process__item-label">
          <Icon name="chevronRight" size={11} className={cls('assistant-process__chev', open && 'is-open')} />
          <Icon name="sparkles" size={12} /> 思考
        </span>
        <span className="assistant-process__item-tail">
          {text ? (
            <span className="assistant-process__meta">
              {text.length} 字 · {open ? '收起' : '展开'}
            </span>
          ) : null}
          {inProgress ? (
            <span className="assistant-process__state">
              <Spinner size={11} label="思考进行中" /> {open ? '思考中' : '进行中'}
            </span>
          ) : null}
        </span>
      </button>
      {open ? (
        text ? (
          <pre ref={preRef} className="assistant-process__text" onScroll={handlePreScroll}>{text}</pre>
        ) : (
          <div className="assistant-process__pending">正在思考…</div>
        )
      ) : null}
    </div>
  )
}

function ProcessItemView({ item, latest, running, onReasoningToggle }: { item: AssistantProcessItem; latest: boolean; running: boolean; onReasoningToggle?: (opening: boolean) => void }): JSX.Element {
  const live = latest && running
  if (item.kind === 'reasoning') {
    return <ReasoningItemView item={item} live={live} onToggle={onReasoningToggle} />
  }

  if (item.kind === 'tool') {
    const status = item.is_error ? 'error' : item.status || (item.result != null ? 'done' : 'running')
    const done = status === 'done'
    const failed = status === 'error'
    const label = failed ? '失败' : done ? '完成' : status === 'streaming' ? '准备' : '运行中'
    const tone = failed ? 'danger' : done ? 'success' : 'info'
    return (
      <div className={cls('assistant-process__item', 'assistant-process__item--tool', live && 'is-live', failed && 'is-error')}>
        <div className="assistant-process__item-head">
          <span className="assistant-process__item-label">
            <Icon name="terminal" size={12} /> {item.name || '工具调用'}
          </span>
          <Badge tone={tone} size="sm">
            {label}
          </Badge>
          {item.call_id ? <span className="assistant-process__meta mono">{item.call_id}</span> : null}
        </div>
        {item.arguments ? (
          <div className="assistant-process__block">
            <div className="assistant-process__block-label">参数</div>
            <pre className="assistant-process__text">{item.arguments}</pre>
          </div>
        ) : null}
        {item.result != null ? (
          <div className="assistant-process__block">
            <div className="assistant-process__block-label">结果</div>
            <pre className={cls('assistant-process__text', failed && 'is-error')}>{item.result || '（空）'}</pre>
          </div>
        ) : status === 'running' ? (
          <div className="assistant-process__pending">
            <Spinner size={11} label="工具执行中" /> 等待工具返回…
          </div>
        ) : null}
      </div>
    )
  }

  const text = String(item.text || '')
  return (
    <div className={cls('assistant-process__item', 'assistant-process__item--text', live && 'is-live')}>
      <div className="assistant-process__item-head">
        <span className="assistant-process__item-label">
          <Icon name="fileText" size={12} /> 阶段输出
        </span>
        {item.status === 'streaming' ? (
          <span className="assistant-process__state">
            <Spinner size={11} label="输出中" /> 输出中
          </span>
        ) : null}
      </div>
      {text ? <div className="assistant-process__md"><Markdown content={text} /></div> : <div className="assistant-process__pending">…</div>}
    </div>
  )
}

function AssistantProcessPanel({
  items,
  msgStatus,
  waitingInput,
  open,
  onToggle,
  onCancel,
  cancelling,
}: {
  items: AssistantProcessItem[]
  msgStatus?: AssistantMessage['status']
  waitingInput?: boolean
  open: boolean
  onToggle: () => void
  onCancel?: () => void
  cancelling?: boolean
}): JSX.Element {
  const running = msgStatus === 'running'
  const bodyRef = useRef<HTMLDivElement | null>(null)
  // Follow the newest step while the process body is at the bottom; if the user
  // scrolls up to read earlier thinking, leave their position alone.
  const bodyStickRef = useRef(running)
  const wasRunningRef = useRef(running)
  useEffect(() => {
    // A completed message can resume (e.g. input-required handled); re-engage
    // follow mode when it starts running again.
    if (running && !wasRunningRef.current) bodyStickRef.current = true
    wasRunningRef.current = running
  }, [running])
  const liveSignature = items
    .map((x) => [
      x.id || '', x.kind, x.status || '', x.is_error ? '1' : '0',
      String(x.text || '').length, String(x.arguments || '').length, String(x.result || '').length,
    ].join(':'))
    .join('|')
  useEffect(() => {
    if (!open) return
    const el = bodyRef.current
    if (!el || !bodyStickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [open, liveSignature])
  const handleBodyScroll = () => {
    const el = bodyRef.current
    if (!el) return
    bodyStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  }
  const handleReasoningToggle = (opening: boolean) => {
    // Expanding a block grows the body below the current position; treat it as
    // "reading", so live steps do not yank the viewport down until the user
    // returns to the bottom. Collapsing back to the bottom resumes following.
    if (opening) {
      bodyStickRef.current = false
      return
    }
    window.requestAnimationFrame(() => {
      const el = bodyRef.current
      if (el) bodyStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    })
  }
  const reasoningCount = items.filter((x) => x.kind === 'reasoning').length
  const toolCount = items.filter((x) => x.kind === 'tool').length
  const lastTool = [...items].reverse().find((x) => x.kind === 'tool' && (x.status === 'running' || x.status === 'streaming'))
  const lastItem = items[items.length - 1]
  const parts: string[] = []
  if (reasoningCount) parts.push(`思考 ${reasoningCount}`)
  if (toolCount) parts.push(`工具 ${toolCount}`)
  let title = '思考与执行过程'
  if (running) {
    if (waitingInput) title = '等待你在 DSH 中审批 / 回答…'
    else if (lastTool) title = `正在执行 ${lastTool.name || '工具'}…`
    else if (lastItem && lastItem.kind === 'reasoning' && lastItem.status === 'streaming') title = '正在思考…'
    else title = '助手思考 / 执行中…'
  }
  return (
    <section className={cls('assistant-process', running && 'is-running')} aria-label="助手思考与执行过程">
      <div className="assistant-process__head">
        <button type="button" className="assistant-process__headbtn" onClick={onToggle} aria-expanded={open}>
          <Icon name="chevronRight" size={12} className={cls('assistant-process__chev', open && 'is-open')} />
          <Icon name={running ? 'sparkles' : 'fileText'} size={13} />
          <span className="assistant-process__title">{title}</span>
          {parts.length ? <span className="assistant-process__counts">{parts.join(' · ')}</span> : <span className="assistant-process__counts">{items.length} 项</span>}
        </button>
        {running ? <Spinner size={13} label="过程更新中" /> : null}
        {onCancel ? (
          <button type="button" className="assistant-textbtn" onClick={onCancel} disabled={cancelling}>
            停止
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="assistant-process__body" ref={bodyRef} onScroll={handleBodyScroll}>
          {items.map((item, i) => (
            <ProcessItemView
              key={item.id || `${item.kind}-${i}`}
              item={item}
              latest={i === items.length - 1}
              running={running}
              onReasoningToggle={handleReasoningToggle}
            />
          ))}
          {waitingInput ? (
            <div className="assistant-process__wait">
              <Icon name="alert" size={12} /> 等待审批 / 回答后继续；处理后可点上方「我已处理，继续」。
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

function StreamSkeleton(): JSX.Element {
  return (
    <div className="assistant-loading" aria-hidden="true">
      <div className="assistant-loading__row assistant-loading__row--user">
        <Skeleton width={30} height={30} radius={9} />
        <div className="assistant-loading__bubble">
          <Skeleton width="68%" height={12} />
          <Skeleton width="42%" height={12} />
        </div>
      </div>
      <div className="assistant-loading__row">
        <Skeleton width={30} height={30} radius={9} />
        <div className="assistant-loading__bubble">
          <Skeleton width="92%" height={12} />
          <Skeleton width="78%" height={12} />
          <Skeleton width="54%" height={12} />
        </div>
      </div>
    </div>
  )
}

function Welcome(): JSX.Element {
  return (
    <div className="assistant-welcome">
      <span className="assistant-welcome__art" aria-hidden="true">
        <Icon name="sparkles" size={26} />
      </span>
      <h2 className="assistant-welcome__title">有什么可以帮你？</h2>
      <p className="assistant-welcome__desc">
        我是漫剧工坊的 AI 助手，通过 DSH Agent 调用 <code>mw_*</code> 工具做只读查询、建项目、剧本与提示词、方案与配置建议。
        资产 / 关键帧 / 视频 / 成片 / 交付的生产与删除必须由你在 8780 平台页面手动执行；AI 代跑或代删会被拒绝。
      </p>
      <div className="assistant-welcome__caps" aria-label="能力说明">
        {CAPABILITIES.map((cap) => (
          <div key={cap.title} className="assistant-cap">
            <span className="assistant-cap__icon" aria-hidden="true">
              <Icon name={cap.icon} size={15} />
            </span>
            <div className="assistant-cap__body">
              <div className="assistant-cap__title">{cap.title}</div>
              <div className="assistant-cap__desc">{cap.desc}</div>
            </div>
          </div>
        ))}
      </div>
      <div className="assistant-welcome__hint">
        <Icon name="info" size={12} /> 生产/成片/交付/删除生成的资产/关键帧/视频/成片只能由你在平台页面执行；AI 助手不会代跑或代删。18+ 内容需先完成年龄确认。
      </div>
    </div>
  )
}

export interface MessageBubbleProps {
  msg: AssistantMessage
  onRetry: () => void
  retryDisabled: boolean
  onCancel?: () => void
  cancelling?: boolean
  /** input-required：占位消息仍在「running」，但实际在等 DSH 审批/回答 */
  waitingInput?: boolean
  /** 最新一条助手消息默认展开过程，便于完成后继续回看 */
  defaultProcessOpen?: boolean
}

export function MessageBubble({
  msg,
  onRetry,
  retryDisabled,
  onCancel,
  cancelling,
  waitingInput,
  defaultProcessOpen,
}: MessageBubbleProps): JSX.Element {
  const isUser = msg.role === 'user'
  const isSystem = msg.role === 'system'
  const isError = msg.status === 'error' || Boolean(msg.error)
  const isRunningMsg = msg.status === 'running'
  const time = formatMessageTime(msg.ts)
  const errorTextOnly = msg.error && !(msg.content || '').includes(msg.error) ? msg.error : ''
  const processItems = isUser ? [] : visibleProcessItems(msg)
  const hasProcess = processItems.length > 0
  const [processOpen, setProcessOpen] = useState(Boolean(defaultProcessOpen) || msg.status === 'running')

  useEffect(() => {
    // Process items arrive a poll after the placeholder; open the live panel the
    // moment the first step appears. User collapse after that is respected.
    if (msg.status === 'running' && hasProcess) setProcessOpen(true)
  }, [msg.status, hasProcess])

  if (isSystem) {
    return (
      <div className={cls('assistant-sys', isError && 'assistant-sys--error')} role={isError ? 'alert' : 'status'}>
        <span className="assistant-sys__icon" aria-hidden="true">
          <Icon name={isError ? 'alertTriangle' : 'info'} size={13} />
        </span>
        <div className="assistant-sys__body">
          {msg.content ? <div className="assistant-sys__text">{msg.content}</div> : null}
          {errorTextOnly ? <div className="assistant-sys__err">{errorTextOnly}</div> : null}
          {!msg.content && !errorTextOnly ? <div className="assistant-sys__text">系统提示</div> : null}
          {isError ? (
            <div className="assistant-msg__actions">
              <Button size="sm" variant="ghost" icon="refresh" onClick={onRetry} disabled={retryDisabled}>
                重试
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div
      className={cls(
        'assistant-msg',
        isUser ? 'assistant-msg--user' : 'assistant-msg--assistant',
        isError && 'assistant-msg--error',
        isRunningMsg && 'assistant-msg--running',
      )}
    >
      <span
        className={cls('assistant-msg__avatar', isUser ? 'assistant-msg__avatar--user' : 'assistant-msg__avatar--assistant')}
        aria-hidden="true"
      >
        <Icon name={isUser ? 'user' : 'sparkles'} size={15} />
      </span>
      <div className="assistant-msg__main">
        <div className="assistant-msg__meta">
          <span className="assistant-msg__name">{isUser ? '我' : 'AI 助手'}</span>
          {time ? (
            <time className="assistant-msg__time" dateTime={msg.ts}>
              {time}
            </time>
          ) : null}
          {isRunningMsg ? (
            <span className="assistant-msg__state">
              {waitingInput ? (
                <>
                  <Icon name="alert" size={11} /> 等待审批 / 回答
                </>
              ) : (
                <>
                  <Icon name="loader" size={11} className="spin" /> 执行中
                </>
              )}
            </span>
          ) : null}
          {isError ? (
            <Badge tone="danger" size="sm">
              失败
            </Badge>
          ) : null}
        </div>
        {hasProcess ? (
          <AssistantProcessPanel
            items={processItems}
            msgStatus={msg.status}
            waitingInput={waitingInput}
            open={processOpen}
            onToggle={() => setProcessOpen((v) => !v)}
            onCancel={onCancel}
            cancelling={cancelling}
          />
        ) : null}
        {isUser || !hasProcess || Boolean(msg.content) || isError ? (
          <div className="assistant-msg__bubble" role={isError ? 'alert' : undefined}>
            {isUser ? (
              <>
                {msg.content}
                {msg.knowledge_refs && msg.knowledge_refs.length ? (
                  <div className="kp-msg-refs">
                    <KnowledgeRefChips refs={msg.knowledge_refs} className="kp-chips--msg" />
                  </div>
                ) : null}
              </>
            ) : msg.content ? (
              <Markdown content={msg.content} />
            ) : isRunningMsg ? (
              <div className="assistant-thinking">
                {waitingInput ? (
                  <>
                    <Icon name="alert" size={13} />
                    <span>等待你在 DSH 中审批 / 回答…</span>
                  </>
                ) : (
                  <>
                    <span className="assistant-dots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                    <span>助手思考 / 执行中…</span>
                  </>
                )}
                {onCancel ? (
                  <button type="button" className="assistant-textbtn" onClick={onCancel} disabled={cancelling}>
                    停止
                  </button>
                ) : null}
              </div>
            ) : null}
            {isRunningMsg && msg.content && !hasProcess ? (
              <div className="assistant-thinking assistant-thinking--inline">
                {waitingInput ? (
                  <>
                    <Icon name="alert" size={12} />
                    <span>请在 DSH 中处理后点上方「我已处理，继续」</span>
                  </>
                ) : (
                  <>
                    <span className="assistant-dots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                    <span>助手仍在思考 / 执行中…</span>
                  </>
                )}
                {onCancel ? (
                  <button type="button" className="assistant-textbtn" onClick={onCancel} disabled={cancelling}>
                    停止
                  </button>
                ) : null}
              </div>
            ) : null}
            {isError && errorTextOnly ? <div className="assistant-msg__error">{errorTextOnly}</div> : null}
            {isError && !msg.content && !msg.error ? <div className="assistant-msg__error">助手执行失败，未返回具体原因。</div> : null}
          </div>
        ) : null}
        {isError ? (
          <div className="assistant-msg__actions">
            <Button size="sm" variant="secondary" icon="refresh" onClick={onRetry} disabled={retryDisabled}>
              重试
            </Button>
            {retryDisabled ? <span className="assistant-msg__retry-hint">当前无法重试（执行中 / 等待审批 / DSH 未连接）</span> : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/* ------------------------------------------------- 会话历史（带批量勾选） */

interface ConversationHistoryListProps {
  items: AssistantConversationSummary[]
  activeId?: string | null
  loading?: boolean
  error?: string | null
  busy?: boolean
  selectedIds: Set<string>
  onToggle: (id: string, checked: boolean) => void
  onSelect: (id: string) => void
  onDelete: (id: string) => void
  onRetry?: () => void
}

/**
 * 与共享 `AssistantConversationList` 同样的视觉与单条交互，额外支持左侧复选框多选。
 * 单条切换 / 删除 / 内联确认保持不变；批量动作由页面顶部的 BatchBar 提供。
 */
function ConversationHistoryList({
  items,
  activeId,
  loading,
  error,
  busy,
  selectedIds,
  onToggle,
  onSelect,
  onDelete,
  onRetry,
}: ConversationHistoryListProps): JSX.Element {
  const [confirmId, setConfirmId] = useState<string | null>(null)

  if (loading && items.length === 0) {
    return (
      <div className="assistant-history-state">
        <Spinner size={16} /> 正在读取会话历史…
      </div>
    )
  }
  if (error && items.length === 0) {
    return (
      <div className="assistant-history-state assistant-history-state--error">
        <Icon name="alertTriangle" size={16} />
        <span>{error}</span>
        {onRetry ? (
          <Button size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
            重试
          </Button>
        ) : null}
      </div>
    )
  }
  if (items.length === 0) {
    return (
      <div className="assistant-history-state">
        <Icon name="history" size={16} /> 还没有历史会话，发一条消息后会自动出现在这里。
      </div>
    )
  }

  return (
    <div className="assistant-history-list" role="list" aria-label="会话历史">
      {items.map((item) => {
        const active = item.id === activeId || item.active === true
        const preview = (item.last_message || '').replace(/\s+/g, ' ').trim()
        const picked = selectedIds.has(item.id)
        return (
          <div
            key={item.id}
            role="listitem"
            className={cls('assistant-history-item', active && 'is-active')}
            style={{
              gridTemplateColumns: 'auto minmax(0, 1fr) auto',
              ...(picked ? { borderColor: 'var(--accent-border)', background: 'var(--accent-soft)' } : null),
            }}
          >
            <span
              style={{ display: 'inline-flex', alignItems: 'flex-start', paddingTop: 2 }}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Checkbox
                checked={picked}
                onChange={(checked) => onToggle(item.id, checked)}
                ariaLabel={`选择会话：${item.title || '新对话'}`}
                disabled={busy}
              />
            </span>
            <button
              type="button"
              className="assistant-history-main"
              onClick={() => onSelect(item.id)}
              disabled={busy}
              aria-current={active ? 'true' : undefined}
              title={item.title || '新对话'}
            >
              <span className="assistant-history-top">
                <span className="assistant-history-title">{item.title || '新对话'}</span>
                {active ? (
                  <Badge tone="accent" size="sm">
                    当前
                  </Badge>
                ) : null}
                {item.running ? (
                  <Badge tone={item.pending_input?.length ? 'warn' : 'success'} size="sm">
                    {item.pending_input?.length ? '等待审批' : '运行中'}
                  </Badge>
                ) : null}
              </span>
              <span className="assistant-history-preview">{preview || '暂无消息'}</span>
              <span className="assistant-history-meta">
                <span>{item.message_count} 条消息</span>
                <span>·</span>
                <span>{fmtRelative(item.updated_at)}</span>
                {item.last_role === 'user' ? <span>· 最后一条来自你</span> : null}
              </span>
            </button>
            <button
              type="button"
              className="assistant-history-delete"
              onClick={() => setConfirmId((current) => (current === item.id ? null : item.id))}
              disabled={busy}
              title="删除这个会话"
              aria-label={`删除会话：${item.title || '新对话'}`}
            >
              <Icon name="trash" size={14} />
            </button>
            {confirmId === item.id ? (
              <div className="assistant-history-confirm" role="alert">
                <span>删除这个会话？不可恢复。</span>
                <span className="assistant-history-confirm__actions">
                  <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)} disabled={busy}>
                    取消
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon="trash"
                    loading={busy}
                    onClick={() => {
                      setConfirmId(null)
                      onDelete(item.id)
                    }}
                  >
                    删除
                  </Button>
                </span>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/* -------------------------------------------------------------------- 页面 */

export function AssistantPage(): JSX.Element {
  const app = useApp()
  const { projects, projectsDemo, toast } = app
  const route = useRoute()
  useShellScope(null)

  const routePid =
    route.segments[0] === 'p' && route.segments[1]
      ? route.segments[1]
      : route.query.get('project') || route.query.get('pid') || ''

  /* ------------------------------------------------------------- 状态 */
  const [selectedPid, setSelectedPid] = useState<string>(() => routePid)
  const [messages, setMessages] = useState<AssistantMessage[]>([])
  const [dsh, setDsh] = useState<AssistantDshInfo | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [conversationTitle, setConversationTitle] = useState('新对话')
  const [conversations, setConversations] = useState<AssistantConversationSummary[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [runStatus, setRunStatus] = useState<AssistantRunStatus>('idle')
  const [pendingInput, setPendingInput] = useState<string[]>([])
  const [pendingQuestions, setPendingQuestions] = useState<AssistantPendingQuestion[]>([])
  const [turnError, setTurnError] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [pendingUser, setPendingUser] = useState<{ content: string; ts: string; refs?: AssistantKnowledgeRef[] } | null>(null)
  const [selectedKnowledge, setSelectedKnowledge] = useState<KnowledgeEntry[]>([])
  const [knowledgePickerOpen, setKnowledgePickerOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<{ error: ApiError; message: string; knowledge?: AssistantKnowledgeRef[] } | null>(null)
  const [pollError, setPollError] = useState<ApiError | null>(null)
  const [pollNonce, setPollNonce] = useState(0)
  const [cancelling, setCancelling] = useState(false)
  const [checkingInput, setCheckingInput] = useState(false)
  const [resuming, setResuming] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [selfCheckLoading, setSelfCheckLoading] = useState(false)
  const [batchDeleting, setBatchDeleting] = useState(false)
  /* ------------------------------------------------------- DSH 会话历史同步 */
  const [dshHistoryOpen, setDshHistoryOpen] = useState(false)
  const [dshSessions, setDshSessions] = useState<AssistantDshSession[]>([])
  const [dshSessionsLoading, setDshSessionsLoading] = useState(false)
  const [dshSessionsError, setDshSessionsError] = useState<ApiError | null>(null)
  const [dshSyncing, setDshSyncing] = useState(false)
  const [dshImportingId, setDshImportingId] = useState('')
  const dshHistoryReq = useRef(0)

  /* ----------------------------------------------------- 会话历史批量选择 */
  const convIds = useMemo(() => conversations.map((c) => c.id), [conversations])
  const convSel = useBatchSelection(convIds)
  const {
    selected: convSelected,
    selectedIds: convSelectedIds,
    toggle: toggleConv,
    selectAll: selectAllConvs,
    clear: clearConvSelection,
    allSelected: allConvsSelected,
    someSelected: someConvsSelected,
  } = convSel

  /* --------------------------------------------------------- 助手模型目录 */
  const assistantModels = useAssistantModels({ enabled: true, toast })

  /* -------------------------------------------------------------- refs */
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const streamRef = useRef<HTMLDivElement | null>(null)
  const stickRef = useRef(true)
  const forceScrollRef = useRef(false)
  const composingRef = useRef(false)
  const sendingRef = useRef(false)
  const bootedRef = useRef(false)
  const loadingRef = useRef(false)
  const sessionIdRef = useRef<string | null>(null)
  const conversationIdRef = useRef<string | null>(null)
  const resumeTokenRef = useRef(0)
  /** 取消 / 重置时递增：让在途的 poll / resume 结果失效，避免旧状态覆盖新状态 */
  const epochRef = useRef(0)
  /** 当前引用的技能/经验（发送时从 ref 读取，避免闭包拿到旧值） */
  const knowledgeRefsRef = useRef<KnowledgeEntry[]>([])
  /** 已处理的 `?knowledge=` 参数：路由 replace 后避免重复导入 */
  const importedKnowledgeRef = useRef('')

  useEffect(() => {
    knowledgeRefsRef.current = selectedKnowledge
  }, [selectedKnowledge])

  useEffect(() => {
    if (routePid) setSelectedPid(routePid)
  }, [routePid])

  // 从「技能与经验」页「引用到 AI 助手」跳转：/assistant?knowledge=id[,id...]
  // 解析后挂到输入框上方的引用 chips，随后 replace 掉 query（保留其它参数，
  // 不新增历史记录，刷新也不会重复导入）；同一参数只处理一次，避免循环。
  const knowledgeParam = route.query.get('knowledge') || ''
  useEffect(() => {
    const ids = Array.from(
      new Set(
        knowledgeParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ).slice(0, KNOWLEDGE_REF_MAX)
    if (!ids.length) {
      importedKnowledgeRef.current = ''
      return
    }
    if (importedKnowledgeRef.current === knowledgeParam) return
    importedKnowledgeRef.current = knowledgeParam
    const rest = new URLSearchParams(route.query)
    rest.delete('knowledge')
    const qs = rest.toString()
    navigate(qs ? `/assistant?${qs}` : '/assistant', { replace: true })
    void (async () => {
      const results = await Promise.allSettled(ids.map((id) => getKnowledge(id)))
      const fetched: KnowledgeEntry[] = []
      let failed = 0
      results.forEach((r) => {
        if (r.status === 'fulfilled' && r.value?.id) fetched.push(r.value)
        else failed += 1
      })
      if (!fetched.length) {
        toast('引用资料未找到', { tone: 'warn', detail: '所选技能/经验可能已被删除；请刷新「技能与经验」后重试' })
        return
      }
      setSelectedKnowledge((prev) => {
        const merged = [...fetched.filter((e) => !prev.some((p) => p.id === e.id)), ...prev]
        return merged.slice(0, KNOWLEDGE_REF_MAX)
      })
      const names = fetched
        .slice(0, 3)
        .map((e) => e.title)
        .join('、')
      toast(failed ? `已引用 ${fetched.length} 条（${failed} 条未找到）` : `已引用 ${fetched.length} 条技能/经验`, {
        tone: failed ? 'warn' : 'success',
        detail: `${names}${fetched.length > 3 ? ` 等 ${fetched.length} 条` : ''} · 发送消息时会一并带给助手`,
      })
    })()
  }, [knowledgeParam, route.raw, route.query, toast])

  // 真实项目列表加载完成后，清掉已失效的选中项（例如离线时误选的演示项目）
  useEffect(() => {
    if (projectsDemo || !selectedPid || projects.length === 0) return
    if (routePid && selectedPid === routePid) return
    if (projects.some((p) => p.id === selectedPid)) return
    setSelectedPid('')
  }, [projects, projectsDemo, selectedPid, routePid])

  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])

  // 卸载时让「我已处理，继续」的短轮询失效
  useEffect(() => {
    return () => {
      resumeTokenRef.current += 1
    }
  }, [])

  /* ----------------------------------------------------------- 派生状态 */
  const currentProject = useMemo(() => projects.find((p) => p.id === selectedPid) ?? null, [projects, selectedPid])

  const projectOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: '', label: '不指定项目' }]
    for (const p of projects) {
      const suffix = `${p.content_rating === 'adult' ? ' · 18+' : ''}${p.status === 'done' ? ' · 已完成' : ''}`
      opts.push({ value: p.id, label: `${p.title}${suffix}` })
    }
    if (selectedPid && !projects.some((p) => p.id === selectedPid)) {
      opts.push({ value: selectedPid, label: `${selectedPid}（未在项目列表）` })
    }
    return opts
  }, [projects, selectedPid])

  const contextText = useMemo(() => {
    if (!selectedPid) return ''
    if (!currentProject) return selectedPid
    const short = styleShortName(currentProject.style)
    return short ? `${currentProject.title} · ${short}` : currentProject.title
  }, [selectedPid, currentProject])

  const isRunning = runStatus === 'running'
  const dshConnected = Boolean(dsh?.connected)
  const dshReady = dshConnected && dsh?.assistant !== false
  const openDshUrl = assistantDshUrl(dsh)

  const dshOfflineTitle = dshConnected ? '助手通道未就绪' : 'DSH 未连接'
  const dshOfflineCode = dshConnected ? 'E_DSH_ASSISTANT' : 'E_DSH_OFFLINE'
  const dshOfflineMessage =
    (typeof dsh?.error === 'string' && dsh.error.trim()) ||
    (dshConnected ? 'DSH 已连接，但 AI 助手会话尚未就绪。' : '无法连接到 DSH Agent（默认 http://127.0.0.1:50747）。')
  const dshOfflineFix = dshConnected
    ? '请在 DSH 中启用或打开 AI 助手会话（dsh-manju-workbench 插件），然后点击「重新连接」；也可点「在 DSH 中打开」查看。'
    : '请启动 DSH 桌面端（默认 http://127.0.0.1:50747），确认 dsh-manju-workbench 插件已启用后点击「重新连接」；也可点「在 DSH 中打开」检查。'

  const hasRunningAssistant = messages.some((m) => m.role === 'assistant' && m.status === 'running')
  // 后端在 input-required 时仍保持 running=true；占位消息也可能仍为 running。
  // 只要后端仍在忙（含等待审批），就不允许发送 / 重试，并保留「停止」入口。
  const activeRunning = isRunning || hasRunningAssistant
  const backendBusy = activeRunning || runStatus === 'input-required'
  const hasContent = messages.length > 0 || pendingUser !== null || isRunning || sending
  const hasErrorMsg = messages.some((m) => m.status === 'error' || Boolean(m.error))
  const showTurnError = runStatus === 'error' && Boolean(turnError) && !hasErrorMsg
  const canRetry = !sending && !backendBusy && dshReady && !loading && !resetting
  const canSend = !loading && !sending && !backendBusy && !resetting && dshReady && input.trim().length > 0

  const inlineQuestionActive = pendingQuestions.some(
    (batch) => batch.status === 'pending' || batch.status === 'continued',
  )
  const showLoadErrorBanner = !loading && Boolean(loadError)
  const showOfflineBanner = !loading && !dshReady && (!loadError || Boolean(dsh))
  const showInputBanner = !loading && runStatus === 'input-required' && !inlineQuestionActive
  const showPollBanner = !loading && Boolean(pollError)
  const hasBanners = showLoadErrorBanner || showOfflineBanner || showInputBanner || showPollBanner || showTurnError || Boolean(sendError)

  const composerPlaceholder = loading
    ? '正在连接 AI 助手…'
    : !dshReady
      ? 'DSH 未连接：请先启动 DSH 并点击「刷新连接」；仍可先输入草稿'
      : inlineQuestionActive
        ? '请先回答上方的问题；提交后助手会自动继续'
        : runStatus === 'input-required'
          ? '请先在 DSH 中完成审批 / 回答，再点上方「我已处理，继续」…'
          : activeRunning
            ? '助手执行中… 可继续输入下一条，完成后发送'
            : '描述你想让助手分析什么，例如：只读检查当前项目还缺什么…'

  const dshBadge =
    loading && !dsh ? (
      <Badge tone="info" size="sm">
        <Icon name="loader" size={11} className="spin" /> 检测中
      </Badge>
    ) : dshReady ? (
      <Badge tone="success" size="sm" dot title={`DSH 在线 · ${dsh?.url ?? openDshUrl}`}>
        DSH 在线
      </Badge>
    ) : dshConnected ? (
      <Badge tone="warn" size="sm" dot title={dsh?.error || 'DSH 已连接，但助手通道未就绪'}>
        助手未就绪
      </Badge>
    ) : (
      <Badge tone="danger" size="sm" dot title={dsh?.error || 'DSH 未连接'}>
        DSH 离线
      </Badge>
    )

  /* ----------------------------------------------------------- 数据同步 */

  const applyTurn = useCallback((res: AssistantTurnResponse) => {
    if (res.conversation_id !== undefined) setConversationId(res.conversation_id ?? null)
    if (res.conversation_title !== undefined) setConversationTitle(res.conversation_title || '新对话')
    if (Array.isArray(res.conversations)) setConversations(res.conversations)
    if (res.session_id !== undefined) setSessionId(res.session_id)
    if (Array.isArray(res.messages)) setMessages(res.messages)
    if (res.dsh) setDsh(res.dsh)
    const status = res.status
    if (status === 'idle' || status === 'running' || status === 'input-required' || status === 'error') {
      setRunStatus(status)
    } else if (res.running === true) {
      setRunStatus('running')
    } else {
      setRunStatus('idle')
    }
    const nextPending = Array.isArray(res.pending_input)
      ? res.pending_input.filter((x): x is string => typeof x === 'string')
      : []
    setPendingInput(nextPending)
    if (Array.isArray(res.pending_questions)) {
      setPendingQuestions(res.pending_questions)
    } else if (status === 'idle' || status === 'error') {
      setPendingQuestions([])
    }
    setTurnError(status === 'error' ? res.error?.trim() || '助手执行失败，未返回具体原因' : null)
    setPollError(null)
  }, [])

  const loadConversations = useCallback(async () => {
    setHistoryLoading(true)
    setHistoryError(null)
    try {
      const res = await getAssistantConversations()
      setConversations(Array.isArray(res.items) ? res.items : [])
      if (!conversationIdRef.current && res.active_id) setConversationId(res.active_id)
    } catch (e) {
      setHistoryError(errorText(e))
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  const loadAll = useCallback(
    async (manual: boolean) => {
      if (loadingRef.current) return
      loadingRef.current = true
      if (manual) setRefreshing(true)
      else setLoading(true)
      setLoadError(null)
      setPollError(null)
      // 刷新连接会以快照为准：取消尚未结束的「我已处理，继续」短轮询
      resumeTokenRef.current += 1
      setResuming(false)
      const epoch = epochRef.current
      try {
        const [stRes, msgRes] = await Promise.allSettled([getAssistantStatus(), getAssistantMessages()])
        if (epochRef.current !== epoch) return
        const st: AssistantStatus | null = stRes.status === 'fulfilled' ? stRes.value : null
        const msg: AssistantMessagesResponse | null = msgRes.status === 'fulfilled' ? msgRes.value : null
        if (!st && !msg) {
          throw msgRes.status === 'rejected'
            ? msgRes.reason
            : stRes.status === 'rejected'
              ? stRes.reason
              : new Error('助手接口无响应')
        }
        let snapshotStatus: AssistantRunStatus = 'idle'
        let snapshotPending: string[] = []
        let snapshotQuestions: AssistantPendingQuestion[] = []
        let snapshotError: string | null = null
        if (msg) {
          if (msg.dsh) setDsh(msg.dsh)
          else if (st?.dsh) setDsh(st.dsh)
          setSessionId(msg.session_id ?? st?.session_id ?? null)
          setConversationId(msg.conversation_id ?? st?.conversation_id ?? null)
          setConversationTitle(msg.conversation_title || st?.conversation_title || '新对话')
          const msgs = Array.isArray(msg.messages) ? msg.messages : []
          setMessages(msgs)
          const running = Boolean(msg.running ?? st?.running ?? false)
          const declared = msg.status ?? st?.status
          if (declared === 'idle' || declared === 'running' || declared === 'input-required' || declared === 'error') {
            snapshotStatus = declared
          } else if (running) {
            snapshotStatus = 'running'
          } else {
            const last = [...msgs].reverse().find((m) => m.role !== 'user')
            snapshotStatus = last?.status === 'error' ? 'error' : 'idle'
          }
          snapshotPending = Array.isArray(msg.pending_input)
            ? msg.pending_input.filter((x): x is string => typeof x === 'string')
            : Array.isArray(st?.pending_input)
              ? st.pending_input
              : []
          snapshotQuestions = Array.isArray(msg.pending_questions)
            ? msg.pending_questions
            : Array.isArray(st?.pending_questions)
              ? st.pending_questions
              : []
          snapshotError =
            (typeof msg.error === 'string' && msg.error.trim()) ||
            (typeof st?.error === 'string' && st.error.trim()) ||
            null
        } else if (st) {
          if (st.dsh) setDsh(st.dsh)
          setSessionId(st.session_id ?? null)
          setConversationId(st.conversation_id ?? null)
          setConversationTitle(st.conversation_title || '新对话')
          const declared = st.status
          if (declared === 'idle' || declared === 'running' || declared === 'input-required' || declared === 'error') {
            snapshotStatus = declared
          } else {
            snapshotStatus = st.running ? 'running' : 'idle'
          }
          snapshotPending = Array.isArray(st.pending_input)
            ? st.pending_input.filter((x): x is string => typeof x === 'string')
            : []
          snapshotQuestions = Array.isArray(st.pending_questions) ? st.pending_questions : []
          snapshotError = (typeof st.error === 'string' && st.error.trim()) || null
        }
        setRunStatus(snapshotStatus)
        setPendingInput(snapshotPending)
        setPendingQuestions(snapshotQuestions)
        setTurnError(snapshotStatus === 'error' ? snapshotError || '助手执行失败，未返回具体原因' : null)
        if (!msg && msgRes.status === 'rejected') setLoadError(toApiError(msgRes.reason))
        if (snapshotStatus === 'running') {
          // 启动 / 重启轮询循环（首次加载、刷新连接、轮询中断后恢复）
          setPollNonce((n) => n + 1)
        }
      } catch (e) {
        setLoadError(toApiError(e))
      } finally {
        loadingRef.current = false
        setLoading(false)
        setRefreshing(false)
      }
    },
    [applyTurn],
  )

  useEffect(() => {
    if (bootedRef.current) return
    bootedRef.current = true
    void loadAll(false)
  }, [loadAll])

  useEffect(() => {
    if (!historyOpen) return
    void loadConversations()
    const timer = window.setInterval(() => void loadConversations(), 3500)
    return () => window.clearInterval(timer)
  }, [historyOpen, runStatus, loadConversations])

  /* -------------------------------------------------------------- 轮询 */
  useEffect(() => {
    if (runStatus !== 'running') return
    let cancelled = false
    let timer: number | undefined
    let failures = 0
    const tick = async () => {
      const epoch = epochRef.current
      try {
        const turn = await pollAssistant({
          session_id: sessionIdRef.current ?? undefined,
          conversation_id: conversationIdRef.current ?? undefined,
          wait_ms: 0,
        })
        if (cancelled || epochRef.current !== epoch) return
        failures = 0
        setPollError(null)
        applyTurn(turn)
        if (turn.status === 'running') {
          timer = window.setTimeout(() => {
            void tick()
          }, POLL_INTERVAL_MS)
        }
      } catch (e) {
        if (cancelled || epochRef.current !== epoch) return
        failures += 1
        if (failures >= MAX_POLL_FAILURES) {
          setPollError(toApiError(e))
        }
        // A transient workbench/DSH hiccup must not permanently stop the page:
        // keep retrying in the background and clear the banner after recovery.
        const delay = failures >= MAX_POLL_FAILURES ? 5000 : POLL_INTERVAL_MS
        timer = window.setTimeout(() => {
          void tick()
        }, delay)
      }
    }
    timer = window.setTimeout(() => {
      void tick()
    }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [runStatus, pollNonce, applyTurn])

  /* --------------------------------------------------------- 自动滚动 */
  useEffect(() => {
    const el = streamRef.current
    if (!el) return
    if (!hasContent && !loading) {
      // 空态：欢迎语从顶部开始展示，不自动滚到底部
      el.scrollTop = 0
      forceScrollRef.current = false
      stickRef.current = true
      setAtBottom(true)
      return
    }
    if (forceScrollRef.current || stickRef.current) {
      el.scrollTop = el.scrollHeight
      forceScrollRef.current = false
      stickRef.current = true
      setAtBottom(true)
    }
  }, [hasContent, loading, messages, pendingUser, isRunning, runStatus, pendingInput, loadError, dshReady, pollError, sendError, turnError])

  const handleStreamScroll = () => {
    const el = streamRef.current
    if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 72
    stickRef.current = near
    setAtBottom(near)
  }

  const scrollToBottom = (smooth: boolean) => {
    const el = streamRef.current
    if (!el) return
    stickRef.current = true
    setAtBottom(true)
    try {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    } catch {
      el.scrollTop = el.scrollHeight
    }
  }

  /* --------------------------------------------------- 输入框自适应高度 */
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const next = Math.min(Math.max(el.scrollHeight, 46), 168)
    el.style.height = `${next}px`
  }, [input])

  /* ----------------------------------------------------------- 发送消息 */

  const buildContext = (): AssistantChatContext => {
    const ctx: AssistantChatContext = { page: 'assistant' }
    if (selectedPid) {
      ctx.project_id = selectedPid
      ctx.project_title = currentProject?.title ?? selectedPid
    }
    return ctx
  }

  const sendMessage = async (raw: string, opts: { clearInput?: boolean; knowledge?: AssistantKnowledgeRef[] } = {}) => {
    const text = raw.trim()
    if (!text || sendingRef.current || backendBusy) return
    if (!dshReady) {
      toast('DSH 未连接，无法发送', { tone: 'warn', detail: dshOfflineMessage })
      return
    }
    // 引用技能/经验：默认取输入框上方当前选择；重试/重发时沿用原消息的引用摘要。
    const picked: AssistantKnowledgeRef[] = (opts.knowledge ?? knowledgeRefsRef.current)
      .slice(0, KNOWLEDGE_REF_MAX)
      .map((k) => ({ id: k.id, title: k.title, kind: k.kind, source: k.source }))
    sendingRef.current = true
    setSending(true)
    setSendError(null)
    setTurnError(null)
    setPollError(null)
    setPendingUser({ content: text, ts: new Date().toISOString(), refs: picked.length ? picked : undefined })
    forceScrollRef.current = true
    if (opts.clearInput) setInput('')
    const epoch = epochRef.current
    try {
      const res = await sendAssistantChat({
        message: text,
        context: buildContext(),
        knowledge_ids: picked.length ? picked.map((k) => k.id) : undefined,
        conversation_id: conversationIdRef.current ?? undefined,
        wait_ms: 0,
      })
      if (epochRef.current !== epoch) {
        setPendingUser(null)
        return
      }
      if (!Array.isArray(res.messages)) {
        // 容错：响应未带全量消息时保留本地用户消息（后续 poll 会覆盖为权威列表）
        const localUser: AssistantMessage = {
          id: `local-user-${Date.now()}`,
          role: 'user',
          content: text,
          ts: new Date().toISOString(),
          status: 'done',
          ...(picked.length ? { knowledge_refs: picked } : {}),
        }
        setMessages((prev) => [...prev, localUser])
      }
      applyTurn(res)
      setPendingUser(null)
      if (picked.length) {
        // 发送成功后清空引用选择；若发送期间用户又选了新的，则保留新的选择。
        const sentKey = picked.map((k) => k.id).join(',')
        setSelectedKnowledge((prev) => (prev.map((k) => k.id).join(',') === sentKey ? [] : prev))
      }
      if (res.status === 'error') {
        toast('助手返回错误', { tone: 'danger', detail: res.error || '请查看对话中的错误信息' })
      }
    } catch (e) {
      const err = toApiError(e)
      setPendingUser(null)
      setSendError({ error: err, message: text, knowledge: picked.length ? picked : undefined })
      // 发送失败：若输入框仍为空，把原文放回去，避免用户重打
      if (opts.clearInput) setInput((cur) => (cur.trim() ? cur : text))
      toast('发送失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
      // 发送失败常伴随 DSH / 后端状态变化：后台刷新一次连接状态，让徽标与离线卡及时更新
      void getAssistantStatus()
        .then((st) => {
          if (st?.dsh) setDsh(st.dsh)
        })
        .catch(() => undefined)
      // 409：后端认为上一回合仍在运行（例如另一标签页刚发过消息）——重新同步会话状态
      if (err.code === 'E_CONFLICT' || err.status === 409) void loadAll(true)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const handleSend = () => {
    const text = input.trim()
    if (!text || sendingRef.current || backendBusy || !dshReady) return
    void sendMessage(text, { clearInput: true })
  }

  const handleRetryLast = () => {
    if (!canRetry) {
      if (!dshReady) toast('DSH 未连接，无法重试', { tone: 'warn', detail: dshOfflineMessage })
      else if (backendBusy) toast('助手仍在执行，请先停止或等待完成', { tone: 'warn' })
      else if (sending) toast('消息发送中，请稍候', { tone: 'info' })
      return
    }
    const lastUser = [...messages].reverse().find((m) => m.role === 'user' && m.content.trim())
    if (lastUser) {
      void sendMessage(lastUser.content, { knowledge: lastUser.knowledge_refs ?? [] })
      return
    }
    if (input.trim()) {
      void sendMessage(input.trim(), { clearInput: true })
      return
    }
    toast('没有可重试的消息', { tone: 'warn', detail: '请输入内容后重新发送' })
  }

  const retryFromMessage = (index: number) => {
    if (!canRetry) {
      handleRetryLast()
      return
    }
    for (let i = Math.min(index, messages.length - 1); i >= 0; i -= 1) {
      const m = messages[i]
      if (m.role === 'user' && m.content.trim()) {
        void sendMessage(m.content, { knowledge: m.knowledge_refs ?? [] })
        return
      }
    }
    handleRetryLast()
  }

  const handleCancel = async () => {
    if (cancelling) return
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setCancelling(true)
    try {
      const res = await cancelAssistant(conversationIdRef.current ?? undefined)
      // 取消请求期间新起的 poll 结果也作废，确保随后的快照 / idle 不被旧 running 覆盖
      epochRef.current += 1
      const cancelled = Boolean(res?.cancelled)
      if (cancelled) {
        toast('已请求停止助手', { tone: 'info', detail: '等待助手确认停止；状态会自动刷新' })
      } else {
        toast('已重置运行状态（DSH 未确认取消）', { tone: 'info', detail: '若助手仍在后台执行，可稍后刷新连接查看' })
      }
      if (Array.isArray(res.messages) && res.status) {
        // cancel 响应同时带最新会话快照：立即应用，避免等待下一次轮询
        applyTurn({
          conversation_id: conversationIdRef.current ?? undefined,
          session_id: res.session_id ?? sessionIdRef.current,
          messages: res.messages,
          status: res.status,
          reply: res.reply,
          error: res.error ?? undefined,
          pending_input: res.pending_input,
          running: res.running,
          dsh: res.dsh,
        })
        if (res.status === 'running') setPollNonce((n) => n + 1)
      } else {
        // 旧后端 / 无快照：手动同步一次；若仍在运行则重启轮询循环
        try {
          const turn = await pollAssistant({
            session_id: sessionIdRef.current ?? undefined,
            conversation_id: conversationIdRef.current ?? undefined,
            wait_ms: 0,
          })
          applyTurn(turn)
          if (turn.status === 'running') setPollNonce((n) => n + 1)
        } catch {
          if (runStatus === 'running') setPollNonce((n) => n + 1)
        }
      }
    } catch (e) {
      const err = toApiError(e)
      toast('停止失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
      // epoch 已递增：重启轮询循环，避免在途 tick 被忽略后静默停摆
      if (runStatus === 'running') setPollNonce((n) => n + 1)
    } finally {
      setCancelling(false)
    }
  }

  const cancelNow = () => {
    void handleCancel()
  }

  const retryPoll = () => {
    setPollError(null)
    if (runStatus === 'running') setPollNonce((n) => n + 1)
    else void loadAll(true)
  }

  /**
   * 点击「我已处理，继续」后，后端 /poll 会先入队一次恢复等待并立即返回当前状态；
   * 插件接单、DSH 恢复执行需要几秒。这里短轮询一段时间，直到状态离开 input-required。
   */
  const runResumePolling = async () => {
    const token = ++resumeTokenRef.current
    const epoch = epochRef.current
    setResuming(true)
    try {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, POLL_INTERVAL_MS)
        })
        if (resumeTokenRef.current !== token || epochRef.current !== epoch) return
        let turn: AssistantTurnResponse
        try {
          turn = await pollAssistant({
          session_id: sessionIdRef.current ?? undefined,
          conversation_id: conversationIdRef.current ?? undefined,
          wait_ms: 0,
        })
        } catch (e) {
          if (resumeTokenRef.current !== token || epochRef.current !== epoch) return
          const err = toApiError(e)
          toast('等待 DSH 响应失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
          return
        }
        if (resumeTokenRef.current !== token || epochRef.current !== epoch) return
        applyTurn(turn)
        if (turn.status !== 'input-required') {
          if (turn.status === 'running') {
            toast('助手已恢复执行', { tone: 'info', detail: '页面会自动刷新进度' })
          } else if (turn.status === 'error') {
            toast('助手返回错误', { tone: 'danger', detail: turn.error || '请查看对话中的错误信息' })
          } else {
            toast('助手已恢复并完成', { tone: 'success' })
          }
          return
        }
      }
      if (resumeTokenRef.current === token) {
        toast('仍在等待 DSH 审批 / 回答', { tone: 'warn', detail: '请确认已在 DSH 中处理；可稍后再次点击「我已处理，继续」' })
      }
    } finally {
      if (resumeTokenRef.current === token) setResuming(false)
    }
  }

  const handleContinueInput = async () => {
    if (checkingInput || resuming) return
    const epoch = epochRef.current
    setCheckingInput(true)
    try {
      const turn = await pollAssistant({
          session_id: sessionIdRef.current ?? undefined,
          conversation_id: conversationIdRef.current ?? undefined,
          wait_ms: 0,
        })
      if (epochRef.current !== epoch) return
      applyTurn(turn)
      if (turn.status === 'input-required') {
        // 已入队恢复请求；继续短轮询等待插件接单 / DSH 恢复
        void runResumePolling()
        return
      }
      if (turn.status === 'running') {
        toast('助手已恢复执行', { tone: 'info', detail: '页面会自动刷新进度' })
      } else if (turn.status === 'error') {
        toast('助手返回错误', { tone: 'danger', detail: turn.error || '请查看对话中的错误信息' })
      } else {
        toast('已同步最新状态', { tone: 'success' })
      }
    } catch (e) {
      const err = toApiError(e)
      toast('同步状态失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setCheckingInput(false)
    }
  }

  /* -------------------------------------------------------------- 新对话 */

  const doReset = async () => {
    if (resetting) return
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setResetting(true)
    try {
      const res = await createAssistantConversation()
      epochRef.current += 1
      applyTurn(res)
      setPendingUser(null)
      setSendError(null)
      setPollError(null)
      setResetOpen(false)
      setHistoryOpen(false)
      clearConvSelection()
      stickRef.current = true
      forceScrollRef.current = true
      setAtBottom(true)
      toast('已新建会话', { tone: 'success', detail: '旧会话已保留在「会话历史」中' })
    } catch (e) {
      const err = toApiError(e)
      toast('新建会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
      // epoch 已递增：若仍在运行，重启轮询循环
      if (runStatus === 'running') setPollNonce((n) => n + 1)
    } finally {
      setResetting(false)
    }
  }

  const requestNewChat = () => {
    if (resetting || sending) return
    if (messages.length === 0 && !backendBusy && !pendingUser) {
      void doReset()
      return
    }
    setResetOpen(true)
  }

  const openHistory = () => {
    clearConvSelection()
    setHistoryOpen(true)
    void loadConversations()
  }

  const handleSelectConversation = async (id: string) => {
    if (historyBusy || resetting || sending) return
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setHistoryBusy(true)
    try {
      const res = await selectAssistantConversation(id)
      epochRef.current += 1
      applyTurn(res)
      setPendingUser(null)
      setSendError(null)
      setPollError(null)
      setTurnError(null)
      setResetOpen(false)
      setHistoryOpen(false)
      clearConvSelection()
      stickRef.current = true
      forceScrollRef.current = true
      setAtBottom(true)
      toast('已切换会话', { tone: 'success', detail: res.conversation_title || '历史会话' })
      if (res.status === 'running') setPollNonce((n) => n + 1)
    } catch (e) {
      const err = toApiError(e)
      toast('切换会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setHistoryBusy(false)
    }
  }

  const handleDeleteConversation = async (id: string) => {
    if (historyBusy) return
    epochRef.current += 1
    setHistoryBusy(true)
    try {
      const res = await deleteAssistantConversation(id)
      epochRef.current += 1
      applyTurn(res)
      setPendingUser(null)
      setSendError(null)
      setPollError(null)
      setTurnError(null)
      toggleConv(id, false)
      toast('会话已删除', { tone: 'success', detail: res.conversation_title ? `当前：${res.conversation_title}` : '' })
      if (res.status === 'running') setPollNonce((n) => n + 1)
    } catch (e) {
      const err = toApiError(e)
      toast('删除会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setHistoryBusy(false)
    }
  }

  /** 批量删除会话：后端无批量接口，用 runBatch 逐个调用删除接口（带确认与失败汇总）。 */
  const handleBatchDeleteConversations = async () => {
    if (historyBusy || batchDeleting) return
    const ids = convSelectedIds
    if (!ids.length) return
    const picked = conversations.filter((c) => convSelected.has(c.id))
    const runningCount = picked.filter((c) => c.running).length
    const names = picked
      .slice(0, 5)
      .map((c) => c.title || '新对话')
      .join('、')
    if (
      !window.confirm(
        `删除选中的 ${ids.length} 个会话？不可恢复。\n${names}${ids.length > 5 ? ' 等' : ''}${
          runningCount ? `\n其中 ${runningCount} 个正在运行，将同时请求取消。` : ''
        }`,
      )
    ) {
      return
    }
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setHistoryBusy(true)
    setBatchDeleting(true)
    try {
      const res = await runBatch(ids, (id) => deleteAssistantConversation(id), {
        keyOf: (id) => conversations.find((c) => c.id === id)?.title || id.slice(0, 12),
      })
      epochRef.current += 1
      // 逐个删除时每个成功响应都带“删除后的当前会话”；取最后一个成功响应应用即可。
      const lastOk = [...res.results].reverse().find((r): r is AssistantTurnResponse => Boolean(r))
      if (lastOk) {
        applyTurn(lastOk)
        setPendingUser(null)
        setSendError(null)
        setPollError(null)
        setTurnError(null)
        if (lastOk.status === 'running') setPollNonce((n) => n + 1)
      }
      const summary = batchSummary('删除会话', { ok: res.ok, failed: res.failed, errors: res.errors })
      toast(summary.text, {
        tone: summary.tone,
        detail:
          [summary.detail, lastOk?.conversation_title ? `当前：${lastOk.conversation_title}` : '']
            .filter(Boolean)
            .join('；') || undefined,
      })
      clearConvSelection()
      void loadConversations()
    } catch (e) {
      const err = toApiError(e)
      toast('批量删除会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setHistoryBusy(false)
      setBatchDeleting(false)
    }
  }

  const handleRefresh = () => {
    void loadAll(true)
    void assistantModels.refresh(false)
  }

  const runSelfCheck = async () => {
    if (selfCheckLoading) return
    setSelfCheckLoading(true)
    try {
      const res = await checkHealth()
      if (res.ok) {
        toast('DSH ↔ 工坊程序性自检通过', {
          tone: 'success',
          detail: `双向探针 ${res.dsh.probe?.latency_ms ?? '—'} ms · 未调用 AI、未创建会话`,
        })
      } else {
        toast('程序性自检发现异常', {
          tone: 'warn',
          detail: res.dsh.probe?.error || res.dsh.error || 'DSH 未连接',
        })
      }
    } catch (e) {
      const err = toApiError(e)
      toast('程序性自检请求失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setSelfCheckLoading(false)
    }
  }

  /* ------------------------------------------------------ DSH 会话历史同步 */

  const loadDshSessions = useCallback(async () => {
    const seq = ++dshHistoryReq.current
    setDshSessionsLoading(true)
    setDshSessionsError(null)
    try {
      const res = await listAssistantDshSessions()
      if (seq !== dshHistoryReq.current) return
      setDshSessions(Array.isArray(res.sessions) ? res.sessions : [])
    } catch (e) {
      if (seq !== dshHistoryReq.current) return
      setDshSessionsError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (seq === dshHistoryReq.current) setDshSessionsLoading(false)
    }
  }, [])

  const openDshHistory = () => {
    setDshHistoryOpen(true)
    void loadDshSessions()
  }

  const closeDshHistory = () => {
    if (dshSyncing || dshImportingId) return
    setDshHistoryOpen(false)
  }

  const handleSyncCurrentDsh = async () => {
    if (dshSyncing || dshImportingId) return
    if (!sessionIdRef.current) {
      toast('当前会话尚未关联 DSH 会话', { tone: 'warn', detail: '请从下方列表导入一个 DSH 会话，或先发送一条消息建立会话' })
      return
    }
    if (backendBusy) {
      toast('助手仍在执行，暂不能同步', { tone: 'warn', detail: '等待当前回合完成或先点「停止」' })
      return
    }
    setDshSyncing(true)
    try {
      const res = await syncAssistantDsh({ conversation_id: conversationIdRef.current ?? undefined })
      applyTurn(res)
      const stats = res.sync ?? {}
      toast('已同步 DSH 历史', {
        tone: 'success',
        detail: `${res.conversation_title || '当前会话'} · 共 ${res.messages?.length ?? 0} 条消息${stats.imported ? `（新增/更新 ${stats.imported} 条）` : ''}`,
      })
      if (res.status === 'running') setPollNonce((n) => n + 1)
      setDshHistoryOpen(false)
    } catch (e) {
      const err = toApiError(e)
      toast('同步 DSH 历史失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setDshSyncing(false)
    }
  }

  const handleImportDshSession = async (session: AssistantDshSession) => {
    if (dshImportingId || dshSyncing) return
    if (session.is_current_session && backendBusy) {
      toast('当前会话正在运行，暂不能重新导入', { tone: 'warn', detail: '等待当前回合完成或先点「停止」' })
      return
    }
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setDshImportingId(session.session_id)
    try {
      const res = await importAssistantDshConversation(session.session_id)
      epochRef.current += 1
      applyTurn(res)
      setPendingUser(null)
      setSendError(null)
      setPollError(null)
      setTurnError(null)
      setResetOpen(false)
      setHistoryOpen(false)
      setDshHistoryOpen(false)
      clearConvSelection()
      stickRef.current = true
      forceScrollRef.current = true
      setAtBottom(true)
      const stats = res.sync ?? {}
      toast(res.reused ? '已打开并同步关联会话' : '已导入 DSH 会话历史', {
        tone: 'success',
        detail: `${res.conversation_title || session.title} · ${res.messages?.length ?? 0} 条消息${res.running || stats.running ? ' · DSH 仍在运行，已开始跟踪' : ''}`,
      })
      if (res.status === 'running') setPollNonce((n) => n + 1)
    } catch (e) {
      const err = toApiError(e)
      toast('导入 DSH 会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setDshImportingId('')
    }
  }

  /* ------------------------------------------------------------ 快捷指令 */

  const fillQuick = (cmd: QuickCommand) => {
    if (cmd.needsProject && !selectedPid) {
      toast('请先选择当前项目', { tone: 'warn', detail: '项目相关指令需要先在上方「当前项目」中选择一个项目' })
      return
    }
    setInput(cmd.prompt)
    window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const len = el.value.length
      try {
        el.setSelectionRange(len, len)
      } catch {
        /* ignore */
      }
    })
  }

  const handleProjectChange = (pid: string) => {
    setSelectedPid(pid)
  }

  /* -------------------------------------------------------- 引用技能/经验 */

  const removeKnowledge = (id: string) => {
    setSelectedKnowledge((prev) => prev.filter((k) => k.id !== id))
  }

  const handleKnowledgeConfirm = (entries: KnowledgeEntry[]) => {
    setSelectedKnowledge(entries.slice(0, KNOWLEDGE_REF_MAX))
    setKnowledgePickerOpen(false)
    if (entries.length) {
      toast('已引用技能/经验', { tone: 'info', detail: `${entries.length} 条 · 发送消息时随上下文带给助手` })
    }
  }

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return
    if (e.nativeEvent.isComposing || composingRef.current) return
    e.preventDefault()
    handleSend()
  }

  /* ---------------------------------------------------------------- 渲染 */

  return (
    <div className="page assistant-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="sparkles" size={13} /> AI 助手 <span className="eyebrow__sep">/</span> 分析与计划
          </div>
          <h1 className="page-title">
            AI 助手
            <span className="page-title__badges">{dshBadge}</span>
          </h1>
          <div className="page-sub">
            分析与计划助手：通过 DSH Agent 调用 <code>mw_*</code> 工具做只读查询、新建项目、剧本与提示词、方案与配置建议。
            生产与删除（资产 / 关键帧 / 视频 / 成片 / 交付）必须由你在平台页面手动执行；AI 代跑或代删会被拒绝。
          </div>
        </div>
        <div className="page-head__actions">
          <OpenDshLink href={openDshUrl} />
          <Button
            size="sm"
            variant="ghost"
            icon="shield"
            onClick={() => void runSelfCheck()}
            loading={selfCheckLoading}
            disabled={loading || refreshing || selfCheckLoading}
            title="只做心跳 + 收件箱双向探针：不调用 AI、不发起对话、不创建会话历史"
          >
            连接自检
          </Button>
          <Button size="sm" variant="ghost" icon="refresh" onClick={handleRefresh} loading={refreshing} disabled={loading || refreshing}>
            刷新连接
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="server"
            onClick={openDshHistory}
            disabled={loading}
            title="查看 DSH 侧会话历史：同步当前会话，或把 DSH 里的对话导入为工坊会话（含你在 DSH 桌面端直接发送的消息与回复）"
          >
            DSH 历史
          </Button>
          <Button size="sm" variant="ghost" icon="history" onClick={openHistory} disabled={loading}>
            会话历史
          </Button>
          <Button size="sm" variant="secondary" icon="plus" onClick={requestNewChat} disabled={resetting || sending} title="新建会话（旧会话保留在历史中）">
            新对话
          </Button>
        </div>
      </div>

      <section className="card assistant-card" aria-label="AI 助手对话">
        {/* 上下文栏 */}
        <div className="assistant-context">
          <div className="assistant-context__left">
            <span className="assistant-context__label">
              <Icon name="folder" size={13} /> 当前项目
            </span>
            <Select
              options={projectOptions}
              value={selectedPid}
              onChange={handleProjectChange}
              size="sm"
              aria-label="当前项目上下文"
              wrapperClassName="assistant-context__select"
            />
            <span
              className={cls('assistant-context__chip', !selectedPid && 'assistant-context__chip--none')}
              title="发送消息时随请求传给助手：project_id / project_title / page"
            >
              <Icon name="link" size={12} />
              {selectedPid ? `上下文：${contextText}` : '上下文：未指定项目'}
            </span>
            {projectsDemo ? (
              <Badge tone="violet" size="sm" title="后端离线，当前项目列表为演示数据；恢复连接后自动刷新">
                演示项目
              </Badge>
            ) : null}
            {selectedPid ? (
              <Button
                size="sm"
                variant="ghost"
                icon="arrowRight"
                onClick={() => navigate(`/p/${encodeURIComponent(selectedPid)}`)}
                title="打开当前项目总览"
              >
                打开项目
              </Button>
            ) : null}
          </div>
          <div className="assistant-context__right">
            {dsh?.url ? (
              <span className="assistant-context__meta assistant-context__meta--dsh" title={`DSH：${dsh.url}`}>
                <Icon name="server" size={12} /> {dsh.url}
              </span>
            ) : null}
            <span className="assistant-context__meta" title={`当前会话：${conversationTitle || '新对话'}`}>
              <Icon name="book" size={12} /> {conversationTitle || '新对话'}
            </span>
            <span className="assistant-context__meta" title={sessionId ? `会话 ID：${sessionId}` : '尚未建立会话'}>
              <Icon name="history" size={12} /> {sessionId ? `会话 ${shortSessionId(sessionId)}` : '新会话'}
            </span>
            <span className="assistant-context__meta">{messages.length} 条消息</span>
          </div>
        </div>

        {/* 模型选择（下一条消息 / 新对话生效） */}
        <div className="assistant-modelbar" role="group" aria-label="助手模型">
          <span className="assistant-context__label">
            <Icon name="cpu" size={13} /> 模型
          </span>
          {assistantModels.error && !assistantModels.catalog ? (
            <>
              <span className="assistant-modelbar__note assistant-modelbar__note--error" title={assistantModels.error}>
                模型目录不可用
              </span>
              <Button size="sm" variant="ghost" icon="refresh" onClick={() => void assistantModels.refresh(true)}>
                重试
              </Button>
            </>
          ) : assistantModels.catalog && !assistantModels.catalog.dsh.connected ? (
            <>
              <AssistantModelSelect
                catalog={assistantModels.catalog}
                loading={assistantModels.loading}
                saving={assistantModels.saving}
                disabled
                wrapperClassName="assistant-modelbar__select"
                onChange={(value) => void assistantModels.select(value)}
                onEffortChange={(value) => void assistantModels.selectEffort(value)}
              />
              <span className="assistant-modelbar__note" title={assistantModels.catalog.dsh.error || 'DSH 未连接'}>
                DSH 离线，暂不可切换
              </span>
            </>
          ) : assistantModels.catalog &&
            assistantModels.catalog.models.length === 0 &&
            !assistantModels.catalog.selected_model ? (
            <span className="assistant-modelbar__note">DSH 未提供模型目录，使用默认模型</span>
          ) : (
            <>
              <AssistantModelSelect
                catalog={assistantModels.catalog}
                loading={assistantModels.loading}
                saving={assistantModels.saving}
                disabled={!dshReady}
                wrapperClassName="assistant-modelbar__select"
                ariaLabel="AI 助手模型（下一条消息生效）"
                onChange={(value) => void assistantModels.select(value)}
                onEffortChange={(value) => void assistantModels.selectEffort(value)}
              />
              <span className="assistant-modelbar__hint">
                {assistantModels.saving
                  ? '保存中…'
                  : assistantModels.loading && !assistantModels.catalog
                    ? '加载中…'
                    : '下一条消息生效'}
              </span>
            </>
          )}
          {assistantModels.error && assistantModels.catalog ? (
            <span className="assistant-modelbar__note assistant-modelbar__note--error" title={assistantModels.error}>
              操作失败
            </span>
          ) : null}
        </div>

        {/* 消息区 */}
        <div className="assistant-stream-wrap">
          <div
            ref={streamRef}
            className="assistant-stream"
            role="log"
            aria-live="polite"
            aria-relevant="additions text"
            aria-label="对话消息"
            aria-busy={isRunning || sending}
            tabIndex={0}
            onScroll={handleStreamScroll}
          >
            {loading ? (
              <>
                <div className="visually-hidden" role="status">
                  正在读取对话…
                </div>
                <StreamSkeleton />
              </>
            ) : hasContent ? (
              <>
                {messages.map((m, i) => (
                  <MessageBubble
                    key={m.id || `${m.role}-${i}`}
                    msg={m}
                    onRetry={() => retryFromMessage(i)}
                    retryDisabled={!canRetry}
                    onCancel={activeRunning ? cancelNow : undefined}
                    cancelling={cancelling}
                    waitingInput={runStatus === 'input-required' && !inlineQuestionActive}
                    defaultProcessOpen={i === messages.length - 1}
                  />
                ))}
                {pendingUser ? (
                  <div className="assistant-msg assistant-msg--user assistant-msg--pending">
                    <span className="assistant-msg__avatar assistant-msg__avatar--user" aria-hidden="true">
                      <Icon name="user" size={15} />
                    </span>
                    <div className="assistant-msg__main">
                      <div className="assistant-msg__meta">
                        <span className="assistant-msg__name">我</span>
                        <span className="assistant-msg__state">
                          <Icon name="loader" size={11} className="spin" /> 发送中…
                        </span>
                      </div>
                      <div className="assistant-msg__bubble">
                        {pendingUser.content}
                        {pendingUser.refs?.length ? (
                          <div className="kp-msg-refs">
                            <KnowledgeRefChips refs={pendingUser.refs} className="kp-chips--msg" />
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ) : null}
                {isRunning && !hasRunningAssistant ? (
                  <div className="assistant-msg assistant-msg--assistant assistant-msg--running">
                    <span className="assistant-msg__avatar assistant-msg__avatar--assistant" aria-hidden="true">
                      <Icon name="sparkles" size={15} />
                    </span>
                    <div className="assistant-msg__main">
                      <div className="assistant-msg__meta">
                        <span className="assistant-msg__name">AI 助手</span>
                        <span className="assistant-msg__state">
                          <Icon name="loader" size={11} className="spin" /> 执行中
                        </span>
                      </div>
                      <div className="assistant-msg__bubble">
                        <div className="assistant-thinking">
                          <span className="assistant-dots" aria-hidden="true">
                            <span />
                            <span />
                            <span />
                          </span>
                          <span>助手思考 / 执行中…</span>
                          <button type="button" className="assistant-textbtn" onClick={cancelNow} disabled={cancelling}>
                            停止
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <Welcome />
            )}
          </div>
          {!atBottom && !loading ? (
            <button type="button" className="assistant-jump" onClick={() => scrollToBottom(true)} aria-label="滚动到最新消息">
              <Icon name="chevronDown" size={13} /> 回到底部
            </button>
          ) : null}
        </div>

        <PendingQuestions
          batches={pendingQuestions}
          conversationId={conversationId}
          disabled={!dshReady || loading}
          onTurn={applyTurn}
          onError={(message) => toast('提交回答失败', { tone: 'danger', detail: message })}
        />

        {/* 可操作提示条（离线 / 审批 / 轮询中断 / 发送失败） */}
        {hasBanners ? (
          <div className="assistant-banners">
            {showLoadErrorBanner && loadError ? (
              <ErrorCard
                compact={hasContent || Boolean(dsh)}
                title={dsh ? '读取对话历史失败' : '无法连接 AI 助手后端'}
                error={{ code: loadError.code, message: loadError.message, fix: loadError.fix }}
                onRetry={handleRefresh}
                retryLabel={dsh ? '重新读取' : '重新连接'}
                actions={<OpenDshLink href={openDshUrl} />}
              />
            ) : null}
            {showOfflineBanner ? (
              <ErrorCard
                compact={hasContent}
                title={dshOfflineTitle}
                error={{ code: dshOfflineCode, message: dshOfflineMessage, fix: dshOfflineFix }}
                onRetry={handleRefresh}
                retryLabel="重新连接"
                actions={<OpenDshLink href={openDshUrl} />}
              />
            ) : null}
            {showTurnError ? (
              <ErrorCard
                compact
                title="助手执行失败"
                error={{ message: turnError ?? '助手执行失败' }}
                onRetry={handleRetryLast}
                retryLabel="重试上一条"
              />
            ) : null}
            {showInputBanner ? (
              <InlineNote tone="warn" icon="alert">
                <div className="assistant-banner__title">需要到 DSH 中审批 / 回答后才能继续</div>
                {pendingInput.length > 0 ? (
                  <div className="assistant-banner__pending">
                    待处理：
                    {pendingInput.map((p) => (
                      <span key={p} className="assistant-pending-chip">
                        {p}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="assistant-banner__text">
                  {resuming
                    ? '已请求继续，正在等待 DSH 响应…（最多约 24 秒；若仍在等待，可稍后再次点击）'
                    : '请在 DSH 中完成审批或回答（例如补充参数/确认计划），然后点击「我已处理，继续」。'}
                </div>
                <div className="assistant-banner__actions">
                  <OpenDshLink href={openDshUrl} />
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="refresh"
                    onClick={() => void handleContinueInput()}
                    loading={checkingInput || resuming}
                  >
                    {resuming ? '等待 DSH 响应…' : '我已处理，继续'}
                  </Button>
                  <Button size="sm" variant="ghost" icon="x" onClick={cancelNow} loading={cancelling}>
                    停止任务
                  </Button>
                </div>
              </InlineNote>
            ) : null}
            {showPollBanner && pollError ? (
              <InlineNote tone="danger" icon="alertTriangle">
                <div className="assistant-banner__title">状态轮询暂时中断（{pollError.code}）</div>
                <div className="assistant-banner__text">{pollError.message}。助手可能仍在执行，正在自动重试。</div>
                <div className="assistant-banner__actions">
                  <Button size="sm" variant="secondary" icon="refresh" onClick={retryPoll}>
                    继续轮询
                  </Button>
                  <Button size="sm" variant="ghost" icon="refresh" onClick={handleRefresh} loading={refreshing}>
                    刷新连接
                  </Button>
                  {backendBusy ? (
                    <Button size="sm" variant="ghost" icon="x" onClick={cancelNow} loading={cancelling}>
                      停止
                    </Button>
                  ) : null}
                </div>
              </InlineNote>
            ) : null}
            {sendError ? (
              <ErrorCard
                compact
                title="发送失败"
                error={{ code: sendError.error.code, message: sendError.error.message, fix: sendError.error.fix }}
                onRetry={
                  dshReady && !backendBusy
                    ? () => {
                        void sendMessage(sendError.message, { knowledge: sendError.knowledge ?? [] })
                      }
                    : undefined
                }
                retryLabel="重试发送"
                actions={
                  <Button size="sm" variant="ghost" icon="x" onClick={() => setSendError(null)}>
                    关闭
                  </Button>
                }
              />
            ) : null}
          </div>
        ) : null}

        {/* 快捷指令 */}
        <div className="assistant-quick" role="group" aria-label="快捷指令">
          <div className="assistant-quick__head">
            <span className="assistant-quick__label">
              <Icon name="zap" size={13} /> 快捷指令
            </span>
            <span className="assistant-quick__hint">
              点击填入输入框，可修改后发送{!selectedPid ? ' · 项目相关指令需先选择当前项目' : ''}
            </span>
          </div>
          <div className="assistant-quick__list">
            {QUICK_COMMANDS.map((cmd) => {
              const disabled = Boolean(cmd.needsProject) && !selectedPid
              return (
                <button
                  key={cmd.key}
                  type="button"
                  className="assistant-quick__chip"
                  onClick={() => fillQuick(cmd)}
                  disabled={disabled}
                  title={disabled ? '请先在上方选择当前项目' : `点击填入：${cmd.prompt}`}
                >
                  <Icon name={cmd.icon} size={13} />
                  <span>{cmd.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* 输入区 */}
        <div className="assistant-composer">
          {selectedKnowledge.length ? (
            <div className="kp-composer-refs">
              <span className="kp-composer-refs__label">
                <Icon name="book" size={12} /> 引用
              </span>
              <KnowledgeRefChips refs={selectedKnowledge} onRemove={removeKnowledge} />
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            className="input assistant-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onComposerKeyDown}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            placeholder={composerPlaceholder}
            aria-label="输入给 AI 助手的消息"
            aria-describedby="assistant-composer-hint"
            rows={1}
            maxLength={20000}
            disabled={loading}
            spellCheck={false}
          />
          <div className="assistant-composer__bar">
            <span id="assistant-composer-hint" className="assistant-composer__hint">
              <Kbd>Enter</Kbd> 发送 · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> 换行 · {input.length} 字
            </span>
            <div className="assistant-composer__actions">
              <Button
                size="md"
                variant="ghost"
                icon="book"
                onClick={() => setKnowledgePickerOpen(true)}
                disabled={loading || resetting}
                title="引用技能与经验：把选中的技能/经验正文随下一条消息带给助手（最多 8 条）"
              >
                引用技能/经验{selectedKnowledge.length ? `（${selectedKnowledge.length}）` : ''}
              </Button>
              {backendBusy ? (
                <Button size="md" variant="secondary" icon="x" onClick={cancelNow} loading={cancelling} title="停止助手执行 / 取消等待审批">
                  停止
                </Button>
              ) : null}
              <Button
                size="md"
                variant="primary"
                iconRight="arrowUpRight"
                onClick={handleSend}
                disabled={!canSend}
                loading={sending}
                title={
                  !dshReady
                    ? 'DSH 未连接，无法发送'
                    : inlineQuestionActive
                      ? '请先回答上方问题，提交后助手会自动继续'
                      : runStatus === 'input-required'
                        ? '等待 DSH 审批 / 回答中，请先处理或停止任务'
                        : backendBusy
                        ? '助手执行中，请稍候或先停止'
                        : input.trim()
                          ? '发送消息（Enter）'
                          : '请输入内容'
                }
              >
                发送
              </Button>
            </div>
          </div>
        </div>
      </section>

      <div className="visually-hidden" role="status" aria-live="polite">
        {loading
          ? '正在连接 AI 助手'
          : inlineQuestionActive
            ? '助手正在等待你在工坊内回答问题'
            : runStatus === 'input-required'
              ? '需要到 DSH 中审批或回答'
              : activeRunning
              ? '助手正在执行'
              : sending
                ? '正在发送消息'
                : ''}
      </div>

      <Modal
        open={historyOpen}
        onClose={() => {
          if (!historyBusy) {
            clearConvSelection()
            setHistoryOpen(false)
          }
        }}
        title="会话历史"
        subtitle={`共 ${conversations.length} 个会话；勾选可批量删除，切换或删除不会丢失其他会话`}
        icon="history"
        size="md"
        dismissible={!historyBusy}
        footer={
          <>
            <Button
              variant="primary"
              icon="plus"
              onClick={() => {
                setHistoryOpen(false)
                void doReset()
              }}
              disabled={resetting || historyBusy}
              loading={resetting}
            >
              新建会话
            </Button>
            <Button variant="ghost" onClick={() => setHistoryOpen(false)} disabled={historyBusy}>
              关闭
            </Button>
          </>
        }
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            marginBottom: 8,
          }}
        >
          <Checkbox
            checked={allConvsSelected}
            indeterminate={someConvsSelected && !allConvsSelected}
            onChange={(checked) => (checked ? selectAllConvs() : clearConvSelection())}
            label={`全选（${conversations.length}）`}
            ariaLabel="全选会话"
            disabled={conversations.length === 0 || historyBusy}
          />
          <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
            批量删除逐个调用删除接口；运行中的会话会同时请求取消
          </span>
        </div>
        {convSelectedIds.length > 0 ? (
          <BatchBar
            count={convSelectedIds.length}
            total={conversations.length}
            label="个会话"
            names={
              conversations
                .filter((c) => convSelected.has(c.id))
                .slice(0, 5)
                .map((c) => c.title || '新对话')
                .join('、') + (convSelectedIds.length > 5 ? ` 等 ${convSelectedIds.length} 个` : '')
            }
            actions={[
              {
                key: 'delete',
                label: '批量删除',
                icon: 'trash',
                variant: 'danger',
                onClick: handleBatchDeleteConversations,
                loading: batchDeleting,
                disabled: historyBusy || batchDeleting,
                title: '删除选中会话（不可恢复；运行中的会话会同时请求取消）',
              },
            ]}
            onClear={clearConvSelection}
            onSelectAll={selectAllConvs}
            allSelected={allConvsSelected}
            someSelected={someConvsSelected}
            sticky={false}
            hint="后端未提供批量置顶 / 归档接口，因此批量操作仅提供删除；单条切换与删除仍保留在列表中。"
          />
        ) : null}
        <ConversationHistoryList
          items={conversations}
          activeId={conversationId}
          loading={historyLoading}
          error={historyError}
          busy={historyBusy}
          selectedIds={convSelected}
          onToggle={toggleConv}
          onSelect={(id) => void handleSelectConversation(id)}
          onDelete={(id) => void handleDeleteConversation(id)}
          onRetry={() => void loadConversations()}
        />
      </Modal>

      <Modal
        open={dshHistoryOpen}
        onClose={closeDshHistory}
        title="DSH 会话历史"
        subtitle="DSH 侧会话是历史真源：可同步当前会话，或导入一个 DSH 会话为工坊会话；包含你在 DSH 桌面端直接发送的消息与回复"
        icon="server"
        size="lg"
        dismissible={!dshSyncing && !dshImportingId}
        footer={
          <>
            <Button
              variant="ghost"
              icon="refresh"
              onClick={() => void loadDshSessions()}
              loading={dshSessionsLoading}
              disabled={dshSyncing || Boolean(dshImportingId)}
            >
              刷新 DSH 列表
            </Button>
            <Button variant="ghost" onClick={closeDshHistory} disabled={dshSyncing || Boolean(dshImportingId)}>
              关闭
            </Button>
          </>
        }
      >
        <div className="dsh-history">
          <div className="dsh-history__current">
            <div className="dsh-history__current-main">
              <div className="dsh-history__current-title">
                <Icon name="server" size={13} /> 当前工坊会话
              </div>
              <div className="dsh-history__current-meta">
                {sessionId ? (
                  <>
                    已关联 DSH 会话 <code>{shortSessionId(sessionId)}</code>
                    {conversationTitle ? ` · ${conversationTitle}` : ''}
                  </>
                ) : (
                  '尚未关联 DSH 会话：可从下方列表导入一个 DSH 会话，或先发送一条消息建立新会话。'
                )}
              </div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon="refresh"
              onClick={() => void handleSyncCurrentDsh()}
              loading={dshSyncing}
              disabled={!sessionId || backendBusy || Boolean(dshImportingId)}
              title={
                !sessionId
                  ? '当前会话尚未关联 DSH 会话'
                  : backendBusy
                    ? '助手运行中，稍后再同步'
                    : '从 DSH 会话重新拉取完整历史并合并到当前会话'
              }
            >
              同步当前 DSH 历史
            </Button>
          </div>
          <div className="dsh-history__hint">
            <Icon name="info" size={12} /> 导入会创建（或复用已关联的）工坊会话并完整拉取 DSH 历史；后续消息继续同一个 DSH 会话。你在 DSH 桌面端直接聊的内容与回复也会出现在工坊 AI 助手中。
          </div>
          {dshSessionsError ? (
            <ErrorCard compact title="读取 DSH 会话列表失败" error={dshSessionsError} onRetry={() => void loadDshSessions()} />
          ) : dshSessionsLoading && dshSessions.length === 0 ? (
            <div className="dsh-history__loading">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="dsh-history__skel">
                  <Skeleton width="60%" height={14} />
                  <Skeleton width="35%" height={11} />
                </div>
              ))}
            </div>
          ) : dshSessions.length === 0 ? (
            <div className="dsh-history__empty">
              <Icon name="server" size={16} /> DSH 侧没有可导入的会话（空会话不显示）。先在 DSH 里发一条消息，再刷新。
            </div>
          ) : (
            <div className="dsh-history__list" role="list">
              {dshSessions.map((s) => {
                const importing = dshImportingId === s.session_id
                const busy = Boolean(dshImportingId) || dshSyncing
                return (
                  <div
                    key={s.session_id}
                    role="listitem"
                    className={cls('dsh-history__item', s.is_current_session && 'is-current')}
                  >
                    <div className="dsh-history__item-main">
                      <div className="dsh-history__item-title">
                        <span>{s.title}</span>
                        {s.running ? <Badge tone="info" size="sm">运行中</Badge> : null}
                        {s.is_current_session ? <Badge tone="accent" size="sm">当前会话</Badge> : null}
                        {s.linked ? <Badge tone="success" size="sm">已关联</Badge> : null}
                      </div>
                      <div className="dsh-history__item-meta">
                        <span className="mono">{shortSessionId(s.session_id)}</span>
                        {s.updated_at ? (
                          <>
                            <span className="dot">·</span>
                            <span>{fmtRelative(s.updated_at)}</span>
                          </>
                        ) : null}
                        {s.linked_conversation_title ? (
                          <>
                            <span className="dot">·</span>
                            <span>工坊：{s.linked_conversation_title}</span>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant={s.is_current_session ? 'ghost' : 'secondary'}
                      icon={s.linked ? 'arrowRight' : 'download'}
                      onClick={() => void handleImportDshSession(s)}
                      loading={importing}
                      disabled={busy || (s.is_current_session && backendBusy)}
                      title={s.linked ? '打开已关联的工坊会话并同步 DSH 历史' : '导入为新工坊会话，并拉取完整 DSH 历史'}
                    >
                      {s.linked ? '打开并同步' : '导入为新对话'}
                    </Button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={resetOpen}
        onClose={() => {
          if (!resetting) setResetOpen(false)
        }}
        title="新建会话？"
        subtitle="当前会话会保留在会话历史中"
        icon="sparkles"
        size="sm"
        dismissible={!resetting}
        footer={
          <>
            <Button variant="ghost" onClick={() => setResetOpen(false)} disabled={resetting}>
              取消
            </Button>
            <Button variant="primary" icon="plus" onClick={() => void doReset()} loading={resetting}>
              新建会话
            </Button>
          </>
        }
      >
        <div className="assistant-confirm">
          <p>
            当前会话共 {messages.length} 条消息
            {runStatus === 'input-required'
              ? '，正在等待 DSH 审批 / 回答；新建会话不会取消该等待'
              : isRunning || hasRunningAssistant
                ? '，助手正在执行中；新建会话不会停止当前任务'
                : ''}
            。
          </p>
          <p className="muted">
            新建会话不会删除当前会话；它和之前的会话都会保留在「会话历史」中，可随时切换或删除。工坊项目、产物与任务不受影响。
          </p>
        </div>
      </Modal>

      <KnowledgePicker
        open={knowledgePickerOpen}
        onClose={() => setKnowledgePickerOpen(false)}
        selected={selectedKnowledge}
        onConfirm={handleKnowledgeConfirm}
      />
    </div>
  )
}
