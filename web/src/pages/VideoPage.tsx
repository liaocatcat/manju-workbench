import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorText, isApiError, mediaPath } from '../api/client'
import { batchSummary, cancelJobsBatch, retryJobsBatch, runBatch } from '../api/batch'
import { DEMO_STYLES, isDemoProjectId } from '../api/demoData'
import {
  cancelJob,
  compilePrompts,
  continueProduction,
  deleteClip,
  generateSegmentVideo,
  generateVideo,
  getProject,
  getSegmentPrompts,
  listClips,
  listSegments,
  putSegmentPrompt,
  retryJob,
  selectClip,
  type EnqueueResp,
} from '../api/endpoints'
import {
  batchVideoContinuity,
  getVideoRefOptions,
  putVideoContinuity,
  putVideoRefs,
  type VideoContinuityTarget,
  type VideoRefItem,
  type VideoRefOptions,
} from '../api/videoRefs'
import type { Clip, Job, ProjectSummary, SegmentView } from '../api/types'
import { useApp } from '../state/AppContext'
import { useRoute, navigate } from '../lib/router'
import {
  cls,
  fmtRelative,
  loraLabel,
  motionLabel,
  normalizeLoras,
  recipeLabel,
  shortModelName,
  shortSeg,
  styleLabel,
} from '../lib/format'
import {
  activeJobForSegment,
  isActiveJob,
  jobErrorText,
  jobProgressLabel,
  jobStageLabel,
  latestJobForSegment,
  segmentRuntime,
  useNewFinishedJobRefresh,
  useProjectJobs,
} from '../lib/jobs'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar, type BatchAction } from '../components/BatchBar'
import { EmptyState, ErrorCard, InlineNote, Modal, Skeleton } from '../components/ui/ui'
import { Badge, Button, Checkbox, Field, Select, Spinner, StatusBadge, Tabs, Textarea } from '../components/ui/ui'
import { Icon, type IconName } from '../components/ui/Icon'

type VFilter = 'all' | 'todo' | 'stale' | 'failed' | 'done'

const TODO_STATUSES = ['pending', 'queued', 'submitting', 'running']
/** 视频任务可「重试」的失败态（cancelled 不在此列，用生成/重跑重新入队）。 */
const RETRYABLE_FAILED_STATUSES = ['failed', 'interrupted']
/** 任务终态：一旦见过，旧轮询响应不允许再把它显示回排队/运行中。 */
const TERMINAL_JOB_STATUSES = ['succeeded', 'failed', 'cancelled', 'interrupted']

function clipVersion(clip: Clip): number {
  return Number(clip.version ?? 1)
}

/** 活动任务状态 → 中文（queued=排队中 / submitting=提交中 / running=生成中）。 */
function activeStatusLabel(status: string, short = false): string {
  if (status === 'queued') return short ? '排队' : '排队中'
  if (status === 'submitting') return '提交中'
  if (status === 'running') return '生成中'
  return status
}

interface ConfirmItem {
  icon: IconName
  text: string
}

interface ConfirmSpec {
  title: string
  subtitle?: string
  confirmLabel: string
  tone?: 'default' | 'danger' | 'warn'
  icon?: IconName
  items: ConfirmItem[]
  run: () => Promise<void>
}

export function VideoPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const pid = route.segments[1] ?? ''
  const demo = isDemoProjectId(pid)
  const focusSeg = Number(route.query.get('seg') || '0') || 0

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const [project, setProject] = useState<ProjectSummary | null>(null)
  const [segments, setSegments] = useState<SegmentView[]>([])
  const [clips, setClips] = useState<Clip[]>([])
  const [activeSid, setActiveSid] = useState('')
  const [activeClipId, setActiveClipId] = useState<string | null>(null)
  const [bannerSelected, setBannerSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState<VFilter>('all')
  const [busy, setBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null)
  // 视频提示词编辑器：读取当前选中版本 → 保存为新版本 → 可选立即重跑
  const [promptOpen, setPromptOpen] = useState(false)
  const [promptDraft, setPromptDraft] = useState('')
  const [promptOriginal, setPromptOriginal] = useState('')
  const [promptLoading, setPromptLoading] = useState(false)
  const [promptBusy, setPromptBusy] = useState<'save' | 'regenerate' | null>(null)
  const [promptError, setPromptError] = useState<ApiError | null>(null)
  const [promptMeta, setPromptMeta] = useState<{ version?: number; format?: string; dialect?: string } | null>(null)
  // 视频参考图（可勾选/排序；对应提示词里的 <Picture N>）
  const [promptRefs, setPromptRefs] = useState<VideoRefOptions | null>(null)
  const [promptRefsDraft, setPromptRefsDraft] = useState<string[]>([])
  const [promptRefsOriginal, setPromptRefsOriginal] = useState<string[]>([])
  const [promptRefsAuto, setPromptRefsAuto] = useState(false)
  const [promptRefsLoading, setPromptRefsLoading] = useState(false)
  const [promptRefsError, setPromptRefsError] = useState<ApiError | null>(null)
  const [promptRefsBusy, setPromptRefsBusy] = useState<'compile' | null>(null)
  const [activeVideoRefs, setActiveVideoRefs] = useState<VideoRefOptions | null>(null)
  const [activeVideoRefsLoading, setActiveVideoRefsLoading] = useState(false)
  // 接上一段尾帧（首帧 / 最优先参考图）：单段设置 + 批量设置
  const [continuityBusy, setContinuityBusy] = useState(false)
  const [continuityBatchOpen, setContinuityBatchOpen] = useState(false)
  const [continuityBatchValue, setContinuityBatchValue] = useState<'off' | 'auto' | 'first_frame' | 'reference'>('auto')
  const [continuityBatchBusy, setContinuityBatchBusy] = useState(false)
  const [continuityBatchError, setContinuityBatchError] = useState<ApiError | null>(null)
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const promptReqSeq = useRef(0)
  const promptRefsDirty = promptRefsAuto || promptRefsDraft.join('|') !== promptRefsOriginal.join('|')
  const promptRefItemByToken = useMemo(
    () => new Map((promptRefs?.items ?? []).map((it) => [it.token, it])),
    [promptRefs],
  )
  const promptRefPlaceholders = useMemo(() => {
    if (!promptRefs) return []
    const cont = promptRefs.continuity
    if (promptRefs.mode !== 'ref2va') return promptRefs.placeholders
    if (cont?.enabled && cont.compatible && cont.target === 'reference') {
      const prevLabel = `上一段${cont.prev_segment_code ? ` ${cont.prev_segment_code}` : ''}尾帧${cont.prev_ready ? '' : '（生成时提取）'}`
      const out: Array<{ order: number; token?: string; name?: string; placeholder: string; is_last?: boolean }> = [
        { order: 1, token: '__prev_last_frame__', name: prevLabel, placeholder: '<Picture 1>', is_last: false },
      ]
      promptRefsDraft.slice(1).forEach((tok, i) => {
        const item = promptRefItemByToken.get(tok)
        out.push({
          order: i + 2,
          token: tok,
          name: item?.name || tok,
          placeholder: `<Picture ${i + 2}>`,
          is_last: false,
        })
      })
      return out
    }
    return promptRefsDraft.map((tok, i) => {
      const item = promptRefItemByToken.get(tok)
      return {
        order: i + 1,
        token: tok,
        name: item?.name || tok,
        placeholder: `<Picture ${i + 1}>`,
        is_last: false,
      }
    })
  }, [promptRefs, promptRefsDraft, promptRefItemByToken])

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const load = useCallback(async () => {
    if (!pid || demo) {
      setLoading(false)
      return
    }
    try {
      const [projRes, segRes, clipRes] = await Promise.allSettled([getProject(pid), listSegments(pid), listClips(pid)])
      if (projRes.status === 'rejected') throw projRes.reason
      if (!mounted.current) return
      const proj = projRes.value.project ?? ({ id: pid, title: pid, profile: 'red', content_rating: 'sfw', style: 'd25_c' } as ProjectSummary)
      const segs = segRes.status === 'fulfilled' ? segRes.value : []
      setProject(proj)
      setSegments(segs)
      setClips(clipRes.status === 'fulfilled' ? clipRes.value : [])
      setError(null)
      setActiveSid((prev) => {
        if (prev && segs.some((s) => s.id === prev)) return prev
        const focus = focusSeg ? segs.find((s) => s.idx === focusSeg) : undefined
        return focus?.id ?? segs[0]?.id ?? ''
      })
    } catch (e) {
      if (!mounted.current) return
      setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [pid, demo, focusSeg])

  useEffect(() => {
    void load()
  }, [load])

  const { jobs, refresh: refreshJobs } = useProjectJobs(pid && !demo ? pid : null)
  useNewFinishedJobRefresh(jobs, load)

  // 视频页只认 video 阶段任务；关键帧/资产任务不能把段显示成“视频生成中”。
  const rawVideoJobs = useMemo(() => jobs.filter((j) => j.stage === 'video'), [jobs])

  // 防刷新竞态回退：并发 refresh 时，较慢的旧响应可能把已进入 submitting/running
  // 的任务又报成 queued（或把已结束任务报回进行中），导致状态从「生成中」闪回
  // 「排队中」。这里记住每个视频任务已见过的最靠后状态：活跃态不回退，终态不复活。
  const seenVideoJobStatus = useRef<Map<string, string>>(new Map())
  const videoJobs = useMemo(() => {
    const seen = seenVideoJobStatus.current
    for (const j of rawVideoJobs) {
      const prev = seen.get(j.id)
      if (prev && TERMINAL_JOB_STATUSES.includes(prev)) continue
      // A worker requeue because ComfyUI is offline/external is a real state
      // change (not a stale response): show 排队中/等待 instead of masking it.
      const blocked = Boolean(j.progress?.blocked_by_external || j.progress?.blocked_by)
      if (j.status === 'queued' || j.status === 'submitting' || j.status === 'running') {
        if (!blocked && (prev === 'running' || (prev === 'submitting' && j.status === 'queued'))) {
          seen.set(j.id, prev)
        } else {
          seen.set(j.id, j.status)
        }
      } else {
        seen.set(j.id, j.status)
      }
    }
    return rawVideoJobs.map((j) => {
      const prev = seen.get(j.id)
      if (prev && TERMINAL_JOB_STATUSES.includes(prev) && !TERMINAL_JOB_STATUSES.includes(j.status)) {
        return { ...j, status: prev }
      }
      if (j.status !== 'queued') return j
      const blocked = Boolean(j.progress?.blocked_by_external || j.progress?.blocked_by)
      return !blocked && (prev === 'running' || prev === 'submitting') ? { ...j, status: prev } : j
    })
  }, [rawVideoJobs])
  const videoJobById = useMemo(() => new Map(videoJobs.map((j) => [j.id, j])), [videoJobs])

  // 活动任务/横幅同样使用修正后的状态，避免与行状态不一致（旧响应复活已结束任务）。
  const activeJobs = useMemo(
    () => jobs.map((j) => videoJobById.get(j.id) ?? j).filter(isActiveJob),
    [jobs, videoJobById],
  )
  const activeJobIds = useMemo(() => activeJobs.map((j) => j.id), [activeJobs])
  const activeVideoJobs = useMemo(() => videoJobs.filter(isActiveJob), [videoJobs])
  const activeVideoTargetIds = useMemo(
    () => new Set(activeVideoJobs.filter((j) => j.target_type === 'segment').map((j) => String(j.target_id))),
    [activeVideoJobs],
  )

  // 任务列表轮询更新转圈；只在“有任务结束”时刷新段/视频数据，
  // 避免生成中每 2.6s 整页重取导致的闪烁。
  const prevActiveJobIds = useRef<string[]>([])
  useEffect(() => {
    const prev = prevActiveJobIds.current
    prevActiveJobIds.current = activeJobIds
    if (prev.some((id) => !activeJobIds.includes(id))) void load()
  }, [activeJobIds, load])

  // 任务结束/被取消后，清理横幅里已勾选但已不活跃的任务 id。
  useEffect(() => {
    setBannerSelected((prev) => {
      if (!prev.size) return prev
      const live = new Set(activeJobIds)
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (live.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [activeJobIds])

  const allBannerSelected = activeJobIds.length > 0 && activeJobIds.every((id) => bannerSelected.has(id))
  const someBannerSelected = activeJobIds.some((id) => bannerSelected.has(id))

  useShellScope(
    project
      ? {
          profile: project.profile,
          content_rating: project.content_rating,
          style: project.style,
          scopeLabel: '视频与时间线',
        }
      : null,
  )

  const activeSeg = segments.find((s) => s.id === activeSid) ?? segments[0] ?? null
  const clipsFor = useCallback(
    (seg: SegmentView): Clip[] => clips.filter((c) => c.segment_id === seg.id).sort((a, b) => clipVersion(b) - clipVersion(a)),
    [clips],
  )
  const activeClips = activeSeg ? clipsFor(activeSeg) : []
  const activeSelectedClipId = activeSeg?.selected?.clip_id ?? null
  const activePlaybackClip = useMemo(() => {
    if (!activeClips.length) return null
    if (activeClipId) {
      const hit = activeClips.find((c) => c.id === activeClipId)
      if (hit) return hit
    }
    return activeClips.find((c) => c.id === activeSelectedClipId) ?? activeClips[0]
  }, [activeClips, activeClipId, activeSelectedClipId])

  // 接上一段尾帧：以 refs 接口的 continuity 为准（含上一段是否就绪），回退段表字段。
  const activeContinuity = activeVideoRefs?.continuity ?? activeSeg?.video_continuity ?? null
  const activeContinuityMode = String(activeVideoRefs?.mode ?? activeSeg?.mode ?? 'ref2va').toLowerCase()
  const activeContinuityValue = activeContinuity?.enabled ? String(activeContinuity.target || 'off') : 'off'
  const activeContinuityWarnings = activeContinuity?.warnings ?? []
  const continuityIsRefMode = activeContinuityMode === 'ref2va'
  const continuitySelectOptions = [
    { value: 'off', label: '关闭（不接上一段尾帧）' },
    {
      value: 'first_frame',
      label: '上一段尾帧 → 本段首帧（i2va / fl2va）',
      disabled: continuityIsRefMode && activeContinuityValue !== 'first_frame',
    },
    {
      value: 'reference',
      label: '上一段尾帧 → 最优先参考图（Picture 1，ref2va）',
      disabled: !continuityIsRefMode && activeContinuityValue !== 'reference',
    },
  ]

  // 切换段时重置播放版本
  useEffect(() => {
    setActiveClipId(null)
  }, [activeSid])

  // 当前段的视频参考图（播放器详情与提示词编辑器共用）
  useEffect(() => {
    if (!activeSeg || demo) {
      setActiveVideoRefs(null)
      setActiveVideoRefsLoading(false)
      return
    }
    let cancelled = false
    setActiveVideoRefsLoading(true)
    getVideoRefOptions(activeSeg.id)
      .then((res) => {
        if (!cancelled) setActiveVideoRefs(res)
      })
      .catch(() => {
        if (!cancelled) setActiveVideoRefs(null)
      })
      .finally(() => {
        if (!cancelled) setActiveVideoRefsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeSeg?.id, demo, clips])

  const toastErr = (title: string, e: unknown) => {
    const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
    app.toast(title, {
      tone: 'danger',
      detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
    })
  }

  const afterEnqueue = async (res: EnqueueResp, what: string) => {
    app.toast(`已受理：${what}`, {
      tone: 'success',
      detail: `${res.message ?? `${res.job_ids?.length ?? 0} 个任务已入队`}${res.reused ? '（复用已有任务）' : ''} · 旧版保留`,
      scope: res.run_id ? `run ${res.run_id}` : undefined,
    })
    await refreshJobs()
    await app.refreshQueue()
    await load()
  }

  const doGenerateSegment = async (seg: SegmentView, force: boolean) => {
    setBusy(`gen-${seg.id}`)
    try {
      const res = await generateSegmentVideo(seg.id, { mode: 'continue', force, confirm: true })
      await afterEnqueue(res, `${force ? '重跑' : '生成'} ${seg.code} 视频`)
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_VALIDATION') {
        app.toast(`${seg.code} 还不能生成视频`, {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}。可先在剧本页编译提示词、资产页选首帧，或回总览点「继续生产」自动补齐。`,
        })
      } else {
        toastErr(`生成 ${seg.code} 视频失败（未提交）`, e)
      }
    } finally {
      setBusy(null)
    }
  }

  const openPromptEditor = async (seg: SegmentView) => {
    const req = ++promptReqSeq.current
    setPromptOpen(true)
    setPromptLoading(true)
    setPromptError(null)
    setPromptBusy(null)
    setPromptDraft('')
    setPromptOriginal('')
    setPromptMeta(null)
    setPromptRefs(null)
    setPromptRefsDraft([])
    setPromptRefsOriginal([])
    setPromptRefsAuto(false)
    setPromptRefsLoading(true)
    setPromptRefsError(null)
    setPromptRefsBusy(null)
    try {
      const [res, refRes] = await Promise.allSettled([getSegmentPrompts(seg.id), getVideoRefOptions(seg.id)])
      if (!mounted.current || req !== promptReqSeq.current) return
      if (res.status === 'fulfilled') {
        const items = res.value.items ?? []
        const selected = items.find((i) => Number(i.version) === Number(res.value.selected_version))
          ?? items.find((i) => i.selected)
          ?? items[0]
        const text = selected?.prompt_text ?? ''
        setPromptDraft(text)
        setPromptOriginal(text)
        setPromptMeta(selected ? { version: selected.version, format: selected.format, dialect: selected.dialect } : null)
      } else {
        setPromptError(isApiError(res.reason) ? res.reason : new ApiError('E_UNKNOWN', errorText(res.reason)))
      }
      if (refRes.status === 'fulfilled') {
        setPromptRefs(refRes.value)
        setPromptRefsDraft(refRes.value.effective_refs)
        setPromptRefsOriginal(refRes.value.effective_refs)
        setPromptRefsAuto(false)
        setActiveVideoRefs(refRes.value)
      } else {
        setPromptRefsError(isApiError(refRes.reason) ? refRes.reason : new ApiError('E_UNKNOWN', errorText(refRes.reason)))
      }
    } catch (e) {
      if (!mounted.current || req !== promptReqSeq.current) return
      setPromptError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current && req === promptReqSeq.current) {
        setPromptLoading(false)
        setPromptRefsLoading(false)
      }
    }
  }

  const closePromptEditor = () => {
    if (promptBusy || promptRefsBusy) return
    promptReqSeq.current += 1
    setPromptOpen(false)
    setPromptLoading(false)
    setPromptRefsLoading(false)
    setPromptError(null)
    setPromptRefsError(null)
  }

  const togglePromptRef = (item: VideoRefItem) => {
    if (!promptRefs || !item.selectable) return
    setPromptRefsAuto(false)
    setPromptRefsDraft((prev) => {
      if (prev.includes(item.token)) return prev.filter((x) => x !== item.token)
      const max = promptRefs.max_refs ?? 9
      if (prev.length >= max) {
        app.toast(`最多选择 ${max} 张视频参考图`, { tone: 'warn', detail: '取消一张再勾选；顺序即 <Picture N> 编号' })
        return prev
      }
      return [...prev, item.token]
    })
  }

  const movePromptRef = (token: string, dir: -1 | 1) => {
    setPromptRefsAuto(false)
    setPromptRefsDraft((prev) => {
      const i = prev.indexOf(token)
      const j = i + dir
      if (i < 0 || j < 0 || j >= prev.length) return prev
      const next = [...prev]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
  }

  const resetPromptRefsAuto = () => {
    if (!promptRefs) return
    setPromptRefsDraft(promptRefs.auto_refs)
    setPromptRefsAuto(true)
  }

  const insertPromptRefToken = (token: string) => {
    const el = promptTextareaRef.current
    const start = el?.selectionStart ?? promptDraft.length
    const end = el?.selectionEnd ?? start
    const next = promptDraft.slice(0, start) + token + promptDraft.slice(end)
    setPromptDraft(next)
    window.requestAnimationFrame(() => {
      el?.focus()
      const pos = start + token.length
      try {
        el?.setSelectionRange(pos, pos)
      } catch {
        /* ignore */
      }
    })
  }

  const persistPromptRefs = async (seg: SegmentView): Promise<VideoRefOptions | null> => {
    if (!promptRefsDirty) return promptRefs
    const payload = promptRefsAuto || !promptRefsDraft.length ? { auto: true } : { refs: promptRefsDraft }
    const res = await putVideoRefs(seg.id, payload)
    setPromptRefs(res)
    setPromptRefsDraft(res.effective_refs)
    setPromptRefsOriginal(res.effective_refs)
    setPromptRefsAuto(false)
    setActiveVideoRefs(res)
    return res
  }

  const doCompilePromptFromRefs = async (seg: SegmentView) => {
    if (promptRefsBusy || promptBusy) return
    setPromptRefsBusy('compile')
    setPromptError(null)
    setPromptRefsError(null)
    try {
      await persistPromptRefs(seg)
      await compilePrompts(pid, { ep: seg.ep, segs: [seg.idx], force: true })
      const res = await getSegmentPrompts(seg.id)
      const items = res.items ?? []
      const selected = items.find((i) => Number(i.version) === Number(res.selected_version))
        ?? items.find((i) => i.selected)
        ?? items[0]
      const text = selected?.prompt_text ?? ''
      setPromptDraft(text)
      setPromptOriginal(text)
      setPromptMeta(selected ? { version: selected.version, format: selected.format, dialect: selected.dialect } : null)
      await load()
      app.toast('已按当前参考图重新编译提示词', {
        tone: 'success',
        detail: '新版本已设为当前；<Picture N> 与参考图顺序一致，可直接保存并重生成',
      })
    } catch (e) {
      setPromptError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setPromptRefsBusy(null)
    }
  }

  const doSaveVideoPrompt = async (seg: SegmentView, regenerate: boolean) => {
    const text = promptDraft.trim()
    if (!text) {
      setPromptError(new ApiError('E_VALIDATION', '提示词不能为空'))
      return
    }
    if (regenerate && activeJobForSegment(videoJobs, seg.id)) {
      setPromptError(new ApiError('E_BUSY', '该段视频正在生成，请等待任务结束后再重抽；提示词可先保存'))
      return
    }
    const refsChanged = promptRefsDirty
    const promptChanged = text !== promptOriginal.trim()
    if (!refsChanged && !promptChanged && !regenerate) {
      app.toast('提示词与参考图均未改动', { tone: 'info' })
      return
    }
    setPromptBusy(regenerate ? 'regenerate' : 'save')
    setPromptError(null)
    try {
      if (refsChanged) await persistPromptRefs(seg)
      if (promptChanged) {
        await putSegmentPrompt(seg.id, text, {
          dialect: promptMeta?.dialect || 'zh',
          format: promptMeta?.format || seg.mode || 'ref2va',
          select: true,
        })
      }
      setPromptOpen(false)
      await load()
      if (regenerate) {
        await doGenerateSegment(seg, true)
        if (refsChanged && !promptChanged) {
          app.toast('参考图已更新，已按原提示词入队重跑', {
            tone: 'info',
            detail: '参考图顺序变化时 <Picture N> 编号也会变化；如提示词未同步，请用「按参考图重编译提示词」或手动调整占位符',
          })
        }
      } else {
        const title = promptChanged && refsChanged
          ? '视频提示词与参考图已保存'
          : promptChanged
            ? '视频提示词已保存为新版本'
            : '视频参考图已保存'
        app.toast(title, {
          tone: 'success',
          detail: promptChanged
            ? `已设为 ${seg.code} 当前版本；旧版保留；可随时点「重跑」按新提示词生成视频`
            : refsChanged
              ? '参考图入参顺序已更新；如提示词里的 <Picture N> 需要对应，可点「按参考图重编译提示词」'
              : '未生成视频；旧版保留',
        })
      }
    } catch (e) {
      setPromptError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setPromptBusy(null)
    }
  }

  const doGenerateMissing = async (targets: SegmentView[]) => {
    setBusy('gen-missing')
    try {
      const res = await generateVideo(pid, {
        segment_ids: targets.map((s) => s.id),
        mode: 'continue',
        force: false,
        confirm: true,
      })
      await afterEnqueue(res, `生成 ${targets.length} 段视频`)
    } catch (e) {
      toastErr('批量生成视频失败（未提交）', e)
    } finally {
      setBusy(null)
    }
  }

  // ref2va 用资产参考图（关键帧可选）；只有 i2va/fl2va 才必须有首帧。
  // 平台的生产链路要允许“只有资产+提示词”直接批量出视频。
  const eligibleForVideo = (seg: SegmentView): boolean => {
    if (seg.selected?.prompt_version == null) return false
    const mode = String(seg.mode || 'ref2va').toLowerCase()
    if (mode === 'ref2va') return true
    return Boolean(seg.selected?.keyframe_id)
  }

  const requestGenerateMissing = () => {
    const missing = segments.filter((s) => eligibleForVideo(s) && !s.selected?.clip_id)
    const targets = missing.filter((s) => !activeVideoTargetIds.has(s.id))
    const activeSkipped = missing.length - targets.length
    if (!targets.length) {
      app.toast('没有可直接生成的缺失段', {
        tone: 'info',
        detail: activeSkipped
          ? `有 ${activeSkipped} 段正在生成中（已跳过）；其余段需已编译提示词，ref2va 还要有已选资产参考（或已选首帧），i2va/fl2va 必须有首帧。`
          : '视频生成需已编译提示词；ref2va 还要有已选资产参考（或已选首帧），i2va/fl2va 必须有首帧。请先在剧本页编译提示词 / 资产页选版本，或点「继续生产」。',
      })
      return
    }
    if (targets.length > 3) {
      setConfirm({
        title: '批量生成确认',
        subtitle: `生成 ${targets.length} 段视频 · 超过自动确认上限 3`,
        confirmLabel: `确认生成 ${targets.length} 段`,
        tone: 'warn',
        icon: 'play',
        items: [
          { icon: 'alertTriangle', text: `本次将生成 ${targets.length} 段视频（超过自动上限 3），需确认后入队。` },
          ...(activeSkipped ? [{ icon: 'info' as const, text: `另有 ${activeSkipped} 段正在生成中，已跳过。` }] : []),
          { icon: 'info', text: '单卡串行、旧版保留；ComfyUI 有外部任务时 Worker 等待，不抢占。' },
          { icon: 'shield', text: '失败有错误码/修复建议，可在运行中心重试；不静默降级。' },
        ],
        run: () => doGenerateMissing(targets),
      })
      return
    }
    void doGenerateMissing(targets)
  }

  const doContinue = async () => {
    setBusy('continue')
    try {
      const res = await continueProduction(pid, { confirm: true, force: false })
      if (res.done) app.toast('所选段已完成', { tone: 'success', detail: res.message ?? '可前往成片与运行中心' })
      else await afterEnqueue(res, res.stage === 'assets' ? '继续生产 · 生成资产' : res.stage === 'keyframes' ? '继续生产 · 生成关键帧' : '继续生产 · 生成视频')
    } catch (e) {
      toastErr('继续生产失败（未提交）', e)
    } finally {
      setBusy(null)
    }
  }

  const doCancel = async (job: Job) => {
    setBusy(`cancel-${job.id}`)
    try {
      const res = await cancelJob(job.id)
      const after = res && typeof res === 'object' ? (res as Job) : null
      const immediate = after?.status === 'cancelled'
      app.toast(immediate ? '已取消排队任务' : '已请求取消任务', {
        tone: 'info',
        detail: immediate
          ? `${jobStageLabel(job.stage)} · ${job.id.slice(-8)} · 已从队列移除（旧版保留）`
          : `${jobStageLabel(job.stage)} · ${job.id.slice(-8)} · 等待 Worker 在安全点停止（旧版保留）`,
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr('取消失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doRetry = async (job: Job) => {
    setBusy(`retry-${job.id}`)
    try {
      await retryJob(job.id)
      app.toast('已重试任务', { tone: 'success', detail: `${jobStageLabel(job.stage)} · ${job.id.slice(-8)} · 已重新入队` })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      toastErr('重试失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doSelectClip = async (clip: Clip) => {
    setBusy(`select-${clip.id}`)
    try {
      const res = await selectClip(clip.id)
      app.toast(`已设为当前版本 v${res.version ?? clipVersion(clip)}`, {
        tone: 'success',
        detail: `该段后续成片/交付使用此版本，旧版保留${res.stale_segments ? ' · 已有成片已标记为待重跑' : ''}`,
      })
      await load()
    } catch (e) {
      toastErr('设为当前版本失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doDeleteClip = async (clip: Clip) => {
    if (isDemoProjectId(pid)) return
    if (!window.confirm(`删除视频 v${clipVersion(clip)}？\n\n该操作会删除视频文件；若它是当前版本，会自动切到最新剩余版本，已有成片会标记为待重跑。`)) return
    setBusy(`delete-${clip.id}`)
    try {
      await deleteClip(clip.id, true)
      app.toast(`已删除视频 v${clipVersion(clip)}`, { tone: 'success', detail: '视频文件和版本记录已删除' })
      setActiveClipId(null)
      await load()
    } catch (e) {
      toastErr('删除视频失败', e)
    } finally {
      setBusy(null)
    }
  }

  const runtime = useCallback((seg: SegmentView) => segmentRuntime(seg, videoJobs), [videoJobs])

  const filtered = useMemo(() => {
    return segments.filter((s) => {
      const rt = runtime(s)
      switch (filter) {
        case 'todo':
          return TODO_STATUSES.includes(rt.status)
        case 'stale':
          return rt.status === 'stale'
        case 'failed':
          return rt.status === 'failed'
        case 'done':
          return rt.status === 'done'
        default:
          return true
      }
    })
  }, [segments, runtime, filter])

  /* ------------------------------------------- 多选段 + 批量操作（视频页） */
  const filteredIds = useMemo(() => filtered.map((s) => s.id), [filtered])
  const {
    selected: selectedSegs,
    toggle: toggleSeg,
    setMany: setSegsMany,
    selectAll: selectAllSegs,
    clear: clearSegs,
    allSelected: allFilteredSelected,
    someSelected: someFilteredSelected,
  } = useBatchSelection<string>(filteredIds)

  const selectedSegments = useMemo(() => segments.filter((s) => selectedSegs.has(s.id)), [segments, selectedSegs])

  /* ---------------------------------------------- 接上一段尾帧（视频连贯） */
  const doSaveContinuity = async (value: 'off' | 'first_frame' | 'reference') => {
    if (!activeSeg || continuityBusy || demo) return
    if (value === activeContinuityValue) return
    setContinuityBusy(true)
    try {
      const body = value === 'off' ? { enabled: false } : { enabled: true, target: value }
      const res = await putVideoContinuity(activeSeg.id, body)
      setActiveVideoRefs(res)
      await load()
      const warnings = res.warnings ?? []
      const detail = warnings.length
        ? warnings.join('；')
        : value === 'off'
          ? '下次生成/重跑时不再取上一段尾帧'
          : res.changed
            ? '现有视频已标记待重跑；下次生成/重跑时生效'
            : '设置未变化'
      app.toast(
        value === 'off'
          ? '已关闭接上一段尾帧'
          : `已开启接上段尾帧：${value === 'reference' ? '最优先参考图（Picture 1）' : '本段首帧'}`,
        { tone: warnings.length ? 'warn' : 'success', detail },
      )
    } catch (e) {
      toastErr('设置接上段尾帧失败', e)
    } finally {
      setContinuityBusy(false)
    }
  }

  const openContinuityBatch = () => {
    if (!selectedSegments.length || demo) return
    setContinuityBatchError(null)
    setContinuityBatchValue('auto')
    setContinuityBatchOpen(true)
  }

  const closeContinuityBatch = () => {
    if (continuityBatchBusy) return
    setContinuityBatchOpen(false)
    setContinuityBatchError(null)
  }

  const submitContinuityBatch = async () => {
    if (!selectedSegments.length || continuityBatchBusy) return
    setContinuityBatchBusy(true)
    setContinuityBatchError(null)
    try {
      const enabled = continuityBatchValue !== 'off'
      const target: VideoContinuityTarget | undefined =
        continuityBatchValue === 'off' ? undefined : continuityBatchValue
      const res = await batchVideoContinuity(pid, {
        segment_ids: selectedSegments.map((s) => s.id),
        enabled,
        ...(target ? { target } : {}),
      })
      const updated = res.updated ?? []
      const skipped = res.skipped ?? []
      const failed = res.failed ?? []
      setContinuityBatchOpen(false)
      await load()
      const detailParts = [
        `${updated.length} 段已更新`,
        skipped.length ? `${skipped.length} 段跳过` : '',
        failed.length ? `${failed.length} 段失败` : '',
        ...skipped.slice(0, 3).map((x) => `${x.code || x.segment_id.slice(-8)}：${x.reason}`),
        ...failed.slice(0, 3).map((x) => `${x.code || x.segment_id.slice(-8)}：${x.error}`),
      ].filter(Boolean)
      app.toast(
        failed.length ? '接上段尾帧批量设置部分失败' : skipped.length ? '接上段尾帧批量设置部分完成' : '接上段尾帧批量设置完成',
        { tone: failed.length ? 'danger' : skipped.length ? 'warn' : 'success', detail: detailParts.join('；') },
      )
      setContinuityBatchValue('auto')
    } catch (e) {
      setContinuityBatchError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setContinuityBatchBusy(false)
    }
  }

  const selectedNames = useMemo(() => {
    const codes = selectedSegments.map((s) => s.code)
    return codes.slice(0, 12).join('、') + (codes.length > 12 ? ` 等 ${codes.length} 段` : '')
  }, [selectedSegments])

  // 选中段当前所有活跃 video 任务（queued / submitting / running 全部纳入，支持批量取消）。
  const selectedActiveVideoJobs = useMemo(
    () => videoJobs.filter((j) => j.target_type === 'segment' && selectedSegs.has(String(j.target_id)) && isActiveJob(j)),
    [videoJobs, selectedSegs],
  )

  // 选中段最近一次失败（failed/interrupted）且当前没有活跃任务的 video 任务。
  const selectedFailedVideoJobs = useMemo(() => {
    const out: Job[] = []
    for (const seg of selectedSegments) {
      if (activeVideoTargetIds.has(seg.id)) continue
      const latest = latestJobForSegment(videoJobs, seg.id)
      if (latest && RETRYABLE_FAILED_STATUSES.includes(latest.status)) out.push(latest)
    }
    return out
  }, [selectedSegments, activeVideoTargetIds, videoJobs])

  // 选中段各自的当前选中视频（用于「批量删除当前视频」）。
  const selectedCurrentClips = useMemo(() => {
    const out: Clip[] = []
    for (const seg of selectedSegments) {
      const cid = seg.selected?.clip_id
      if (!cid) continue
      const clip = clips.find((c) => c.id === cid)
      if (clip) out.push(clip)
    }
    return out
  }, [selectedSegments, clips])

  // 选中段的全部视频版本（用于「批量删除全部版本」）。
  const selectedAllClips = useMemo(() => {
    const out: Clip[] = []
    for (const seg of selectedSegments) out.push(...clipsFor(seg))
    return out
  }, [selectedSegments, clipsFor])

  const segCodeById = useMemo(() => new Map(segments.map((s) => [s.id, s.code])), [segments])

  const executeCancelJobs = async (jobIds: string[], allProject: boolean, busyKey: string) => {
    setBusy(busyKey)
    try {
      // 批量取消关键路径：项目级 all=true 由服务端一次事务找出所有活跃任务；
      // 选中段/选中任务则传明确 job_ids，同样支持 queued / submitting / running。
      const res = allProject
        ? await cancelJobsBatch([], { projectId: pid, all: true, confirm: true })
        : await cancelJobsBatch(jobIds, { confirm: true })
      const cancelled = Number(res.cancelled ?? 0)
      const requested = Number(res.requested ?? 0)
      const immediate = Math.max(0, cancelled - requested)
      const errs = res.errors ?? []
      const skipped = res.skipped ?? []
      const parts = [
        `立即取消（排队）${immediate} 个`,
        `已请求取消（提交中/运行中）${requested} 个`,
        skipped.length ? `已跳过（已结束）${skipped.length} 个` : '',
        errs.length ? `失败 ${errs.length} 个：${errs.slice(0, 2).map((e) => e.error).join('；')}` : '',
      ].filter(Boolean)
      const title = cancelled === 0
        ? '没有可取消的活动任务'
        : requested > 0 && immediate === 0
          ? `已请求取消 ${cancelled} 个任务`
          : `已取消 ${cancelled} 个任务`
      app.toast(title, {
        tone: errs.length ? 'warn' : cancelled > 0 ? 'success' : 'info',
        detail: parts.join(' · ') || '任务可能已结束或已被取消',
      })
      setBannerSelected(new Set())
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr(allProject ? '取消全部生成失败' : '批量取消生成失败', e)
    } finally {
      setBusy(null)
    }
  }

  const requestCancelJobs = (
    jobsToCancel: Job[],
    opts: { title: string; subtitle: string; allProject?: boolean; busyKey: string },
  ) => {
    if (!jobsToCancel.length) {
      app.toast('没有可取消的活动任务', { tone: 'info' })
      return
    }
    const queued = jobsToCancel.filter((j) => j.status === 'queued').length
    const submitting = jobsToCancel.filter((j) => j.status === 'submitting').length
    const running = jobsToCancel.filter((j) => j.status === 'running').length
    const stageCounts = new Map<string, number>()
    for (const j of jobsToCancel) stageCounts.set(j.stage, (stageCounts.get(j.stage) ?? 0) + 1)
    const stageText = [...stageCounts.entries()].map(([st, n]) => `${jobStageLabel(st)} ${n}`).join(' · ')
    const previewItems = jobsToCancel.slice(0, 10).map((j) => {
      const name = j.target_type === 'segment'
        ? segCodeById.get(String(j.target_id)) ?? String(j.target_id).slice(-6)
        : j.id.slice(-8)
      return `${name}（${activeStatusLabel(j.status, true)}）`
    })
    const preview = previewItems.join('、') + (jobsToCancel.length > 10 ? ` 等 ${jobsToCancel.length} 个` : '')
    const items: ConfirmItem[] = [
      {
        icon: 'alertTriangle',
        text: opts.allProject
          ? `将取消本项目全部 ${jobsToCancel.length} 个进行中任务（${stageText}）：${preview}`
          : `将取消 ${jobsToCancel.length} 个进行中任务（${stageText}；排队 ${queued} · 提交中 ${submitting} · 运行中 ${running}）：${preview}`,
      },
      { icon: 'info', text: '排队中任务立即取消；提交中/运行中任务发送取消请求，Worker 会在安全点停止（先显示「取消中…」，随后变为已取消）。' },
      {
        icon: 'shield',
        text: opts.allProject
          ? '已完成的视频版本与交付文件不受影响；不会删除任何文件。'
          : '旧版本与已生成视频不受影响；取消后可重新生成或重跑。',
      },
    ]
    setConfirm({
      title: opts.title,
      subtitle: opts.subtitle,
      confirmLabel: `确认取消 ${jobsToCancel.length} 个`,
      tone: 'danger',
      icon: 'x',
      items,
      run: () => executeCancelJobs(jobsToCancel.map((j) => j.id), Boolean(opts.allProject), opts.busyKey),
    })
  }

  /** 批量取消选中段当前进行中的视频任务（排队中/提交中/运行中）。 */
  const requestCancelSelectedVideo = () => {
    if (!selectedSegments.length) return
    if (!selectedActiveVideoJobs.length) {
      const selectedIds = new Set(selectedSegments.map((s) => s.id))
      const otherActive = jobs.filter(
        (j) => isActiveJob(j) && j.stage !== 'video' && j.target_type === 'segment' && selectedIds.has(String(j.target_id)),
      )
      app.toast('选中段没有进行中的视频任务', {
        tone: 'info',
        detail: otherActive.length
          ? `选中段有 ${otherActive.length} 个非视频任务进行中（资产/关键帧/成片等）；本页批量取消只针对视频任务，可到运行中心取消。`
          : '只有排队中/提交中/运行中的视频任务可以取消；已完成的视频不受影响。可切到「待生成/进行中」筛选后全选再取消。',
      })
      return
    }
    requestCancelJobs(selectedActiveVideoJobs, {
      title: '批量取消生成确认',
      subtitle: `取消选中段的 ${selectedActiveVideoJobs.length} 个视频任务`,
      busyKey: 'batch-cancel',
    })
  }

  /** 取消任务横幅里手动勾选的任务。 */
  const requestCancelBannerSelected = () => {
    const picked = activeJobs.filter((j) => bannerSelected.has(j.id))
    if (!picked.length) {
      app.toast('请先在任务横幅里勾选要取消的任务', { tone: 'info' })
      return
    }
    requestCancelJobs(picked, {
      title: '取消选中任务确认',
      subtitle: `取消勾选的 ${picked.length} 个进行中任务`,
      busyKey: 'cancel-banner-selected',
    })
  }

  /** 只取消本项目进行中的视频任务（保留资产/关键帧等其他任务）。 */
  const requestCancelAllVideo = () => {
    if (!activeVideoJobs.length) {
      app.toast('当前没有进行中的视频任务', { tone: 'info' })
      return
    }
    requestCancelJobs(activeVideoJobs, {
      title: '取消全部视频生成确认',
      subtitle: `取消本项目 ${activeVideoJobs.length} 个进行中的视频任务`,
      busyKey: 'cancel-all-video',
    })
  }

  /** 取消本项目全部进行中的任务（含资产/关键帧/视频/成片等）。 */
  const requestCancelAll = () => {
    if (!activeJobs.length) {
      app.toast('当前没有进行中的任务', { tone: 'info' })
      return
    }
    requestCancelJobs(activeJobs, {
      title: '取消全部生成确认',
      subtitle: `取消本项目全部 ${activeJobs.length} 个进行中任务（含资产/关键帧/视频/成片等）`,
      allProject: true,
      busyKey: 'cancel-all',
    })
  }

  const runBatchGenerate = async (targets: SegmentView[], force: boolean, skippedNote: string) => {
    setBusy(force ? 'batch-rerun' : 'batch-gen')
    try {
      const res = await generateVideo(pid, {
        segment_ids: targets.map((s) => s.id),
        mode: 'continue',
        force,
        confirm: true,
      })
      await afterEnqueue(res, `${force ? '重跑' : '生成'} ${targets.length} 段视频`)
      if (skippedNote) app.toast('部分选中段已跳过', { tone: 'info', detail: skippedNote })
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_VALIDATION') {
        app.toast(force ? '批量重跑未提交' : '批量生成未提交', {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}。可先补齐提示词/首帧，或到「资产与关键帧」「剧本与分镜」处理。`,
        })
      } else {
        toastErr(force ? '批量重跑视频失败（未提交）' : '批量生成视频失败（未提交）', e)
      }
    } finally {
      setBusy(null)
    }
  }

  /** 批量生成（force=false，复用已有任务/跳过不具备条件与正在生成的段）或批量重跑（force=true，新版本）。 */
  const requestBatchGenerate = (force: boolean) => {
    if (!selectedSegments.length) return
    const activeSkipped = selectedSegments.filter((s) => activeVideoTargetIds.has(s.id))
    const ineligibleSkipped = selectedSegments.filter((s) => !eligibleForVideo(s))
    const eligible = selectedSegments.filter((s) => eligibleForVideo(s) && !activeVideoTargetIds.has(s.id))
    const skippedParts: string[] = []
    if (activeSkipped.length) {
      skippedParts.push(`${activeSkipped.length} 段正在生成中（${activeSkipped.slice(0, 6).map((s) => s.code).join('、')}${activeSkipped.length > 6 ? ' 等' : ''}）`)
    }
    if (ineligibleSkipped.length) {
      skippedParts.push(`${ineligibleSkipped.length} 段不具备条件（${ineligibleSkipped.slice(0, 6).map((s) => s.code).join('、')}${ineligibleSkipped.length > 6 ? ' 等' : ''}；需已编译提示词，i2va/fl2va 还需首帧）`)
    }
    const skippedNote = skippedParts.length ? `已跳过：${skippedParts.join('；')}` : ''
    if (!eligible.length) {
      app.toast(force ? '没有可重跑的段' : '没有可直接生成的段', {
        tone: 'warn',
        detail: skippedNote || '所选段缺少已编译提示词或首帧；可先到剧本页编译提示词 / 资产页选首帧，或点「继续生产」自动补齐。',
      })
      return
    }
    const run = () => runBatchGenerate(eligible, force, skippedNote)
    if (force || eligible.length > 3) {
      const items: ConfirmItem[] = [
        {
          icon: 'alertTriangle',
          text: force
            ? `将强制重跑 ${eligible.length} 段视频（force=true），每段生成新版本，旧版保留。`
            : `本次将生成 ${eligible.length} 段视频（超过自动上限 3），需确认后入队。`,
        },
      ]
      if (skippedNote) items.push({ icon: 'info', text: skippedNote })
      items.push({ icon: 'info', text: '单卡串行；ComfyUI 有外部任务时 Worker 等待，不抢占。' })
      items.push({ icon: 'shield', text: '失败有错误码/修复建议，可在运行中心重试；不静默降级。' })
      setConfirm({
        title: force ? '批量重跑确认' : '批量生成确认',
        subtitle: force
          ? `重跑 ${eligible.length} 段视频 · force=true（每段生成新版本，旧版保留）`
          : `生成 ${eligible.length} 段视频 · 超过自动确认上限 3`,
        confirmLabel: force ? `确认重跑 ${eligible.length} 段` : `确认生成 ${eligible.length} 段`,
        tone: 'warn',
        icon: force ? 'refresh' : 'play',
        items,
        run,
      })
      return
    }
    void run()
  }

  /** 批量重试选中段最近一次 failed/interrupted 的视频任务。 */
  const doBatchRetryFailed = async () => {
    const targets = selectedFailedVideoJobs
    if (!targets.length) {
      app.toast('选中段没有可重试的失败视频任务', {
        tone: 'info',
        detail: '只有最近一次视频任务为 failed/interrupted 且当前没有进行中任务的段可重试；若任务仍在生成中，请先等待或取消。',
      })
      return
    }
    setBusy('batch-retry')
    try {
      const res = await retryJobsBatch(targets.map((j) => j.id), { confirm: true })
      const retried = Number(res.retried ?? 0)
      const errs = res.errors ?? []
      const skipped = res.skipped ?? []
      const newIds = (res.job_ids ?? []).map((id) => id.slice(-8)).join('、')
      const parts = [
        retried ? `新任务已入队${newIds ? `（${newIds}）` : ''}` : '',
        skipped.length ? `已跳过（不可重试）${skipped.length} 个` : '',
        errs.length ? `失败 ${errs.length} 个：${errs.slice(0, 2).map((e) => e.error).join('；')}` : '',
      ].filter(Boolean)
      app.toast(retried > 0 ? `已重试 ${retried} 个视频任务` : '没有可重试的任务', {
        tone: errs.length ? 'warn' : retried > 0 ? 'success' : 'info',
        detail: parts.join(' · ') || '任务已重新入队',
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr('批量重试失败', e)
    } finally {
      setBusy(null)
    }
  }

  /** 批量删除选中段各自的当前视频（保留确认与自动回退语义）。 */
  const doBatchDeleteCurrentClips = async () => {
    if (isDemoProjectId(pid)) return
    const targets = selectedCurrentClips
    if (!targets.length) {
      app.toast('选中段没有当前视频可删除', {
        tone: 'info',
        detail: '只有已生成并设为当前版本的段可删除；可先勾选已生成视频的段，或在段表里切换版本。',
      })
      return
    }
    const names = targets.map((c) => `${segCodeById.get(c.segment_id ?? '') ?? '?'} v${clipVersion(c)}`)
    const preview = names.slice(0, 8).join('、') + (names.length > 8 ? ` 等 ${names.length} 个` : '')
    if (!window.confirm(`批量删除选中段的 ${targets.length} 个当前视频版本？\n\n${preview}\n\n视频文件会删除；被删的当前版本会自动切到最新剩余版本，已有成片标为待重跑。不可恢复。`)) return
    setBusy('batch-delete-current')
    try {
      const r = await runBatch(targets, (c) => deleteClip(c.id, true), {
        keyOf: (c) => `${segCodeById.get(c.segment_id ?? '') ?? '?'} v${clipVersion(c)}`,
      })
      const s = batchSummary('批量删除当前视频', r)
      app.toast(s.text, { tone: s.tone, detail: s.detail ?? '视频文件和版本记录已删除；当前版本已自动回退，成片标为待重跑' })
      setActiveClipId(null)
      await load()
    } catch (e) {
      toastErr('批量删除当前视频失败', e)
    } finally {
      setBusy(null)
    }
  }

  /** 批量删除选中段的全部视频版本（含旧版，不可恢复）。 */
  const doBatchDeleteAllClips = async () => {
    if (isDemoProjectId(pid)) return
    const targets = selectedAllClips
    if (!targets.length) {
      app.toast('选中段没有视频版本可删除', { tone: 'info' })
      return
    }
    if (!window.confirm(`批量删除选中段的全部 ${targets.length} 个视频版本？\n\n将删除这些段的全部历史版本视频文件（含当前版本）；当前版本会自动回退到剩余版本或清空，已有成片标为待重跑。不可恢复。`)) return
    setBusy('batch-delete-all')
    try {
      const r = await runBatch(targets, (c) => deleteClip(c.id, true), {
        keyOf: (c) => `${segCodeById.get(c.segment_id ?? '') ?? '?'} v${clipVersion(c)}`,
      })
      const s = batchSummary('批量删除全部视频版本', r)
      app.toast(s.text, { tone: s.tone, detail: s.detail ?? '视频文件和版本记录已删除；成片标为待重跑' })
      setActiveClipId(null)
      await load()
    } catch (e) {
      toastErr('批量删除全部视频版本失败', e)
    } finally {
      setBusy(null)
    }
  }

  /* ------------------------------------------------------------ 渲染 */
  if (demo) {
    return (
      <div className="page video-page">
        <div className="page-head">
          <div>
            <div className="eyebrow">
              <Icon name="video" size={13} /> 视频与时间线
            </div>
            <h1 className="page-title">视频与时间线</h1>
            <div className="page-sub">演示项目为只读演示数据；真实项目可在此生成/重跑/取消/重试视频、切换版本回放并查看参数与提示词。</div>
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
            icon="video"
            title="演示项目不含真实视频文件"
            description="打开真实项目（新建或导入旧项目）体验：段条状态 → 生成/重跑 → 轮询任务进度 → 播放选中 clip → 版本切换 → 参数/提示词摘要。"
            action={
              <Button variant="primary" icon="folder" onClick={() => navigate('/')}>
                返回项目列表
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
      <div className="page video-page">
        <div className="page-head">
          <div>
            <Skeleton width={140} height={12} />
            <div style={{ height: 8 }} />
            <Skeleton width={260} height={30} />
          </div>
        </div>
        <Skeleton height={64} radius={12} />
        <div style={{ height: 12 }} />
        <div className="video-layout">
          <Skeleton height={460} radius={12} />
          <Skeleton height={460} radius={12} />
        </div>
      </div>
    )
  }

  if (error || !project) {
    return (
      <div className="page">
        <ErrorCard
          title="无法加载视频与时间线"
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

  const activeRuntime = activeSeg ? runtime(activeSeg) : null
  const activeJob = activeRuntime?.activeJob
  const activeFailedJob = activeRuntime?.failedJob
  const activeVideoPath = mediaPath(activePlaybackClip?.video_path, pid)

  const counts = {
    all: segments.length,
    todo: segments.filter((s) => TODO_STATUSES.includes(runtime(s).status)).length,
    stale: segments.filter((s) => runtime(s).status === 'stale').length,
    failed: segments.filter((s) => runtime(s).status === 'failed').length,
    done: segments.filter((s) => runtime(s).status === 'done').length,
  }

  // ComfyUI 占用只认后端区分好的 own_busy / external_busy：平台自己的运行任务
  // 不再被误报成「外部占用」；external_busy 才显示外部占用与外部计数。
  // 兼容旧响应（字段缺失）时回退到 queue.busy + worker.current_job_id，与 AppShell 一致。
  const comfy = app.queue?.comfy
  const comfyQueueBusy = Boolean(comfy?.queue?.busy)
  const workerJobId = app.queue?.worker?.current_job_id
  const comfyOwnBusy = comfy?.own_busy ?? (comfyQueueBusy && Boolean(workerJobId))
  const comfyExternalBusy = comfy?.external_busy ?? (comfyQueueBusy && !comfyOwnBusy)
  const externalRunning = Number(comfy?.external_running_count ?? 0)
  const externalPending = Number(comfy?.external_pending_count ?? 0)

  const activeParams = (activePlaybackClip?.params ?? {}) as Record<string, unknown>
  const activeLoras = normalizeLoras(activeParams.loras)
  const activeRefs = Array.isArray(activePlaybackClip?.refs) ? (activePlaybackClip?.refs as { path?: string; role?: string }[]) : []
  const activePrompt = typeof activeParams.prompt === 'string' ? activeParams.prompt : ''

  const batchActions: BatchAction[] = [
    {
      key: 'generate',
      label: '批量生成',
      icon: 'play',
      variant: 'primary',
      onClick: () => requestBatchGenerate(false),
      loading: busy === 'batch-gen',
      disabled: busy !== null,
      title: '对选中段批量生成视频（force=false；跳过未编译提示词/缺首帧/正在生成的段；>3 段需确认）',
    },
    {
      key: 'rerun',
      label: '批量重跑',
      icon: 'refresh',
      variant: 'secondary',
      onClick: () => requestBatchGenerate(true),
      loading: busy === 'batch-rerun',
      disabled: busy !== null,
      title: '对选中段强制重跑视频（force=true，新版本，旧版保留；跳过正在生成/不具备条件的段；需确认）',
    },
    {
      key: 'continuity',
      label: '接上段尾帧',
      icon: 'link',
      variant: 'secondary',
      onClick: openContinuityBatch,
      disabled: busy !== null,
      title: '批量设置选中段的「接上一段尾帧」：作为本段首帧（i2va/fl2va）或最优先参考图（ref2va），或关闭；已生成视频会标为待重跑',
    },
    {
      key: 'cancel',
      label: `批量取消生成（${selectedActiveVideoJobs.length}）`,
      icon: 'x',
      variant: 'danger',
      onClick: () => requestCancelSelectedVideo(),
      loading: busy === 'batch-cancel',
      disabled: busy !== null,
      title: '取消选中段当前排队中/提交中/运行中的视频任务（无活动任务时会提示）',
    },
    {
      key: 'retry',
      label: `批量重试失败（${selectedFailedVideoJobs.length}）`,
      icon: 'rotate',
      variant: 'secondary',
      onClick: () => void doBatchRetryFailed(),
      loading: busy === 'batch-retry',
      disabled: busy !== null,
      title: '重试选中段最近一次 failed/interrupted 的视频任务（每个任务重新入队）',
    },
    {
      key: 'delete-current',
      label: `批量删除当前视频（${selectedCurrentClips.length}）`,
      icon: 'trash',
      variant: 'danger',
      onClick: () => void doBatchDeleteCurrentClips(),
      loading: busy === 'batch-delete-current',
      disabled: busy !== null,
      title: '删除选中段当前选中版本；被删当前版本自动回退到最新剩余版本，成片标为待重跑',
    },
    {
      key: 'delete-all',
      label: `批量删除全部版本（${selectedAllClips.length}）`,
      icon: 'trash',
      variant: 'ghost',
      onClick: () => void doBatchDeleteAllClips(),
      loading: busy === 'batch-delete-all',
      disabled: busy !== null,
      title: '删除选中段全部视频版本（含旧版，不可恢复）',
    },
  ]

  return (
    <div className="page video-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="video" size={13} /> 视频与时间线
            <span className="eyebrow__sep">/</span>
            {project.title}
          </div>
          <h1 className="page-title">
            视频与时间线
            <span className="page-title__badges">
              <Badge tone="neutral">{styleLabel(DEMO_STYLES, project.style)}</Badge>
              <Badge tone="neutral">{segments.length} 段 · {clips.length} 个视频版本</Badge>
              {activeJobs.length > 0 ? <Badge tone="info" dot>任务 {activeJobs.length} 个进行中</Badge> : null}
              {comfyExternalBusy ? (
                <Badge tone="warn" title={`ComfyUI 外部任务：运行 ${externalRunning} / 排队 ${externalPending}`}>
                  ComfyUI 外部占用{externalRunning || externalPending ? `（运行 ${externalRunning} / 排队 ${externalPending}）` : ''}
                </Badge>
              ) : null}
              {comfyOwnBusy ? (
                <Badge tone="info" dot title="ComfyUI 正在执行本平台的生成任务（own_busy），不计入外部占用">
                  ComfyUI 运行中（平台任务）
                </Badge>
              ) : null}
            </span>
          </h1>
          <div className="page-sub">
            段条状态（待生成/排队/提交中/生成中/已生成/失败/待重跑）→ 勾选段后一键批量生成/重跑/取消/重试/删除 → 选中段播放器/版本切换；任务轮询 <code>/api/projects/{'{pid}'}/jobs</code> 与 <code>/api/queue</code>。时间线剪辑/拼接请到「剪辑台」。
          </div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => { void load(); void refreshJobs(); void app.refreshQueue() }}>
            刷新
          </Button>
          <Button size="sm" variant="secondary" icon="home" onClick={() => navigate(`/p/${pid}`)}>
            项目总览
          </Button>
          <Button size="sm" variant="secondary" icon="image" onClick={() => navigate(`/p/${pid}/assets`)}>
            资产与关键帧
          </Button>
          <Button size="sm" variant="secondary" icon="clapper" onClick={() => navigate(`/p/${pid}/edit`)} title="打开剪辑台，编排时间线、拼接与渲染">
            剪辑时间线
          </Button>
          <Button size="sm" variant="secondary" icon="sparkles" onClick={() => void doContinue()} loading={busy === 'continue'} title="逐阶段推进：资产 → 关键帧 → 视频">
            继续生产
          </Button>
          <Button size="sm" variant="primary" icon="play" onClick={requestGenerateMissing} loading={busy === 'gen-missing'} disabled={!segments.length}>
            生成缺失
          </Button>
        </div>
      </div>

      {app.queue?.comfy?.online === false ? (
        <InlineNote tone="warn" className="assets-fail-note">
          <strong>ComfyUI 当前离线（127.0.0.1:8188）：</strong> 生成/重跑任务会安全排队等待，不会失败；启动 8188 后 Worker 自动执行（不是接口坏了）。队列：运行 {app.queue?.counts?.running ?? 0} / 排队 {app.queue?.counts?.queued ?? 0}。
        </InlineNote>
      ) : null}

      {activeJobs.length > 0 ? (
        <div className="job-banner" role="region" aria-label="进行中的任务">
          <Spinner size={18} label="任务进行中" />
          <div className="job-banner__body">
            <div className="job-banner__title">
              有 {activeJobs.length} 个任务进行中
              {activeJobs[0] ? <span className="muted"> · {jobProgressLabel(activeJobs[0])}</span> : null}
              {activeVideoJobs.length ? <span className="muted"> · 视频 {activeVideoJobs.length}</span> : null}
              {bannerSelected.size ? <span className="muted"> · 已勾选 {bannerSelected.size}</span> : null}
            </div>
            <div className="job-banner__list">
              <Checkbox
                checked={allBannerSelected}
                indeterminate={someBannerSelected && !allBannerSelected}
                onChange={(checked) => setBannerSelected(checked ? new Set(activeJobIds) : new Set())}
                label="全选任务"
                ariaLabel="全选进行中的任务"
              />
              {activeJobs.slice(0, 12).map((j) => (
                <span key={j.id} className="job-banner__item">
                  <Checkbox
                    checked={bannerSelected.has(j.id)}
                    onChange={(checked) => setBannerSelected((prev) => {
                      const next = new Set(prev)
                      if (checked) next.add(j.id)
                      else next.delete(j.id)
                      return next
                    })}
                    ariaLabel={`选择任务 ${j.id.slice(-8)}`}
                  />
                  <Badge tone="info" size="sm">{jobStageLabel(j.stage)}</Badge>
                  <span className="mono">{j.id.slice(-8)}</span>
                  <StatusBadge status={j.status} size="sm" label={jobProgressLabel(j)} />
                </span>
              ))}
              {activeJobs.length > 12 ? (
                <span className="muted">另有 {activeJobs.length - 12} 个任务（可「全选任务」后批量取消）</span>
              ) : null}
            </div>
            <div className="job-banner__hint">
              单卡串行；任务状态每 2.5s 自动刷新。
              {comfyExternalBusy
                ? ` ComfyUI 当前有外部任务（外部运行 ${externalRunning} / 排队 ${externalPending}），Worker 会等待空闲、不抢占。`
                : comfyOwnBusy
                  ? ' ComfyUI 正在执行平台任务，队列按顺序串行。'
                  : ' ComfyUI 空闲时 Worker 自动执行；有外部任务时会等待、不抢占。'}
              {app.queue?.worker?.paused ? ' Worker 当前已暂停，任务会停在排队中。' : ''}
            </div>
          </div>
          <div className="job-banner__actions">
            {activeVideoJobs.length > 0 && activeVideoJobs.length < activeJobs.length ? (
              <Button
                size="sm"
                variant="secondary"
                icon="x"
                onClick={requestCancelAllVideo}
                loading={busy === 'cancel-all-video'}
                disabled={busy !== null}
                title="只取消本项目进行中的视频任务（保留资产/关键帧等其他任务）"
              >
                仅取消视频（{activeVideoJobs.length}）
              </Button>
            ) : null}
            {bannerSelected.size > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                icon="x"
                onClick={requestCancelBannerSelected}
                loading={busy === 'cancel-banner-selected'}
                disabled={busy !== null}
                title="取消上方勾选的任务"
              >
                取消选中（{bannerSelected.size}）
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="danger"
              icon="x"
              onClick={requestCancelAll}
              loading={busy === 'cancel-all'}
              disabled={busy !== null}
              title="取消本项目全部进行中的任务（含资产/关键帧/视频/成片等）"
            >
              取消全部生成
            </Button>
            <Button size="sm" variant="secondary" icon="list" onClick={() => navigate(`/p/${pid}/finish`)}>
              运行中心
            </Button>
          </div>
        </div>
      ) : null}

      {/* 段条 */}
      <div className="video-strip" role="list" aria-label="段条">
        {segments.length === 0 ? (
          <div className="video-strip__empty">
            <Icon name="list" size={14} /> 还没有段表
            <button type="button" className="link-btn" onClick={() => navigate(`/p/${pid}/screenplay`)}>
              去剧本与分镜 →
            </button>
          </div>
        ) : (
          segments.map((seg) => {
            const rt = runtime(seg)
            const segClips = clipsFor(seg)
            const selClip = segClips.find((c) => c.id === seg.selected?.clip_id) ?? segClips[0]
            const cancelling = Boolean(rt.activeJob?.cancel_requested_at)
            return (
              <button
                key={seg.id}
                type="button"
                role="listitem"
                className={cls('video-segchip', seg.id === activeSid && 'is-active', `video-segchip--${rt.status}`)}
                onClick={() => setActiveSid(seg.id)}
                title={`${seg.code} · ${seg.title || ''} · ${rt.progressText ?? rt.status}`}
              >
                <span className="video-segchip__code mono">{shortSeg(seg)}</span>
                <span className="video-segchip__title">{seg.title || '未命名'}</span>
                <span className="video-segchip__meta">
                  {selClip ? (
                    <Badge tone={rt.status === 'stale' ? 'stale' : rt.status === 'failed' ? 'danger' : 'success'} size="sm">
                      v{selClip.version ?? 1}{rt.status === 'stale' ? ' !' : ''}
                    </Badge>
                  ) : rt.status === 'queued' || rt.status === 'submitting' || rt.status === 'running' ? (
                    <StatusBadge status={rt.status} size="sm" label={cancelling ? '取消中…' : activeStatusLabel(rt.status, true)} />
                  ) : rt.status === 'failed' ? (
                    <Badge tone="danger" size="sm">失败</Badge>
                  ) : (
                    <Badge tone="neutral" size="sm">待生成</Badge>
                  )}
                </span>
              </button>
            )
          })
        )}
      </div>

      <div className="video-layout">
        {/* 左：段表 */}
        <section className="card video-table-card" aria-label="视频段表">
          <div className="sp-card-head">
            <div>
              <h2>
                <Icon name="list" size={15} /> 段表 · 视频状态
                <span className="sp-card-sub sp-card-sub--inline">第 1 集 · {segments.length} 段</span>
              </h2>
              <div className="sp-card-sub">勾选段后可一键批量生成/重跑/取消/重试/删除；状态叠加当前/最近任务（排队中/提交中/生成中）；生成需「已编译提示词」，ref2va 用资产参考（关键帧可选），i2va/fl2va 需首帧</div>
            </div>
            <Tabs
              variant="pill"
              ariaLabel="筛选段"
              value={filter}
              onChange={(v) => setFilter(v as VFilter)}
              items={[
                { key: 'all', label: '全部', count: counts.all },
                { key: 'todo', label: '待生成/进行中', count: counts.todo },
                { key: 'stale', label: '待重跑', count: counts.stale },
                { key: 'failed', label: '失败', count: counts.failed },
                { key: 'done', label: '已生成', count: counts.done },
              ]}
            />
          </div>
          {segments.length === 0 ? (
            <EmptyState
              compact
              icon="list"
              title="还没有段表"
              description="先到「剧本与分镜」建段表并编译提示词，再回来生成视频。"
              action={
                <Button size="sm" variant="primary" icon="book" onClick={() => navigate(`/p/${pid}/screenplay`)}>
                  去剧本与分镜
                </Button>
              }
            />
          ) : filtered.length === 0 ? (
            <EmptyState compact icon="search" title="当前筛选下没有段" description="切换筛选条件查看全部。" action={<Button size="sm" variant="secondary" onClick={() => setFilter('all')}>查看全部</Button>} />
          ) : (
            <div className="video-table-wrap">
              <table className="video-table">
                <thead>
                  <tr>
                    <th>
                      <Checkbox
                        checked={allFilteredSelected}
                        indeterminate={someFilteredSelected && !allFilteredSelected}
                        onChange={(checked) => setSegsMany(filteredIds, checked)}
                        ariaLabel="全选当前筛选的段"
                        label="全选"
                      />
                    </th>
                    <th>段</th>
                    <th>首帧</th>
                    <th>提示词</th>
                    <th>视频</th>
                    <th>组合</th>
                    <th>状态 / 进度</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((seg) => {
                    const rt = runtime(seg)
                    const segClips = clipsFor(seg)
                    const selClip = segClips.find((c) => c.id === seg.selected?.clip_id) ?? null
                    const activeJob = rt.activeJob
                    const failedJob = rt.failedJob
                    const cancelling = Boolean(activeJob?.cancel_requested_at)
                    const isActive = seg.id === activeSid
                    return (
                      <tr
                        key={seg.id}
                        className={cls('video-row', isActive && 'is-active', rt.status === 'failed' && 'is-failed', rt.status === 'stale' && 'is-stale')}
                        onClick={() => setActiveSid(seg.id)}
                      >
                        <td onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            checked={selectedSegs.has(seg.id)}
                            onChange={(checked) => toggleSeg(seg.id, checked)}
                            ariaLabel={`选择 ${seg.code}`}
                          />
                        </td>
                        <td>
                          <div className="video-row__seg">
                            <span className="mono video-row__code">{seg.code}</span>
                            <span className="video-row__title">{seg.title || '未命名'}</span>
                          </div>
                        </td>
                        <td>
                          <div className="video-row__frames">
                            {seg.selected?.keyframe_id ? (
                              <Badge tone="success" size="sm">已选首帧</Badge>
                            ) : (
                              <Badge tone="warn" size="sm">未选</Badge>
                            )}
                            {seg.video_continuity?.enabled ? (
                              <Badge
                                tone={seg.video_continuity.compatible ? 'info' : 'warn'}
                                size="sm"
                                title={`接上一段尾帧：${
                                  seg.video_continuity.prev_segment_code
                                    ? `取 ${seg.video_continuity.prev_segment_code} 选中视频最后一帧`
                                    : '上一段视频'
                                } → ${seg.video_continuity.target === 'reference' ? '最优先参考图（Picture 1）' : '本段首帧'}${
                                  seg.video_continuity.prev_ready ? '' : '（上一段尚未就绪）'
                                }`}
                              >
                                {seg.video_continuity.target === 'reference' ? '接尾帧·参考1' : '接尾帧·首帧'}
                              </Badge>
                            ) : null}
                          </div>
                        </td>
                        <td>
                          {seg.selected?.prompt_version != null ? (
                            <Badge tone="success" size="sm">v{seg.selected.prompt_version}</Badge>
                          ) : (
                            <Badge tone="warn" size="sm">未编译</Badge>
                          )}
                        </td>
                        <td>
                          {segClips.length ? (
                            <span className="video-row__versions">
                              {segClips.slice(0, 4).map((c) => (
                                <button
                                  key={c.id}
                                  type="button"
                                  className={cls('ver-chip', c.id === seg.selected?.clip_id && 'is-current', c.id === activePlaybackClip?.id && isActive && 'is-playing')}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setActiveSid(seg.id)
                                    setActiveClipId(c.id)
                                  }}
                                  title={`${c.id === seg.selected?.clip_id ? '当前版本' : '旧版/候选'} · v${c.version ?? 1} · ${fmtRelative(c.created_at)}`}
                                >
                                  v{c.version ?? 1}{c.id === seg.selected?.clip_id ? '★' : ''}
                                </button>
                              ))}
                              {segClips.length > 4 ? <span className="muted">+{segClips.length - 4}</span> : null}
                            </span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          <span className="video-row__combo" title={seg.effective?.video_recipe ?? ''}>
                            {recipeLabel([], seg.effective?.video_recipe ?? '')}
                          </span>
                        </td>
                        <td>
                          <div className="video-row__status">
                            {activeJob ? <Spinner size={14} label={`${seg.code} 视频${cancelling ? '取消中' : '生成中'}`} /> : null}
                            {rt.status === 'stale' ? (
                              <StatusBadge status="stale" size="sm" />
                            ) : rt.status === 'failed' ? (
                              <StatusBadge status="failed" size="sm" />
                            ) : cancelling ? (
                              <StatusBadge status={rt.status} size="sm" label="取消中…" />
                            ) : rt.status === 'queued' || rt.status === 'submitting' || rt.status === 'running' ? (
                              <StatusBadge status={rt.status} size="sm" label={activeStatusLabel(rt.status)} />
                            ) : rt.status === 'done' ? (
                              <StatusBadge status="done" size="sm" label="已生成" />
                            ) : (
                              <StatusBadge status="pending" size="sm" label="待生成" />
                            )}
                            {rt.progressText && !cancelling && rt.progressText !== activeStatusLabel(rt.status) ? (
                              <span className="video-row__reason">{rt.progressText}</span>
                            ) : null}
                            {cancelling ? <span className="video-row__reason">已发送取消请求，等待 Worker 在安全点停止（旧版保留）</span> : null}
                            {rt.status === 'stale' ? <span className="video-row__reason">组合/上游变更，待重跑（旧版保留）</span> : null}
                            {rt.status === 'done' && selClip ? (
                              <span className="video-row__reason">{selClip.duration_sec ?? '—'}s · {selClip.width ?? '—'}×{selClip.height ?? '—'} · {selClip.mode ?? '—'}</span>
                            ) : null}
                          </div>
                        </td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <div className="video-row__ops">
                            {activeJob ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon="x"
                                onClick={() => void doCancel(activeJob)}
                                loading={busy === `cancel-${activeJob.id}`}
                                disabled={cancelling}
                                title={cancelling ? '已发送取消请求，等待 Worker 在安全点停止' : '取消该任务（排队中立即取消；提交中/运行中发送取消请求）'}
                              >
                                {cancelling ? '取消中…' : '取消'}
                              </Button>
                            ) : rt.status === 'failed' && failedJob ? (
                              <>
                                <Button size="sm" variant="secondary" icon="rotate" onClick={() => void doRetry(failedJob)} loading={busy === `retry-${failedJob.id}`}>
                                  重试
                                </Button>
                                <Button size="sm" variant="ghost" icon="play" onClick={() => void doGenerateSegment(seg, true)} loading={busy === `gen-${seg.id}`}>
                                  重跑
                                </Button>
                              </>
                            ) : rt.status === 'stale' || rt.status === 'done' ? (
                              <Button size="sm" variant="secondary" icon="refresh" onClick={() => void doGenerateSegment(seg, true)} loading={busy === `gen-${seg.id}`}>
                                重跑
                              </Button>
                            ) : (
                              <Button size="sm" variant="secondary" icon="play" onClick={() => void doGenerateSegment(seg, false)} loading={busy === `gen-${seg.id}`}>
                                生成
                              </Button>
                            )}
                            <Button size="sm" variant="ghost" icon="eye" onClick={() => setActiveSid(seg.id)} title="在右侧查看">
                              查看
                            </Button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div className="video-table-foot">
            <span>
              <Icon name="info" size={12} /> 生成/重跑走 <code>POST /segments/{'{sid}'}/video/generate</code>（<code>mode=continue</code>）；批量生成/重跑走 <code>/projects/{'{pid}'}/video/generate</code>（&gt;3 需确认）；批量取消/重试走 <code>/batch/jobs/cancel|retry</code>。
            </span>
            <span className="muted">旧版保留 · 不做自动 A/B</span>
          </div>
        </section>

        {/* 右：播放器与详情 */}
        <aside className="card video-player-card" aria-label="播放器与详情">
          {!activeSeg ? (
            <EmptyState compact icon="video" title="选择左侧段查看视频" description="生成后在此播放、切换版本、查看参考/提示词/参数。" />
          ) : (
            <>
              <div className="sp-card-head">
                <div>
                  <h2>
                    <Icon name="play" size={15} /> {activeSeg.code} · {activeSeg.title || '未命名'}
                    {activePlaybackClip ? (
                      <Badge tone={activePlaybackClip.id === activeSelectedClipId ? 'success' : 'neutral'} size="sm">
                        v{activePlaybackClip.version ?? 1} {activePlaybackClip.id === activeSelectedClipId ? '当前' : '旧版/候选'}
                      </Badge>
                    ) : null}
                  </h2>
                  <div className="sp-card-sub">
                    {activeSeg.effective?.video_recipe ?? '—'} · {motionLabel(activeSeg.motion)} · {activeSeg.duration_sec ?? 8}s · {activeSeg.mode ?? '—'}
                    {activeRuntime?.progressText ? ` · ${activeRuntime.progressText}` : ''}
                  </div>
                </div>
                <div className="video-player-card__head-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="layers"
                    onClick={() => void openPromptEditor(activeSeg)}
                    title="查看/选择视频参考图（入参顺序对应提示词里的 <Picture N>），并编辑提示词"
                  >
                    参考图
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="fileText"
                    onClick={() => void openPromptEditor(activeSeg)}
                    title="编辑该段视频提示词；保存为新版本后可立即重跑（旧版保留）"
                  >
                    编辑提示词
                  </Button>
                  {activeJob ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="x"
                      onClick={() => void doCancel(activeJob)}
                      loading={busy === `cancel-${activeJob.id}`}
                      disabled={Boolean(activeJob.cancel_requested_at)}
                      title={activeJob.cancel_requested_at ? '已发送取消请求，等待 Worker 在安全点停止' : '取消该任务'}
                    >
                      {activeJob.cancel_requested_at ? '取消中…' : '取消任务'}
                    </Button>
                  ) : activeFailedJob ? (
                    <Button size="sm" variant="secondary" icon="rotate" onClick={() => void doRetry(activeFailedJob)} loading={busy === `retry-${activeFailedJob.id}`}>
                      重试失败任务
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={activePlaybackClip ? 'refresh' : 'play'}
                    onClick={() => void doGenerateSegment(activeSeg, Boolean(activePlaybackClip))}
                    loading={busy === `gen-${activeSeg.id}`}
                    disabled={Boolean(activeJob)}
                    title={activeJob ? (activeJob.cancel_requested_at ? '正在取消生成，等待任务结束' : '正在生成视频…') : activePlaybackClip ? '重跑该段视频（新版本，旧版保留）' : '生成该段视频'}
                  >
                    {activePlaybackClip ? '重跑' : '生成'}
                  </Button>
                </div>
              </div>

              {activeJob ? (
                <div className="kf-progress">
                  <Spinner size={16} label={activeJob.cancel_requested_at ? '正在取消视频生成' : '视频生成中'} />
                  <span>{activeJob.cancel_requested_at ? '正在取消视频生成…' : `视频生成中… ${jobProgressLabel(activeJob)}`}</span>
                  <span className="muted">· 任务 {activeJob.id.slice(-8)} · 已入队 {fmtRelative(activeJob.created_at)}</span>
                </div>
              ) : null}

              <div className="video-stage">
                {activeVideoPath ? (
                  <>
                    <video key={activePlaybackClip?.id} src={activeVideoPath} controls preload="metadata" playsInline className="video-player" />
                    {activeJob ? (
                      <div className="gen-spinner-overlay gen-spinner-overlay--video" role="status" aria-live="polite">
                        <Spinner size={30} label={activeJob.cancel_requested_at ? '正在取消视频生成' : '视频生成中'} />
                        <span className="gen-spinner-overlay__label">{activeJob.cancel_requested_at ? '正在取消视频生成…' : '视频生成中…'}</span>
                        <span className="gen-spinner-overlay__sub">{jobProgressLabel(activeJob)} · 任务 {activeJob.id.slice(-8)}</span>
                      </div>
                    ) : null}
                  </>
                ) : activeJob ? (
                  <div className="gen-placeholder gen-placeholder--video" role="status" aria-live="polite">
                    <Spinner size={30} label={activeJob.cancel_requested_at ? '正在取消视频生成' : '视频生成中'} />
                    <div className="gen-placeholder__title">{activeJob.cancel_requested_at ? '正在取消视频生成…' : '视频生成中…'}</div>
                    <div className="gen-placeholder__sub">{jobProgressLabel(activeJob)} · 任务 {activeJob.id.slice(-8)}</div>
                  </div>
                ) : (
                  <div className="video-stage__empty">
                    <Icon name="video" size={34} />
                    <div className="video-stage__title">
                      {activeRuntime?.status === 'failed' ? '视频生成失败' : activeRuntime?.status === 'stale' ? '组合已变更，待重跑' : '尚未生成视频'}
                    </div>
                    <div className="video-stage__desc">
                      {activeRuntime?.status === 'failed' && activeFailedJob
                        ? jobErrorText(activeFailedJob)
                        : activeSeg.selected?.prompt_version == null
                          ? '该段尚未编译提示词：先到「剧本与分镜」编译，或点「继续生产」自动编译。'
                          : String(activeSeg.mode || 'ref2va').toLowerCase() !== 'ref2va' && !activeSeg.selected?.keyframe_id
                            ? '该段为 i2va/fl2va，尚未选首帧：先到「资产与关键帧」生成并设为段首帧（或点「继续生产」自动补齐）。'
                            : '点右上「生成」入队；ref2va 使用已选资产参考（关键帧可选）；ComfyUI 有外部任务时 Worker 等待空闲、不抢占。'}
                    </div>
                    <div className="video-stage__actions">
                      <Button size="sm" variant="secondary" icon="image" onClick={() => navigate(`/p/${pid}/assets?seg=${activeSeg.idx}`)}>
                        资产与关键帧
                      </Button>
                      <Button size="sm" variant="secondary" icon="book" onClick={() => navigate(`/p/${pid}/screenplay?seg=${activeSeg.idx}`)}>
                        剧本与提示词
                      </Button>
                      <Button size="sm" variant="secondary" icon="layers" onClick={() => void openPromptEditor(activeSeg)}>
                        参考图
                      </Button>
                      <Button size="sm" variant="secondary" icon="fileText" onClick={() => void openPromptEditor(activeSeg)}>
                        编辑提示词
                      </Button>
                      <Button size="sm" variant="primary" icon="play" onClick={() => void doGenerateSegment(activeSeg, Boolean(activePlaybackClip))} loading={busy === `gen-${activeSeg.id}`}>
                        {activePlaybackClip ? '重跑' : '生成视频'}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {/* 接上一段尾帧：生成时取上一段选中视频最后一帧替换本段首帧 / 最优先参考图 */}
              <div className="video-continuity">
                <div className="video-continuity__head">
                  <span className="video-continuity__title">
                    <Icon name="link" size={13} /> 接上一段尾帧
                  </span>
                  <Select
                    size="sm"
                    value={activeContinuityValue}
                    onChange={(v) => void doSaveContinuity(v as 'off' | 'first_frame' | 'reference')}
                    options={continuitySelectOptions}
                    disabled={continuityBusy || Boolean(activeJob) || demo}
                    wrapperClassName="video-continuity__select"
                    aria-label="接上一段尾帧"
                  />
                  {continuityBusy ? <Spinner size={14} label="保存接上段尾帧" /> : null}
                </div>
                <div className="video-continuity__hint">
                  {activeContinuity?.enabled ? (
                    activeContinuity.compatible ? (
                      <>
                        生成本段时取上一段
                        {activeContinuity.prev_segment_code ? ` ${activeContinuity.prev_segment_code}` : ''}
                        {activeContinuity.prev_clip_version != null ? ` 选中视频 v${activeContinuity.prev_clip_version}` : ' 选中视频'}
                        的最后一帧，替换为本段
                        {activeContinuity.target === 'reference' ? '最优先参考图（<Picture 1>）' : '首帧'}
                        {activeContinuity.mode === 'fl2va' && activeContinuity.target === 'first_frame'
                          ? '（<Picture 2> 仍为本段关键帧）'
                          : activeContinuity.target === 'reference'
                            ? '（其余 <Picture N> 编号不变）'
                            : ''}
                        。
                        {activeContinuity.prev_ready
                          ? ''
                          : `上一段${activeContinuity.prev_segment_code ? ` ${activeContinuity.prev_segment_code}` : ''}尚未就绪：生成前需先完成上一段；同批生成会按顺序先跑上一段。`}
                      </>
                    ) : (
                      <>
                        当前视频模式 {activeContinuity.mode} 不支持该目标：请改选
                        {activeContinuity.mode === 'ref2va' ? '「最优先参考图」' : '「本段首帧」'}或关闭。
                      </>
                    )
                  ) : (
                    <>开启后：生成时自动提取上一段选中视频的最后一帧，替换为本段首帧（i2va/fl2va）或最优先参考图（ref2va）。当前模式 {activeContinuityMode}。</>
                  )}
                </div>
                {activeContinuity?.enabled && activeContinuityWarnings.length ? (
                  <div className="video-continuity__warnings">
                    {activeContinuityWarnings.slice(0, 3).map((w) => (
                      <span key={w}>· {w}</span>
                    ))}
                  </div>
                ) : null}
              </div>

              {activeClips.length > 0 ? (
                <div className="video-versions">
                  <div className="video-versions__head">
                    <span className="video-versions__title">
                      <Icon name="layers" size={13} /> 版本（{activeClips.length}）
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className="muted">点击切换回放；★=当前版本（旧版保留）</span>
                      {activePlaybackClip && activePlaybackClip.id !== activeSelectedClipId ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon="check"
                          onClick={() => void doSelectClip(activePlaybackClip)}
                          loading={busy === `select-${activePlaybackClip.id}`}
                          title="将当前回放的版本设为该段当前版本；旧版保留，可随时再切回"
                        >
                          设为当前版本
                        </Button>
                      ) : null}
                      {activePlaybackClip ? (
                        <Button
                          size="sm"
                          variant="danger"
                          icon="trash"
                          onClick={() => void doDeleteClip(activePlaybackClip)}
                          loading={busy === `delete-${activePlaybackClip.id}`}
                          disabled={busy !== null}
                          title="删除当前回放版本（文件+版本记录；不可恢复）"
                        >
                          删除此版本
                        </Button>
                      ) : null}
                    </span>
                  </div>
                  <div className="video-versions__chips">
                    {activeClips.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={cls('ver-chip ver-chip--lg', c.id === activePlaybackClip?.id && 'is-playing', c.id === activeSelectedClipId && 'is-current')}
                        onClick={() => setActiveClipId(c.id)}
                        title={`v${c.version ?? 1} · ${c.mode ?? ''} · ${fmtRelative(c.created_at)}`}
                      >
                        v{c.version ?? 1}
                        {c.id === activeSelectedClipId ? ' ★' : ''}
                        {c.id === activePlaybackClip?.id ? <span className="ver-chip__play"><Icon name="play" size={10} /></span> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* 视频参考图：即使还没生成视频，也先显示当前入参顺序与 <Picture N> 对应 */}
              {activeVideoRefs && activeVideoRefs.items.length ? (
                <div className="video-refs video-refs--planned">
                  <div className="video-params__title">
                    <Icon name="layers" size={13} /> 视频参考图（{activeVideoRefs.effective_refs.length}） · {activeVideoRefs.explicit ? '自定义顺序' : '自动选择'}
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="sliders"
                      onClick={() => void openPromptEditor(activeSeg)}
                      style={{ marginLeft: 'auto' }}
                      title="选择/排序视频参考图；顺序对应提示词里的 <Picture N>"
                    >
                      选择/排序
                    </Button>
                  </div>
                  {activeVideoRefs.effective_refs.length === 0 ? (
                    <div className="muted">还没有可用参考图；先到「资产与关键帧」生成并选中资产版本/关键帧。</div>
                  ) : (
                    <div className="video-refs__grid">
                      {activeVideoRefs.effective_refs.map((tok, idx) => {
                        const item = activeVideoRefs.items.find((it) => it.token === tok)
                        if (!item) return null
                        const src = mediaPath(item.path, pid)
                        if (!src) return null
                        const phs = activeVideoRefs.placeholders
                          .filter((p) => p.token === tok || (!p.token && item.is_keyframe))
                          .map((p) => p.placeholder)
                        const label = phs.length ? [...new Set(phs)].join(' / ') : `<Picture ${idx + 1}>`
                        return (
                          <a
                            key={tok}
                            href={src}
                            target="_blank"
                            rel="noreferrer"
                            className="video-ref video-ref--planned"
                            title={`${item.name} · ${label}`}
                          >
                            <img src={src} alt={item.name} loading="lazy" />
                            <span className="video-ref__token">{label}</span>
                          </a>
                        )
                      })}
                    </div>
                  )}
                  {activeVideoRefs.mode !== 'ref2va' ? (
                    <div className="muted">当前模式 {activeVideoRefs.mode}：使用首帧/尾帧（由关键帧卡片决定）；自定义参考图仅在 ref2va 生效。</div>
                  ) : null}
                  {activeVideoRefs.warnings?.length ? <div className="text-warn">{activeVideoRefs.warnings.join('；')}</div> : null}
                </div>
              ) : activeVideoRefsLoading ? (
                <div className="muted" style={{ padding: '4px 0' }}>正在读取视频参考图…</div>
              ) : null}

              {activePlaybackClip ? (
                <div className="video-detail">
                  <div className="video-detail__grid">
                    <div>
                      <span className="muted">时长 / 帧</span>
                      <div>
                        {activePlaybackClip.duration_sec ?? '—'}s · {activePlaybackClip.frames ?? '—'} 帧 @ {activePlaybackClip.fps ?? '—'}fps
                      </div>
                    </div>
                    <div>
                      <span className="muted">尺寸</span>
                      <div>
                        {activePlaybackClip.width ?? '—'}×{activePlaybackClip.height ?? '—'}
                      </div>
                    </div>
                    <div>
                      <span className="muted">模式 / 组合</span>
                      <div>
                        {activePlaybackClip.mode ?? '—'} · {activePlaybackClip.recipe_id ?? '—'}
                      </div>
                    </div>
                    <div>
                      <span className="muted">生成时间 / seed</span>
                      <div>
                        {fmtRelative(activePlaybackClip.created_at)} · seed {activePlaybackClip.seed ?? '—'}
                      </div>
                    </div>
                  </div>
                  <div className="video-params">
                    <div className="video-params__title">
                      <Icon name="sliders" size={13} /> 参数摘要
                    </div>
                    <div className="video-params__chips">
                      <span className="vparam"><span className="muted">底模</span> {shortModelName(String(activeParams.base ?? '—'))}</span>
                      <span className="vparam"><span className="muted">加速</span> {String(activeParams.accelerator_kind ?? activeParams.accelerator ?? '—')}</span>
                      <span className="vparam"><span className="muted">步数</span> {String(activeParams.steps ?? '—')}</span>
                      <span className="vparam"><span className="muted">CFG</span> {String(activeParams.cfg ?? '—')}</span>
                      <span className="vparam"><span className="muted">采样</span> {String(activeParams.sampler ?? '—')}/{String(activeParams.scheduler ?? '—')}</span>
                      <span className="vparam"><span className="muted">shift</span> {Array.isArray(activeParams.shift) ? (activeParams.shift as unknown[]).join('/') : String(activeParams.shift ?? '—')}</span>
                      <span className="vparam"><span className="muted">尺寸</span> {Array.isArray(activeParams.size) ? (activeParams.size as unknown[]).join('×') : '—'}</span>
                      <span className="vparam"><span className="muted">RefMod</span> {String(activeParams.refmod ?? '—')}</span>
                      {activeLoras.length ? <span className="vparam"><span className="muted">LoRA</span> {activeLoras.map((l) => loraLabel(l)).join('、')}</span> : null}
                    </div>
                  </div>
                  {activeRefs.length ? (
                    <div className="video-refs">
                      <div className="video-params__title">
                        <Icon name="image" size={13} /> 参考（{activeRefs.length}）
                      </div>
                      <div className="video-refs__grid">
                        {activeRefs.slice(0, 6).map((r, i) => {
                          const src = mediaPath(r.path, pid)
                          return src ? (
                            <a key={i} href={src} target="_blank" rel="noreferrer" className="video-ref" title={String(r.path ?? '')}>
                              <img src={src} alt={`参考 ${i + 1}`} loading="lazy" />
                            </a>
                          ) : null
                        })}
                      </div>
                    </div>
                  ) : null}
                  {activePrompt ? (
                    <details className="video-prompt" open>
                      <summary>
                        <Icon name="fileText" size={13} /> 提示词摘要（{activePrompt.length} 字）
                      </summary>
                      <pre>{activePrompt}</pre>
                    </details>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </aside>
      </div>

      {/* 多选段批量操作栏：放在内容末尾，sticky 固定在视口底部；全选/清除由 BatchBar 提供 */}
      <BatchBar
        count={selectedSegs.size}
        total={filteredIds.length}
        label="段"
        names={selectedNames}
        actions={batchActions}
        onClear={clearSegs}
        onSelectAll={selectAllSegs}
        allSelected={allFilteredSelected}
        someSelected={someFilteredSelected}
        ariaLabel="视频批量操作"
        hint="批量生成跳过未编译提示词/缺首帧/正在生成的段；批量取消覆盖排队中、提交中、运行中的视频任务；批量删除当前视频后自动回退到最新剩余版本并标记成片待重跑。"
      />

      {/* 批量设置：接上一段尾帧 */}
      <Modal
        open={continuityBatchOpen}
        onClose={closeContinuityBatch}
        dismissible={!continuityBatchBusy}
        size="sm"
        title="批量设置接上一段尾帧"
        subtitle={`将应用到已选 ${selectedSegments.length} 段；文件/视频不会立刻重跑，现有视频会标为待重跑`}
        icon="link"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeContinuityBatch} disabled={continuityBatchBusy}>取消</Button>
            <Button variant="primary" icon="save" onClick={() => void submitContinuityBatch()} loading={continuityBatchBusy}>
              应用到 {selectedSegments.length} 段
            </Button>
          </div>
        }
      >
        <div className="kf-form">
          {continuityBatchError ? (
            <ErrorCard compact title="批量设置失败" error={{ code: continuityBatchError.code, message: continuityBatchError.message, fix: continuityBatchError.fix }} />
          ) : null}
          <Field
            label="设置方式"
            required
            hint="auto 会按每段视频模式自动选择：ref2va → 最优先参考图（Picture 1）；i2va/fl2va → 本段首帧。显式指定时，不兼容的段会被跳过并在结果中说明。"
          >
            <Select
              value={continuityBatchValue}
              onChange={(v) => setContinuityBatchValue(v as 'off' | 'auto' | 'first_frame' | 'reference')}
              options={[
                { value: 'off', label: '关闭（不接上一段尾帧）' },
                { value: 'auto', label: '开启 · 按模式自动（ref2va→参考1；i2va/fl2va→首帧）' },
                { value: 'first_frame', label: '开启 · 作为本段首帧（仅 i2va/fl2va）' },
                { value: 'reference', label: '开启 · 作为最优先参考图（仅 ref2va）' },
              ]}
            />
          </Field>
          <InlineNote tone="info">
            接尾帧在<b>生成/重跑时</b>实时提取上一段选中视频最后一帧：同批生成会先跑上一段；单独跑本段时上一段必须已有选中视频。第一段不能开启；已有视频会标记为待重跑（旧版保留）。
          </InlineNote>
          <div className="video-continuity__picked">
            <span className="muted">已选段：</span>
            {selectedSegments.slice(0, 12).map((s) => (
              <span key={s.id} className="video-continuity__tag">
                {s.code}
                <em>{String(s.mode || 'ref2va')}</em>
              </span>
            ))}
            {selectedSegments.length > 12 ? <span className="muted">… 共 {selectedSegments.length} 段</span> : null}
          </div>
        </div>
      </Modal>

      {/* 视频提示词编辑 */}
      <Modal
        open={promptOpen}
        onClose={closePromptEditor}
        dismissible={promptBusy === null && promptRefsBusy === null && !promptLoading}
        size="lg"
        title={activeSeg ? `编辑视频提示词与参考图 · ${activeSeg.code}` : '编辑视频提示词与参考图'}
        subtitle={activeSeg
          ? `${activeSeg.title || '未命名'} · 当前版本 v${promptMeta?.version ?? activeSeg.selected?.prompt_version ?? '—'} · 参考图顺序对应提示词里的 <Picture N>；保存后可选立即重跑`
          : ''}
        icon="fileText"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closePromptEditor} disabled={promptBusy !== null || promptRefsBusy !== null || promptLoading}>
              取消
            </Button>
            <Button
              variant="secondary"
              icon="save"
              onClick={() => activeSeg && void doSaveVideoPrompt(activeSeg, false)}
              loading={promptBusy === 'save'}
              disabled={promptBusy !== null || promptRefsBusy !== null || promptLoading || promptRefsLoading || !promptDraft.trim() || !activeSeg}
            >
              仅保存
            </Button>
            <Button
              variant="primary"
              icon="refresh"
              onClick={() => activeSeg && void doSaveVideoPrompt(activeSeg, true)}
              loading={promptBusy === 'regenerate'}
              disabled={promptBusy !== null || promptRefsBusy !== null || promptLoading || promptRefsLoading || !promptDraft.trim() || !activeSeg || Boolean(activeJob)}
              title={activeJob ? `该段视频正在生成（${jobProgressLabel(activeJob)}）；请等待任务结束再重生成` : '保存提示词/参考图并立即重跑本段视频（新版本，旧版保留）'}
            >
              保存并重生成
            </Button>
          </div>
        }
      >
        <div className="asset-form">
          {promptError ? <ErrorCard compact title="保存失败" error={{ code: promptError.code, message: promptError.message, fix: promptError.fix }} /> : null}
          {activeJob ? (
            <InlineNote tone="info">
              该段视频正在生成（{jobProgressLabel(activeJob)}）；可先保存提示词/参考图，等任务结束后再重生成。
            </InlineNote>
          ) : null}
          {promptLoading ? (
            <div className="kf-progress">
              <Spinner size={16} label="加载提示词" />
              <span>正在加载当前提示词版本与视频参考图…</span>
            </div>
          ) : (
            <>
              <Field
                label="视频提示词（当前版本）"
                hint="保存会创建新的 manual 版本并设为当前；旧版本保留。可用下方参考图占位符按钮把 <Picture N> 插入到光标处"
              >
                <Textarea
                  value={promptDraft}
                  onChange={(e) => setPromptDraft(e.target.value)}
                  rows={12}
                  placeholder="填写/修改这一段的视频提示词…"
                  data-autofocus="true"
                  spellCheck={false}
                  inputRef={promptTextareaRef}
                />
              </Field>

              {/* 视频参考图选择/排序：与提示词 <Picture N> 一一对应 */}
              <div className="video-ref-picker">
                <div className="video-ref-picker__head">
                  <div>
                    <div className="video-ref-picker__title">
                      <Icon name="layers" size={14} /> 视频参考图（入参顺序 → 提示词里的 &lt;Picture N&gt;）
                      {promptRefs ? (
                        <Badge tone={promptRefs.explicit ? 'info' : 'neutral'} size="sm">
                          {promptRefs.explicit ? '自定义顺序' : '自动选择'}
                        </Badge>
                      ) : null}
                      {promptRefs ? <Badge tone="neutral" size="sm">模式 {promptRefs.mode}</Badge> : null}
                    </div>
                    <div className="video-ref-picker__sub">
                      {promptRefs?.mode === 'ref2va'
                        ? '勾选要作为入参的参考图并调整顺序；第一张是 <Picture 1>。自动选择 = 全部已选资产（环境→角色→道具，按项目顺序；无资产时回退首帧）。'
                        : '当前模式使用首帧/尾帧，由段选中关键帧决定；自定义参考图仅在 ref2va 生效。要换首帧请到「资产与关键帧」设为段首帧。'}
                    </div>
                  </div>
                  <div className="video-ref-picker__head-actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="undo"
                      onClick={resetPromptRefsAuto}
                      disabled={!promptRefs || promptRefsLoading || promptRefsBusy !== null || promptBusy !== null}
                      title="恢复为自动选择（保存时清除本段自定义参考图）"
                    >
                      恢复自动
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="refresh"
                      onClick={() => activeSeg && void doCompilePromptFromRefs(activeSeg)}
                      loading={promptRefsBusy === 'compile'}
                      disabled={!activeSeg || promptRefsLoading || promptRefsBusy !== null || promptBusy !== null || !promptRefs || promptRefs.mode !== 'ref2va'}
                      title="保存当前参考图顺序，并按它重新编译自动提示词（创建新版本并设为当前）"
                    >
                      按参考图重编译提示词
                    </Button>
                  </div>
                </div>

                {promptRefs?.continuity?.enabled ? (
                  <InlineNote tone={promptRefs.continuity.compatible ? 'info' : 'warn'}>
                    {promptRefs.continuity.compatible ? (
                      <>
                        <b>接上段尾帧已开启</b>：生成时用上一段
                        {promptRefs.continuity.prev_segment_code ? ` ${promptRefs.continuity.prev_segment_code}` : ''}
                        选中视频最后一帧替换本段
                        {promptRefs.continuity.target === 'reference' ? '最优先参考图（<Picture 1>）' : '首帧'}
                        。下方占位符已按实际输入标出：{promptRefs.continuity.target === 'reference'
                          ? '原来的第 1 张参考图会被替换（想保留它就移到第 2 位），其余 <Picture N> 编号保持不变。'
                          : promptRefs.continuity.mode === 'fl2va'
                            ? '<Picture 1> 为上一段尾帧，<Picture 2> 仍为本段关键帧。'
                            : '<Picture 1> 为上一段尾帧。'}
                        {promptRefs.continuity.prev_ready ? '' : '（上一段尚未就绪，生成前需先完成上一段）'}
                      </>
                    ) : (
                      <>接上段尾帧当前目标与模式 {promptRefs.continuity.mode} 不兼容：请到视频页右侧「接上一段尾帧」改选或关闭。</>
                    )}
                  </InlineNote>
                ) : null}

                {promptRefsError ? (
                  <ErrorCard compact title="加载视频参考图失败" error={{ code: promptRefsError.code, message: promptRefsError.message, fix: promptRefsError.fix }} />
                ) : promptRefsLoading ? (
                  <div className="kf-progress">
                    <Spinner size={16} label="加载视频参考图" />
                    <span>正在读取可选参考图…</span>
                  </div>
                ) : !promptRefs ? (
                  <InlineNote tone="warn">未能读取视频参考图选项；仍可手写提示词并保存。关闭弹窗后重试，或到资产页确认资产/关键帧。</InlineNote>
                ) : (
                  <>
                    {promptRefsDirty ? (
                      <InlineNote tone="warn">
                        参考图顺序已改动（尚未保存）：&lt;Picture N&gt; 编号会按新顺序变化；保存后请确认提示词里的占位符，或点「按参考图重编译提示词」自动对齐。
                      </InlineNote>
                    ) : null}
                    {promptRefs.warnings?.length ? <InlineNote tone="warn">{promptRefs.warnings.join('；')}</InlineNote> : null}
                    {promptRefs.items.length === 0 ? (
                      <div className="muted video-ref-picker__empty">
                        本段没有可用参考图/关键帧；先到「资产与关键帧」生成并选中资产版本或关键帧，再回来选择。
                      </div>
                    ) : (
                      <div className="video-ref-picker__grid">
                        {promptRefs.items.map((item) => {
                          const checked = promptRefsDraft.includes(item.token)
                          const order = checked ? promptRefsDraft.indexOf(item.token) + 1 : null
                          const src = mediaPath(item.path, pid)
                          const placeholder = checked && promptRefs.mode === 'ref2va'
                            ? `<Picture ${order}>`
                            : item.placeholder
                          const replacedByPrev = Boolean(
                            checked && order === 1 && promptRefs.mode === 'ref2va'
                            && promptRefs.continuity?.enabled && promptRefs.continuity.compatible
                            && promptRefs.continuity.target === 'reference',
                          )
                          const kindLabel = item.is_keyframe ? '首帧/关键帧' : item.kind === 'env' ? '场景' : item.kind === 'char' ? '角色' : '道具'
                          const kindTone = item.is_keyframe ? 'violet' : item.kind === 'env' ? 'info' : item.kind === 'char' ? 'success' : 'neutral'
                          const locked = !item.selectable || promptRefsBusy !== null || promptBusy !== null
                          return (
                            <div key={item.token} className={cls('video-ref-item', checked && 'is-checked', item.is_keyframe && 'is-keyframe')}>
                              <button
                                type="button"
                                className="video-ref-item__thumb"
                                onClick={() => togglePromptRef(item)}
                                disabled={locked}
                                title={item.selectable ? (checked ? '点击取消选择' : '点击选择为视频参考图') : '当前模式不可自定义参考图'}
                              >
                                {src ? <img src={src} alt={item.name} loading="lazy" /> : <Icon name="image" size={20} />}
                                {order ? <span className="video-ref-item__order">图{order}</span> : null}
                              </button>
                              <div className="video-ref-item__body">
                                <div className="video-ref-item__top">
                                  <Checkbox
                                    checked={checked}
                                    disabled={locked}
                                    onChange={() => togglePromptRef(item)}
                                    ariaLabel={`选择视频参考图 ${item.name}`}
                                  />
                                  <span className="video-ref-item__name" title={item.name}>{item.name}</span>
                                  <Badge tone={kindTone} size="sm">{kindLabel}</Badge>
                                </div>
                                <div className="video-ref-item__meta">
                                  {replacedByPrev ? (
                                    <span className="muted" title="生成时这张参考图会被上一段选中视频的最后一帧替换；想保留它请移到第 2 位">
                                      &lt;Picture 1&gt; 将由上一段尾帧替换
                                    </span>
                                  ) : placeholder ? (
                                    <button
                                      type="button"
                                      className="video-ref-token"
                                      onClick={() => insertPromptRefToken(placeholder)}
                                      title="插入到提示词光标处"
                                    >
                                      {placeholder}
                                    </button>
                                  ) : <span className="muted">未选</span>}
                                  {checked && promptRefs.mode === 'ref2va' ? (
                                    <>
                                      <button
                                        type="button"
                                        className="link-btn"
                                        onClick={() => movePromptRef(item.token, -1)}
                                        disabled={order === 1}
                                        title="上移（编号变小）"
                                      >
                                        上移
                                      </button>
                                      <button
                                        type="button"
                                        className="link-btn"
                                        onClick={() => movePromptRef(item.token, 1)}
                                        disabled={order === promptRefsDraft.length}
                                        title="下移（编号变大）"
                                      >
                                        下移
                                      </button>
                                    </>
                                  ) : null}
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                    {promptRefPlaceholders.length ? (
                      <div className="video-ref-picker__placeholders">
                        <span className="muted">占位符（点击插入提示词光标处）：</span>
                        {promptRefPlaceholders.map((p) => (
                          <button
                            key={`${p.order}-${p.placeholder}`}
                            type="button"
                            className="video-ref-token"
                            onClick={() => insertPromptRefToken(p.placeholder)}
                            title={p.name ? `${p.name}${p.is_last ? '（尾帧）' : ''}` : ''}
                          >
                            {p.placeholder}{p.name ? ` ${p.name}` : ''}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </>
          )}
          <InlineNote tone="info">
            「仅保存」不自动重跑，旧视频保留（相关视频/成片会标为待重跑）；「保存并重生成」会以新提示词/参考图强制重跑本段，生成的新视频作为候选版本——已有当前版本不会被覆盖，可在版本条里点选「设为当前版本」，旧版保留。参考图顺序改变后，提示词里的 &lt;Picture N&gt; 需与之一致；可点「按参考图重编译提示词」自动生成对齐的提示词。
          </InlineNote>
        </div>
      </Modal>

      {/* 批量/取消/重跑确认弹窗（>3 生成、批量重跑、批量取消、取消全部等共用） */}
      <Modal
        open={confirm !== null}
        onClose={() => (busy ? undefined : setConfirm(null))}
        dismissible={busy === null}
        size="sm"
        title={confirm?.title ?? '确认操作'}
        subtitle={confirm?.subtitle}
        icon={confirm?.icon ?? 'alertTriangle'}
        tone={confirm?.tone ?? 'warn'}
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy !== null}>
              取消
            </Button>
            <Button
              variant={confirm?.tone === 'danger' ? 'danger' : 'primary'}
              icon={confirm?.tone === 'danger' ? 'x' : 'play'}
              loading={busy !== null}
              onClick={() => {
                const c = confirm
                setConfirm(null)
                if (c) void c.run()
              }}
            >
              {confirm?.confirmLabel ?? '确认'}
            </Button>
          </div>
        }
      >
        <div className="confirm-batch">
          <div className="confirm-batch__impact">
            {(confirm?.items ?? []).map((it, i) => (
              <div key={i}>
                <Icon name={it.icon} size={13} /> {it.text}
              </div>
            ))}
          </div>
        </div>
      </Modal>
    </div>
  )
}
