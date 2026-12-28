/** 画布节点类型的展示元数据（图标/标签/默认尺寸）。未知类型按 note 展示。 */
import type { IconName } from '../ui/Icon'

export interface NodeTypeMeta {
  type: string
  label: string
  icon: IconName
  w: number
  h: number
}

export const NODE_TYPES: NodeTypeMeta[] = [
  { type: 'text', label: '文本', icon: 'fileText', w: 260, h: 140 },
  { type: 'note', label: '备注', icon: 'fileText', w: 260, h: 150 },
  { type: 'script', label: '脚本', icon: 'book', w: 320, h: 220 },
  { type: 'image', label: '图片', icon: 'image', w: 260, h: 220 },
  { type: 'project', label: '项目', icon: 'folder', w: 260, h: 140 },
  { type: 'episode', label: '分集', icon: 'film', w: 260, h: 140 },
  { type: 'segment', label: '分镜段', icon: 'book', w: 260, h: 176 },
  { type: 'asset', label: '资产', icon: 'user', w: 240, h: 220 },
  { type: 'keyframe', label: '关键帧', icon: 'image', w: 260, h: 220 },
  { type: 'clip', label: '视频片段', icon: 'video', w: 280, h: 212 },
  { type: 'workflow', label: '工作流', icon: 'layers', w: 260, h: 150 },
  { type: 'subtitle', label: '字幕', icon: 'fileText', w: 260, h: 140 },
  { type: 'card', label: '卡片', icon: 'fileText', w: 260, h: 140 },
  { type: 'edit', label: '剪辑', icon: 'clapper', w: 260, h: 140 },
  { type: 'group', label: '分组', icon: 'grid', w: 480, h: 320 },
]

const NODE_TYPE_MAP: Record<string, NodeTypeMeta> = Object.fromEntries(NODE_TYPES.map((m) => [m.type, m]))

export function nodeTypeMeta(type: string): NodeTypeMeta {
  return NODE_TYPE_MAP[type] ?? { type: 'note', label: '备注', icon: 'fileText', w: 260, h: 150 }
}

export function nodeTypeLabel(type: string): string {
  return NODE_TYPE_MAP[type]?.label ?? '备注'
}

/** 节点类型下拉选项（用于属性面板）。 */
export const NODE_TYPE_OPTIONS = NODE_TYPES.map((m) => ({ value: m.type, label: m.label }))
