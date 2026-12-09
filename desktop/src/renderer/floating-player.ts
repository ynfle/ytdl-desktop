import type {
  FloatingPlayerControlPayload,
  FloatingPlayerOpenPayload,
  FloatingPlayerSyncPayload
} from '../../shared/ytdl-api'
import {
  formatPlaybackRate,
  PLAYBACK_RATES,
  sanitizeMediaChapters,
  sanitizePlaybackRate
} from '../../shared/ytdl-api'
import { mountPipChapterMenu, mountPipChapterScrubber } from './lib/pip-chapter-ui'

/**
 * Controls for the Electron floating PiP window.
 * Play/pause, ±10s, and the plain seek bar live here. Chapter markers (when the
 * file has them) replace the plain bar with the same split scrubber as the main window.
 */

type FloatingPlayerBridge = {
  onInit: (cb: (p: FloatingPlayerOpenPayload) => void) => () => void
  onControl: (cb: (p: FloatingPlayerControlPayload) => void) => () => void
  syncProgress: (p: FloatingPlayerSyncPayload) => void
  closing: (currentTime: number) => void
  ended: () => void
  error: (message: string) => void
}

function bootFloatingPlayer(): void {
  const bridge = (window as Window & { floatingPlayer?: FloatingPlayerBridge }).floatingPlayer
  const SEEK = 10
  const videoEl = document.getElementById('v')
  const timelineEl = document.getElementById('timeline')
  const tCurEl = document.getElementById('tCur')
  const tDurEl = document.getElementById('tDur')
  const bBackEl = document.getElementById('bBack')
  const bPlayEl = document.getElementById('bPlay')
  const bFwdEl = document.getElementById('bFwd')
  const bCloseEl = document.getElementById('bClose')
  const chapterRowEl = document.getElementById('chapterRow')
  const rateEl = document.getElementById('rate')
  const art = document.getElementById('art')

  if (!(videoEl instanceof HTMLVideoElement)) return
  if (!(timelineEl instanceof HTMLInputElement)) return
  if (!(tCurEl instanceof HTMLElement) || !(tDurEl instanceof HTMLElement)) return
  if (!(bBackEl instanceof HTMLButtonElement) || !(bPlayEl instanceof HTMLButtonElement)) return
  if (!(bFwdEl instanceof HTMLButtonElement) || !(bCloseEl instanceof HTMLButtonElement)) return
  if (!(chapterRowEl instanceof HTMLElement)) return
  if (!(rateEl instanceof HTMLSelectElement)) return
  if (!bridge) {
    console.error('[floating-player] preload bridge missing')
    return
  }
  // Fresh consts so nested listeners keep the narrowed types (TS drops the guards above).
  const v: HTMLVideoElement = videoEl
  const timeline: HTMLInputElement = timelineEl
  const tCur: HTMLElement = tCurEl
  const tDur: HTMLElement = tDurEl
  const bBack: HTMLButtonElement = bBackEl
  const bPlay: HTMLButtonElement = bPlayEl
  const bFwd: HTMLButtonElement = bFwdEl
  const bClose: HTMLButtonElement = bCloseEl
  const chapterRow: HTMLElement = chapterRowEl
  const rateSelect: HTMLSelectElement = rateEl
  const api: FloatingPlayerBridge = bridge
  const artwork = art instanceof HTMLImageElement ? art : null

  /** While true, ignore `timeupdate` for slider position (user is scrubbing). */
  let scrubbing = false

  /** Chapter list + split seek bar. The range input stays for files with fewer than two chapters. */
  const chapterMenu = mountPipChapterMenu(document, chapterRow, {
    onSeek(chapter) {
      const d = v.duration
      const t = d > 0 && Number.isFinite(d) ? Math.min(chapter.startSec, d) : chapter.startSec
      v.currentTime = Math.max(0, t)
      console.info('[floating-player] chapter menu seek', { title: chapter.title, t: v.currentTime })
      refreshTimelineFromVideo()
      sendProgressSync(true)
    }
  })
  const chapterScrub = mountPipChapterScrubber(document, timeline, {
    onSeek(timeSec) {
      const d = v.duration
      const t = d > 0 && Number.isFinite(d) ? Math.min(Math.max(0, timeSec), d) : Math.max(0, timeSec)
      v.currentTime = t
      tCur.textContent = formatTime(v.currentTime)
    },
    onScrubbingChange(active) {
      scrubbing = active
      console.info('[floating-player] chapter scrub', { active, t: v.currentTime })
      if (active) return
      refreshTimelineFromVideo()
      sendProgressSync(true)
    }
  })

  function formatTime(sec: number): string {
    if (!Number.isFinite(sec) || sec < 0) return '0:00'
    const s = Math.floor(sec % 60)
    const m = Math.floor((sec / 60) % 60)
    const h = Math.floor(sec / 3600)
    const pad = (n: number): string => (n < 10 ? '0' : '') + n
    if (h > 0) return `${h}:${pad(m)}:${pad(s)}`
    return `${m}:${pad(s)}`
  }

  function durationUsable(): boolean {
    const d = v.duration
    return d > 0 && Number.isFinite(d)
  }

  /** Update timeline fill gradient to show progress. */
  function updateTimelineFill(): void {
    if (!durationUsable() || chapterScrub.isChapterMode()) {
      timeline.style.background = 'var(--border-bright)'
      return
    }
    const max = Number.parseFloat(timeline.max)
    const value = Number.parseFloat(timeline.value)
    let pct = max > 0 ? (value / max) * 100 : 0
    if (!Number.isFinite(pct)) pct = 0
    timeline.style.background = `linear-gradient(to right, var(--accent) ${pct}%, var(--border-bright) ${pct}%)`
  }

  /** Sync timeline labels + range from `<video>` (skipped during scrub). */
  function refreshTimelineFromVideo(): void {
    if (scrubbing) return
    const d = v.duration
    const ok = durationUsable()
    timeline.disabled = !ok
    if (ok) {
      timeline.max = String(d)
      timeline.value = String(Math.min(Math.max(0, v.currentTime), d))
    } else {
      timeline.max = '0'
      timeline.value = '0'
    }
    tCur.textContent = formatTime(v.currentTime)
    tDur.textContent = ok ? formatTime(d) : '\u2014'
    updateTimelineFill()
    // Chapter slices need a real duration; until then the plain range stays up.
    chapterScrub.sync(ok ? v.currentTime : 0, ok ? d : 0)
    chapterMenu.setTime(ok ? v.currentTime : 0)
  }

  function beginScrub(): void {
    if (scrubbing || !durationUsable()) return
    scrubbing = true
    console.log('[floating-player] timeline scrub start', { t: v.currentTime, d: v.duration })
  }

  function endScrub(): void {
    if (!scrubbing) return
    // Chapter-bar drags finish themselves; this path is the plain range input.
    if (chapterScrub.isScrubbing()) return
    scrubbing = false
    refreshTimelineFromVideo()
    sendProgressSync(true)
    console.log('[floating-player] timeline scrub end', { t: v.currentTime })
  }

  timeline.addEventListener('pointerdown', (e) => {
    if (timeline.disabled || chapterScrub.isChapterMode()) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    beginScrub()
    if (!scrubbing) return
    try {
      timeline.setPointerCapture(e.pointerId)
    } catch (err) {
      console.warn('[floating-player] setPointerCapture failed', err)
    }
  })
  timeline.addEventListener('pointerup', (e) => {
    try {
      if (timeline.hasPointerCapture(e.pointerId)) timeline.releasePointerCapture(e.pointerId)
    } catch {
      /* release without capture can throw */
    }
    endScrub()
  })
  timeline.addEventListener('lostpointercapture', () => {
    endScrub()
  })
  timeline.addEventListener('input', () => {
    if (!durationUsable() || chapterScrub.isChapterMode()) return
    const t = Number.parseFloat(timeline.value)
    if (!Number.isFinite(t)) return
    v.currentTime = Math.min(Math.max(0, t), v.duration)
    tCur.textContent = formatTime(v.currentTime)
    updateTimelineFill()
  })
  timeline.addEventListener('change', () => {
    endScrub()
  })
  window.addEventListener('pointercancel', () => {
    endScrub()
  })
  window.addEventListener('pointerup', () => {
    endScrub()
  })

  function updatePlayLabel(): void {
    bPlay.textContent = v.paused ? 'Play' : 'Pause'
    bPlay.setAttribute('aria-label', v.paused ? 'Play' : 'Pause')
  }

  /** Shared by the Play button, Space, and main-window IPC `togglePlay`. */
  function togglePlayPause(): void {
    if (v.paused) {
      void v.play().catch((e: unknown) => {
        console.warn('[floating-player] togglePlay play failed', e)
      })
    } else {
      v.pause()
    }
    updatePlayLabel()
    refreshTimelineFromVideo()
    sendProgressSync(true)
    console.log('[floating-player] togglePlayPause', { paused: v.paused })
  }

  /** Speed dropdown. defaultPlaybackRate keeps the speed when `src` changes on hot-swap. */
  for (const r of PLAYBACK_RATES) {
    const opt = document.createElement('option')
    opt.value = String(r)
    opt.textContent = formatPlaybackRate(r)
    rateSelect.appendChild(opt)
  }
  function applyPlaybackRate(raw: unknown): void {
    const rate = sanitizePlaybackRate(raw)
    v.defaultPlaybackRate = rate
    v.playbackRate = rate
    rateSelect.value = String(rate)
    rateSelect.classList.toggle('rate-changed', rate !== 1)
  }
  applyPlaybackRate(1)
  rateSelect.addEventListener('change', () => {
    applyPlaybackRate(Number.parseFloat(rateSelect.value))
    console.info('[floating-player] speed changed in PiP', { rate: v.playbackRate })
    sendProgressSync(true)
  })
  v.addEventListener('ratechange', () => {
    rateSelect.value = String(sanitizePlaybackRate(v.playbackRate))
    rateSelect.classList.toggle('rate-changed', v.playbackRate !== 1)
  })

  /** Push timeline to main window (main <video> is frozen while this window plays). */
  const syncThrottleMs = 250
  let lastSyncSent = 0
  /** Library path of the loaded file; echoed so main can drop syncs from the previous track. */
  let currentRelPath: string | null = null
  function sendProgressSync(force: boolean): void {
    const now = Date.now()
    if (!force && now - lastSyncSent < syncThrottleMs) return
    lastSyncSent = now
    const dur = v.duration
    api.syncProgress({
      currentTime: v.currentTime,
      duration: dur > 0 && !Number.isNaN(dur) ? dur : 0,
      playing: !v.paused,
      playbackRate: v.playbackRate,
      relPath: currentRelPath
    })
  }

  /** Main window transport bar → this window (Electron IPC). */
  api.onControl((cmd) => {
    console.log('[floating-player] IPC control', cmd)
    if (cmd.action === 'seek') {
      const d = v.duration
      let t = cmd.currentTime
      if (d > 0 && !Number.isNaN(d)) t = Math.max(0, Math.min(d, t))
      else t = Math.max(0, t)
      v.currentTime = t
      refreshTimelineFromVideo()
      updatePlayLabel()
      sendProgressSync(true)
      return
    }
    if (cmd.action === 'play') {
      void v.play().catch((e: unknown) => {
        console.warn('[floating-player] IPC play', e)
      })
      updatePlayLabel()
      sendProgressSync(true)
      return
    }
    if (cmd.action === 'pause') {
      v.pause()
      updatePlayLabel()
      sendProgressSync(true)
      return
    }
    if (cmd.action === 'togglePlay') {
      togglePlayPause()
      return
    }
    if (cmd.action === 'setRate') {
      applyPlaybackRate(cmd.playbackRate)
      sendProgressSync(true)
      return
    }
    if (cmd.action === 'release') {
      console.log('[floating-player] release media src before file delete')
      chapterScrub.setChapters([])
      chapterMenu.setChapters([])
      v.pause()
      v.removeAttribute('src')
      v.load()
    }
  })

  /** Abort per-track listeners so hot-swap does not double-fire `ended` from the same video element. */
  let perTrackAborter: AbortController | null = null

  /** Install one file: media, artwork, and that file's chapter list. */
  function applyPayload(p: FloatingPlayerOpenPayload): void {
    if (perTrackAborter) perTrackAborter.abort()
    perTrackAborter = new AbortController()
    const signal = perTrackAborter.signal
    const docTitle =
      p && typeof p.displayTitle === 'string' && p.displayTitle.trim()
        ? p.displayTitle.trim()
        : 'Picture in picture'
    document.title = docTitle
    currentRelPath = typeof p.relPath === 'string' && p.relPath ? p.relPath : null
    const nextChapters = sanitizeMediaChapters(p.chapters)
    console.log('[floating-player] init / hot-swap', {
      urlLen: p && p.url ? p.url.length : 0,
      t: p.currentTime,
      playing: p.playing,
      hasArtwork: Boolean(p.artworkUrl),
      displayTitle: docTitle.slice(0, 80),
      chapters: nextChapters.length
    })
    // Drop the previous file's slices before the new duration arrives.
    chapterScrub.sync(0, 0)
    chapterMenu.setTime(0)
    chapterScrub.setChapters(nextChapters)
    chapterMenu.setChapters(nextChapters)

    v.volume = typeof p.volume === 'number' ? p.volume : 1
    applyPlaybackRate(p.playbackRate)
    v.poster = typeof p.artworkUrl === 'string' ? p.artworkUrl : ''

    function syncArtworkLayer(): void {
      if (!artwork) return
      const url = typeof p.artworkUrl === 'string' ? p.artworkUrl : ''
      if (!url) {
        artwork.style.display = 'none'
        artwork.removeAttribute('src')
        v.classList.remove('floating-audio-only')
        return
      }
      const hasVideo = v.videoWidth > 0 && v.videoHeight > 0
      if (hasVideo) {
        artwork.style.display = 'none'
        v.classList.remove('floating-audio-only')
        console.log('[floating-player] artwork hidden (video track)', {
          videoWidth: v.videoWidth,
          videoHeight: v.videoHeight
        })
      } else {
        if (artwork.src !== url) artwork.src = url
        artwork.style.display = 'block'
        v.classList.add('floating-audio-only')
        console.log('[floating-player] artwork shown (audio-only or pending)', {
          videoWidth: v.videoWidth,
          videoHeight: v.videoHeight
        })
      }
    }

    if (p.artworkUrl && artwork) {
      artwork.src = p.artworkUrl
      artwork.style.display = 'block'
      v.classList.add('floating-audio-only')
    } else if (artwork) {
      artwork.removeAttribute('src')
      artwork.style.display = 'none'
      v.classList.remove('floating-audio-only')
    }

    const onMeta = (): void => {
      document.title = docTitle
      try {
        v.currentTime = Math.min(Math.max(0, p.currentTime), v.duration > 0 ? v.duration : p.currentTime)
      } catch (e) {
        console.warn('[floating-player] seek after metadata', e)
      }
      // Some loads reset playbackRate to default before metadata; reassert it.
      v.playbackRate = v.defaultPlaybackRate
      if (p.playing) void v.play().catch((e: unknown) => console.warn('[floating-player] play', e))
      else v.pause()
      updatePlayLabel()
      refreshTimelineFromVideo()
      sendProgressSync(true)
      syncArtworkLayer()
    }
    v.addEventListener('loadedmetadata', onMeta, { once: true, signal })
    v.addEventListener('resize', syncArtworkLayer, { signal })
    v.addEventListener(
      'error',
      () => {
        const msg = v.error ? `code ${v.error.code}` : 'unknown'
        api.error(`video error ${msg}`)
      },
      { signal }
    )
    v.addEventListener(
      'ended',
      () => {
        api.ended()
      },
      { signal }
    )
    v.addEventListener(
      'timeupdate',
      () => {
        refreshTimelineFromVideo()
        sendProgressSync(false)
      },
      { signal }
    )
    v.addEventListener(
      'seeked',
      () => {
        refreshTimelineFromVideo()
        sendProgressSync(true)
      },
      { signal }
    )
    v.addEventListener(
      'durationchange',
      () => {
        console.log('[floating-player] durationchange', { d: v.duration })
        refreshTimelineFromVideo()
      },
      { signal }
    )
    // Listeners first so a cached file can report duration in the same turn as `src`.
    v.src = p.url
  }

  api.onInit(applyPayload)

  bBack.onclick = () => {
    v.currentTime = Math.max(0, v.currentTime - SEEK)
    refreshTimelineFromVideo()
    sendProgressSync(true)
  }
  bFwd.onclick = () => {
    const d = v.duration
    if (d > 0 && !Number.isNaN(d)) v.currentTime = Math.min(d, v.currentTime + SEEK)
    else v.currentTime = v.currentTime + SEEK
    refreshTimelineFromVideo()
    sendProgressSync(true)
  }
  bPlay.onclick = () => {
    togglePlayPause()
  }

  /**
   * Space play/pause while this BrowserWindow is focused.
   * Capture + preventDefault so a focused button does not also activate.
   */
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.repeat) return
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const isSpace = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar'
      if (!isSpace) return
      e.preventDefault()
      console.log('[floating-player] keyboard Space → togglePlayPause', { paused: v.paused })
      togglePlayPause()
    },
    true
  )
  bClose.onclick = () => {
    api.closing(v.currentTime)
    window.close()
  }

  v.addEventListener('play', () => {
    updatePlayLabel()
    sendProgressSync(true)
  })
  v.addEventListener('pause', () => {
    updatePlayLabel()
    sendProgressSync(true)
  })

  window.addEventListener('beforeunload', () => {
    try {
      api.closing(v.currentTime)
    } catch {
      /* ignore */
    }
  })
}

bootFloatingPlayer()
