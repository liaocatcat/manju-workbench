import { readRaw, STORAGE_KEYS, writeRaw } from './storage'

export type ThemePref = 'auto' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

const MEDIA = '(prefers-color-scheme: dark)'

export function readThemePref(): ThemePref {
  const raw = readRaw(STORAGE_KEYS.theme)
  return raw === 'light' || raw === 'dark' || raw === 'auto' ? raw : 'auto'
}

export function systemTheme(): ResolvedTheme {
  try {
    return window.matchMedia(MEDIA).matches ? 'dark' : 'light'
  } catch {
    return 'dark'
  }
}

export function resolveTheme(pref: ThemePref): ResolvedTheme {
  return pref === 'auto' ? systemTheme() : pref
}

export function applyTheme(pref: ThemePref): ResolvedTheme {
  const resolved = resolveTheme(pref)
  document.documentElement.dataset.theme = resolved
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0e1014' : '#f4f2ed')
  return resolved
}

export function saveThemePref(pref: ThemePref): ResolvedTheme {
  writeRaw(STORAGE_KEYS.theme, pref)
  return applyTheme(pref)
}

export function watchSystemTheme(onChange: () => void): () => void {
  try {
    const mq = window.matchMedia(MEDIA)
    const handler = () => onChange()
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  } catch {
    return () => undefined
  }
}
