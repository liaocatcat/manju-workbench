/** 本地存储（安全封装；不可用时静默降级）。 */

const PREFIX = 'manju.'

export function readRaw(key: string): string | null {
  try {
    return window.localStorage.getItem(PREFIX + key)
  } catch {
    return null
  }
}

export function writeRaw(key: string, value: string): void {
  try {
    window.localStorage.setItem(PREFIX + key, value)
  } catch {
    /* 隐私模式/配额满：忽略 */
  }
}

export function removeRaw(key: string): void {
  try {
    window.localStorage.removeItem(PREFIX + key)
  } catch {
    /* ignore */
  }
}

export function readJson<T>(key: string, fallback: T): T {
  const raw = readRaw(key)
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function writeJson(key: string, value: unknown): void {
  try {
    writeRaw(key, JSON.stringify(value))
  } catch {
    /* ignore */
  }
}

export const STORAGE_KEYS = {
  token: 'token',
  theme: 'theme',
  myCombos: 'myCombos',
  recent: 'recentProjects',
  demoDraft: 'demoProjectDraft',
  lastScope: 'lastScope',
  lastProject: 'lastProject',
} as const
