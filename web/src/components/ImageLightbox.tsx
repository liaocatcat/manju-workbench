import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './ui/Icon'

export const IMAGE_FULLSCREEN_EVENT = 'manju:image-fullscreen'

export interface ImageFullscreenDetail {
  src: string
  alt?: string
}

/** Ask the global fullscreen image viewer to show one image. */
export function openImageFullscreen(src: string, alt = ''): void {
  if (typeof window === 'undefined' || !src) return
  window.dispatchEvent(
    new CustomEvent<ImageFullscreenDetail>(IMAGE_FULLSCREEN_EVENT, { detail: { src, alt } }),
  )
}

/**
 * Platform-wide image lightbox.
 *
 * Mounted once at the app root.  Double-clicking any non-interactive content
 * image (for example an image inside a detail/preview modal) opens it at full
 * viewport size; Escape, clicking the backdrop, or the close button closes it.
 * Images that already live in an explicit lightbox, or inside links/buttons
 * with their own navigation/actions, are left to those controls.
 */
export function ImageLightbox(): JSX.Element | null {
  const [image, setImage] = useState<ImageFullscreenDetail | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const previousFocus = useRef<Element | null>(null)

  useEffect(() => {
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<ImageFullscreenDetail>).detail
      if (!detail || typeof detail.src !== 'string' || !detail.src) return
      setImage({ src: detail.src, alt: typeof detail.alt === 'string' ? detail.alt : '' })
    }
    const onDoubleClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof HTMLImageElement)) return
      if (target.closest('.lightbox, .image-lightbox, a, button, [data-no-image-zoom]')) return
      const src = target.currentSrc || target.src
      if (!src) return
      event.preventDefault()
      event.stopPropagation()
      setImage({ src, alt: target.alt || '' })
    }
    window.addEventListener(IMAGE_FULLSCREEN_EVENT, onRequest)
    document.addEventListener('dblclick', onDoubleClick, true)
    return () => {
      window.removeEventListener(IMAGE_FULLSCREEN_EVENT, onRequest)
      document.removeEventListener('dblclick', onDoubleClick, true)
    }
  }, [])

  useEffect(() => {
    if (!image) return
    previousFocus.current = document.activeElement
    const onKey = (event: KeyboardEvent) => {
      // Capture on window so an underlying modal's document-level Escape /
      // focus-trap handler cannot close that modal instead of this overlay.
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        setImage(null)
        return
      }
      if (event.key === 'Tab') {
        event.preventDefault()
        event.stopImmediatePropagation()
        closeRef.current?.focus()
        return
      }
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(focusTimer)
      window.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = previousOverflow
      const focus = previousFocus.current
      if (focus instanceof HTMLElement && document.contains(focus)) focus.focus()
    }
  }, [image])

  if (!image) return null

  return createPortal(
    <div
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={image.alt ? `图片全屏预览：${image.alt}` : '图片全屏预览'}
      onClick={(event) => {
        if (event.target === event.currentTarget) setImage(null)
      }}
    >
      <button
        ref={closeRef}
        type="button"
        className="image-lightbox__close"
        onClick={() => setImage(null)}
        aria-label="关闭全屏（Esc）"
        title="关闭全屏（Esc）"
      >
        <Icon name="x" size={22} />
      </button>
      <img
        className="image-lightbox__img"
        src={image.src}
        alt={image.alt || '全屏预览'}
        onClick={(event) => event.stopPropagation()}
      />
      <div className="image-lightbox__hint">点击空白处或按 Esc 关闭</div>
    </div>,
    document.body,
  )
}
