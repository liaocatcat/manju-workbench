import { useMemo, useRef, useState, type MouseEvent } from 'react'
import { cls } from '../../lib/format'
import { Icon } from '../ui/Icon'

export interface TimelineBlock {
  id: string
  start: number
  end: number
  label: string
  selected?: boolean
  invalid?: boolean
}

export interface SubTimelineProps {
  /** 时间轴总时长（秒） */
  duration: number
  /** 当前播放头位置（秒） */
  time: number
  blocks: TimelineBlock[]
  onSeek: (t: number) => void
  onSelect: (id: string) => void
  emptyLabel?: string
}

const TICK_CANDIDATES = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]

function chooseTickStep(pps: number): number {
  const raw = 48 / Math.max(1, pps)
  return TICK_CANDIDATES.find((c) => c >= raw) ?? 1200
}

function fmtTick(t: number, step: number): string {
  const m = Math.floor(t / 60)
  const s = t - m * 60
  if (step < 1) return `${m}:${s.toFixed(1).padStart(4, '0')}`
  return `${m}:${String(Math.round(s)).padStart(2, '0')}`
}

/**
 * 时间线条：cue / 卡片块按时间定位，点击块选中并定位，点击空白处 seek。
 * 缩放（px/s）与横向滚动；与预览共用页面持有的 time。
 */
export function SubTimeline({ duration, time, blocks, onSeek, onSelect, emptyLabel }: SubTimelineProps): JSX.Element {
  const [pps, setPps] = useState(40)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dur = Math.max(1, Number.isFinite(duration) ? duration : 1)
  const width = Math.max(240, dur * pps)
  const step = chooseTickStep(pps)

  const ticks = useMemo(() => {
    const count = Math.floor(dur / step + 1e-6)
    const out: number[] = []
    for (let i = 0; i <= count; i += 1) out.push(i * step)
    return out
  }, [dur, step])

  const clampTime = (t: number) => Math.max(0, Math.min(dur, t))

  const onTrackClick = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left
    onSeek(clampTime(x / pps))
  }

  const fit = () => {
    const w = scrollRef.current?.clientWidth ?? 320
    setPps(Math.max(2, Math.min(240, (w - 6) / dur)))
  }

  const playheadLeft = clampTime(time) * pps

  return (
    <div className="subs-tl">
      <div className="subs-tl__head">
        <span className="subs-tl__title">
          <Icon name="list" size={14} />
          时间轴
          <span className="subs-tl__count">{blocks.length} 项 · {Math.max(0, dur).toFixed(1)}s</span>
        </span>
        <div className="subs-tl__zoom">
          <button type="button" className="subs-tl__zoom-btn" onClick={() => setPps((p) => Math.max(2, p / 1.5))} title="缩小时间轴" aria-label="缩小时间轴">
            −
          </button>
          <span className="subs-tl__zoom-val">{Math.round(pps)} px/s</span>
          <button type="button" className="subs-tl__zoom-btn" onClick={() => setPps((p) => Math.min(240, p * 1.5))} title="放大时间轴" aria-label="放大时间轴">
            +
          </button>
          <button type="button" className="subs-tl__zoom-fit" onClick={fit} title="缩放到适应宽度">
            适应
          </button>
        </div>
      </div>

      <div className="subs-tl__scroll" ref={scrollRef}>
        <div className="subs-tl__content" style={{ width }}>
          <div className="subs-tl__ruler">
            {ticks.map((t) => (
              <span key={t} className="subs-tl__tick" style={{ left: t * pps }}>
                {fmtTick(t, step)}
              </span>
            ))}
          </div>
          <div className="subs-tl__track" onClick={onTrackClick} role="presentation">
            {blocks.map((b) => {
              const start = Math.max(0, b.start)
              const end = Math.max(start, b.end)
              const left = start * pps
              const w = Math.max(4, (end - start) * pps)
              return (
                <button
                  key={b.id}
                  type="button"
                  className={cls('subs-tl__block', b.selected && 'is-selected', b.invalid && 'is-invalid')}
                  style={{ left, width: w }}
                  title={`${b.start.toFixed(2)}s – ${b.end.toFixed(2)}s · ${b.label}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    onSelect(b.id)
                    onSeek(clampTime(b.start))
                  }}
                >
                  <span>{b.label}</span>
                </button>
              )
            })}
            {blocks.length === 0 ? <span className="subs-tl__empty">{emptyLabel ?? '暂无内容'}</span> : null}
          </div>
          <span className="subs-tl__playhead" style={{ left: playheadLeft }} />
        </div>
      </div>
    </div>
  )
}
