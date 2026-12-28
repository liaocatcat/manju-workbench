import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { CanvasNode, CanvasViewport } from '../../api/canvas'
import { cls } from '../../lib/format'

const W = 190
const H = 128
const PAD = 8

export interface CanvasMinimapProps {
  nodes: CanvasNode[]
  view: CanvasViewport
  stageWidth: number
  stageHeight: number
  selectedIds: Set<string>
  onNavigate: (view: { x: number; y: number }) => void
}

/** 画布小地图：显示节点分布与当前视口；点击/拖拽可跳转。 */
export function CanvasMinimap({ nodes, view, stageWidth, stageHeight, selectedIds, onNavigate }: CanvasMinimapProps): JSX.Element {
  const svgRef = useRef<SVGSVGElement>(null)
  const [dragging, setDragging] = useState(false)

  const sw = Math.max(1, stageWidth)
  const sh = Math.max(1, stageHeight)
  const viewWorld = {
    x: -view.x / view.zoom,
    y: -view.y / view.zoom,
    w: sw / view.zoom,
    h: sh / view.zoom,
  }

  let minX = viewWorld.x
  let minY = viewWorld.y
  let maxX = viewWorld.x + viewWorld.w
  let maxY = viewWorld.y + viewWorld.h
  for (const n of nodes) {
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    maxX = Math.max(maxX, n.x + n.w)
    maxY = Math.max(maxY, n.y + n.h)
  }
  const bw = Math.max(1, maxX - minX)
  const bh = Math.max(1, maxY - minY)
  const scale = Math.min((W - PAD * 2) / bw, (H - PAD * 2) / bh)
  const offsetX = (W - bw * scale) / 2
  const offsetY = (H - bh * scale) / 2

  const mx = (x: number): number => offsetX + (x - minX) * scale
  const my = (y: number): number => offsetY + (y - minY) * scale

  const navigate = (e: ReactPointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const px = ((e.clientX - rect.left) / rect.width) * W
    const py = ((e.clientY - rect.top) / rect.height) * H
    const wx = minX + (px - offsetX) / scale
    const wy = minY + (py - offsetY) / scale
    onNavigate({ x: stageWidth / 2 - wx * view.zoom, y: stageHeight / 2 - wy * view.zoom })
  }

  return (
    <svg
      ref={svgRef}
      className="canvas-minimap"
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="画布小地图"
      onPointerDown={(e) => {
        e.stopPropagation()
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        setDragging(true)
        navigate(e)
      }}
      onPointerMove={(e) => {
        if (dragging) navigate(e)
      }}
      onPointerUp={(e) => {
        setDragging(false)
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
      }}
      onPointerCancel={() => setDragging(false)}
    >
      <rect x={0} y={0} width={W} height={H} rx={8} className="canvas-minimap__bg" />
      {nodes.map((n) => (
        <rect
          key={n.id}
          x={mx(n.x)}
          y={my(n.y)}
          width={Math.max(2, n.w * scale)}
          height={Math.max(2, n.h * scale)}
          rx={1.5}
          className={cls(
            'canvas-minimap__node',
            n.type === 'group' && 'is-group',
            selectedIds.has(n.id) && 'is-selected',
          )}
        />
      ))}
      <rect
        x={mx(viewWorld.x)}
        y={my(viewWorld.y)}
        width={Math.max(4, viewWorld.w * scale)}
        height={Math.max(4, viewWorld.h * scale)}
        rx={2}
        className="canvas-minimap__view"
      />
    </svg>
  )
}
