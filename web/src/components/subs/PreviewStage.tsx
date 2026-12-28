import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { IconButton } from '../ui/ui'
import { Icon } from '../ui/Icon'

export interface PreviewSource {
  id: string
  url: string
  /** 源时长（秒） */
  duration: number
  label?: string
}

export interface PreviewStageProps {
  /** 按时间线顺序排列的视频源；为空时用计时器推进时间（仅叠加层预览）。 */
  sources: PreviewSource[]
  /** 当前全局时间（秒），由页面持有，字幕/卡片时间轴共用。 */
  time: number
  playing: boolean
  onTimeChange: (t: number) => void
  onPlayingChange: (p: boolean) => void
  /** 没有视频源时的最大预览时长（秒）。 */
  duration: number
  /** 没有视频时的默认画面比例（宽/高）。 */
  aspect?: number
  renderOverlay: (time: number, size: { width: number; height: number }) => ReactNode
  emptyLabel?: string
}

/** 简单的时间格式化：mm:ss.d */
export function fmtPreviewTime(sec: number): string {
  const t = Math.max(0, Number.isFinite(sec) ? sec : 0)
  const m = Math.floor(t / 60)
  const s = t - m * 60
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}

/**
 * 预览舞台：按片段顺序连续播放项目视频，并在画面上叠加字幕/卡片（CSS 预览）。
 * - 时间由父组件控制（与时间轴/表格共用）；内部负责把全局时间映射到当前片段。
 * - 没有可用片段时退化为计时器播放，方便只调字幕/卡片。
 */
export function PreviewStage({
  sources,
  time,
  playing,
  onTimeChange,
  onPlayingChange,
  duration,
  aspect = 9 / 16,
  renderOverlay,
  emptyLabel,
}: PreviewStageProps): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [containerW, setContainerW] = useState(320)
  const [videoDims, setVideoDims] = useState<{ w: number; h: number } | null>(null)
  const [idx, setIdx] = useState(0)

  const offsets = useMemo(() => {
    const out: number[] = []
    let acc = 0
    for (const s of sources) {
      out.push(acc)
      acc += Math.max(0, Number(s.duration) || 0)
    }
    return out
  }, [sources])

  const totalVideo = useMemo(() => {
    if (!sources.length) return 0
    const last = sources[sources.length - 1]
    return (offsets[offsets.length - 1] ?? 0) + Math.max(0, Number(last.duration) || 0)
  }, [sources, offsets])

  const hasVideo = sources.length > 0 && totalVideo > 0
  const effectiveDuration = Math.max(1, duration, totalVideo)

  const timeRef = useRef(time)
  const playingRef = useRef(playing)
  const idxRef = useRef(idx)
  const pendingSeekRef = useRef<number | null>(null)
  const lastEmittedRef = useRef<number | null>(null)
  timeRef.current = time
  playingRef.current = playing
  idxRef.current = idx

  const findIdx = (t: number): number => {
    if (!sources.length) return 0
    let found = 0
    for (let i = 0; i < sources.length; i += 1) {
      if (t >= offsets[i] - 0.001) found = i
      else break
    }
    return Math.min(found, sources.length - 1)
  }

  /* ---------------------------------------------------- 容器宽度测量 */
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = () => {
      const w = el.clientWidth
      if (w > 0) setContainerW(w)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /* ---------------------------------------------------- 源列表变化：回到起点并保留时间 */
  useEffect(() => {
    setIdx(0)
    setVideoDims(null)
    lastEmittedRef.current = null
    pendingSeekRef.current = Math.max(0, Math.min(timeRef.current, totalVideo))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources])

  /* ---------------------------------------------------- 外部时间（时间轴/表格定位）→ 视频 seek */
  useEffect(() => {
    if (!hasVideo) return
    const target = findIdx(time)
    if (target !== idxRef.current) {
      lastEmittedRef.current = null
      pendingSeekRef.current = Math.max(0, time - (offsets[target] ?? 0))
      setIdx(target)
      return
    }
    // 时间来自视频自身的 timeupdate：不要反向 seek，否则会因事件延迟产生回跳抖动
    const emitted = lastEmittedRef.current
    if (emitted != null && Math.abs(time - emitted) < 0.02) return
    const v = videoRef.current
    if (!v) return
    const local = time - (offsets[target] ?? 0)
    const dur = v.duration || sources[target]?.duration || 0
    const clamped = Math.max(0, dur > 0 ? Math.min(local, dur) : local)
    if (Math.abs(clamped - v.currentTime) > 0.25) {
      try {
        v.currentTime = clamped
      } catch {
        /* 某些浏览器在 metadata 就绪前会抛错，忽略即可 */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [time, hasVideo, idx, offsets, sources])

  /* ---------------------------------------------------- 播放/暂停驱动 */
  useEffect(() => {
    if (!hasVideo) return
    const v = videoRef.current
    if (!v) return
    if (playing) {
      void v.play().catch(() => onPlayingChange(false))
    } else {
      v.pause()
    }
  }, [playing, hasVideo, idx, sources, onPlayingChange])

  /* ---------------------------------------------------- 无视频时用计时器推进 */
  useEffect(() => {
    if (hasVideo || !playing) return
    const limit = Math.max(1, duration)
    const timer = window.setInterval(() => {
      const next = timeRef.current + 0.1
      if (next >= limit) {
        onTimeChange(limit)
        onPlayingChange(false)
      } else {
        onTimeChange(next)
      }
    }, 100)
    return () => window.clearInterval(timer)
  }, [hasVideo, playing, duration, onTimeChange, onPlayingChange])

  const handleLoadedMetadata = () => {
    const v = videoRef.current
    if (!v) return
    if (v.videoWidth > 0 && v.videoHeight > 0) setVideoDims({ w: v.videoWidth, h: v.videoHeight })
    const pending = pendingSeekRef.current
    pendingSeekRef.current = null
    if (pending != null) {
      const dur = v.duration || pending
      try {
        v.currentTime = Math.max(0, Math.min(pending, dur))
      } catch {
        /* ignore */
      }
    }
    if (playingRef.current) {
      void v.play().catch(() => onPlayingChange(false))
    }
  }

  const handleTimeUpdate = () => {
    const v = videoRef.current
    if (!v) return
    const global = (offsets[idxRef.current] ?? 0) + v.currentTime
    lastEmittedRef.current = global
    onTimeChange(global)
  }

  const handleEnded = () => {
    const next = idxRef.current + 1
    if (next < sources.length) {
      pendingSeekRef.current = 0
      lastEmittedRef.current = offsets[next] ?? 0
      onTimeChange(offsets[next] ?? 0)
      setIdx(next)
    } else {
      lastEmittedRef.current = totalVideo
      onTimeChange(totalVideo)
      onPlayingChange(false)
    }
  }

  const toggle = () => {
    if (playing) {
      onPlayingChange(false)
      return
    }
    const atEnd = hasVideo
      ? idx >= sources.length - 1 && time >= totalVideo - 0.05
      : time >= Math.max(1, duration) - 0.05
    if (atEnd) {
      lastEmittedRef.current = null
      onTimeChange(0)
    }
    onPlayingChange(true)
  }

  const ratio = videoDims ? videoDims.w / videoDims.h : aspect > 0 ? aspect : 9 / 16
  const maxHeight = 460
  const stageWidth = Math.max(120, Math.min(containerW, maxHeight * ratio))
  const stageHeight = stageWidth / ratio
  const currentSource = hasVideo ? sources[Math.min(idx, sources.length - 1)] : null
  const scrubMax = effectiveDuration

  return (
    <div className="subs-preview">
      <div className="subs-preview__frame" ref={wrapRef}>
        <div className="subs-stage" style={{ width: stageWidth, height: stageHeight }}>
          {hasVideo && currentSource ? (
            <video
              key={`${idx}:${currentSource.id}`}
              ref={videoRef}
              className="subs-stage__video"
              src={currentSource.url}
              preload="metadata"
              playsInline
              onLoadedMetadata={handleLoadedMetadata}
              onTimeUpdate={handleTimeUpdate}
              onEnded={handleEnded}
              onClick={toggle}
            />
          ) : (
            <div className="subs-stage__empty" onClick={toggle} role="presentation">
              <Icon name="video" size={22} />
              <span>{emptyLabel ?? '暂无片段视频，仅预览字幕/卡片叠加'}</span>
            </div>
          )}
          <div className="subs-stage__overlay">{renderOverlay(time, { width: stageWidth, height: stageHeight })}</div>
        </div>
      </div>
      <div className="subs-preview__bar">
        <IconButton icon={playing ? 'pause' : 'play'} label={playing ? '暂停预览' : '播放预览'} size="sm" onClick={toggle} />
        <span className="subs-preview__time">
          {fmtPreviewTime(time)} / {fmtPreviewTime(effectiveDuration)}
        </span>
        <input
          className="subs-preview__scrub"
          type="range"
          min={0}
          max={scrubMax}
          step={0.05}
          value={Math.min(Math.max(time, 0), scrubMax)}
          onChange={(e) => onTimeChange(Number(e.target.value))}
          aria-label="预览进度"
        />
      </div>
      {currentSource ? (
        <div className="subs-preview__source" title={currentSource.label ?? currentSource.url}>
          <Icon name="film" size={12} />
          <span>{currentSource.label ?? `片段 ${idx + 1}`}</span>
          <span className="subs-preview__source-count">
            {idx + 1}/{sources.length}
          </span>
        </div>
      ) : null}
    </div>
  )
}
