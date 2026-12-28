import type { SubtitleCard } from '../../api/subtitles'

export interface CardOverlayProps {
  cards: SubtitleCard[]
  /** 卡片文档基准画布 [宽, 高] */
  canvas: [number, number]
  /** 全局时间（秒） */
  time: number
  /** 舞台像素尺寸 */
  size: { width: number; height: number }
}

function fadeOpacity(card: SubtitleCard, time: number): number {
  let fin = Math.max(0, Number(card.fade?.in) || 0)
  let fout = Math.max(0, Number(card.fade?.out) || 0)
  const duration = card.end - card.start
  if (duration > 0 && fin + fout > duration && fin + fout > 0) {
    // 与 edit_render._prepare_cards 一致：淡入+淡出超出卡片时长时等比压缩
    const k = duration / (fin + fout)
    fin *= k
    fout *= k
  }
  let opacity = 1
  if (fin > 0 && time < card.start + fin) opacity = Math.min(opacity, (time - card.start) / fin)
  if (fout > 0 && time > card.end - fout) opacity = Math.min(opacity, (card.end - time) / fout)
  return Math.max(0, Math.min(1, opacity))
}

/**
 * 悬浮卡片 CSS 预览：按 canvas → 舞台比例映射 anchor/size，叠加背景、圆角、文字与淡入淡出。
 * 仅用于可视化；最终透明 PNG 由服务端 Pillow 生成。
 */
export function CardOverlay({ cards, canvas, time, size }: CardOverlayProps): JSX.Element | null {
  if (size.width <= 0 || size.height <= 0) return null
  const cw = Number(canvas?.[0]) > 0 ? Number(canvas[0]) : 1088
  const ch = Number(canvas?.[1]) > 0 ? Number(canvas[1]) : 1920
  const sx = size.width / cw
  const sy = size.height / ch
  const fscale = Math.min(sx, sy)

  const active = (cards ?? []).filter((c) => c.visible !== false && c.text && c.text.trim() && time >= c.start && time < c.end)
  if (!active.length) return null

  return (
    <div className="subs-card-layer">
      {active.map((card) => {
        const st = card.style
        const ax = Number(card.anchor?.x) || 0
        const ay = Number(card.anchor?.y) || 0
        const w = Number(card.size?.[0]) || 0
        const h = Number(card.size?.[1]) || 0
        const fontName = String(st?.font ?? 'Microsoft YaHei').replace(/["']/g, '').trim() || 'Microsoft YaHei'
        return (
          <div
            key={card.id}
            className="subs-card"
            style={{
              left: ax * sx,
              top: ay * sy,
              width: w * sx,
              height: h * sy,
              background: st?.background || 'rgba(0,0,0,0.55)',
              borderRadius: Math.max(0, Number(st?.border_radius) || 0) * fscale,
              padding: Math.max(0, Number(st?.padding) || 0) * fscale,
              color: st?.color || '#FFFFFF',
              fontSize: Math.max(8, (Number(st?.font_size) || 36) * fscale),
              fontFamily: `"${fontName}", "Microsoft YaHei", "PingFang SC", sans-serif`,
              textAlign: st?.align === 'center' ? 'center' : st?.align === 'right' ? 'right' : 'left',
              opacity: fadeOpacity(card, time),
            }}
          >
            {card.title ? <div className="subs-card__title">{card.title}</div> : null}
            <div className="subs-card__text">{card.text}</div>
          </div>
        )
      })}
    </div>
  )
}
