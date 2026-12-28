import type { SubtitleCue, SubtitleStyle } from '../../api/subtitles'

export interface SubtitleOverlayProps {
  cues: SubtitleCue[]
  style: SubtitleStyle
  /** 全局时间（秒） */
  time: number
  /** 舞台像素尺寸（按视频/画布比例） */
  size: { width: number; height: number }
}

/** ASS numpad 对齐 → CSS 水平对齐（1/4/7 左，2/5/8 中，3/6/9 右）。 */
function textAlignFor(alignment: number): 'left' | 'center' | 'right' {
  const mod = (((Math.trunc(alignment) - 1) % 3) + 3) % 3
  return mod === 0 ? 'left' : mod === 1 ? 'center' : 'right'
}

function outlineShadow(px: number, color: string): string | undefined {
  if (!(px > 0)) return undefined
  const d = Math.max(0.5, px)
  const c = color || '#000000'
  return [
    `${d}px 0 0 ${c}`,
    `-${d}px 0 0 ${c}`,
    `0 ${d}px 0 ${c}`,
    `0 -${d}px 0 ${c}`,
    `${d}px ${d}px 0 ${c}`,
    `-${d}px ${d}px 0 ${c}`,
    `${d}px -${d}px 0 ${c}`,
    `-${d}px -${d}px 0 ${c}`,
  ].join(', ')
}

/**
 * 字幕 CSS 预览：按 doc.style 的字号/颜色/描边/位置/边距渲染当前时间命中的 cue。
 * 字号按 1080 宽基准等比缩放到预览舞台，仅用于可视化，不参与烧录。
 */
export function SubtitleOverlay({ cues, style, time, size }: SubtitleOverlayProps): JSX.Element | null {
  if (size.width <= 0 || size.height <= 0) return null
  const active = (cues ?? []).filter((c) => c.text && c.text.trim() && time >= c.start && time < c.end)
  if (!active.length) return null

  const scale = size.width / 1080
  const fontSize = Math.max(6, (Number(style.font_size) || 48) * scale)
  const outline = Math.max(0, Number(style.outline) || 0) * scale
  const margin = Math.max(0, Number(style.margin_v) || 0) * scale
  const position = style.position === 'top' ? 'top' : style.position === 'middle' ? 'middle' : 'bottom'
  const justifyContent = position === 'top' ? 'flex-start' : position === 'middle' ? 'center' : 'flex-end'
  const fontName = String(style.font ?? 'Microsoft YaHei').replace(/["']/g, '').trim() || 'Microsoft YaHei'
  const shadow = outlineShadow(outline, style.outline_color)
  const textAlign = textAlignFor(Number(style.alignment) || 2)
  const padH = size.width * 0.045

  return (
    <div
      className="subs-caption-layer"
      style={{
        justifyContent,
        paddingTop: position === 'top' ? margin : 0,
        paddingBottom: position === 'bottom' ? margin : 0,
      }}
    >
      {active.map((cue) => (
        <div
          key={cue.id}
          className="subs-caption"
          style={{
            color: style.color || '#FFFFFF',
            fontSize,
            fontFamily: `"${fontName}", "Microsoft YaHei", "PingFang SC", sans-serif`,
            textShadow: shadow,
            textAlign,
            paddingLeft: padH,
            paddingRight: padH,
          }}
        >
          {cue.text}
        </div>
      ))}
    </div>
  )
}
