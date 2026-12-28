/**
 * 设置页维护 API 封装（对齐后端 `/api/admin/*` 与 `GET /api/assistant/tasks` 契约）。
 *
 * 统一 envelope 由 `apiRequest` 解包，这里只声明 data 形状与调用函数；
 * 所有错误以 `ApiError`（code / message / fix / status / network）抛出。
 * 注意：备份 ZIP 下载不是 envelope，走二进制直链，因此单独提供 URL 辅助函数。
 */
import { apiRequest } from './client'

/* ------------------------------------------------------------ 备份 / 恢复 */

export interface BackupItem {
  /** `manju-backup-YYYYMMDD-HHMMSS.zip` */
  name: string
  size_bytes: number
  /** ISO 时间（后端取文件 mtime） */
  created_at: string
}

export interface BackupsResponse {
  items: BackupItem[]
  total: number
  /** 自动保留的备份数量上限 */
  keep: number
}

export interface BackupCreateResponse {
  name: string
  size_bytes: number
  created_at: string
  /** 备份 ZIP 的绝对路径（仅本机展示，不要放进 URL） */
  path: string
  /** ZIP 内条目列表（`zipfile.namelist()`） */
  entries: string[]
}

export interface RestoreCounts {
  projects: number
  episodes: number
  segments: number
  jobs: number
  project_files: number
  registry_files: number
  [key: string]: number
}

export interface RestoreResponse {
  /** 被恢复的备份名 */
  restored: string
  /** 恢复前自动生成的安全备份名 */
  safety_backup: string
  counts: RestoreCounts
}

/* -------------------------------------------------------------- 索引重建 */

export interface RebuildIndexResponse {
  /** 是否写回 `models_manual.json`（没有变化时为 false） */
  written: boolean
  /** 可用性发生变化的模型数 */
  changed: number
  /** 清单内模型条目数 */
  items: number
  missing_count: number
  extra_count: number
  registry_fingerprint: string
  comfy_root: string
}

/* ------------------------------------------------------------ 助手任务 */

export type AssistantTaskStatus =
  | 'pending'
  | 'claimed'
  | 'running'
  | 'waiting_confirm'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'expired'

export interface AssistantTaskItem {
  id: string
  type: string
  status: AssistantTaskStatus
  conversation_id: string | null
  session_id: string | null
  /** 后端已截断到 160 字符的消息预览 */
  message_preview: string
  created_at: string | null
  claimed_at: string | null
  finished_at: string | null
}

export interface AssistantTasksResponse {
  items: AssistantTaskItem[]
  live_count: number
  done_count: number
}

/* ---------------------------------------------------------------- 读操作 */

export async function listBackups(): Promise<BackupsResponse> {
  return apiRequest<BackupsResponse>('/admin/backups', { timeoutMs: 10000 })
}

export async function listAssistantTasks(): Promise<AssistantTasksResponse> {
  return apiRequest<AssistantTasksResponse>('/assistant/tasks', { timeoutMs: 8000 })
}

/* ---------------------------------------------------------------- 写操作 */

/** 创建一份新备份（含 DB、projects、registry 等；后端会按 keep 清理旧备份）。 */
export async function createBackup(): Promise<BackupCreateResponse> {
  // 备份要压缩 projects/ 全量产物，耗时取决于项目大小，给足 3 分钟。
  return apiRequest<BackupCreateResponse>('/admin/backup', { method: 'POST', timeoutMs: 180000 })
}

/**
 * 恢复一份备份。
 *
 * 调用方必须已让用户明确确认（设置页勾选 Checkbox）；这里始终提交 `confirm: true`。
 * 不传 confirm 时后端返回 409 `E_CONFIRM_REQUIRED`；有活跃任务/助手回合时返回 409 `E_BUSY`。
 */
export async function restoreBackup(name: string): Promise<RestoreResponse> {
  return apiRequest<RestoreResponse>('/admin/restore', {
    method: 'POST',
    body: { name, confirm: true },
    // 恢复要解压 + 安全备份 + 目录替换，大项目可能几十秒到数分钟。
    timeoutMs: 300000,
  })
}

/** 扫描 ComfyUI models 目录并刷新模型可用性索引。 */
export async function rebuildIndex(): Promise<RebuildIndexResponse> {
  return apiRequest<RebuildIndexResponse>('/admin/rebuild-index', {
    method: 'POST',
    // 全量扫描模型目录（stat 大量文件）可能较慢。
    timeoutMs: 120000,
  })
}

/* ------------------------------------------------------------ 下载直链 */

/**
 * 备份 ZIP 下载地址（同源相对路径，dev 由 Vite 代理到 8780）。
 *
 * 该接口返回二进制 ZIP 而不是 JSON envelope，不能走 `apiRequest`；
 * 在页面上用 `<a href={backupDownloadUrl(name)} download>` 触发浏览器下载即可。
 */
export function backupDownloadUrl(name: string): string {
  return `/api/admin/backups/${encodeURIComponent(name)}`
}
