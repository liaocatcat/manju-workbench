import { useEffect, useState } from 'react'

const ADULT_BLUR_KEY = 'manju.adultThumbBlur'
const PREFS_EVENT = 'manju:prefs-changed'

/** 18+ 项目封面默认模糊；设置为 false 时直接显示封面。 */
export function getAdultThumbBlur(): boolean {
  try {
    const raw = window.localStorage.getItem(ADULT_BLUR_KEY)
    if (raw === null) return true
    return raw !== '0'
  } catch {
    return true
  }
}

export function setAdultThumbBlur(value: boolean): void {
  try {
    window.localStorage.setItem(ADULT_BLUR_KEY, value ? '1' : '0')
  } catch {
    /* 本地存储不可用时仅当前会话生效 */
  }
  try {
    window.dispatchEvent(new Event(PREFS_EVENT))
  } catch {
    /* ignore */
  }
}

export function useAdultThumbBlur(): boolean {
  const [value, setValue] = useState<boolean>(() => getAdultThumbBlur())
  useEffect(() => {
    const refresh = () => setValue(getAdultThumbBlur())
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === ADULT_BLUR_KEY) refresh()
    }
    window.addEventListener(PREFS_EVENT, refresh)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(PREFS_EVENT, refresh)
      window.removeEventListener('storage', onStorage)
    }
  }, [])
  return value
}
