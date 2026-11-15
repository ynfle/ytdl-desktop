import type { MediaChapter } from '../../../shared/ytdl-api'
import {
  activeMediaChapter,
  buildChapterSegments,
  fillRatio,
  segmentGapPx,
  segmentIndexAtTime,
  timeAtClientX,
  timeToX,
  type ChapterSegment
} from './chapter-geometry'

/**
 * Chapter scrubber + chapter menu for a PiP document (Electron floating window or Document PiP).
 * Same slice math as the main transport bar. The plain `<input type="range">` stays in charge
 * until the file has two or more chapters.
 */

const STYLE_ID = 'ytdl-pip-chapter-style'

/** Clock label shared by the tooltip, the menu, and the scrubber's accessible name. */
function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/** Inject once per document so Document PiP (a separate document) gets the same chrome. */
function ensurePipChapterStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  // Author `display` must not override the `hidden` attribute, or a closed menu stays on screen.
  style.textContent = `
    .pip-chapter-row { position: relative; z-index: 4; display: flex; align-items: center; min-width: 0; padding: 8px 14px 0; }
    .pip-chapter-row[hidden] { display: none !important; }
    button.pip-chapter-btn {
      display: block; width: 100%; max-width: 100%; margin: 0; padding: 0;
      border: none; border-radius: 0; background: transparent; box-shadow: none;
      color: #e8a849; font: 600 11px/1.3 'Plus Jakarta Sans', system-ui, sans-serif;
      text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    button.pip-chapter-btn:hover { color: #f0bd60; background: transparent; transform: none; }
    .pip-chapter-menu {
      position: absolute; left: 14px; right: auto; bottom: calc(100% + 6px); z-index: 30;
      width: min(288px, calc(100% - 28px));
      max-height: min(220px, 46vh); overflow-y: auto; margin: 0; padding: 4px 0;
      background: #16161c; border: 1px solid rgba(255,255,255,0.12); border-radius: 8px;
      box-shadow: 0 12px 40px rgba(0,0,0,0.55);
    }
    .pip-chapter-menu[hidden] { display: none !important; }
    button.pip-chapter-item {
      display: flex; width: 100%; align-items: baseline; gap: 8px; margin: 0; padding: 6px 12px;
      border: none; border-radius: 0; background: transparent; box-shadow: none;
      color: #9e9690; font: 500 11px/1.35 'Plus Jakarta Sans', system-ui, sans-serif;
      text-align: left; cursor: pointer;
    }
    button.pip-chapter-item:hover { background: #1c1c24; color: #ede9e3; transform: none; }
    button.pip-chapter-item.is-current { background: rgba(232,168,73,0.12); color: #e8a849; }
    .pip-chapter-item-time {
      flex: 0 0 3.4rem; font-family: 'JetBrains Mono', ui-monospace, monospace;
      font-size: 10px; color: #5c5650;
    }
    .pip-chapter-track {
      position: relative; flex: 1 1 auto; width: 100%; min-width: 0; height: 28px; cursor: pointer;
      touch-action: none; user-select: none; outline: none;
    }
    .pip-chapter-track[hidden] { display: none !important; }
    .pip-chapter-track:focus-visible { outline: 2px solid #e8a849; outline-offset: 2px; }
    .pip-chapter-seg {
      position: absolute; top: 50%; height: 3px; transform: translateY(-50%);
      overflow: hidden; background: rgba(255,255,255,0.2); border-radius: 1px;
      transition: height 150ms ease;
    }
    .pip-chapter-seg.is-first { border-top-left-radius: 999px; border-bottom-left-radius: 999px; }
    .pip-chapter-seg.is-last { border-top-right-radius: 999px; border-bottom-right-radius: 999px; }
    .pip-chapter-track.is-engaged .pip-chapter-seg { height: 4px; }
    .pip-chapter-seg.is-hot { height: 10px; }
    .pip-chapter-fill { position: absolute; top: 0; bottom: 0; left: 0; width: 0; }
    .pip-chapter-fill.is-preview { background: rgba(232,168,73,0.45); }
    .pip-chapter-fill.is-played { background: #e8a849; }
    .pip-chapter-thumb {
      position: absolute; top: 50%; z-index: 2; width: 14px; height: 14px;
      transform: translate(-50%, -50%); border-radius: 50%; pointer-events: none;
      background: #e8a849; border: 2px solid #08080a;
      box-shadow: 0 0 0 2px rgba(232,168,73,0.25), 0 2px 6px rgba(0,0,0,0.4);
    }
    .pip-chapter-track.is-engaged .pip-chapter-thumb { transform: translate(-50%, -50%) scale(1.1); }
    .pip-chapter-tip {
      position: absolute; z-index: 5; bottom: calc(100% - 4px); transform: translateX(-50%);
      display: flex; flex-direction: column; align-items: center; gap: 2px;
      max-width: 260px; pointer-events: none;
    }
    .pip-chapter-tip[hidden] { display: none !important; }
    .pip-chapter-tip-title {
      color: #fff; font: 600 13px/1.25 'Plus Jakarta Sans', system-ui, sans-serif; text-align: center;
      text-shadow: 0 1px 2px rgba(0,0,0,0.9), 0 0 8px rgba(0,0,0,0.65);
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    }
    .pip-chapter-tip-time {
      background: rgba(0,0,0,0.8); color: #fff; border-radius: 4px; padding: 2px 6px;
      font: 400 10px/1.2 'JetBrains Mono', ui-monospace, monospace;
    }
    input.pip-range {
      flex: 1; min-width: 0; width: 100%; height: 4px; margin: 0; padding: 0; cursor: pointer;
      -webkit-appearance: none; appearance: none; background: rgba(255,255,255,0.12); border-radius: 999px;
    }
    input.pip-range[hidden] { display: none !important; }
    input.pip-range::-webkit-slider-thumb {
      -webkit-appearance: none; appearance: none; width: 14px; height: 14px; margin-top: -5px;
      border-radius: 50%; background: #e8a849; border: 2px solid #08080a; cursor: pointer;
    }
    .pip-seek-slot {
      flex: 1; min-width: 0; display: flex; align-items: center; position: relative;
    }
  `
  const parent = doc.head ?? doc.documentElement
  parent.appendChild(style)
  console.info('[pip-chapters] styles injected')
}

export type PipChapterMenu = {
  /** Replace the list. Hides the row when empty. Closes an open menu. */
  setChapters: (chapters: readonly MediaChapter[]) => void
  /** Move the current-chapter label with the playhead. */
  setTime: (currentTime: number) => void
  destroy: () => void
}

/**
 * Current-chapter button. Click opens a list; choosing a row seeks.
 * `host` is the row element (hidden while the file has no chapters).
 */
export function mountPipChapterMenu(
  doc: Document,
  host: HTMLElement,
  opts: { onSeek: (chapter: MediaChapter) => void }
): PipChapterMenu {
  ensurePipChapterStyles(doc)
  host.classList.add('pip-chapter-row')
  host.hidden = true

  const button = doc.createElement('button')
  button.type = 'button'
  button.className = 'pip-chapter-btn'
  button.textContent = 'Chapters'
  button.setAttribute('aria-haspopup', 'listbox')
  button.setAttribute('aria-expanded', 'false')

  const menu = doc.createElement('div')
  menu.className = 'pip-chapter-menu'
  menu.hidden = true
  menu.setAttribute('role', 'listbox')
  menu.setAttribute('aria-label', 'Chapters')

  host.replaceChildren(button, menu)

  let chapters: MediaChapter[] = []
  let currentTime = 0
  let open = false
  let shownTitle = ''

  /** Highlight the chapter the playhead is in, without rebuilding the list. */
  const markCurrent = (): void => {
    const active = activeMediaChapter(chapters, currentTime)
    const rows = menu.querySelectorAll<HTMLButtonElement>('button.pip-chapter-item')
    rows.forEach((row) => {
      const selected = active != null && row.dataset.start === String(active.startSec) && row.dataset.title === active.title
      row.classList.toggle('is-current', selected)
      row.setAttribute('aria-selected', selected ? 'true' : 'false')
    })
  }

  const closeMenu = (): void => {
    if (!open) return
    open = false
    menu.hidden = true
    button.setAttribute('aria-expanded', 'false')
    console.info('[pip-chapters] menu closed')
  }

  const onDocPointer = (e: Event): void => {
    if (!open) return
    if (e.target instanceof Node && host.contains(e.target)) return
    closeMenu()
  }
  const onDocKey = (e: Event): void => {
    if (!open) return
    if (e instanceof KeyboardEvent && e.key === 'Escape') closeMenu()
  }
  doc.addEventListener('pointerdown', onDocPointer)
  doc.addEventListener('keydown', onDocKey)

  /** Rebuild the list from the current chapter array. */
  const renderMenu = (): void => {
    menu.replaceChildren()
    for (const ch of chapters) {
      const row = doc.createElement('button')
      row.type = 'button'
      row.className = 'pip-chapter-item'
      row.setAttribute('role', 'option')
      row.dataset.start = String(ch.startSec)
      row.dataset.title = ch.title
      const time = doc.createElement('span')
      time.className = 'pip-chapter-item-time'
      time.textContent = formatClock(ch.startSec)
      const label = doc.createElement('span')
      label.textContent = ch.title
      row.append(time, label)
      row.addEventListener('click', () => {
        console.info('[pip-chapters] chapter pick', { title: ch.title, startSec: ch.startSec })
        closeMenu()
        opts.onSeek(ch)
      })
      menu.appendChild(row)
    }
    markCurrent()
  }

  button.addEventListener('click', () => {
    if (chapters.length === 0) return
    open = !open
    menu.hidden = !open
    button.setAttribute('aria-expanded', open ? 'true' : 'false')
    console.info('[pip-chapters] menu', { open, count: chapters.length })
    if (!open) return
    renderMenu()
    const current = menu.querySelector<HTMLButtonElement>('button.pip-chapter-item.is-current')
    current?.scrollIntoView({ block: 'nearest' })
  })

  return {
    setChapters(next) {
      chapters = next.slice()
      closeMenu()
      host.hidden = chapters.length === 0
      const active = activeMediaChapter(chapters, currentTime)
      shownTitle = active?.title ?? (chapters.length > 0 ? 'Chapters' : '')
      button.textContent = shownTitle
      button.title = shownTitle
      button.setAttribute(
        'aria-label',
        active ? `Chapters, current: ${active.title}` : 'Show chapters'
      )
      console.info('[pip-chapters] menu chapters', {
        count: chapters.length,
        first: chapters[0]?.title ?? null
      })
    },
    setTime(timeSec) {
      if (!Number.isFinite(timeSec)) return
      currentTime = timeSec
      const active = activeMediaChapter(chapters, timeSec)
      const title = active?.title ?? (chapters.length > 0 ? 'Chapters' : '')
      if (title !== shownTitle) {
        shownTitle = title
        button.textContent = title
        button.title = title
        button.setAttribute('aria-label', active ? `Chapters, current: ${active.title}` : 'Show chapters')
        console.info('[pip-chapters] current chapter', { title: active?.title ?? null, timeSec })
      }
      if (open) markCurrent()
    },
    destroy() {
      doc.removeEventListener('pointerdown', onDocPointer)
      doc.removeEventListener('keydown', onDocKey)
      host.replaceChildren()
      console.info('[pip-chapters] menu destroyed')
    }
  }
}

type SegNodes = {
  root: HTMLDivElement
  preview: HTMLDivElement
  played: HTMLDivElement
}

type HoverState = {
  timeSec: number
  /** X within the track, already clamped so the tooltip stays on the bar. */
  tipX: number
  title: string | null
  segmentIndex: number
}

export type PipChapterScrubber = {
  setChapters: (chapters: readonly MediaChapter[]) => void
  /**
   * Paint the playhead. Ignored while the pointer is dragging so a stale
   * `timeupdate` cannot pull the thumb off the pointer.
   */
  sync: (currentTime: number, duration: number) => void
  isScrubbing: () => boolean
  /** True while the split chapter bar is showing (the range input is hidden). */
  isChapterMode: () => boolean
  destroy: () => void
}

/**
 * Seek bar sitting next to `range`.
 * With two or more chapters it hides `range` and draws a split track you can drag.
 * `onSeek` receives a file time in seconds. `onScrubbingChange` flips while the button is down.
 */
export function mountPipChapterScrubber(
  doc: Document,
  range: HTMLInputElement,
  opts: {
    onSeek: (timeSec: number) => void
    onScrubbingChange?: (scrubbing: boolean) => void
  }
): PipChapterScrubber {
  ensurePipChapterStyles(doc)
  const parent = range.parentElement
  if (!parent) {
    console.warn('[pip-chapters] range has no parent; chapter scrubber not mounted')
    return {
      setChapters() {},
      sync() {},
      isScrubbing: () => false,
      isChapterMode: () => false,
      destroy() {}
    }
  }

  const track = doc.createElement('div')
  track.className = 'pip-chapter-track'
  track.hidden = true
  track.tabIndex = 0
  track.setAttribute('role', 'slider')
  track.setAttribute('aria-label', 'Playback position')
  track.setAttribute('aria-orientation', 'horizontal')
  range.insertAdjacentElement('afterend', track)

  const tip = doc.createElement('div')
  tip.className = 'pip-chapter-tip'
  tip.hidden = true
  const tipTitle = doc.createElement('span')
  tipTitle.className = 'pip-chapter-tip-title'
  const tipTime = doc.createElement('span')
  tipTime.className = 'pip-chapter-tip-time'
  tip.append(tipTitle, tipTime)

  const thumb = doc.createElement('div')
  thumb.className = 'pip-chapter-thumb'
  thumb.setAttribute('aria-hidden', 'true')
  track.append(tip, thumb)

  let chapters: MediaChapter[] = []
  let segments: ChapterSegment[] = []
  let segNodes: SegNodes[] = []
  let duration = 0
  let currentTime = 0
  let trackWidth = 0
  let chapterMode = false
  let dragging = false
  let hover: HoverState | null = null
  let hoverTitle: string | null = null
  /** True while pointerup is releasing capture, so lostpointercapture does not end the drag twice. */
  let releasing = false
  /** Identity of the segment list currently in the DOM. */
  let builtKey = ''

  const view = doc.defaultView

  const measure = (): void => {
    const next = track.clientWidth
    if (next === trackWidth) return
    trackWidth = next
  }

  const observer = new ResizeObserver(() => {
    measure()
    paint()
  })
  observer.observe(track)

  /** Read the chapter under the pointer. */
  const readHover = (clientX: number): HoverState => {
    const rect = track.getBoundingClientRect()
    const timeSec = timeAtClientX(clientX, rect, segments, duration)
    const segmentIndex = segmentIndexAtTime(segments, timeSec)
    const title = segments[segmentIndex]?.chapter?.title ?? null
    const pointerX = Math.min(rect.width, Math.max(0, clientX - rect.left))
    const half = Math.min(130, rect.width / 2)
    const tipX = Math.min(rect.width - half, Math.max(half, pointerX))
    return { timeSec, tipX, title, segmentIndex }
  }

  /** Place slices, fills, thumb, and the hover tooltip. */
  function paint(): void {
    if (!chapterMode || !(duration > 0)) return
    const gapCount = Math.max(0, segments.length - 1)
    const gapPx = segmentGapPx(segments.length, trackWidth)
    const usePx = trackWidth > 0
    const playTime = currentTime
    track.classList.toggle('is-engaged', hover != null)
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      const nodes = segNodes[i]
      if (!nodes) continue
      const left = usePx
        ? timeToX(seg.startSec, i, duration, trackWidth, gapPx, gapCount)
        : (seg.startSec / duration) * 100
      const width = usePx
        ? Math.max(0, timeToX(seg.endSec, i, duration, trackWidth, gapPx, gapCount) - left)
        : ((seg.endSec - seg.startSec) / duration) * 100
      const unit = usePx ? 'px' : '%'
      nodes.root.style.left = `${left}${unit}`
      nodes.root.style.width = `${width}${unit}`
      nodes.root.classList.toggle('is-hot', hover?.segmentIndex === i)
      const preview = hover ? fillRatio(seg, hover.timeSec) : 0
      const played = fillRatio(seg, playTime)
      nodes.preview.style.width = `${preview * 100}%`
      nodes.played.style.width = `${played * 100}%`
    }
    const playIndex = segmentIndexAtTime(segments, playTime)
    if (usePx) {
      thumb.style.left = `${timeToX(playTime, playIndex, duration, trackWidth, gapPx, gapCount)}px`
    } else {
      thumb.style.left = `${(playTime / duration) * 100}%`
    }
    const active = activeMediaChapter(chapters, playTime)
    track.setAttribute('aria-valuemin', '0')
    track.setAttribute('aria-valuemax', String(duration))
    track.setAttribute('aria-valuenow', String(playTime))
    track.setAttribute(
      'aria-valuetext',
      active ? `${formatClock(playTime)} of ${formatClock(duration)}, ${active.title}` : `${formatClock(playTime)} of ${formatClock(duration)}`
    )
    if (hover) {
      tip.hidden = false
      tip.style.left = `${hover.tipX}px`
      tipTitle.hidden = !hover.title
      tipTitle.textContent = hover.title ?? ''
      tipTime.textContent = formatClock(hover.timeSec)
    } else {
      tip.hidden = true
    }
  }

  /** Build segment nodes when the chapter list or duration changes. */
  function rebuild(): void {
    const next = buildChapterSegments(chapters, duration)
    const key = `${duration}|${next.map((s) => `${s.startSec}:${s.chapter?.title ?? ''}`).join('|')}`
    const mode = next.length >= 2
    if (mode !== chapterMode) {
      chapterMode = mode
      console.info('[pip-chapters] scrubber mode', {
        chapterBar: mode,
        segments: next.length,
        duration,
        titles: next.map((s) => s.chapter?.title ?? '(lead-in)')
      })
    }
    range.hidden = chapterMode
    track.hidden = !chapterMode
    if (!chapterMode) {
      for (const node of segNodes) node.root.remove()
      segments = []
      segNodes = []
      builtKey = ''
      hover = null
      tip.hidden = true
      return
    }
    segments = next
    if (key === builtKey) {
      paint()
      return
    }
    builtKey = key
    // Keep the tooltip and thumb; replace only the slices.
    for (const node of segNodes) node.root.remove()
    segNodes = segments.map((seg, index) => {
      const root = doc.createElement('div')
      root.className = 'pip-chapter-seg'
      if (index === 0) root.classList.add('is-first')
      if (index === segments.length - 1) root.classList.add('is-last')
      const preview = doc.createElement('div')
      preview.className = 'pip-chapter-fill is-preview'
      const played = doc.createElement('div')
      played.className = 'pip-chapter-fill is-played'
      root.append(preview, played)
      track.insertBefore(root, thumb)
      return { root, preview, played }
    })
    console.info('[pip-chapters] scrubber rebuilt', { segments: segments.length, duration })
    measure()
    paint()
    // Width is 0 until the track is shown; paint again after layout.
    view?.requestAnimationFrame(() => {
      measure()
      paint()
    })
  }

  const endDrag = (stillInside: boolean): void => {
    if (!dragging) return
    dragging = false
    console.info('[pip-chapters] scrub end', { timeSec: currentTime, stillInside })
    if (!stillInside) {
      hover = null
      hoverTitle = null
    }
    paint()
    opts.onScrubbingChange?.(false)
  }

  const onPointerDown = (e: PointerEvent): void => {
    if (!chapterMode || e.button !== 0) return
    // Capture so the drag continues if the pointer leaves the thin bar. Don't preventDefault —
    // that would stop the track from taking keyboard focus.
    try {
      track.setPointerCapture(e.pointerId)
    } catch (err) {
      console.warn('[pip-chapters] setPointerCapture', err)
    }
    dragging = true
    const next = readHover(e.clientX)
    hover = next
    hoverTitle = next.title
    currentTime = next.timeSec
    console.info('[pip-chapters] scrub start', { title: next.title, timeSec: next.timeSec })
    paint()
    opts.onScrubbingChange?.(true)
    opts.onSeek(next.timeSec)
  }

  const onPointerMove = (e: PointerEvent): void => {
    if (!chapterMode) return
    const next = readHover(e.clientX)
    if (next.title !== hoverTitle) {
      hoverTitle = next.title
      console.info('[pip-chapters] chapter under scrubber', { title: next.title, timeSec: next.timeSec })
    }
    hover = next
    if (dragging) {
      currentTime = next.timeSec
      opts.onSeek(next.timeSec)
    }
    paint()
  }

  const onPointerUp = (e: PointerEvent): void => {
    if (!dragging) return
    const rect = track.getBoundingClientRect()
    const inside =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom
    releasing = true
    try {
      if (track.hasPointerCapture(e.pointerId)) track.releasePointerCapture(e.pointerId)
    } catch (err) {
      console.warn('[pip-chapters] releasePointerCapture', err)
    }
    releasing = false
    endDrag(inside)
  }

  /** Drop the tooltip once the pointer leaves the bar and the label sitting above it. */
  const onWindowMove = (e: PointerEvent): void => {
    if (!hover || dragging) return
    const rect = track.getBoundingClientRect()
    const over =
      e.clientX >= rect.left - 12 &&
      e.clientX <= rect.right + 12 &&
      e.clientY >= rect.top - 64 &&
      e.clientY <= rect.bottom + 16
    if (over) return
    hover = null
    hoverTitle = null
    paint()
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (!chapterMode || !(duration > 0)) return
    const step = e.shiftKey ? 10 : 5
    let next: number | null = null
    if (e.key === 'ArrowRight') next = Math.min(duration, currentTime + step)
    else if (e.key === 'ArrowLeft') next = Math.max(0, currentTime - step)
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = duration
    if (next == null) return
    e.preventDefault()
    currentTime = next
    console.info('[pip-chapters] key seek', { key: e.key, timeSec: next })
    paint()
    opts.onSeek(next)
  }

  const onWindowUp = (e: PointerEvent): void => {
    if (!dragging || releasing) return
    const rect = track.getBoundingClientRect()
    const inside =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom
    console.info('[pip-chapters] window pointerup ending scrub', { inside })
    endDrag(inside)
  }

  track.addEventListener('pointerdown', onPointerDown)
  track.addEventListener('pointermove', onPointerMove)
  track.addEventListener('pointerup', onPointerUp)
  track.addEventListener('pointercancel', () => endDrag(false))
  track.addEventListener('lostpointercapture', () => {
    // pointerup releases capture itself and finishes the drag with a real hit-test.
    if (releasing) return
    endDrag(false)
  })
  track.addEventListener('keydown', onKeyDown)
  view?.addEventListener('pointermove', onWindowMove)
  view?.addEventListener('pointerup', onWindowUp)

  return {
    setChapters(next) {
      chapters = next.slice()
      console.info('[pip-chapters] scrubber chapters', { count: chapters.length })
      rebuild()
    },
    sync(timeSec, dur) {
      if (dragging) return
      const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 0
      const safeTime = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0
      const durChanged = safeDur !== duration
      duration = safeDur
      currentTime = safeDur > 0 ? Math.min(safeTime, safeDur) : 0
      // Duration is what turns a chapter list into slices. Later timeupdates only move the thumb.
      if (durChanged) {
        rebuild()
        return
      }
      paint()
    },
    isScrubbing: () => dragging,
    isChapterMode: () => chapterMode,
    destroy() {
      observer.disconnect()
      view?.removeEventListener('pointermove', onWindowMove)
      view?.removeEventListener('pointerup', onWindowUp)
      track.remove()
      range.hidden = false
      console.info('[pip-chapters] scrubber destroyed')
    }
  }
}
