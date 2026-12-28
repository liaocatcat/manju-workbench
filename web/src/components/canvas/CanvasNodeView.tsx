import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import type { CanvasNode } from '../../api/canvas'
import { cls } from '../../lib/format'
import { Icon, type IconName } from '../ui/Icon'
import { nodeTypeMeta } from './nodeMeta'

export interface CanvasNodeAction {
  key: string
  label: string
  icon?: IconName
  disabled?: boolean
  onSelect: () => void
}

export interface CanvasNodeViewProps {
  node: CanvasNode
  selected: boolean
  editing: boolean
  actions?: CanvasNodeAction[]
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>, node: CanvasNode) => void
  onPortPointerDown: (e: ReactPointerEvent<HTMLDivElement>, node: CanvasNode, port: 'in' | 'out') => void
  onDoubleClickTitle: (node: CanvasNode) => void
  onNodeDoubleClick?: (node: CanvasNode) => void
  onTitleCommit: (node: CanvasNode, title: string) => void
  onTitleCancel: (node: CanvasNode) => void
  onDelete: (node: CanvasNode) => void
  onToggleCollapse: (node: CanvasNode) => void
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** 单个画布节点（世界坐标定位；由父级 transform 统一缩放/平移）。 */
export function CanvasNodeView({
  node,
  selected,
  editing,
  actions,
  onPointerDown,
  onPortPointerDown,
  onDoubleClickTitle,
  onNodeDoubleClick,
  onTitleCommit,
  onTitleCancel,
  onDelete,
  onToggleCollapse,
}: CanvasNodeViewProps): JSX.Element {
  const meta = nodeTypeMeta(node.type)
  const inputRef = useRef<HTMLInputElement>(null)
  const cancelRef = useRef(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const nodeActions = actions ?? []

  useEffect(() => {
    if (!editing) return
    cancelRef.current = false
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [editing])

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: PointerEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [menuOpen])

  const isGroup = node.type === 'group'
  const data = node.data ?? {}
  const image = asText(data.image)
  const video = asText(data.video)
  const text = asText(data.text)
  const subtitle = asText(data.subtitle)

  const mediaTypes = node.type === 'asset' || node.type === 'keyframe' || node.type === 'image' || node.type === 'segment'
  const style = {
    left: node.x,
    top: node.y,
    width: node.w,
    height: node.h,
    '--node-accent': node.color || undefined,
  } as CSSProperties

  const renderMedia = (): JSX.Element => {
    if (video) {
      return (
        <div className="canvas-node__media">
          <span className="canvas-node__media-fallback">
            <Icon name="video" size={26} />
          </span>
          <video
            className="canvas-node__video"
            src={video}
            muted
            playsInline
            preload="metadata"
            draggable={false}
            onError={(e) => {
              e.currentTarget.style.display = 'none'
            }}
          />
        </div>
      )
    }
    if (image) {
      return (
        <div className="canvas-node__media">
          <span className="canvas-node__media-fallback">
            <Icon name="image" size={26} />
          </span>
          <img
            src={image}
            alt=""
            loading="lazy"
            draggable={false}
            onError={(e) => {
              e.currentTarget.style.display = 'none'
            }}
          />
        </div>
      )
    }
    return (
      <div className="canvas-node__media canvas-node__media--empty">
        <span className="canvas-node__media-fallback">
          <Icon name={meta.icon} size={26} />
        </span>
        <span className="canvas-node__media-hint">{mediaTypes ? '暂无缩略图' : meta.label}</span>
      </div>
    )
  }

  const renderBody = (): JSX.Element | null => {
    if (isGroup) return null
    if (node.collapsed) {
      return (
        <div className="canvas-node__collapsed">
          <Icon name="chevronDown" size={13} />
          <span>已折叠</span>
        </div>
      )
    }
    if (mediaTypes) {
      return (
        <>
          {renderMedia()}
          {subtitle || text ? <div className="canvas-node__caption">{subtitle || text}</div> : null}
        </>
      )
    }
    if (node.type === 'clip') {
      return (
        <>
          {renderMedia()}
          {subtitle ? <div className="canvas-node__caption">{subtitle}</div> : null}
        </>
      )
    }
    if (node.type === 'text' || node.type === 'note' || node.type === 'script' || node.type === 'card') {
      return (
        <div className="canvas-node__text">
          {text || subtitle || <span className="canvas-node__muted">（空）双击标题可编辑，右侧属性面板可填正文</span>}
        </div>
      )
    }
    return (
      <div className="canvas-node__text">
        {subtitle || text || (
          <span className="canvas-node__muted">
            {meta.label}
            {node.ref_id ? ` · ${node.ref_id}` : ' · 双击标题编辑'}
          </span>
        )}
      </div>
    )
  }

  return (
    <div
      className={cls(
        'canvas-node',
        `canvas-node--${node.type}`,
        isGroup && 'canvas-node--group',
        selected && 'is-selected',
        menuOpen && 'is-menu-open',
        node.collapsed && 'is-collapsed',
      )}
      data-node-id={node.id}
      style={style}
      onPointerDown={(e) => onPointerDown(e, node)}
      role="group"
      aria-label={`${meta.label}：${node.title || node.id}`}
    >
      {!isGroup ? (
        <>
          <div
            className="canvas-port canvas-port--in"
            data-port="in"
            title="入端口：拖到其他节点建立连线"
            onPointerDown={(e) => onPortPointerDown(e, node, 'in')}
          />
          <div
            className="canvas-port canvas-port--out"
            data-port="out"
            title="出端口：拖到其他节点建立连线"
            onPointerDown={(e) => onPortPointerDown(e, node, 'out')}
          />
        </>
      ) : null}

      <div className="canvas-node__head">
        <span className="canvas-node__icon" aria-hidden="true">
          <Icon name={meta.icon} size={14} />
        </span>
        {editing ? (
          <input
            ref={inputRef}
            className="canvas-node__title-input"
            defaultValue={node.title}
            aria-label="节点标题"
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') {
                e.preventDefault()
                e.currentTarget.blur()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                cancelRef.current = true
                e.currentTarget.blur()
              }
            }}
            onBlur={(e) => {
              if (cancelRef.current) {
                cancelRef.current = false
                onTitleCancel(node)
              } else {
                onTitleCommit(node, e.target.value)
              }
            }}
          />
        ) : (
          <span
            className="canvas-node__title"
            title="双击编辑标题"
            onDoubleClick={(e) => {
              e.stopPropagation()
              onDoubleClickTitle(node)
            }}
          >
            {node.title || meta.label}
          </span>
        )}
        {!isGroup ? (
          <button
            type="button"
            className="canvas-node__btn"
            title={node.collapsed ? '展开' : '折叠'}
            aria-label={node.collapsed ? '展开节点' : '折叠节点'}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              onToggleCollapse(node)
            }}
          >
            <Icon name="chevronDown" size={13} className={node.collapsed ? 'is-rotated' : undefined} />
          </button>
        ) : null}
        {nodeActions.length ? (
          <div className="canvas-node__menu-wrap" ref={menuWrapRef}>
            <button
              type="button"
              className="canvas-node__btn"
              title="节点操作"
              aria-label="节点操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen((v) => !v)
              }}
            >
              <Icon name="more" size={14} />
            </button>
            {menuOpen ? (
              <div className="canvas-node__menu" role="menu" onPointerDown={(e) => e.stopPropagation()}>
                {nodeActions.map((action) => (
                  <button
                    key={action.key}
                    type="button"
                    role="menuitem"
                    className="canvas-node__menu-item"
                    disabled={action.disabled}
                    onClick={(e) => {
                      e.stopPropagation()
                      setMenuOpen(false)
                      action.onSelect()
                    }}
                  >
                    {action.icon ? <Icon name={action.icon} size={14} /> : null}
                    <span>{action.label}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <button
          type="button"
          className="canvas-node__btn canvas-node__btn--danger"
          title="删除节点"
          aria-label="删除节点"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            onDelete(node)
          }}
        >
          <Icon name="x" size={13} />
        </button>
      </div>

      {isGroup ? (
        <div className="canvas-node__group-hint">
          {subtitle || text || '分组容器（可把相关节点拖进这个区域）'}
        </div>
      ) : (
        <div
          className="canvas-node__body"
          onDoubleClick={(e) => {
            if (!onNodeDoubleClick) return
            e.stopPropagation()
            onNodeDoubleClick(node)
          }}
        >
          {renderBody()}
        </div>
      )}
    </div>
  )
}
