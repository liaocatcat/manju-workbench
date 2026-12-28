import { readRaw, STORAGE_KEYS } from '../lib/storage'

/** API 客户端：统一 envelope、超时、错误归一化。本地单用户模式，无需 token/鉴权。 */

export class ApiError extends Error {
  code: string
  status: number
  fix?: string
  details?: unknown
  network: boolean

  constructor(
    code: string,
    message: string,
    opts: { status?: number; fix?: string; details?: unknown; network?: boolean } = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = opts.status ?? 0
    this.fix = opts.fix
    this.details = opts.details
    this.network = opts.network ?? false
  }
}

export interface TokenInfo {
  token: string
  source: 'url' | 'local' | 'none'
}

/**
 * 本地免鉴权（127.0.0.1 单用户）：不再要求/校验 token。
 * 1) 旧链接 `?token=` 兼容解析后直接从地址栏移除；
 * 2) 旧 localStorage `manju.token` 自动清除——它既不再需要，若残留非法字符
 *    （例如占位文本含中文）还会让 fetch 在发请求前抛错，被误报成“后端离线”。
 */
export function initTokenFromUrl(): TokenInfo {
  try {
    window.localStorage.removeItem('manju.token')
  } catch {
    /* ignore */
  }
  try {
    const url = new URL(window.location.href)
    const t = url.searchParams.get('token')
    if (t && t.trim()) {
      url.searchParams.delete('token')
      const clean = `${url.pathname}${url.search}${url.hash}`
      window.history.replaceState(null, '', clean)
      return { token: '', source: 'url' }
    }
  } catch {
    /* ignore */
  }
  return { token: '', source: 'none' }
}

export function getTokenInfo(): TokenInfo {
  const local = readRaw(STORAGE_KEYS.token) || ''
  return local ? { token: local, source: 'local' } : { token: '', source: 'none' }
}

/** 兼容旧调用；本地免鉴权下不再需要保存 token。 */
export function saveToken(token: string): void {
  try {
    if (token.trim()) window.localStorage.setItem('manju.token', token.trim())
    else window.localStorage.removeItem('manju.token')
  } catch {
    /* ignore */
  }
}

/** 旧 token（若 localStorage 仍有残留）随请求附带，后端已忽略；无 token 时正常请求。 */
export function getToken(): string {
  return readRaw(STORAGE_KEYS.token) || ''
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  query?: Record<string, string | number | boolean | undefined | null>
  timeoutMs?: number
  signal?: AbortSignal
  headers?: Record<string, string>
  actor?: string
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const base = path.startsWith('/api') ? path : `/api${path.startsWith('/') ? path : `/${path}`}`
  if (!query) return base
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  }
  const qs = q.toString()
  return qs ? `${base}${base.includes('?') ? '&' : '?'}${qs}` : base
}

function errorFromPayload(status: number, payload: unknown): ApiError {
  const err = (payload as { error?: Record<string, unknown> } | null)?.error ?? {}
  const code = String(err.code ?? `E_HTTP_${status}`)
  const message = String(err.message ?? `请求失败（HTTP ${status}）`)
  const fix = err.fix != null ? String(err.fix) : undefined
  return new ApiError(code, message, { status, fix, details: err.details })
}

export async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, query, timeoutMs = 9000, signal, headers: extra, actor = 'owner' } = opts
  const url = buildUrl(path, query)
  const controller = new AbortController()
  let timedOut = false
  const timer = window.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onExternalAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Manju-Actor': actor,
    ...(extra ?? {}),
  }
  // 本地免鉴权：绝不附带 X-Manju-Token。旧实现从 localStorage 读取 token 并写入请求头，
  // 若残留值含非 Latin-1 字符（如占位文本“<data\token.txt 内容>”），fetch 会在发包前
  // 直接抛 TypeError，表现为 E_NETWORK / “后端无服务”，实际后端完全正常。
  if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json'

  let resp: Response
  try {
    resp = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      credentials: 'same-origin',
    })
  } catch (e) {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
    if (timedOut) {
      throw new ApiError('E_TIMEOUT', `请求超时（${Math.round(timeoutMs / 1000)}s）：${path}`, {
        fix: '确认后端已启动（127.0.0.1:8780）后重试',
        network: true,
      })
    }
    if (signal?.aborted) {
      throw new ApiError('E_ABORTED', '请求已取消', { network: true })
    }
    throw new ApiError('E_NETWORK', '无法连接到漫剧工坊后端（127.0.0.1:8780）', {
      fix: '启动后端：pwsh -File scripts/start.ps1；或检查 8780 端口/代理',
      network: true,
      details: e instanceof Error ? e.message : String(e),
    })
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
  }

  let text = ''
  try {
    text = await resp.text()
  } catch {
    text = ''
  }
  let payload: unknown = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }

  if (!resp.ok) {
    if (payload && typeof payload === 'object' && 'error' in payload) throw errorFromPayload(resp.status, payload)
    throw new ApiError(`E_HTTP_${resp.status}`, `请求失败（HTTP ${resp.status}）${text ? `：${text.slice(0, 180)}` : ''}`, {
      status: resp.status,
      fix: resp.status === 404 ? '接口路径不存在或后端版本不匹配；前端会如实提示，不会伪造成功' : undefined,
    })
  }

  if (payload && typeof payload === 'object') {
    const env = payload as { ok?: boolean; data?: unknown; error?: unknown }
    if (env.ok === false) throw errorFromPayload(resp.status, payload)
    if ('data' in env && env.data !== undefined) return env.data as T
    return payload as T
  }
  return payload as T
}

/**
 * 归一化媒体/图片 URL（本地免鉴权，不再追加 token）：
 * - 后端 `/api/styles/{id}/fourview/{idx}` 返回绝对 URL（http://127.0.0.1:8780/api/...），
 *   这里把本机绝对 URL 归一化为相对路径（兼容 dev 代理与同源托管）。
 * - 演示静态资源（/demo/...）与外链保持原样。
 */
export function mediaUrl(url?: string | null): string | undefined {
  if (!url) return undefined
  if (/^(data:|blob:)/i.test(url)) return url
  if (/^https?:/i.test(url)) {
    try {
      const u = new URL(url)
      const localHost = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)
      if (!localHost || (!u.pathname.startsWith('/api') && !u.pathname.startsWith('/media'))) return url
      return `${u.pathname}${u.search}`
    } catch {
      return url
    }
  }
  return url
}

/**
 * 把后端存储的磁盘路径（如 `<projects_dir>/<pid>/01_assets/char/x_v1.png`）转成
 * 可访问的 `/api/media/<rel>` 地址（rel 相对 projects_dir）。无法识别时返回 undefined。
 */
export function mediaPath(path?: string | null, pid?: string | null): string | undefined {
  if (!path) return undefined
  const raw = String(path).trim()
  if (!raw) return undefined
  if (/^(data:|blob:)/i.test(raw)) return raw
  if (/^https?:/i.test(raw)) return mediaUrl(raw)
  if (raw.startsWith('/api/media/') || raw.startsWith('/media/')) return raw
  const norm = raw.replace(/\\/g, '/')
  if (pid) {
    const marker = `/${pid}/`
    const i = norm.indexOf(marker)
    if (i >= 0) return `/api/media/${pid}/${norm.slice(i + marker.length)}`
    const m = norm.match(/\/(0[0-9]_[^/]+\/.*)$/)
    if (m) return `/api/media/${pid}/${m[1]}`
    if (/\/episode\.mp4$/i.test(norm)) return `/api/media/${pid}/episode.mp4`
  }
  if (/^[^/]+\/(0[0-9]_[^/]+\/.*)$/.test(norm)) return `/api/media/${norm}`
  return undefined
}

export function isApiError(e: unknown): e is ApiError {
  return e instanceof ApiError
}

/** 接口未实现/路径不存在（用于 M5 成片等后置能力的优雅降级）。 */
export function isMissingEndpoint(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 404 || e.status === 405 || e.status === 501)
}

/** SSE 地址（本地免鉴权，无需 token）。 */
export function sseUrl(project?: string | null, afterId = 0): string {
  const q = new URLSearchParams()
  if (project) q.set('project', project)
  if (afterId > 0) q.set('after_id', String(afterId))
  return `/api/events?${q.toString()}`
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) return `${e.code}：${e.message}`
  return e instanceof Error ? e.message : String(e)
}
