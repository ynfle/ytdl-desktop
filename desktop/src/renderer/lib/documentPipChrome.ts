/**
 * Builds controls inside a Document Picture-in-Picture window.
 * The {@link HTMLVideoElement} is moved into this window by the caller; cleanup only removes listeners.
 * Seek bar and chapter list match the Electron floating player.
 */
import type { MediaChapter } from '../../../shared/ytdl-api'
import { mountPipChapterMenu, mountPipChapterScrubber } from './pip-chapter-ui'

const SEEK_SEC = 10

export type DocumentPipChromeOptions = {
  /** User clicked "Close" — should close the PiP window (caller owns {@link Window#close}). */
  onRequestClose: () => void
  /** Chapters for the file currently loaded in {@link HTMLVideoElement}. Called on open and on each new metadata. */
  loadChapters?: () => Promise<MediaChapter[]>
}

/** m:ss or h:mm:ss, same shape as the main transport clock. */
function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/**
 * Appends seek / chapter / play / close controls and mounts {@link video} in a flex column layout.
 * @returns Teardown that removes listeners from {@link video} (does not move the node).
 */
export function mountDocumentPipChrome(
  pipWindow: Window,
  video: HTMLVideoElement,
  opts: DocumentPipChromeOptions
): () => void {
  const doc = pipWindow.document
  doc.body.style.cssText =
    'margin:0;background:#0a0a0a;color:#e8e8e8;font-family:system-ui,sans-serif;display:flex;flex-direction:column;height:100vh;overflow:hidden;'

  const root = doc.createElement('div')
  root.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;'

  const videoWrap = doc.createElement('div')
  videoWrap.style.cssText =
    'flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000;'
  video.style.cssText = 'width:100%;height:100%;max-height:100%;object-fit:contain;'
  videoWrap.appendChild(video)

  const footer = doc.createElement('div')
  footer.style.cssText = 'position:relative;z-index:2;flex-shrink:0;background:#141414;border-top:1px solid #2a2a2a;'

  const chapterRow = doc.createElement('div')
  chapterRow.hidden = true

  const timelineRow = doc.createElement('div')
  timelineRow.style.cssText =
    'display:flex;align-items:center;gap:10px;padding:8px 12px 0;font-family:ui-monospace,monospace;font-size:10px;color:#8a8480;'
  const tCur = doc.createElement('span')
  tCur.textContent = '0:00'
  tCur.style.cssText = 'min-width:2.6rem;text-align:right;'
  const seekSlot = doc.createElement('div')
  seekSlot.className = 'pip-seek-slot'
  const range = doc.createElement('input')
  range.type = 'range'
  range.min = '0'
  range.max = '0'
  range.step = 'any'
  range.value = '0'
  range.disabled = true
  range.className = 'pip-range'
  range.setAttribute('aria-label', 'Playback position')
  seekSlot.appendChild(range)
  const tDur = doc.createElement('span')
  tDur.textContent = '—'
  tDur.style.cssText = 'min-width:2.6rem;text-align:left;'
  timelineRow.append(tCur, seekSlot, tDur)

  const bar = doc.createElement('div')
  bar.style.cssText =
    'flex-shrink:0;display:flex;align-items:center;justify-content:center;gap:8px;padding:10px;background:#141414;'

  const mkBtn = (label: string, title: string, onClick: () => void): HTMLButtonElement => {
    const b = doc.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.title = title
    b.style.cssText =
      'padding:8px 14px;border-radius:8px;border:1px solid #3a3a3a;background:#222;color:#eee;cursor:pointer;font-size:13px;'
    b.onmouseenter = (): void => {
      b.style.background = '#2e2e2e'
    }
    b.onmouseleave = (): void => {
      b.style.background = '#222'
    }
    b.onclick = onClick
    return b
  }

  let playPauseBtn: HTMLButtonElement
  const updatePlayLabel = (): void => {
    playPauseBtn.textContent = video.paused ? 'Play' : 'Pause'
  }
  playPauseBtn = mkBtn('Pause', 'Play / Pause', () => {
    void (video.paused ? video.play() : video.pause())
    updatePlayLabel()
  })

  /** Assigned after the chapter widgets exist. Callers only run it from events and from the end of mount. */
  let paint = (): void => {}
  let rangeScrubbing = false

  const chapterMenu = mountPipChapterMenu(doc, chapterRow, {
    onSeek(chapter) {
      const d = video.duration
      const t = d > 0 && Number.isFinite(d) ? Math.min(chapter.startSec, d) : chapter.startSec
      video.currentTime = Math.max(0, t)
      console.info('[documentPipChrome] chapter menu seek', { title: chapter.title, t: video.currentTime })
      paint()
    }
  })
  const chapterScrub = mountPipChapterScrubber(doc, range, {
    onSeek(timeSec) {
      const d = video.duration
      const t = d > 0 && Number.isFinite(d) ? Math.min(Math.max(0, timeSec), d) : Math.max(0, timeSec)
      video.currentTime = t
      tCur.textContent = formatTime(video.currentTime)
    },
    onScrubbingChange(active) {
      console.info('[documentPipChrome] chapter scrub', { active, t: video.currentTime })
      if (!active) paint()
    }
  })

  // Clocks, plain range, and chapter bar. A drag paints itself and skips this so the thumb stays under the pointer.
  paint = (): void => {
    if (rangeScrubbing || chapterScrub.isScrubbing()) return
    const d = video.duration
    const ok = d > 0 && Number.isFinite(d)
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0
    tCur.textContent = formatTime(t)
    tDur.textContent = ok ? formatTime(d) : '—'
    range.disabled = !ok || chapterScrub.isChapterMode()
    range.max = ok ? String(d) : '0'
    range.value = ok ? String(Math.min(Math.max(0, t), d)) : '0'
    const pct = ok ? (Number(range.value) / d) * 100 : 0
    range.style.background = `linear-gradient(to right, #e8a849 ${pct}%, rgba(255,255,255,0.12) ${pct}%)`
    chapterScrub.sync(ok ? t : 0, ok ? d : 0)
    chapterMenu.setTime(ok ? t : 0)
  }

  const back = mkBtn('−10s', 'Seek back 10 seconds', () => {
    video.currentTime = Math.max(0, video.currentTime - SEEK_SEC)
    paint()
  })
  const fwd = mkBtn('+10s', 'Seek forward 10 seconds', () => {
    const d = video.duration
    if (d > 0 && !Number.isNaN(d)) video.currentTime = Math.min(d, video.currentTime + SEEK_SEC)
    else video.currentTime = video.currentTime + SEEK_SEC
    paint()
  })
  const closeBtn = mkBtn('Close', 'Return video to app', () => opts.onRequestClose())

  bar.append(back, playPauseBtn, fwd, closeBtn)
  footer.append(chapterRow, timelineRow, bar)
  root.append(videoWrap, footer)
  doc.body.appendChild(root)

  range.addEventListener('pointerdown', (e) => {
    if (range.disabled || chapterScrub.isChapterMode()) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    rangeScrubbing = true
    console.info('[documentPipChrome] range scrub start', { t: video.currentTime })
  })
  range.addEventListener('input', () => {
    if (chapterScrub.isChapterMode()) return
    const t = Number(range.value)
    if (!Number.isFinite(t)) return
    video.currentTime = t
    tCur.textContent = formatTime(t)
  })
  const endRangeScrub = (): void => {
    if (!rangeScrubbing) return
    rangeScrubbing = false
    console.info('[documentPipChrome] range scrub end', { t: video.currentTime })
    paint()
  }
  range.addEventListener('pointerup', endRangeScrub)
  range.addEventListener('change', endRangeScrub)

  updatePlayLabel()
  paint()

  const onPlay = (): void => {
    updatePlayLabel()
  }
  const onPause = (): void => {
    updatePlayLabel()
  }
  const onTime = (): void => {
    paint()
  }
  video.addEventListener('play', onPlay)
  video.addEventListener('pause', onPause)
  video.addEventListener('timeupdate', onTime)
  video.addEventListener('seeked', onTime)
  video.addEventListener('durationchange', onTime)

  let chapterGen = 0
  /** Load chapters for whatever file is in the element now. Drops a result if a newer load started. */
  const refreshChapters = async (): Promise<void> => {
    const gen = ++chapterGen
    console.info('[documentPipChrome] loading chapters', { gen })
    chapterMenu.setChapters([])
    chapterScrub.setChapters([])
    let list: MediaChapter[] = []
    try {
      list = opts.loadChapters ? await opts.loadChapters() : []
    } catch (e) {
      console.warn('[documentPipChrome] loadChapters threw', e)
    }
    if (gen !== chapterGen) {
      console.info('[documentPipChrome] stale chapter result dropped', { gen, latest: chapterGen })
      return
    }
    console.info('[documentPipChrome] chapters ready', { gen, count: list.length, first: list[0]?.title ?? null })
    chapterMenu.setChapters(list)
    chapterScrub.setChapters(list)
    paint()
  }
  const onMeta = (): void => {
    console.info('[documentPipChrome] loadedmetadata — refresh chapters and seek bar')
    void refreshChapters()
  }
  video.addEventListener('loadedmetadata', onMeta)
  if (video.readyState >= 1) void refreshChapters()

  /** Space play/pause while the document PiP window is focused. */
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.repeat) return
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const isSpace = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar'
    if (!isSpace) return
    e.preventDefault()
    console.log('[documentPipChrome] keyboard Space → toggle play/pause', { paused: video.paused })
    void (video.paused ? video.play() : video.pause())
    updatePlayLabel()
  }
  pipWindow.addEventListener('keydown', onKeyDown, true)

  console.log('[documentPipChrome] mounted controls in document PiP window')

  return () => {
    pipWindow.removeEventListener('keydown', onKeyDown, true)
    video.removeEventListener('play', onPlay)
    video.removeEventListener('pause', onPause)
    video.removeEventListener('timeupdate', onTime)
    video.removeEventListener('seeked', onTime)
    video.removeEventListener('durationchange', onTime)
    video.removeEventListener('loadedmetadata', onMeta)
    chapterGen += 1
    chapterMenu.destroy()
    chapterScrub.destroy()
    console.log('[documentPipChrome] unmounted control listeners')
  }
}
