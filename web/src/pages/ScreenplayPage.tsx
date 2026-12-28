import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { ApiError, errorText, isApiError } from '../api/client'
import { DEMO_STYLES, isDemoProjectId } from '../api/demoData'
import {
  compilePrompts,
  deletePromptVersion,
  deleteSegment,
  generateKeyframes,
  generateVideo,
  getProject,
  getScreenplay,
  getSegmentPrompts,
  getSource,
  importScreenplaySegments,
  lintSegmentPrompt,
  listProjectJobs,
  listSegments,
  parseScreenplay,
  patchSegment,
  putScreenplay,
  putSegmentPrompt,
  putSource,
  type ScreenplaySegmentInput,
} from '../api/endpoints'
import { batchSummary, cancelJobsBatch, retryJobsBatch, runBatch } from '../api/batch'
import type {
  CompilePromptItem,
  Job,
  LintIssue,
  ProjectSummary,
  PromptLint,
  PromptVersionItem,
  ScreenplayParseApply,
  ScreenplayParsePreview,
  SegmentView,
} from '../api/types'
import { useApp } from '../state/AppContext'
import { useRoute, navigate } from '../lib/router'
import { cls, episodeCount, fmtRelative, motionLabel, styleLabel } from '../lib/format'
import { ACTIVE_JOB_STATUSES, useProjectJobs } from '../lib/jobs'
import { AUTO_CONFIRM_MAX_SEGS } from '../lib/planEngine'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorCard,
  Field,
  InlineNote,
  Modal,
  NumberInput,
  Select,
  Skeleton,
  StatusBadge,
  Tabs,
  TextInput,
  Textarea,
} from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'

const MODE_OPTIONS = [
  { value: 'ref2va', label: 'ref2va（参考生视频）' },
  { value: 'i2va', label: 'i2va（首帧图生视频）' },
  { value: 'fl2va', label: 'fl2va（首尾帧）' },
]
const MOTION_OPTIONS = [
  { value: 'dialogue', label: '对话' },
  { value: 'action', label: '动作' },
  { value: 'intimate', label: '亲密' },
  { value: 'high_dynamic', label: '高动态' },
  { value: 'hero', label: '英雄' },
  { value: 'custom', label: '自定义' },
]

const SAMPLE_SEGMENTS = JSON.stringify(
  [
    { ep: 1, seg: 1, title: '档案室的门', duration_sec: 8, motion: 'dialogue', mode: 'i2va', notes: '雨夜，档案室', dialogue: ['这扇门，昨晚是锁着的。'] },
    { ep: 1, seg: 2, title: '旧照片背面', duration_sec: 8, motion: 'dialogue', mode: 'i2va', notes: '翻到照片背面', dialogue: ['背面有字——一个名字。'] },
  ],
  null,
  2,
)

const SAMPLE_SCREENPLAY = JSON.stringify(
  {
    title: '暮色档案',
    version: 1,
    shots: [
      { index: 1, scene: '档案室', location: '档案室（夜·内）', characters: ['林夏'], dialogue: ['这扇门，昨晚是锁着的。'], note: '建立镜头' },
    ],
  },
  null,
  2,
)

interface RowEdit {
  title: string
  duration_sec: number
  mode: string
  motion: string
  notes: string
  dialogue: string
}

interface NewRow extends RowEdit {
  key: string
  ep: number
  seg: number
}

interface PromptState {
  items: PromptVersionItem[]
  selectedVersion?: number | null
}

function extractDialogue(text: string): string[] {
  const out: string[] = []
  const re = /<d>([\s\S]*?)<\/d>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text || ''))) {
    const v = m[1].trim()
    if (v) out.push(v)
  }
  return out
}

function dialogueLines(dialogue: string): string[] {
  return dialogue
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function issueList(items: LintIssue[] | undefined, tone: 'danger' | 'warn'): JSX.Element | null {
  if (!items?.length) return null
  return (
    <ul className={`lint-list lint-list--${tone}`}>
      {items.map((it, i) => (
        <li key={i}>
          <Badge tone={tone === 'danger' ? 'danger' : 'warn'} size="sm">
            {it.code ?? 'LINT'}
          </Badge>{' '}
          {it.message}
          {it.fix ? <span className="lint-list__fix"> → {it.fix}</span> : null}
        </li>
      ))}
    </ul>
  )
}

export function ScreenplayPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const pid = route.segments[1] ?? ''
  const demo = isDemoProjectId(pid)
  const focusSeg = Number(route.query.get('seg') || '0') || 0

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const [project, setProject] = useState<ProjectSummary | null>(null)
  const [segments, setSegments] = useState<SegmentView[]>([])

  const [sourceText, setSourceText] = useState('')
  const [sourceSaved, setSourceSaved] = useState('')
  const [sourceSaving, setSourceSaving] = useState(false)

  const [screenplayText, setScreenplayText] = useState('')
  const [screenplaySaved, setScreenplaySaved] = useState('')
  const [screenplaySaving, setScreenplaySaving] = useState(false)

  const [edits, setEdits] = useState<Record<string, RowEdit>>({})
  const [savingRow, setSavingRow] = useState<string | null>(null)
  const [savingAll, setSavingAll] = useState(false)
  const [newRows, setNewRows] = useState<NewRow[]>([])
  const [addingRows, setAddingRows] = useState(false)

  const [importTab, setImportTab] = useState<'segments' | 'json' | 'screenplay'>('segments')
  const [jsonText, setJsonText] = useState(SAMPLE_SEGMENTS)
  const [jsonBusy, setJsonBusy] = useState(false)
  const [jsonError, setJsonError] = useState<string | null>(null)

  const [prompts, setPrompts] = useState<Record<string, PromptState>>({})
  const [promptText, setPromptText] = useState<Record<string, string>>({})
  const [promptLint, setPromptLint] = useState<Record<string, PromptLint | null>>({})
  const [promptSaving, setPromptSaving] = useState<string | null>(null)
  const [promptDeleting, setPromptDeleting] = useState<string | null>(null)
  const [selectedPromptIds, setSelectedPromptIds] = useState<Set<string>>(new Set())
  const [compiling, setCompiling] = useState<'seg' | 'all' | 'force' | null>(null)
  const [compileError, setCompileError] = useState<ApiError | null>(null)
  const [compileSummary, setCompileSummary] = useState<string | null>(null)
  const [activeSid, setActiveSid] = useState<string>('')
  const [rightTab, setRightTab] = useState<'preview' | 'list'>('preview')
  const [promptLoading, setPromptLoading] = useState(false)

  const [parseOpen, setParseOpen] = useState(false)
  const [parseBusy, setParseBusy] = useState(false)
  const [parseError, setParseError] = useState<ApiError | null>(null)
  const [parsePreview, setParsePreview] = useState<ScreenplayParsePreview | null>(null)
  const [parseConfirm, setParseConfirm] = useState(false)
  const [parseAutoPrompts, setParseAutoPrompts] = useState(false)
  const [parseDuration, setParseDuration] = useState(8)
  const [deleteTarget, setDeleteTarget] = useState<SegmentView | null>(null)
  const [deleting, setDeleting] = useState(false)

  /* 批量选段（与「批量删除提示词」的提示词版本勾选相互独立） */
  const [batchBusy, setBatchBusy] = useState<string | null>(null)
  const segmentIds = useMemo(() => segments.map((s) => s.id), [segments])
  const batch = useBatchSelection(segmentIds)
  const selectedSegs = useMemo(() => segments.filter((s) => batch.selected.has(s.id)), [segments, batch.selected])
  const selectedSegIdSet = useMemo(() => new Set(selectedSegs.map((s) => s.id)), [selectedSegs])
  const { jobs, refresh: refreshJobs } = useProjectJobs(demo ? null : pid)
  const selectedActiveJobCount = useMemo(
    () =>
      jobs.filter(
        (j) => j.target_type === 'segment' && selectedSegIdSet.has(String(j.target_id)) && ACTIVE_JOB_STATUSES.includes(j.status),
      ).length,
    [jobs, selectedSegIdSet],
  )
  const selectedRetryableJobCount = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.target_type === 'segment' &&
          selectedSegIdSet.has(String(j.target_id)) &&
          ['failed', 'interrupted'].includes(j.status),
      ).length,
    [jobs, selectedSegIdSet],
  )
  const selectedActiveJobTargetIds = useMemo(
    () =>
      new Set(
        jobs
          .filter(
            (j) =>
              j.target_type === 'segment' &&
              selectedSegIdSet.has(String(j.target_id)) &&
              ACTIVE_JOB_STATUSES.includes(j.status),
          )
          .map((j) => String(j.target_id)),
      ),
    [jobs, selectedSegIdSet],
  )
  const allSelectedApproved = selectedSegs.length > 0 && selectedSegs.every((s) => Boolean(s.approved))

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const buildEdits = useCallback((segs: SegmentView[], promptsMap: Record<string, PromptState>, promptTexts: Record<string, string>) => {
    const out: Record<string, RowEdit> = {}
    for (const s of segs) {
      const latest = promptsMap[s.id]?.items?.[0]
      const dlg = extractDialogue(latest?.prompt_text ?? promptTexts[s.id] ?? '')
      out[s.id] = {
        title: s.title ?? '',
        duration_sec: Number(s.duration_sec ?? 8),
        mode: String(s.mode ?? 'ref2va'),
        motion: String(s.motion ?? 'dialogue'),
        notes: s.notes ?? '',
        dialogue: dlg.join('\n'),
      }
    }
    return out
  }, [])

  const load = useCallback(async () => {
    if (!pid || demo) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const [projRes, segRes, srcRes, spRes] = await Promise.allSettled([
        getProject(pid),
        listSegments(pid),
        getSource(pid),
        getScreenplay(pid),
      ])
      if (projRes.status === 'rejected') throw projRes.reason
      const proj: ProjectSummary =
        projRes.value.project ?? ({ id: pid, title: pid, profile: 'red', content_rating: 'sfw', style: 'd25_c' } as ProjectSummary)
      const segs = segRes.status === 'fulfilled' ? segRes.value : []
      const src = srcRes.status === 'fulfilled' ? srcRes.value.text ?? '' : ''
      const sp = spRes.status === 'fulfilled' ? spRes.value.screenplay ?? {} : {}
      if (!mounted.current) return
      setProject(proj)
      setSegments(segs)
      setSourceText(src)
      setSourceSaved(src)
      const spText = sp && Object.keys(sp).length ? JSON.stringify(sp, null, 2) : ''
      setScreenplayText(spText)
      setScreenplaySaved(spText)
      // load prompts
      setPromptLoading(true)
      const pm: Record<string, PromptState> = {}
      const pt: Record<string, string> = {}
      await Promise.all(
        segs.map(async (s) => {
          try {
            const res = await getSegmentPrompts(s.id)
            pm[s.id] = { items: res.items ?? [], selectedVersion: res.selected_version }
            pt[s.id] = (res.items ?? [])[0]?.prompt_text ?? ''
          } catch {
            pm[s.id] = { items: [] }
            pt[s.id] = ''
          }
        }),
      )
      if (!mounted.current) return
      setPrompts(pm)
      setPromptText(pt)
      setPromptLint({})
      setEdits(buildEdits(segs, pm, pt))
      setActiveSid((prev) => {
        if (prev && segs.some((s) => s.id === prev)) return prev
        const focus = focusSeg ? segs.find((s) => s.idx === focusSeg) : undefined
        return focus?.id ?? segs[0]?.id ?? ''
      })
      setNewRows([])
      setCompileError(null)
      setCompileSummary(null)
    } catch (e) {
      if (!mounted.current) return
      setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current) {
        setLoading(false)
        setPromptLoading(false)
      }
    }
  }, [pid, demo, focusSeg, buildEdits])

  useEffect(() => {
    void load()
  }, [load])

  useShellScope(
    project
      ? {
          profile: project.profile,
          content_rating: project.content_rating,
          style: project.style,
          scopeLabel: '剧本与分镜',
        }
      : null,
  )

  const epCount = episodeCount(project)
  const activeSeg = segments.find((s) => s.id === activeSid) ?? segments[0] ?? null
  const activeEdit = activeSeg ? edits[activeSeg.id] : undefined
  const activePrompt = activeSeg ? promptText[activeSeg.id] ?? '' : ''
  const activeLint = activeSeg ? promptLint[activeSeg.id] : undefined
  const activeVersions = activeSeg ? prompts[activeSeg.id]?.items ?? [] : []
  const promptPicks = segments
    .map((seg) => {
      const state = prompts[seg.id]
      const items = state?.items ?? []
      const version = items.find((v) => v.version === state?.selectedVersion) ?? items[0]
      return version ? { seg, version } : null
    })
    .filter((p): p is { seg: SegmentView; version: PromptVersionItem } => p !== null)
  const pickPromptBySeg = new Map(promptPicks.map((p) => [p.seg.id, p.version]))
  // 预览接口在「追加」模式下返回 replace_will_delete=0；替换会删除本集现有段，故取 existing_segments 作为警示数量。
  const replaceWillDelete = Math.max(parsePreview?.replace_will_delete ?? 0, parsePreview?.existing_segments ?? 0)

  const dirtyRows = useMemo(() => {
    return segments.filter((s) => {
      const e = edits[s.id]
      if (!e) return false
      return (
        e.title !== (s.title ?? '') ||
        Number(e.duration_sec) !== Number(s.duration_sec ?? 8) ||
        e.mode !== String(s.mode ?? 'ref2va') ||
        e.motion !== String(s.motion ?? 'dialogue') ||
        e.notes !== (s.notes ?? '')
      )
    })
  }, [segments, edits])

  const sourceDirty = sourceText !== sourceSaved
  const screenplayDirty = screenplayText !== screenplaySaved

  const toastErr = (title: string, e: unknown) => {
    const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
    app.toast(title, {
      tone: 'danger',
      detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
    })
  }

  const patchEdit = (sid: string, patch: Partial<RowEdit>) => {
    setEdits((prev) => ({ ...prev, [sid]: { ...prev[sid], ...patch } }))
  }

  const saveSource = async () => {
    setSourceSaving(true)
    try {
      const res = await putSource(pid, sourceText)
      setSourceSaved(sourceText)
      app.toast('原文已保存', { tone: 'success', detail: `${res.chars ?? sourceText.length} 字 · projects/${pid}/00_source.md` })
    } catch (e) {
      toastErr('保存原文失败', e)
    } finally {
      setSourceSaving(false)
    }
  }

  const saveRow = async (seg: SegmentView) => {
    const e = edits[seg.id]
    if (!e) return
    setSavingRow(seg.id)
    try {
      await patchSegment(seg.id, {
        title: e.title,
        duration_sec: Number(e.duration_sec),
        mode: e.mode,
        motion: e.motion,
        notes: e.notes,
      })
      app.toast(`已保存 ${seg.code}`, { tone: 'success', detail: `${e.title} · ${e.duration_sec}s · ${e.mode} · ${motionLabel(e.motion)}` })
      await load()
    } catch (err) {
      toastErr(`保存 ${seg.code} 失败`, err)
    } finally {
      setSavingRow(null)
    }
  }

  const saveAllRows = async () => {
    if (!dirtyRows.length) return
    setSavingAll(true)
    let ok = 0
    for (const seg of dirtyRows) {
      const e = edits[seg.id]
      if (!e) continue
      try {
        await patchSegment(seg.id, {
          title: e.title,
          duration_sec: Number(e.duration_sec),
          mode: e.mode,
          motion: e.motion,
          notes: e.notes,
        })
        ok += 1
      } catch (err) {
        toastErr(`保存 ${seg.code} 失败`, err)
      }
    }
    setSavingAll(false)
    if (ok) {
      app.toast(`已保存 ${ok} 段修改`, { tone: 'success', detail: '段元数据 PATCH（title/duration/mode/motion/notes）' })
      await load()
    }
  }

  const addNewRow = () => {
    const maxSeg = Math.max(0, ...segments.map((s) => (s.ep === 1 ? s.idx : 0)), ...newRows.map((r) => r.seg))
    setNewRows((prev) => [
      ...prev,
      {
        key: `new-${Date.now()}-${prev.length}`,
        ep: 1,
        seg: maxSeg + 1,
        title: `第${maxSeg + 1}段`,
        duration_sec: 8,
        mode: 'ref2va',
        motion: 'dialogue',
        notes: '',
        dialogue: '',
      },
    ])
    setImportTab('segments')
  }

  const patchNewRow = (key: string, patch: Partial<NewRow>) => {
    setNewRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  }

  const saveNewRows = async () => {
    if (!newRows.length) return
    setAddingRows(true)
    try {
      const payload: ScreenplaySegmentInput[] = newRows.map((r) => ({
        ep: r.ep,
        seg: r.seg,
        title: r.title,
        duration_sec: Number(r.duration_sec),
        mode: r.mode,
        motion: r.motion,
        notes: r.notes,
        dialogue: dialogueLines(r.dialogue),
      }))
      const res = await importScreenplaySegments(pid, payload)
      app.toast(`已新增 ${res.added} 段${res.skipped ? `（跳过已存在 ${res.skipped} 段）` : ''}`, {
        tone: 'success',
        detail: '走 POST /screenplay/import；台词写入段 meta，供提示词编译逐字校验',
      })
      setNewRows([])
      await load()
    } catch (e) {
      toastErr('新增段失败', e)
    } finally {
      setAddingRows(false)
    }
  }

  const loadJsonFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const text = await file.text()
      setJsonText(text)
      setJsonError(null)
      app.toast(`已载入 ${file.name}`, { tone: 'info', detail: `共 ${text.length} 字符；确认后点「导入段表」` })
    } catch (err) {
      setJsonError(`读取文件失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      e.target.value = ''
    }
  }

  const importFromJson = async () => {
    setJsonError(null)
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonText)
    } catch (e) {
      setJsonError(`JSON 解析失败：${e instanceof Error ? e.message : String(e)}`)
      return
    }
    const arr = Array.isArray(parsed) ? parsed : (parsed as { segments?: unknown[] })?.segments
    if (!Array.isArray(arr) || !arr.length) {
      setJsonError('需要 JSON 数组，或 {"segments":[...]} 对象；至少 1 段')
      return
    }
    setJsonBusy(true)
    try {
      const res = await importScreenplaySegments(pid, arr as ScreenplaySegmentInput[])
      app.toast(`导入完成：新增 ${res.added} 段，跳过已存在 ${res.skipped} 段`, {
        tone: 'success',
        detail: res.added
          ? `已刷新段表；提示词保存 ${res.prompts_saved ?? 0} 段${res.prompts_saved ? '（manual 版本，可直接去视频页生成）' : ''}`
          : '所有 (ep, seg) 已存在，未改动现有段（含提示词）',
      })
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setJsonError(`${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`)
    } finally {
      setJsonBusy(false)
    }
  }

  const saveScreenplay = async () => {
    setScreenplaySaving(true)
    try {
      const parsed = JSON.parse(screenplayText || '{}')
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length) {
        throw new ApiError('E_VALIDATION', '分镜 JSON 必须是非空对象（如 {title, shots:[...]}）')
      }
      const res = await putScreenplay(pid, parsed as Record<string, unknown>)
      setScreenplaySaved(screenplayText)
      app.toast('分镜 JSON 已保存', { tone: 'success', detail: `${res.shots ?? 0} shots · 00_screenplay.json` })
    } catch (e) {
      toastErr('保存分镜 JSON 失败', e)
    } finally {
      setScreenplaySaving(false)
    }
  }

  const reloadPromptFor = async (sid: string) => {
    try {
      const res = await getSegmentPrompts(sid)
      setPrompts((prev) => ({ ...prev, [sid]: { items: res.items ?? [], selectedVersion: res.selected_version } }))
      const latest = (res.items ?? [])[0]
      if (latest) setPromptText((prev) => ({ ...prev, [sid]: latest.prompt_text ?? '' }))
      return res
    } catch {
      return null
    }
  }

  const buildDialogues = (targets: SegmentView[]): Record<string, string[]> => {
    const out: Record<string, string[]> = {}
    for (const s of targets) {
      const lines = dialogueLines(edits[s.id]?.dialogue ?? '')
      if (lines.length) out[`${s.ep}-${s.idx}`] = lines
    }
    return out
  }

  /** 编译后按段回读提示词版本、文本与 lint（单段/批量编译共用）。 */
  const reloadCompiledPrompts = async (targets: SegmentView[], items: CompilePromptItem[]) => {
    const updated: Record<string, PromptState> = {}
    const texts: Record<string, string> = {}
    await Promise.all(
      targets.map(async (s) => {
        try {
          const r = await getSegmentPrompts(s.id)
          updated[s.id] = { items: r.items ?? [], selectedVersion: r.selected_version }
          texts[s.id] = (r.items ?? [])[0]?.prompt_text ?? ''
        } catch {
          /* ignore */
        }
      }),
    )
    if (!mounted.current) return
    setPrompts((prev) => ({ ...prev, ...updated }))
    setPromptText((prev) => ({ ...prev, ...texts }))
    const lintMap: Record<string, PromptLint | null> = {}
    for (const it of items) {
      if (it.lint) lintMap[it.segment_id] = it.lint
    }
    setPromptLint((prev) => ({ ...prev, ...lintMap }))
  }

  const doCompile = async (mode: 'seg' | 'all' | 'force') => {
    setCompileError(null)
    setCompileSummary(null)
    setCompiling(mode)
    try {
      const targets = mode === 'seg' ? (activeSeg ? [activeSeg] : []) : segments
      if (!targets.length) {
        app.toast('没有可编译的段', { tone: 'warn', detail: '先新增/导入段表' })
        return
      }
      const res = await compilePrompts(pid, {
        segs: mode === 'seg' && activeSeg ? [{ ep: activeSeg.ep, seg: activeSeg.idx }] : undefined,
        force: mode !== 'all',
        dialogues: buildDialogues(targets),
      })
      const items = res.items ?? []
      const fresh = items.filter((i) => !i.reused).length
      const reused = items.filter((i) => i.reused).length
      const lintErr = items.filter((i) => (i.lint?.errors?.length ?? 0) > 0).length
      setCompileSummary(`编译 ${items.length} 段：新编译 ${fresh} · 复用 ${reused} · lint 错误 ${lintErr}`)
      // reload prompts
      await reloadCompiledPrompts(targets, items)
      app.toast(`提示词编译完成：${items.length} 段`, {
        tone: lintErr ? 'warn' : 'success',
        detail: `新编译 ${fresh} · 复用 ${reused} · lint 错误 ${lintErr}；已自动选中新版本`,
      })
      if (mode === 'seg' && activeSeg) setRightTab('preview')
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setCompileError(err)
      app.toast('提示词编译失败', {
        tone: 'danger',
        detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
      })
    } finally {
      setCompiling(null)
    }
  }

  const savePrompt = async (seg: SegmentView) => {
    const text = promptText[seg.id] ?? ''
    if (!text.trim()) {
      app.toast('提示词不能为空', { tone: 'warn' })
      return
    }
    setPromptSaving(seg.id)
    try {
      const res = await putSegmentPrompt(seg.id, text, {
        dialect: String(seg.effective?.content_rating === 'adult' ? 'zh' : 'zh'),
        format: String(seg.mode ?? 'ref2va'),
        select: true,
      })
      const lint = (res as { lint?: PromptLint }).lint
      if (lint) setPromptLint((prev) => ({ ...prev, [seg.id]: lint }))
      app.toast(`已保存 ${seg.code} 提示词新版本`, {
        tone: 'success',
        detail: `v${String((res as { version?: number }).version ?? '?')} · 已选中 · lint ${lint?.ok === false ? '有错误' : '通过'}`,
      })
      await reloadPromptFor(seg.id)
    } catch (e) {
      toastErr(`保存 ${seg.code} 提示词失败`, e)
    } finally {
      setPromptSaving(null)
    }
  }

  const doDeletePromptVersion = async (seg: SegmentView, v: PromptVersionItem) => {
    if (isDemoProjectId(pid)) return
    if (!window.confirm(`删除 ${seg.code} 提示词 v${v.version}？\n\n若它是当前选中版本，会自动选最新剩余版本；相关视频/成片会标记为待重跑。该操作不可恢复。`)) return
    setPromptDeleting(v.id)
    try {
      await deletePromptVersion(seg.id, v.id, true)
      app.toast(`已删除 ${seg.code} 提示词 v${v.version}`, { tone: 'success', detail: '版本记录已删除' })
      await reloadPromptFor(seg.id)
    } catch (e) {
      toastErr(`删除 ${seg.code} 提示词版本失败`, e)
    } finally {
      setPromptDeleting(null)
    }
  }

  const doDeleteSelectedPromptVersions = async () => {
    if (isDemoProjectId(pid)) return
    const ids = [...selectedPromptIds]
    if (!ids.length) return
    if (!window.confirm(`批量删除选中的 ${ids.length} 个当前提示词版本？\n\n若包含当前选中版本，会自动切到最新剩余版本；相关视频/成片标为待重跑。不可恢复。`)) return
    setPromptDeleting('batch')
    let ok = 0
    const errors: string[] = []
    const touched = new Set<string>()
    try {
      for (const id of ids) {
        const target = promptPicks.find((p) => p.version.id === id)
        if (!target) {
          errors.push(`${id.slice(-8)}: 找不到所属段`)
          continue
        }
        try {
          await deletePromptVersion(target.seg.id, id, true)
          touched.add(target.seg.id)
          ok += 1
        } catch (e) {
          errors.push(`${id.slice(-8)}: ${errorText(e)}`)
        }
      }
      app.toast(`批量删除提示词版本：成功 ${ok}，失败 ${errors.length}`, {
        tone: errors.length ? 'warn' : 'success',
        detail: errors.length ? errors.slice(0, 3).join('；') : '版本记录已删除',
      })
      setSelectedPromptIds(new Set())
      for (const sid of touched) await reloadPromptFor(sid)
    } finally {
      setPromptDeleting(null)
    }
  }

  const doLint = async (seg: SegmentView) => {
    setPromptSaving(seg.id)
    try {
      const res = await lintSegmentPrompt(seg.id, promptText[seg.id] ?? '')
      setPromptLint((prev) => ({ ...prev, [seg.id]: res }))
      app.toast(`Lint ${seg.code}：${res.ok ? '通过' : `错误 ${res.errors?.length ?? 0}`}`, {
        tone: res.ok ? 'success' : 'warn',
        detail: `警告 ${res.warns?.length ?? 0} · ${String(res.stats?.chars ?? '')} 字`,
      })
    } catch (e) {
      toastErr(`Lint ${seg.code} 失败`, e)
    } finally {
      setPromptSaving(null)
    }
  }

  const doParsePreview = async () => {
    if (!sourceText.trim()) {
      app.toast('原文为空', { tone: 'warn', detail: '先在左侧粘贴/填写原文或剧本，再解析段表' })
      return
    }
    setParseOpen(true)
    setParseBusy(true)
    setParseError(null)
    setParsePreview(null)
    setParseConfirm(false)
    try {
      const res = (await parseScreenplay(pid, {
        text: sourceText,
        apply: false,
        ep: 1,
        default_duration: parseDuration,
      })) as ScreenplayParsePreview
      setParsePreview(res)
      if (!res.segments?.length) {
        setParseError(new ApiError('E_PARSE_EMPTY', '未解析出任何段', { fix: '检查原文格式（按行/空行/场景/台词）；可直接用「从 JSON 导入段表」或手填' }))
      }
    } catch (e) {
      setParseError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setParseBusy(false)
    }
  }

  const doParseApply = async (replace: boolean) => {
    if (!parsePreview) return
    setParseBusy(true)
    setParseError(null)
    try {
      const res = (await parseScreenplay(pid, {
        text: sourceText,
        apply: true,
        replace,
        // 替换时不能替用户默认确认：只有勾选「我了解替换会删除…」才传 confirm:true，
        // 否则后端会按规则拒绝（已有选帧/视频的段需 confirm）并返回 E_CONFIRM_REQUIRED。
        confirm: replace ? parseConfirm : undefined,
        auto_prompts: parseAutoPrompts,
        ep: 1,
        default_duration: parseDuration,
      })) as ScreenplayParseApply
      setParseOpen(false)
      app.toast(replace ? `已替换本集段表：删除 ${res.deleted ?? 0} 段，新增 ${res.added ?? 0} 段` : `已解析并追加 ${res.added ?? 0} 段`, {
        tone: 'success',
        detail: `段表已刷新${res.prompts_compiled ? ` · 自动编译提示词 ${res.prompts_compiled} 段` : ''}；旧段/旧提示词按规则保留`,
      })
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setParseError(err)
      if (err.code === 'E_CONFIRM_REQUIRED') {
        setParseConfirm(false)
      }
    } finally {
      setParseBusy(false)
    }
  }

  const doDeleteSegment = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await deleteSegment(deleteTarget.id, true)
      app.toast(`已删除段 ${deleteTarget.code}`, { tone: 'success', detail: '段记录已删除；提示词/关键帧/视频产物按后端规则保留或解绑' })
      setDeleteTarget(null)
      await load()
    } catch (e) {
      toastErr(`删除 ${deleteTarget.code} 失败`, e)
    } finally {
      setDeleting(false)
    }
  }

  /* ------------------------------------------------------------ 批量操作（选中段） */
  const fetchSelectedJobs = async (statuses: string[]): Promise<Job[]> => {
    let fresh: Job[] = jobs
    try {
      fresh = await listProjectJobs(pid, { limit: 300 })
    } catch {
      fresh = jobs
    }
    const ids = new Set(selectedSegs.map((s) => s.id))
    return fresh.filter((j) => j.target_type === 'segment' && ids.has(String(j.target_id)) && statuses.includes(j.status))
  }

  const segCodeOfJob = (job: Job): string => {
    const seg = segments.find((s) => s.id === String(job.target_id))
    return seg?.code ?? String(job.target_id ?? '').slice(-8)
  }

  const jobLines = (list: Job[], limit = 8): string => {
    const lines = list.slice(0, limit).map((j) => `${segCodeOfJob(j)} · ${j.stage} · ${j.status}${j.cancel_requested_at ? '（取消中）' : ''}`)
    if (list.length > limit) lines.push(`… 共 ${list.length} 个`)
    return lines.join('\n')
  }

  const batchCompile = async () => {
    if (!selectedSegs.length || batchBusy) return
    const targets = selectedSegs
    const codes = targets.map((s) => s.code).join('、')
    const risky = targets.length > AUTO_CONFIRM_MAX_SEGS || targets.some((s) => Boolean(s.selected?.clip_id))
    if (risky) {
      const staleHint = targets.some((s) => Boolean(s.selected?.clip_id))
        ? '\n\n所选段中已有已选视频：编译新提示词后，相关视频/成片会标记为待重跑（旧版保留）。'
        : ''
      if (!window.confirm(`为选中的 ${targets.length} 段批量编译提示词（新版本）？\n\n${codes}${staleHint}\n\n将按当前台词逐字编译并自动选中新版本；旧版保留。`)) return
    }
    setBatchBusy('compile')
    setCompileError(null)
    setCompileSummary(null)
    try {
      const res = await compilePrompts(pid, {
        segs: targets.map((s) => ({ ep: s.ep, seg: s.idx })),
        force: true,
        dialogues: buildDialogues(targets),
      })
      const items = res.items ?? []
      const fresh = items.filter((i) => !i.reused).length
      const reused = items.filter((i) => i.reused).length
      const lintErr = items.filter((i) => (i.lint?.errors?.length ?? 0) > 0).length
      setCompileSummary(`批量编译 ${items.length} 段：新编译 ${fresh} · 复用 ${reused} · lint 错误 ${lintErr}`)
      await reloadCompiledPrompts(targets, items)
      app.toast(`批量编译完成：${items.length} 段`, {
        tone: lintErr ? 'warn' : 'success',
        detail: `新编译 ${fresh} · 复用 ${reused} · lint 错误 ${lintErr}；已自动选中新版本；旧版保留`,
        scope: codes,
      })
      if (activeSeg && targets.some((s) => s.id === activeSeg.id)) setRightTab('preview')
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setCompileError(err)
      app.toast('批量编译提示词失败（未写入新版本）', {
        tone: 'danger',
        detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
      })
    } finally {
      setBatchBusy(null)
    }
  }

  const batchGenerateKeyframes = async () => {
    if (!selectedSegs.length || batchBusy) return
    const targets = selectedSegs.filter((s) => !selectedActiveJobTargetIds.has(s.id))
    const skippedActive = selectedSegs.length - targets.length
    if (!targets.length) {
      app.toast('所选段均在排队/运行中', {
        tone: 'info',
        detail: '生成会跳过已有排队/运行任务的段；如需取消请用「取消生成」，或等待当前任务结束后再生成。',
      })
      return
    }
    const codes = targets.map((s) => s.code).join('、')
    const allHaveKf = targets.every((s) => Boolean(s.selected?.keyframe_id))
    if (targets.length > AUTO_CONFIRM_MAX_SEGS) {
      if (
        !window.confirm(
          `为选中的 ${targets.length} 段批量生成关键帧？${skippedActive ? `（另有 ${skippedActive} 段正在排队/运行，已跳过）` : ''}\n\n${codes}\n\n${
            allHaveKf
              ? '所选段均已有首帧：将强制重出新版本并设为当前（旧版保留）。'
              : '缺失首帧的段将生成关键帧；已有首帧的段复用已有任务、不重复占用。'
          }\n单卡串行；超过自动确认上限 ${AUTO_CONFIRM_MAX_SEGS} 段需确认。`,
        )
      )
        return
    }
    setBatchBusy('keyframes')
    try {
      const body: Parameters<typeof generateKeyframes>[1] & { segment_ids: string[] } = {
        segment_ids: targets.map((s) => s.id),
        segs: targets.map((s) => ({ ep: s.ep, seg: s.idx })),
        force: allHaveKf,
        confirm: true,
      }
      const res = await generateKeyframes(pid, body)
      app.toast(`已受理：生成 ${targets.length} 段关键帧`, {
        tone: 'success',
        detail: `${codes}${skippedActive ? `（跳过排队/运行中 ${skippedActive} 段）` : ''} · ${res.message ?? `${res.job_ids?.length ?? 0} 个任务已入队`}${res.reused ? '（复用已有任务）' : ''}${allHaveKf ? ' · 强制重出' : ''} · 旧版保留`,
        scope: res.run_id ? `run ${res.run_id}` : undefined,
      })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      toastErr('批量生成关键帧失败（未提交）', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const batchGenerateVideo = async () => {
    if (!selectedSegs.length || batchBusy) return
    const targets = selectedSegs.filter((s) => !selectedActiveJobTargetIds.has(s.id))
    const skippedActive = selectedSegs.length - targets.length
    if (!targets.length) {
      app.toast('所选段均在排队/运行中', {
        tone: 'info',
        detail: '生成会跳过已有排队/运行任务的段；如需取消请用「取消生成」，或等待当前任务结束后再生成。',
      })
      return
    }
    const codes = targets.map((s) => s.code).join('、')
    const allHaveClip = targets.every((s) => Boolean(s.selected?.clip_id))
    if (targets.length > AUTO_CONFIRM_MAX_SEGS || allHaveClip) {
      if (
        !window.confirm(
          `为选中的 ${targets.length} 段批量生成视频？${skippedActive ? `（另有 ${skippedActive} 段正在排队/运行，已跳过）` : ''}\n\n${codes}\n\n${
            allHaveClip
              ? '所选段均已有视频：将强制重出（新版本为候选，旧版保留，当前版本不变）。'
              : '缺失视频的段将入队生成；已有视频的段复用已有任务/不重复占用。'
          }\n单卡串行；旧版保留。`,
        )
      )
        return
    }
    setBatchBusy('video')
    try {
      const res = await generateVideo(pid, {
        segment_ids: targets.map((s) => s.id),
        segments: targets.map((s) => s.code),
        mode: 'continue',
        force: allHaveClip,
        confirm: true,
      })
      app.toast(`已受理：生成 ${targets.length} 段视频`, {
        tone: 'success',
        detail: `${codes}${skippedActive ? `（跳过排队/运行中 ${skippedActive} 段）` : ''} · ${res.message ?? `${res.job_ids?.length ?? 0} 个任务已入队`}${res.reused ? '（复用已有任务）' : ''}${allHaveClip ? ' · 强制重出（候选版本）' : ''} · 旧版保留`,
        scope: res.run_id ? `run ${res.run_id}` : undefined,
      })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_VALIDATION') {
        app.toast('批量生成视频未提交', {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}。可先「批量编译提示词」，或到资产页生成/选择参考图。`,
        })
      } else {
        toastErr('批量生成视频失败（未提交）', e)
      }
    } finally {
      setBatchBusy(null)
    }
  }

  const batchCancelJobs = async () => {
    if (!selectedSegs.length || batchBusy) return
    const targets = selectedSegs
    setBatchBusy('cancel')
    try {
      const active = await fetchSelectedJobs(ACTIVE_JOB_STATUSES)
      if (!active.length) {
        app.toast('没有可取消的任务', {
          tone: 'info',
          detail: `选中 ${targets.length} 段当前没有排队/提交中/运行中的任务（可能已完成或尚未提交）`,
        })
        await refreshJobs()
        return
      }
      if (
        !window.confirm(
          `取消选中段当前的 ${active.length} 个排队/运行中任务？\n\n${jobLines(active)}\n\n排队任务立即取消；运行中任务会请求中断 ComfyUI（需等待确认）；旧版保留。`,
        )
      )
        return
      const res = await cancelJobsBatch(
        active.map((j) => j.id),
        { confirm: true },
      )
      app.toast(`批量取消：已取消 ${res.cancelled} 个任务`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: `请求中断 ${res.requested} · 跳过 ${res.skipped?.length ?? 0} · 失败 ${res.errors.length}${
          res.errors.length ? `（${res.errors.slice(0, 2).map((e) => e.error).join('；')}）` : ''
        } · 旧版保留`,
      })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      toastErr('批量取消任务失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const batchRetryJobs = async () => {
    if (!selectedSegs.length || batchBusy) return
    const targets = selectedSegs
    setBatchBusy('retry')
    try {
      const retryable = await fetchSelectedJobs(['failed', 'interrupted'])
      if (!retryable.length) {
        app.toast('没有可重试的失败任务', {
          tone: 'info',
          detail: `选中 ${targets.length} 段当前没有 failed/interrupted 任务；已取消的任务可重新生成，或到运行中心查看。`,
        })
        await refreshJobs()
        return
      }
      if (
        retryable.length > AUTO_CONFIRM_MAX_SEGS &&
        !window.confirm(
          `重试选中段的 ${retryable.length} 个失败/中断任务？\n\n${jobLines(retryable)}\n\n每个任务会新建 queued job（旧任务/旧版保留）；单卡串行。`,
        )
      )
        return
      const res = await retryJobsBatch(
        retryable.map((j) => j.id),
        { confirm: true },
      )
      app.toast(`批量重试：成功 ${res.retried} 个`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: `跳过 ${res.skipped?.length ?? 0} · 失败 ${res.errors.length}${
          res.errors.length ? `（${res.errors.slice(0, 2).map((e) => e.error).join('；')}）` : ''
        } · 旧版保留`,
      })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      toastErr('批量重试失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const batchApproveSegs = async () => {
    if (!selectedSegs.length || batchBusy) return
    const targets = selectedSegs
    const codes = targets.map((s) => s.code).join('、')
    const unapprove = allSelectedApproved
    if (
      !window.confirm(
        unapprove
          ? `取消通过选中的 ${targets.length} 段？\n\n${codes}\n\n将 PATCH approved=false（清除通过标记/时间/操作人）；不删除任何产物。`
          : `标记通过选中的 ${targets.length} 段？\n\n${codes}\n\n将 PATCH approved=true（后端自动置 status=done 并清除 stale 标记）；不占 GPU、不删除版本。`,
      )
    )
      return
    setBatchBusy('approve')
    try {
      const res = await runBatch(
        targets,
        (seg) => patchSegment(seg.id, unapprove ? { approved: false } : { approved: true }),
        { keyOf: (seg) => seg.code, concurrency: 3 },
      )
      const summary = batchSummary(unapprove ? '取消通过' : '标记通过', res)
      app.toast(summary.text, { tone: summary.tone, detail: summary.detail ?? codes })
      if (res.ok > 0) await load()
    } catch (e) {
      toastErr('批量标记通过失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const batchDeleteSegments = async () => {
    if (!selectedSegs.length || batchBusy) return
    const targets = selectedSegs
    const codes = targets.map((s) => s.code).join('、')
    if (
      !window.confirm(
        `批量删除选中的 ${targets.length} 个段？\n\n${codes}\n\n段记录会删除；提示词/关键帧/视频产物按后端规则保留或解绑；不可恢复。`,
      )
    )
      return
    setBatchBusy('delete')
    try {
      const res = await runBatch(targets, (seg) => deleteSegment(seg.id, true), { keyOf: (seg) => seg.code })
      const summary = batchSummary('批量删除段', res)
      app.toast(summary.text, { tone: summary.tone, detail: summary.detail ?? '段记录已删除；旧产物按后端规则保留/解绑' })
      const deletedIds = new Set(targets.map((s) => s.id))
      setSelectedPromptIds((prev) => new Set([...prev].filter((id) => !promptPicks.some((p) => deletedIds.has(p.seg.id) && p.version.id === id))))
      batch.clear()
      await load()
    } catch (e) {
      toastErr('批量删除段失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  /* ------------------------------------------------------------ 渲染 */
  if (demo) {
    return (
      <div className="page screenplay-page">
        <div className="page-head">
          <div>
            <div className="eyebrow">
              <Icon name="book" size={13} /> 剧本与分镜
            </div>
            <h1 className="page-title">剧本与分镜</h1>
            <div className="page-sub">演示项目为只读演示数据；请打开真实项目或从项目列表「导入旧项目」。</div>
          </div>
          <div className="page-head__actions">
            <Button size="sm" variant="secondary" icon="arrowLeft" onClick={() => navigate('/')}>
              项目列表
            </Button>
            <Button size="sm" variant="primary" icon="upload" onClick={() => navigate('/')}>
              去导入旧项目
            </Button>
          </div>
        </div>
        <div className="card">
          <EmptyState
            icon="book"
            title="演示项目不含真实原文/段表数据"
            description="「暮色档案」等演示项目仅用于展示总览与 Combo Studio。真实项目（新建或导入旧项目）可在此编辑原文、段表、分镜 JSON，并编译/编辑/校验提示词。"
            action={
              <Button variant="primary" icon="folder" onClick={() => navigate('/')}>
                返回项目列表（可导入旧项目）
              </Button>
            }
            secondary={
              <Button variant="secondary" icon="home" onClick={() => navigate('/p/p_dusk_archive')}>
                回演示项目总览
              </Button>
            }
          />
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="page screenplay-page">
        <div className="page-head">
          <div>
            <Skeleton width={140} height={12} />
            <div style={{ height: 8 }} />
            <Skeleton width={260} height={30} />
          </div>
        </div>
        <div className="screenplay-grid">
          <Skeleton height={420} radius={12} />
          <Skeleton height={420} radius={12} />
          <Skeleton height={420} radius={12} />
        </div>
      </div>
    )
  }

  if (error || !project) {
    return (
      <div className="page">
        <ErrorCard
          title="无法加载剧本与分镜"
          error={error ?? { message: '项目数据缺失' }}
          onRetry={() => void load()}
          actions={
            <Button size="sm" variant="ghost" icon="arrowLeft" onClick={() => navigate('/')}>
              返回项目列表
            </Button>
          }
        />
      </div>
    )
  }

  const activeIndex = segments.findIndex((s) => s.id === activeSid)
  const activePromptState = activeSeg ? prompts[activeSeg.id] : undefined

  return (
    <div className="page screenplay-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="book" size={13} /> 剧本与分镜
            <span className="eyebrow__sep">/</span>
            {project.title}
          </div>
          <h1 className="page-title">
            剧本与分镜
            <span className="page-title__badges">
              <Badge tone="neutral">{styleLabel(DEMO_STYLES, project.style)}</Badge>
              <Badge tone="neutral">{epCount} 集 · {segments.length} 段</Badge>
              {sourceDirty ? <Badge tone="accent">原文未保存</Badge> : null}
              {dirtyRows.length > 0 ? <Badge tone="accent">段表 {dirtyRows.length} 段未保存</Badge> : null}
            </span>
          </h1>
          <div className="page-sub">
            原文 → 段表（标题/时长/模式/motion/台词/notes）→ 提示词编译（逐字台词 + lint）→ 自动进入资产/关键帧/视频阶段。原文与产物仅存本机。
          </div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => void load()} disabled={loading}>
            刷新
          </Button>
          <Button size="sm" variant="secondary" icon="home" onClick={() => navigate(`/p/${pid}`)}>
            项目总览
          </Button>
          <Button size="sm" variant="secondary" icon="image" onClick={() => navigate(`/p/${pid}/assets`)}>
            资产与关键帧
          </Button>
        </div>
      </div>

      <div className="screenplay-grid">
        {/* 左：原文 */}
        <aside className="card sp-source" aria-label="原文">
          <div className="sp-card-head">
            <div>
              <h2>
                <Icon name="fileText" size={15} /> 原文 / 剧本
              </h2>
              <div className="sp-card-sub">
                <code>00_source.md</code> · {sourceText.length} 字 · {sourceDirty ? '有未保存修改' : '已保存'}
              </div>
            </div>
            <Button
              size="sm"
              variant={sourceDirty ? 'primary' : 'secondary'}
              icon="save"
              onClick={() => void saveSource()}
              loading={sourceSaving}
              disabled={!sourceDirty}
            >
              保存原文
            </Button>
          </div>
          <Textarea
            value={sourceText}
            onChange={(e) => setSourceText(e.target.value)}
            placeholder="粘贴小说原文或剧本（可稍后保存）；此处仅保存在本机 projects/<pid>/00_source.md，不联网。"
            className="sp-source__textarea"
            spellCheck={false}
          />
          <div className="sp-source__foot">
            <div className="sp-source__parse">
              <div className="sp-source__parse-row">
                <span className="muted">解析默认时长</span>
                <NumberInput
                  value={parseDuration}
                  min={4}
                  max={15}
                  step={1}
                  suffix="s"
                  onChange={(n) => setParseDuration(Math.max(2, Math.min(15, n)))}
                  aria-label="解析默认时长"
                />
                <Button size="sm" variant="primary" icon="sparkles" onClick={() => void doParsePreview()} loading={parseBusy}>
                  从原文解析段表
                </Button>
              </div>
              <div className="sp-source__parse-hint">
                先预览（不写库）→ 确认后追加或替换本集段表；台词写入 <code>meta.dialogue</code>，供提示词编译逐字校验。
              </div>
            </div>
            <InlineNote tone="info">
              原文不直接参与提示词编译；请把拆好的段/台词写入右侧段表（可「从原文解析」「从 JSON 导入」或手填），编译时会逐字校验台词。
            </InlineNote>
            <div className="sp-source__tip">
              <Icon name="info" size={12} /> 保存后写 events（source.updated）；可在「分镜 JSON」页签维护 <code>00_screenplay.json</code>。
            </div>
          </div>
        </aside>

        {/* 中：段表 */}
        <section className="card sp-segments" aria-label="段表">
          <div className="sp-card-head">
            <div>
              <h2>
                <Icon name="list" size={15} /> 段表
                <span className="sp-card-sub sp-card-sub--inline">{segments.length} 段 · 第 1 集</span>
              </h2>
              <div className="sp-card-sub">改标题/时长/模式/motion/notes → 保存（PATCH）；新增段 → POST /screenplay/import（可带台词）</div>
            </div>
            <div className="sp-seg-actions">
              <Button size="sm" variant="ghost" icon="plus" onClick={addNewRow}>
                新增段
              </Button>
              <Button
                size="sm"
                variant={dirtyRows.length ? 'primary' : 'secondary'}
                icon="save"
                onClick={() => void saveAllRows()}
                loading={savingAll}
                disabled={!dirtyRows.length}
              >
                保存修改{dirtyRows.length ? `（${dirtyRows.length}）` : ''}
              </Button>
            </div>
          </div>

          <div className="sp-seg-tabs">
            <Tabs
              variant="underline"
              ariaLabel="段表编辑方式"
              value={importTab}
              onChange={(v) => setImportTab(v as 'segments' | 'json' | 'screenplay')}
              items={[
                { key: 'segments', label: '段表编辑', icon: 'list', count: segments.length + newRows.length },
                { key: 'json', label: '从 JSON 导入段表', icon: 'upload' },
                { key: 'screenplay', label: '分镜 JSON', icon: 'fileText' },
              ]}
            />
          </div>

          {importTab === 'segments' ? (
            <div className="sp-pick-head">
              <Checkbox
                checked={segments.length > 0 && batch.allSelected}
                indeterminate={batch.someSelected && !batch.allSelected}
                disabled={!segments.length}
                onChange={(checked) => {
                  if (checked) batch.selectAll()
                  else batch.clear()
                }}
                label={`全选段表（${segments.length}）`}
                ariaLabel="全选当前段表用于批量操作"
              />
              <span className="muted">批量选段：已选 {batch.selected.size} 段</span>
              {batch.selected.size ? (
                <Button size="sm" variant="ghost" icon="x" onClick={batch.clear}>
                  清空选段
                </Button>
              ) : null}
              <span className="muted" style={{ marginLeft: 'auto' }}>
                勾选段后可批量编译 / 生成关键帧 / 生成视频 / 取消 / 重试 / 标记通过 / 删除
              </span>
            </div>
          ) : null}

          <div className="sp-pick-head">
            <Checkbox
              checked={promptPicks.length > 0 && promptPicks.every((p) => selectedPromptIds.has(p.version.id))}
              indeterminate={
                promptPicks.some((p) => selectedPromptIds.has(p.version.id))
                && !promptPicks.every((p) => selectedPromptIds.has(p.version.id))
              }
              disabled={!promptPicks.length}
              onChange={(checked) => {
                const ids = promptPicks.map((p) => p.version.id)
                setSelectedPromptIds((prev) => {
                  const next = new Set(prev)
                  if (checked) ids.forEach((id) => next.add(id))
                  else ids.forEach((id) => next.delete(id))
                  return next
                })
              }}
              label={`全选段表当前提示词（${promptPicks.length}）`}
            />
            {selectedPromptIds.size ? (
              <>
                <span className="muted">已选 {selectedPromptIds.size} 个当前版本</span>
                <Button
                  size="sm"
                  variant="danger"
                  icon="trash"
                  onClick={() => void doDeleteSelectedPromptVersions()}
                  loading={promptDeleting === 'batch'}
                  disabled={promptDeleting !== null}
                >
                  批量删除提示词（{selectedPromptIds.size}）
                </Button>
              </>
            ) : (
              <span className="muted">勾选每段左侧的提示词框（第二列），批量删除当前提示词版本</span>
            )}
          </div>

          {importTab === 'segments' ? (
            <div className="sp-seg-body">
              {segments.length === 0 && newRows.length === 0 ? (
                <EmptyState
                  compact
                  icon="list"
                  title="还没有段表"
                  description="可「新增段」手动添加，或到「从 JSON 导入段表」粘贴段数组（含 ep/seg/title/duration_sec/mode/motion/dialogue），或到项目列表导入旧项目。"
                  action={
                    <Button size="sm" variant="primary" icon="plus" onClick={addNewRow}>
                      新增第 1 段
                    </Button>
                  }
                  secondary={
                    <Button size="sm" variant="secondary" icon="upload" onClick={() => setImportTab('json')}>
                      从 JSON 导入
                    </Button>
                  }
                />
              ) : null}

              {segments.map((seg, idx) => {
                const e = edits[seg.id] ?? {
                  title: seg.title ?? '',
                  duration_sec: Number(seg.duration_sec ?? 8),
                  mode: String(seg.mode ?? 'ref2va'),
                  motion: String(seg.motion ?? 'dialogue'),
                  notes: seg.notes ?? '',
                  dialogue: '',
                }
                const dirty =
                  e.title !== (seg.title ?? '') ||
                  Number(e.duration_sec) !== Number(seg.duration_sec ?? 8) ||
                  e.mode !== String(seg.mode ?? 'ref2va') ||
                  e.motion !== String(seg.motion ?? 'dialogue') ||
                  e.notes !== (seg.notes ?? '')
                const isActive = seg.id === activeSid
                const hasPrompt = (prompts[seg.id]?.items?.length ?? 0) > 0
                const pickPrompt = pickPromptBySeg.get(seg.id) ?? null
                return (
                  <div
                    key={seg.id}
                    className={cls('seg-edit-card', isActive && 'is-active', dirty && 'is-dirty')}
                    onClick={() => {
                      setActiveSid(seg.id)
                      setRightTab('preview')
                    }}
                  >
                    <div className="seg-edit-card__head">
                      <span className="seg-edit-card__pick" title="选择该段用于批量操作" onClick={(ev) => ev.stopPropagation()}>
                        <Checkbox
                          checked={batch.selected.has(seg.id)}
                          onChange={(checked) => batch.toggle(seg.id, checked)}
                          ariaLabel={`选择段 ${seg.code} 用于批量操作`}
                        />
                      </span>
                      <span className="seg-edit-card__pick" title="选择该段当前提示词版本用于批量删除" onClick={(ev) => ev.stopPropagation()}>
                        <Checkbox
                          checked={pickPrompt ? selectedPromptIds.has(pickPrompt.id) : false}
                          disabled={!pickPrompt}
                          onChange={(checked) => {
                            if (!pickPrompt) return
                            setSelectedPromptIds((prev) => {
                              const next = new Set(prev)
                              if (checked) next.add(pickPrompt.id)
                              else next.delete(pickPrompt.id)
                              return next
                            })
                          }}
                          ariaLabel={`选择 ${seg.code} 当前提示词`}
                        />
                      </span>
                      <button
                        type="button"
                        className="seg-edit-card__code"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          setActiveSid(seg.id)
                          setRightTab('preview')
                        }}
                        title="在右侧按段预览提示词"
                      >
                        <span className="mono">{seg.code}</span>
                        <span className="muted">#{idx + 1}</span>
                      </button>
                      <TextInput
                        value={e.title}
                        onChange={(ev) => patchEdit(seg.id, { title: ev.target.value })}
                        onClick={(ev) => ev.stopPropagation()}
                        placeholder="段标题"
                        aria-label={`${seg.code} 标题`}
                        className="seg-edit-card__title"
                      />
                      <div className="seg-edit-card__badges">
                        {dirty ? <Badge tone="accent" size="sm">未保存</Badge> : null}
                        <Badge tone={hasPrompt ? 'success' : 'neutral'} size="sm">
                          {hasPrompt ? `提示词 v${prompts[seg.id]?.items?.[0]?.version ?? '?'}` : '无提示词'}
                        </Badge>
                        <StatusBadge status={seg.status} size="sm" />
                      </div>
                    </div>
                    <div className="seg-edit-card__grid">
                      <Field label="时长（秒）">
                        <NumberInput
                          value={Number(e.duration_sec)}
                          min={2}
                          max={15}
                          step={0.5}
                          suffix="s"
                          onChange={(n) => patchEdit(seg.id, { duration_sec: n })}
                          aria-label={`${seg.code} 时长`}
                        />
                      </Field>
                      <Field label="模式">
                        <Select options={MODE_OPTIONS} value={e.mode} onChange={(v) => patchEdit(seg.id, { mode: v })} aria-label={`${seg.code} 模式`} />
                      </Field>
                      <Field label="运动 motion">
                        <Select options={MOTION_OPTIONS} value={e.motion} onChange={(v) => patchEdit(seg.id, { motion: v })} aria-label={`${seg.code} motion`} />
                      </Field>
                      <Field label="notes" className="seg-edit-card__notes">
                        <TextInput
                          value={e.notes}
                          onChange={(ev) => patchEdit(seg.id, { notes: ev.target.value })}
                          onClick={(ev) => ev.stopPropagation()}
                          placeholder="场景/画面/台词提示（可空）"
                          aria-label={`${seg.code} notes`}
                        />
                      </Field>
                    </div>
                    <Field
                      label="台词（每行一句；编译时逐字写入 <d>…</d>，并用于 lint 逐字校验）"
                      hint="保存段元数据不会持久化台词；台词随「编译提示词」写入提示词版本（逐字出现），刷新后从最新提示词自动回填。"
                    >
                      <Textarea
                        value={e.dialogue}
                        onChange={(ev) => patchEdit(seg.id, { dialogue: ev.target.value })}
                        onClick={(ev) => ev.stopPropagation()}
                        placeholder="每行一句台词；无台词留空"
                        rows={2}
                        aria-label={`${seg.code} 台词`}
                      />
                    </Field>
                    <div className="seg-edit-card__foot">
                      <span className="muted">
                        {seg.effective?.video_recipe ?? '—'} · {motionLabel(e.motion)} · {e.mode} · {e.duration_sec}s
                      </span>
                      <div className="seg-edit-card__btns">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="trash"
                          onClick={(ev) => {
                            ev.stopPropagation()
                            setDeleteTarget(seg)
                          }}
                          title="删除该段（有已选关键帧/视频需确认；不可恢复）"
                        >
                          删除
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="sparkles"
                          onClick={(ev) => {
                            ev.stopPropagation()
                            setActiveSid(seg.id)
                            setRightTab('preview')
                            void doCompile('seg')
                          }}
                          loading={compiling === 'seg' && isActive}
                        >
                          编译此段
                        </Button>
                        <Button
                          size="sm"
                          variant={dirty ? 'primary' : 'secondary'}
                          icon="save"
                          onClick={(ev) => {
                            ev.stopPropagation()
                            void saveRow(seg)
                          }}
                          loading={savingRow === seg.id}
                          disabled={!dirty}
                        >
                          保存
                        </Button>
                      </div>
                    </div>
                  </div>
                )
              })}

              {newRows.map((r) => (
                <div key={r.key} className="seg-edit-card seg-edit-card--new">
                  <div className="seg-edit-card__head">
                    <span className="seg-edit-card__code">
                      <Badge tone="accent" size="sm">新增</Badge>
                      <span className="mono">ep{r.ep}·seg{String(r.seg).padStart(3, '0')}</span>
                    </span>
                    <TextInput value={r.title} onChange={(ev) => patchNewRow(r.key, { title: ev.target.value })} placeholder="段标题" aria-label="新段标题" className="seg-edit-card__title" />
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="x"
                      onClick={() => setNewRows((prev) => prev.filter((x) => x.key !== r.key))}
                      title="移除该新增行"
                    >
                      移除
                    </Button>
                  </div>
                  <div className="seg-edit-card__grid">
                    <Field label="集 ep">
                      <NumberInput value={r.ep} min={1} max={20} step={1} onChange={(n) => patchNewRow(r.key, { ep: Math.max(1, Math.round(n)) })} aria-label="新段集数" />
                    </Field>
                    <Field label="段 seg">
                      <NumberInput value={r.seg} min={1} max={999} step={1} onChange={(n) => patchNewRow(r.key, { seg: Math.max(1, Math.round(n)) })} aria-label="新段序号" />
                    </Field>
                    <Field label="时长（秒）">
                      <NumberInput value={r.duration_sec} min={2} max={15} step={0.5} suffix="s" onChange={(n) => patchNewRow(r.key, { duration_sec: n })} aria-label="新段时长" />
                    </Field>
                    <Field label="模式">
                      <Select options={MODE_OPTIONS} value={r.mode} onChange={(v) => patchNewRow(r.key, { mode: v })} aria-label="新段模式" />
                    </Field>
                    <Field label="运动 motion">
                      <Select options={MOTION_OPTIONS} value={r.motion} onChange={(v) => patchNewRow(r.key, { motion: v })} aria-label="新段 motion" />
                    </Field>
                    <Field label="notes">
                      <TextInput value={r.notes} onChange={(ev) => patchNewRow(r.key, { notes: ev.target.value })} placeholder="场景/画面提示" aria-label="新段 notes" />
                    </Field>
                  </div>
                  <Field label="台词（每行一句）">
                    <Textarea value={r.dialogue} onChange={(ev) => patchNewRow(r.key, { dialogue: ev.target.value })} rows={2} placeholder="每行一句台词；无台词留空" aria-label="新段台词" />
                  </Field>
                </div>
              ))}

              {newRows.length > 0 ? (
                <div className="sp-newrows-foot">
                  <span className="muted">新增 {newRows.length} 段：保存后写入段表与 meta.dialogue；已存在的 (ep, seg) 会跳过。</span>
                  <Button variant="primary" icon="save" onClick={() => void saveNewRows()} loading={addingRows}>
                    保存新增段（{newRows.length}）
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {importTab === 'json' ? (
            <div className="sp-json-body">
              <div className="sp-json-head">
                <div>
                  <strong>从 JSON 导入段表</strong>
                  <div className="muted">数组元素字段：<code>ep, seg, title, duration_sec, motion, mode, notes, dialogue[]</code>；可选 <code>meta</code>（shot/camera/speaker/who）与 <code>prompt_text</code>（保存为选中 manual 提示词）。已有 (ep,seg) 跳过。</div>
                </div>
                <div className="sp-json-actions">
                  <label className="sp-json-file" title="选择本地 JSON 文件（支持 128 段 + 提示词的大型导入包）">
                    选择 JSON 文件
                    <input type="file" accept=".json,application/json" onChange={(e) => void loadJsonFile(e)} />
                  </label>
                  <Button size="sm" variant="ghost" icon="undo" onClick={() => setJsonText(SAMPLE_SEGMENTS)}>
                    填充示例
                  </Button>
                  <Button size="sm" variant="primary" icon="upload" onClick={() => void importFromJson()} loading={jsonBusy}>
                    导入段表
                  </Button>
                </div>
              </div>
              <Textarea value={jsonText} onChange={(e) => setJsonText(e.target.value)} rows={14} className="sp-json-textarea" spellCheck={false} aria-label="段表 JSON" />
              {jsonError ? <ErrorCard compact title="导入失败" error={{ message: jsonError }} /> : null}
              <InlineNote tone="info">
                导入走 <code>POST /projects/{'{pid}'}/screenplay/import</code>：新增段、写入 <code>meta</code>（dialogue / shot / camera / speaker / who）；带 <code>prompt_text</code> 时同时保存选中提示词版本（manual）。不会覆盖已有段。
              </InlineNote>
            </div>
          ) : null}

          {importTab === 'screenplay' ? (
            <div className="sp-json-body">
              <div className="sp-json-head">
                <div>
                  <strong>分镜 JSON（00_screenplay.json）</strong>
                  <div className="muted">保存到 <code>projects/{pid}/00_screenplay.json</code>；非空 JSON 对象（如 <code>{'{'}title, shots:[…]{'}'}</code>）。</div>
                </div>
                <div className="sp-json-actions">
                  <Button size="sm" variant="ghost" icon="undo" onClick={() => setScreenplayText(SAMPLE_SCREENPLAY)}>
                    填充示例
                  </Button>
                  <Button
                    size="sm"
                    variant={screenplayDirty ? 'primary' : 'secondary'}
                    icon="save"
                    onClick={() => void saveScreenplay()}
                    loading={screenplaySaving}
                    disabled={!screenplayDirty && screenplayText !== ''}
                  >
                    保存分镜 JSON
                  </Button>
                </div>
              </div>
              <Textarea
                value={screenplayText}
                onChange={(e) => setScreenplayText(e.target.value)}
                rows={14}
                className="sp-json-textarea"
                placeholder="尚未保存分镜 JSON；可粘贴/编辑后保存"
                spellCheck={false}
                aria-label="分镜 JSON"
              />
              {screenplayDirty ? <InlineNote tone="warn">分镜 JSON 有未保存修改。</InlineNote> : null}
              <InlineNote tone="info">
                <code>PUT /projects/{'{pid}'}/screenplay</code> 保存分镜 JSON 并记事件；段表以「段表编辑」为准，导入时也可用 JSON 数组直接建立/更新段表。
              </InlineNote>
            </div>
          ) : null}
        </section>

        {/* 右：提示词 */}
        <aside className="card sp-prompts" aria-label="提示词编译与预览">
          <div className="sp-card-head">
            <div>
              <h2>
                <Icon name="sparkles" size={15} /> 提示词
              </h2>
              <div className="sp-card-sub">编译（逐字台词）→ 编辑 → lint（C20）→ 保存新版本并选中</div>
            </div>
            <div className="sp-prompt-actions">
              <Button size="sm" variant="secondary" icon="wand" onClick={() => void doCompile('all')} loading={compiling === 'all'} disabled={!segments.length} title="已有选中版本的段复用，不强制重编">
                编译缺失/全部
              </Button>
              <Button size="sm" variant="ghost" icon="refresh" onClick={() => void doCompile('force')} loading={compiling === 'force'} disabled={!segments.length} title="全部强制重编（新版本，旧版保留）">
                强制重编
              </Button>
            </div>
          </div>

          {compileSummary ? (
            <InlineNote tone="info" className="sp-compile-summary">
              {compileSummary}
            </InlineNote>
          ) : null}
          {compileError ? (
            <ErrorCard
              compact
              title="编译失败（未写入新版本）"
              error={{ code: compileError.code, message: compileError.message, fix: compileError.fix, details: compileError.details }}
            />
          ) : null}

          {segments.length === 0 ? (
            <EmptyState compact icon="sparkles" title="先有段表再编译提示词" description="在中间「段表编辑 / 从 JSON 导入」添加段后，即可按段编译。" />
          ) : (
            <>
              <div className="sp-prompt-segbar">
                <Select
                  size="sm"
                  aria-label="选择预览段"
                  value={activeSid}
                  onChange={(v) => setActiveSid(v)}
                  options={segments.map((s) => ({
                    value: s.id,
                    label: `${s.code} · ${edits[s.id]?.title || s.title || '未命名'}${(prompts[s.id]?.items?.length ?? 0) ? `（v${prompts[s.id]?.items?.[0]?.version}）` : '（无提示词）'}`,
                  }))}
                  wrapperClassName="sp-prompt-select"
                />
                <div className="sp-prompt-nav">
                  <Button size="sm" variant="ghost" icon="chevronLeft" onClick={() => setActiveSid(segments[Math.max(0, activeIndex - 1)]?.id ?? activeSid)} disabled={activeIndex <= 0} title="上一段">
                    上一段
                  </Button>
                  <Button size="sm" variant="ghost" iconRight="chevronRight" onClick={() => setActiveSid(segments[Math.min(segments.length - 1, activeIndex + 1)]?.id ?? activeSid)} disabled={activeIndex >= segments.length - 1} title="下一段">
                    下一段
                  </Button>
                </div>
              </div>
              <div className="sp-prompt-tabs">
                <Tabs
                  variant="pill"
                  ariaLabel="提示词视图"
                  value={rightTab}
                  onChange={(v) => setRightTab(v as 'preview' | 'list')}
                  items={[
                    { key: 'preview', label: '按段预览/编辑', icon: 'fileText' },
                    { key: 'list', label: '全部段状态', icon: 'list', count: segments.length },
                  ]}
                />
              </div>

              {rightTab === 'preview' && activeSeg ? (
                <div className="sp-prompt-preview">
                  <div className="sp-prompt-meta">
                    <span className="mono">{activeSeg.code}</span>
                    <span>{activeEdit?.title || activeSeg.title || '未命名'}</span>
                    <Badge tone="neutral" size="sm">{activeSeg.mode ?? 'ref2va'}</Badge>
                    <Badge tone="neutral" size="sm">{motionLabel(activeSeg.motion)}</Badge>
                    {activeVersions.length ? (
                      <Badge tone="success" size="sm">
                        当前 v{activePromptState?.selectedVersion ?? activeVersions[0].version} · 共 {activeVersions.length} 版
                      </Badge>
                    ) : (
                      <Badge tone="warn" size="sm">尚无提示词版本</Badge>
                    )}
                    {activeVersions[0]?.created_at ? <span className="muted">{fmtRelative(activeVersions[0].created_at)}</span> : null}
                  </div>
                  {promptLoading ? (
                    <Skeleton height={180} radius={8} />
                  ) : (
                    <Textarea
                      value={activePrompt}
                      onChange={(e) => setPromptText((prev) => ({ ...prev, [activeSeg.id]: e.target.value }))}
                      rows={12}
                      className="sp-prompt-textarea"
                      placeholder="尚未编译提示词：点右上「编译缺失/全部」或本段「编译此段」；也可直接粘贴/编辑后「保存新版本」。"
                      spellCheck={false}
                      aria-label="提示词文本"
                    />
                  )}
                  <div className="sp-prompt-btns">
                    <Button size="sm" variant="primary" icon="sparkles" onClick={() => void doCompile('seg')} loading={compiling === 'seg'}>
                      编译此段（新版本）
                    </Button>
                    <Button size="sm" variant="secondary" icon="save" onClick={() => void savePrompt(activeSeg)} loading={promptSaving === activeSeg.id} disabled={!activePrompt.trim()}>
                      保存为我的版本
                    </Button>
                    <Button size="sm" variant="secondary" icon="shield" onClick={() => void doLint(activeSeg)} loading={promptSaving === activeSeg.id}>
                      Lint
                    </Button>
                    {activeVersions.length ? (
                      <span className="muted">
                        版本：
                        {activeVersions.map((v) => (
                          <span key={v.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                            <button
                              type="button"
                              className="link-btn"
                              disabled={promptDeleting !== null}
                              onClick={() => void doDeletePromptVersion(activeSeg, v)}
                              title={`删除 v${v.version}（不可恢复）`}
                            >
                              {promptDeleting === v.id ? `删除 v${v.version}…` : `v${v.version} ×`}
                            </button>
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </div>

                  {activeLint ? (
                    <div className={`lint-box ${activeLint.ok ? 'lint-box--ok' : 'lint-box--bad'}`}>
                      <div className="lint-box__head">
                        <Icon name={activeLint.ok ? 'checkCircle' : 'xCircle'} size={14} />
                        <strong>Lint {activeLint.ok ? '通过' : '未通过'}</strong>
                        <span className="muted">
                          错误 {activeLint.errors?.length ?? 0} · 警告 {activeLint.warns?.length ?? 0}
                          {activeLint.stats?.chars != null ? ` · ${String(activeLint.stats.chars)} 字` : ''}
                        </span>
                      </div>
                      {issueList(activeLint.errors, 'danger')}
                      {issueList(activeLint.warns, 'warn')}
                      {!activeLint.errors?.length && !activeLint.warns?.length ? <div className="muted">无 error / warn；可继续保存或生成。</div> : null}
                    </div>
                  ) : (
                    <div className="sp-prompt-hint muted">
                      <Icon name="info" size={12} />
                      <span>
                        编译/保存后显示 lint 结果；硬规则：禁止【面板】/已删除段落、一段只许一处 <code>&lt;d&gt;</code>、台词逐字出现、
                        <code>&lt;Picture 1&gt;</code>、主体定义段。
                      </span>
                    </div>
                  )}
                </div>
              ) : null}

              {rightTab === 'list' ? (
                <div className="sp-prompt-list">
                  {segments.map((s) => {
                    const st = prompts[s.id]
                    const latest = st?.items?.[0]
                    const lint = promptLint[s.id] ?? latest?.lint
                    const has = Boolean(latest)
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className={cls('sp-prompt-row', s.id === activeSid && 'is-active')}
                        onClick={() => {
                          setActiveSid(s.id)
                          setRightTab('preview')
                        }}
                      >
                        <span className="sp-prompt-row__code mono">{s.code}</span>
                        <span className="sp-prompt-row__title">{edits[s.id]?.title || s.title || '未命名'}</span>
                        <span className="sp-prompt-row__meta">
                          {has ? (
                            <>
                              <Badge tone="success" size="sm">v{latest?.version}</Badge>
                              {lint ? (
                                <Badge tone={lint.errors?.length ? 'danger' : lint.warns?.length ? 'warn' : 'success'} size="sm">
                                  {lint.errors?.length ? `err ${lint.errors.length}` : lint.warns?.length ? `warn ${lint.warns.length}` : 'lint ok'}
                                </Badge>
                              ) : null}
                            </>
                          ) : (
                            <Badge tone="warn" size="sm">未编译</Badge>
                          )}
                        </span>
                        <Icon name="chevronRight" size={13} />
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </>
          )}
        </aside>
      </div>

      {/* 批量选段操作条（sticky；与右侧提示词版本批量删除相互独立） */}
      <BatchBar
        count={selectedSegs.length}
        total={segments.length}
        label="段"
        names={selectedSegs.map((s) => s.code).join('、')}
        onClear={batch.clear}
        onSelectAll={batch.selectAll}
        allSelected={batch.allSelected}
        someSelected={batch.someSelected}
        ariaLabel="段表批量操作"
        actions={[
          {
            key: 'compile',
            label: '批量编译提示词',
            icon: 'sparkles',
            variant: 'primary',
            onClick: () => void batchCompile(),
            loading: batchBusy === 'compile',
            disabled: batchBusy !== null,
            title: '为选中段按当前台词编译新提示词版本（自动选中；旧版保留；相关视频标记待重跑）',
          },
          {
            key: 'keyframes',
            label: '批量生成关键帧',
            icon: 'image',
            onClick: () => void batchGenerateKeyframes(),
            loading: batchBusy === 'keyframes',
            disabled: batchBusy !== null,
            title: `为选中段入队关键帧生成；>${AUTO_CONFIRM_MAX_SEGS} 段先确认；单卡串行`,
          },
          {
            key: 'video',
            label: '批量生成视频',
            icon: 'video',
            onClick: () => void batchGenerateVideo(),
            loading: batchBusy === 'video',
            disabled: batchBusy !== null,
            title: `为选中段入队视频生成（mode=continue，旧版保留）；>${AUTO_CONFIRM_MAX_SEGS} 段或已有视频时先确认`,
          },
          {
            key: 'cancel',
            label: `取消生成${selectedActiveJobCount ? `（${selectedActiveJobCount}）` : ''}`,
            icon: 'x',
            onClick: () => void batchCancelJobs(),
            loading: batchBusy === 'cancel',
            disabled: batchBusy !== null,
            title: '取消选中段当前排队/提交中/运行中的任务（跨阶段；需确认）',
          },
          {
            key: 'retry',
            label: `重试失败${selectedRetryableJobCount ? `（${selectedRetryableJobCount}）` : ''}`,
            icon: 'rotate',
            onClick: () => void batchRetryJobs(),
            loading: batchBusy === 'retry',
            disabled: batchBusy !== null,
            title: '重试选中段 failed/interrupted 任务（新 job；旧任务/旧版保留）',
          },
          {
            key: 'approve',
            label: allSelectedApproved ? '取消通过' : '标记通过',
            icon: 'checkCircle',
            onClick: () => void batchApproveSegs(),
            loading: batchBusy === 'approve',
            disabled: batchBusy !== null,
            title: allSelectedApproved
              ? 'PATCH approved=false：取消选中段的通过标记（不删除产物）'
              : 'PATCH approved=true：标记选中段通过（后端自动置 done 并清除 stale；不占 GPU）',
          },
          {
            key: 'delete',
            label: '批量删除段',
            icon: 'trash',
            variant: 'danger',
            onClick: () => void batchDeleteSegments(),
            loading: batchBusy === 'delete',
            disabled: batchBusy !== null,
            title: '删除选中段记录（需确认；提示词/关键帧/视频产物按后端规则保留或解绑；不可恢复）',
          },
        ]}
        hint={
          <>
            {app.queue?.comfy?.external_busy ? <Badge tone="warn" size="sm">ComfyUI 外部占用</Badge> : null}
            {selectedActiveJobCount ? <span>选中段有 {selectedActiveJobCount} 个排队/运行中任务可取消；</span> : null}
            {selectedRetryableJobCount ? <span>有 {selectedRetryableJobCount} 个失败/中断任务可重试；</span> : null}
            编译会创建新版本并自动选中（旧版保留；相关视频标记待重跑）；生成 &gt;{AUTO_CONFIRM_MAX_SEGS} 段或已有视频时先确认；取消/标记通过/删除会确认。
          </>
        }
      />

      {/* 从原文解析段表：预览 → 应用 */}
      <Modal
        open={parseOpen}
        onClose={parseBusy ? () => undefined : () => setParseOpen(false)}
        dismissible={!parseBusy}
        size="lg"
        title="从原文解析段表"
        subtitle={`POST /projects/${pid}/screenplay/parse · 预览不写库；确认后追加或替换本集段表`}
        icon="sparkles"
        footer={
          <div className="modal-actions modal-actions--split">
            <div className="modal-actions__hint">
              {parsePreview?.segments?.length ? (
                <span className="muted">
                  <Icon name="info" size={12} /> 共 {parsePreview.total ?? parsePreview.segments.length} 段 · 台词 {parsePreview.dialogue_lines ?? 0} 行 · 预计 {Number(parsePreview.duration_sec ?? 0).toFixed(0)}s
                </span>
              ) : (
                <span className="muted">解析中/无结果…</span>
              )}
            </div>
            <div className="modal-actions__btns">
              <Button variant="ghost" onClick={() => setParseOpen(false)} disabled={parseBusy}>
                取消
              </Button>
              <Button
                variant="secondary"
                icon="plus"
                onClick={() => void doParseApply(false)}
                loading={parseBusy}
                disabled={!parsePreview?.segments?.length || parseBusy}
                title="保留现有段，仅追加新 (ep,seg)"
              >
                追加新段（不删旧段）
              </Button>
              <Button
                variant="primary"
                icon="refresh"
                onClick={() => void doParseApply(true)}
                loading={parseBusy}
                disabled={!parsePreview?.segments?.length || parseBusy || (replaceWillDelete > 0 && !parseConfirm)}
                title="替换第 1 集段表：会删除本集旧段（有已选关键帧/视频时需 confirm）"
              >
                替换本集段表{replaceWillDelete ? `（删 ${replaceWillDelete} 段）` : ''}
              </Button>
            </div>
          </div>
        }
      >
        <div className="parse-dialog">
          {parseBusy && !parsePreview ? (
            <div className="parse-dialog__loading">
              <Skeleton height={18} width="50%" />
              <Skeleton height={120} radius={8} />
            </div>
          ) : null}
          {parseError ? (
            <ErrorCard
              compact
              title="解析失败"
              error={{ code: parseError.code, message: parseError.message, fix: parseError.fix, details: parseError.details }}
              onRetry={() => void doParsePreview()}
              retryLabel="重新解析"
            />
          ) : null}
          {parsePreview?.segments?.length ? (
            <>
              <div className="parse-stats">
                <span><strong>{parsePreview.total ?? parsePreview.segments.length}</strong> 段</span>
                <span>台词 <strong>{parsePreview.dialogue_lines ?? 0}</strong> 行</span>
                <span>预计时长 <strong>{Number(parsePreview.duration_sec ?? 0).toFixed(1)}s</strong></span>
                <span>已有段 <strong>{parsePreview.existing_segments ?? 0}</strong></span>
                {replaceWillDelete > 0 ? <Badge tone="warn" size="sm">替换将删除 {replaceWillDelete} 段</Badge> : null}
              </div>
              <div className="parse-list">
                {parsePreview.segments.map((s) => (
                  <div key={`${s.ep}-${s.seg}`} className="parse-row">
                    <span className="mono parse-row__code">ep{s.ep}·seg{String(s.seg).padStart(3, '0')}</span>
                    <span className="parse-row__title">{s.title}</span>
                    <Badge tone="neutral" size="sm">{s.duration_sec}s</Badge>
                    <Badge tone="neutral" size="sm">{s.mode ?? 'ref2va'}</Badge>
                    <Badge tone="neutral" size="sm">{motionLabel(s.motion)}</Badge>
                    <span className="parse-row__dialogue" title={(s.dialogue ?? []).join(' / ')}>
                      {(s.dialogue ?? []).length ? `台词 ${(s.dialogue ?? []).length} 句：${(s.dialogue ?? [])[0]}` : '无台词'}
                    </span>
                  </div>
                ))}
              </div>
              <div className="parse-options">
                <Checkbox
                  checked={parseAutoPrompts}
                  onChange={setParseAutoPrompts}
                  label="应用时同时自动编译提示词（auto_prompts=true；自动版可在右侧手改）"
                />
                {replaceWillDelete > 0 ? (
                  <Checkbox
                    checked={parseConfirm}
                    onChange={setParseConfirm}
                    label={`我了解替换会删除本集 ${replaceWillDelete} 个旧段并从 seg001 重新编号（已选关键帧/视频的段需 confirm；旧产物保留在磁盘/版本表）`}
                  />
                ) : null}
              </div>
              <InlineNote tone="info">
                追加 = 只新增不存在的 (ep,seg)，不覆盖已有段（当前预览从 seg{String((parsePreview.segments[0]?.seg ?? 1)).padStart(3, '0')} 起编号）；
                替换 = 删除第 1 集旧段后从 seg001 重新写入解析结果。台词写入 <code>meta.dialogue</code>，供编译时逐字校验。
              </InlineNote>
            </>
          ) : null}
        </div>
      </Modal>

      {/* 删除段确认 */}
      <Modal
        open={deleteTarget !== null}
        onClose={deleting ? () => undefined : () => setDeleteTarget(null)}
        dismissible={!deleting}
        size="sm"
        title={deleteTarget ? `删除段 ${deleteTarget.code}？` : '删除段'}
        subtitle={deleteTarget ? `${deleteTarget.title || '未命名'} · 第 ${deleteTarget.ep} 集 · seg${deleteTarget.idx}` : ''}
        icon="trash"
        tone="danger"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button variant="danger" icon="trash" onClick={() => void doDeleteSegment()} loading={deleting}>
              确认删除（confirm=true）
            </Button>
          </div>
        }
      >
        <div className="confirm-batch">
          <div className="confirm-batch__impact">
            <div>
              <Icon name="alertTriangle" size={13} /> 将调用 <code>DELETE /api/segments/{'{sid}'}?confirm=true</code> 删除该段记录。
            </div>
            <div>
              <Icon name="info" size={13} /> 已选关键帧/视频的段会解绑/保留产物（按后端规则）；不可恢复段记录；如需保留请先导出或仅改标题/notes。
            </div>
            {deleteTarget?.selected?.clip_id || deleteTarget?.selected?.keyframe_id ? (
              <div className="text-warn">
                <Icon name="alertTriangle" size={13} /> 该段已选{deleteTarget.selected.clip_id ? '视频' : ''}{deleteTarget.selected.keyframe_id ? '关键帧' : ''}：删除后下游引用会失效。
              </div>
            ) : null}
          </div>
        </div>
      </Modal>
    </div>
  )
}
