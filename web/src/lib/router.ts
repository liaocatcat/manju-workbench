import { useCallback, useEffect, useState } from 'react'

/** 极简 hash 路由（FastAPI 托管 SPA，无需服务端路由配合）。 */

export interface RouteInfo {
  path: string
  segments: string[]
  query: URLSearchParams
  raw: string
}

export function parseRoute(hash: string): RouteInfo {
  const raw = (hash || '').replace(/^#/, '') || '/'
  const [pathPart, queryPart = ''] = raw.split('?')
  const path = pathPart.startsWith('/') ? pathPart : `/${pathPart}`
  const segments = path.split('/').filter(Boolean)
  return { path, segments, query: new URLSearchParams(queryPart), raw }
}

export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  const target = to.startsWith('#') ? to : `#${to.startsWith('/') ? to : `/${to}`}`
  if (opts.replace) {
    const url = `${window.location.pathname}${window.location.search}${target}`
    window.history.replaceState(null, '', url)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else if (window.location.hash === target) {
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else {
    window.location.hash = target
  }
}

export function buildHash(path: string, query?: Record<string, string | number | undefined | null>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  }
  const qs = q.toString()
  return `#${path}${qs ? `?${qs}` : ''}`
}

export function useRoute(): RouteInfo {
  const [route, setRoute] = useState<RouteInfo>(() => parseRoute(window.location.hash))

  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash))
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  return route
}

/** 页面切换时回到顶部。 */
export function useScrollTopOnPath(path: string): void {
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' })
  }, [path])
}

export function useNavigate(): (to: string, opts?: { replace?: boolean }) => void {
  return useCallback((to: string, opts?: { replace?: boolean }) => navigate(to, opts), [])
}
