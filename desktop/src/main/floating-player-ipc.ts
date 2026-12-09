import { existsSync } from 'fs'
import {
  BrowserWindow,
  ipcMain,
  screen,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'
import {
  sanitizeMediaChapters,
  sanitizePlaybackRate,
  type FloatingPlayerControlPayload,
  type FloatingPlayerOpenPayload,
  type FloatingPlayerSyncPayload
} from '../../shared/ytdl-api'
import { getAppWindowIcon } from './app-icon'
import { state } from './app-state'
import { getDataDir } from './config-store'
import { LOG } from './constants'
import { getMediaAuth, isAllowedFloatingMediaUrl } from './media-server'
import { patchPlaybackSpot } from './playback-spot-cache'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

/** Preload bundle for the floating player child window (must exist beside main in out/preload). */
export const FLOATING_PLAYER_PRELOAD = join(__dirname, '../preload/floatingPlayer.js')

const FLOATING_DEFAULT_WIDTH = 560
const FLOATING_DEFAULT_HEIGHT = 428
const FLOATING_MIN_WIDTH = 200
const FLOATING_MIN_HEIGHT = 150
const FLOATING_BOUNDS_DEBOUNCE_MS = 120
/** Inset from screen edges for first PiP each session — bottom-right-ish, not flush to the pixel. */
const FLOATING_CORNER_MARGIN = 24

let floatingBoundsDebounceTimer: ReturnType<typeof setTimeout> | null = null

/** Same thresholds as the renderer (`usePlayback.ts`): skip tiny times, clear near the end. */
const RESUME_MIN_SEC = 0.5
const RESUME_MAX_FRACTION = 0.95
/** Throttle for main-process resume writes while PiP plays. */
const FLOATING_SPOT_SAVE_INTERVAL_MS = 1000

/** Library path loaded in the floating window (from the last open / hot-swap). */
let floatingRelPath: string | null = null
let floatingDuration = 0
let lastFloatingSpotSaveAt = 0

/**
 * Save the PiP position from the main process. The main window's renderer also saves it, but
 * if that renderer hangs or crashes (white window) its saves stop while PiP keeps playing.
 */
function saveFloatingSpot(force: boolean): void {
  const rel = floatingRelPath
  if (!rel) return
  const now = Date.now()
  if (!force && now - lastFloatingSpotSaveAt < FLOATING_SPOT_SAVE_INTERVAL_MS) return
  const t = state.lastFloatingPlayerReportedTime
  if (!Number.isFinite(t) || t < RESUME_MIN_SEC) return
  lastFloatingSpotSaveAt = now
  let root: string
  try {
    root = resolve(getDataDir())
  } catch (e) {
    console.warn(LOG, 'saveFloatingSpot: no data dir', e)
    return
  }
  const d = floatingDuration
  const nearEnd = d > 0 && t >= d * RESUME_MAX_FRACTION
  void patchPlaybackSpot(root, {
    positionUpdates: { [rel]: nearEnd ? null : { currentTime: t } }
  })
  console.debug(LOG, 'floating player: saved resume spot', { rel, t, nearEnd, force })
}

function setFloatingTrack(opts: FloatingPlayerOpenPayload): void {
  floatingRelPath = typeof opts.relPath === 'string' && opts.relPath ? opts.relPath : null
  floatingDuration = 0
  lastFloatingSpotSaveAt = 0
}

/**
 * First PiP open in a session (no remembered position): toward the bottom-right of the display
 * that holds the main window (else primary), inset from `workArea` so Dock / menu bar stay clear.
 */
function getFloatingPlayerDefaultBottomRightishOrigin(winWidth: number, winHeight: number): {
  x: number
  y: number
} {
  let display = screen.getPrimaryDisplay()
  const main = state.mainWindow
  if (main && !main.isDestroyed()) {
    try {
      display = screen.getDisplayMatching(main.getBounds())
    } catch {
      /* keep primary */
    }
  }
  const wa = display.workArea
  const m = FLOATING_CORNER_MARGIN
  let x = wa.x + wa.width - winWidth - m
  let y = wa.y + wa.height - winHeight - m
  if (x < wa.x + m) {
    x = wa.x + m
  }
  if (y < wa.y + m) {
    y = wa.y + m
  }
  return { x: Math.round(x), y: Math.round(y) }
}

/** Save PiP window bounds into process memory only (cleared when the app exits). */
function persistFloatingPlayerBoundsFromWindow(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return
  try {
    const b = win.getBounds()
    if (b.width >= FLOATING_MIN_WIDTH && b.height >= FLOATING_MIN_HEIGHT) {
      state.floatingPlayerBoundsSession = {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height
      }
      console.debug(LOG, 'floating player session bounds', state.floatingPlayerBoundsSession)
    }
  } catch (e) {
    console.warn(LOG, 'persistFloatingPlayerBoundsFromWindow', e)
  }
}

function scheduleFloatingPlayerBoundsSave(win: BrowserWindow): void {
  if (floatingBoundsDebounceTimer) clearTimeout(floatingBoundsDebounceTimer)
  floatingBoundsDebounceTimer = setTimeout(() => {
    floatingBoundsDebounceTimer = null
    persistFloatingPlayerBoundsFromWindow(win)
  }, FLOATING_BOUNDS_DEBOUNCE_MS)
}

/** Apply last in-session bounds when creating a new floating window (cold open / replace). */
function getFloatingPlayerWindowCreateOptions(): {
  width: number
  height: number
  x: number
  y: number
} {
  const b = state.floatingPlayerBoundsSession
  const width =
    b && Number.isFinite(b.width) && b.width >= FLOATING_MIN_WIDTH
      ? Math.round(b.width)
      : FLOATING_DEFAULT_WIDTH
  const height =
    b && Number.isFinite(b.height) && b.height >= FLOATING_MIN_HEIGHT
      ? Math.round(b.height)
      : FLOATING_DEFAULT_HEIGHT
  if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
    return { width, height, x: Math.round(b.x), y: Math.round(b.y) }
  }
  const corner = getFloatingPlayerDefaultBottomRightishOrigin(width, height)
  return { width, height, x: corner.x, y: corner.y }
}

function bindFloatingPlayerBoundsTracking(win: BrowserWindow): void {
  const onMoveResize = (): void => {
    scheduleFloatingPlayerBoundsSave(win)
  }
  win.on('move', onMoveResize)
  win.on('resize', onMoveResize)
  win.once('close', () => {
    if (floatingBoundsDebounceTimer) {
      clearTimeout(floatingBoundsDebounceTimer)
      floatingBoundsDebounceTimer = null
    }
    persistFloatingPlayerBoundsFromWindow(win)
  })
}

/**
 * macOS: PiP on all **standard** Spaces (`setVisibleOnAllWorkspaces`) with a strong but not
 * extreme always-on-top level.
 *
 * We intentionally **do not** pass `visibleOnFullScreen: true`: it rarely draws above another app’s
 * exclusive full screen anyway, and in practice it has been associated with **broken main-window
 * behavior** (focus / Stage Manager / hit-testing) while the PiP child is open—same process, stricter
 * collection behavior. Chromium may also drop workspace hints until after load—re-invoke from
 * `did-finish-load` / after `show()` in the open path.
 */
function applyMacFloatOverFullScreenWorkspaces(win: BrowserWindow): void {
  if (process.platform !== 'darwin') return
  if (win.isDestroyed()) return
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false })
    // Stay below `screen-saver`: that tier can interfere with the main `BrowserWindow` in the same app.
    win.setAlwaysOnTop(true, 'pop-up-menu')
    console.info(
      LOG,
      'floating player: macOS setVisibleOnAllWorkspaces (no visibleOnFullScreen), alwaysOnTop pop-up-menu'
    )
  } catch (e) {
    console.warn(LOG, 'floating player: applyMacFloatOverFullScreenWorkspaces failed', e)
  }
}

/** Raise PiP in z-order without focusing it (helps Electron/macOS apply stacking after load/show). */
function bumpMacFloatingStack(win: BrowserWindow): void {
  if (process.platform !== 'darwin') return
  if (win.isDestroyed()) return
  try {
    win.moveTop()
    console.debug(LOG, 'floating player: moveTop (macOS stack bump)')
  } catch (e) {
    console.warn(LOG, 'floating player: moveTop failed', e)
  }
}

/**
 * Send IPC to the main renderer without throwing if that window is already gone.
 * `main?.webContents` still *reads* webContents on a destroyed BrowserWindow, which throws
 * `TypeError: Object has been destroyed` and aborts quit (PiP stays open).
 */
function sendToMainRenderer(channel: string, payload?: unknown): void {
  if (state.isShuttingDown) {
    console.debug(LOG, 'skip send to main (shutting down)', channel)
    return
  }
  const main = state.mainWindow
  if (!main || main.isDestroyed()) {
    console.debug(LOG, 'skip send to main (window gone)', channel)
    return
  }
  try {
    const wc = main.webContents
    if (!wc || wc.isDestroyed()) {
      console.debug(LOG, 'skip send to main (webContents gone)', channel)
      return
    }
    if (payload === undefined) wc.send(channel)
    else wc.send(channel, payload)
  } catch (e) {
    console.warn(LOG, 'send to main failed', channel, e)
  }
}

/** Stable refs so we can `ipcMain.off` without `removeAllListeners` (safer on Electron 39 ipcMain). */
function onFloatingClosing(_e: IpcMainEvent, t: unknown): void {
  const n = typeof t === 'number' ? t : Number(t)
  state.lastFloatingPlayerReportedTime = Number.isFinite(n) ? n : 0
  console.info(LOG, 'floating-player:closing', { t: state.lastFloatingPlayerReportedTime })
  saveFloatingSpot(true)
}

function onFloatingEnded(): void {
  console.info(LOG, 'floating-player:ended (notify main; keep window for hot-swap)')
  sendToMainRenderer('playback:floatingPlayerEnded')
}

function onFloatingError(_e: IpcMainEvent, payload: { message?: string }): void {
  const message = payload?.message ?? 'unknown'
  console.error(LOG, 'floating-player:error', message)
  sendToMainRenderer('playback:floatingPlayerError', { message })
}

/** Keep last known time + play state so `closed` is accurate even if `closing` IPC is missed. */
/** Title bar / OS switcher label; falls back when the renderer omits {@link FloatingPlayerOpenPayload.displayTitle}. */
function resolveFloatingPlayerWindowTitle(opts: FloatingPlayerOpenPayload): string {
  const raw = opts.displayTitle
  const t = typeof raw === 'string' ? raw.trim() : ''
  if (t.length > 0) {
    const max = 512
    return t.length > max ? `${t.slice(0, max)}…` : t
  }
  return 'Picture in picture'
}

/**
 * Fields the floating document actually reads.
 * Chapters are sanitized here so a hot-swap cannot drop them or forward a bad list.
 */
function toFloatingPlayerInitPayload(opts: FloatingPlayerOpenPayload): FloatingPlayerOpenPayload {
  const chapters = sanitizeMediaChapters(opts.chapters)
  console.info(LOG, 'floating player init payload', {
    chapters: chapters.length,
    first: chapters[0]?.title ?? null,
    playing: Boolean(opts.playing)
  })
  return {
    url: opts.url,
    relPath: typeof opts.relPath === 'string' && opts.relPath ? opts.relPath : null,
    currentTime:
      typeof opts.currentTime === 'number' && Number.isFinite(opts.currentTime) ? opts.currentTime : 0,
    volume: typeof opts.volume === 'number' && Number.isFinite(opts.volume) ? opts.volume : 1,
    playing: Boolean(opts.playing),
    displayTitle: opts.displayTitle,
    artworkUrl: opts.artworkUrl,
    chapters,
    playbackRate: sanitizePlaybackRate(opts.playbackRate)
  }
}

function onFloatingSync(_e: IpcMainEvent, raw: unknown): void {
  try {
    const p = raw as Partial<FloatingPlayerSyncPayload>
    const t = typeof p.currentTime === 'number' && Number.isFinite(p.currentTime) ? p.currentTime : 0
    const d = typeof p.duration === 'number' && Number.isFinite(p.duration) ? p.duration : 0
    const playing = Boolean(p.playing)
    const syncRel = typeof p.relPath === 'string' && p.relPath ? p.relPath : null
    // A sync sent before the PiP page got the hot-swap init still carries the old file's path.
    if (floatingRelPath && syncRel !== floatingRelPath) {
      console.debug(LOG, 'floating-player:sync from previous track ignored', { syncRel, floatingRelPath })
      return
    }
    if (t >= 0) state.lastFloatingPlayerReportedTime = t
    state.floatingPlayerResumePlaying = playing
    if (d > 0) floatingDuration = d
    const payload: FloatingPlayerSyncPayload = {
      currentTime: Math.max(0, t),
      duration: Math.max(0, d),
      playing,
      playbackRate: sanitizePlaybackRate(p.playbackRate),
      relPath: syncRel
    }
    // Paused: write now so a quit or renderer crash keeps the exact spot.
    saveFloatingSpot(!playing)
    sendToMainRenderer('playback:floatingPlayerSync', payload)
    console.debug(LOG, 'floating-player:sync', {
      t: payload.currentTime,
      d: payload.duration,
      playing: payload.playing
    })
  } catch (e) {
    console.warn(LOG, 'onFloatingSync failed (ignored so quit can continue)', e)
  }
}

async function handleOpenFloatingPlayer(
  _event: IpcMainInvokeEvent,
  opts: FloatingPlayerOpenPayload
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (!state.mainWindow) {
      return { ok: false as const, error: 'main window not ready' }
    }
    if (!existsSync(FLOATING_PLAYER_PRELOAD)) {
      return {
        ok: false as const,
        error: `missing preload (run build): ${FLOATING_PLAYER_PRELOAD}`
      }
    }
    if (!opts?.url || typeof opts.url !== 'string') {
      return { ok: false as const, error: 'missing url' }
    }
    if (!isAllowedFloatingMediaUrl(opts.url)) {
      const auth = getMediaAuth()
      console.warn(LOG, 'openFloatingPlayer rejected url', {
        sample: opts.url.slice(0, 120),
        mediaPort: auth?.port,
        parsed: (() => {
          try {
            const u = new URL(opts.url)
            return { host: u.hostname, port: u.port || '(default)' }
          } catch {
            return null
          }
        })()
      })
      return { ok: false as const, error: 'url not allowed (expected loopback media server URL)' }
    }
    const win = state.floatingPlayerWindow
    if (win && !win.isDestroyed() && opts.reuseExisting) {
      // The renderer already saved (or cleared) the outgoing file before asking for the swap.
      setFloatingTrack(opts)
      state.floatingPlayerResumePlaying = Boolean(opts.playing)
      const ct = opts.currentTime
      state.lastFloatingPlayerReportedTime =
        typeof ct === 'number' && Number.isFinite(ct) ? ct : 0
      const payload = toFloatingPlayerInitPayload(opts)
      const winTitle = resolveFloatingPlayerWindowTitle(opts)
      try {
        win.setTitle(winTitle)
      } catch (e) {
        console.warn(LOG, 'openFloatingPlayer hot-swap setTitle', e)
      }
      win.webContents.send('floating-player:init', payload)
      applyMacFloatOverFullScreenWorkspaces(win)
      win.show()
      bumpMacFloatingStack(win)
      console.info(LOG, 'openFloatingPlayer: hot-swap (reuse existing window)', {
        urlSample: opts.url.slice(0, 80),
        displayTitle: winTitle.slice(0, 80)
      })
      return { ok: true as const }
    }
    if (win && !win.isDestroyed()) {
      state.floatingPlayerCloseReason = 'replace'
      state.floatingPlayerSkipNextClosedNotify = true
      persistFloatingPlayerBoundsFromWindow(win)
      saveFloatingSpot(true)
      win.close()
      state.floatingPlayerWindow = null
    }
    setFloatingTrack(opts)
    state.floatingPlayerResumePlaying = Boolean(opts.playing)
    state.lastFloatingPlayerReportedTime =
      typeof opts.currentTime === 'number' && Number.isFinite(opts.currentTime) ? opts.currentTime : 0
    state.floatingPlayerCloseReason = 'user'

    const devBase = process.env['ELECTRON_RENDERER_URL']
    const floatingHtmlPath = join(__dirname, '../renderer/floating-player.html')
    const geom = getFloatingPlayerWindowCreateOptions()
    const initialTitle = resolveFloatingPlayerWindowTitle(opts)
    const windowIcon = getAppWindowIcon()
    state.floatingPlayerWindow = new BrowserWindow({
      ...geom,
      title: initialTitle,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      ...(windowIcon ? { icon: windowIcon } : {}),
      webPreferences: {
        preload: FLOATING_PLAYER_PRELOAD,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: false
      }
    })
    bindFloatingPlayerBoundsTracking(state.floatingPlayerWindow)
    applyMacFloatOverFullScreenWorkspaces(state.floatingPlayerWindow)
    // Chromium may reset collection behavior during navigation; re-apply once content is ready.
    state.floatingPlayerWindow.webContents.once('did-finish-load', () => {
      const w = state.floatingPlayerWindow
      if (!w || w.isDestroyed()) return
      console.info(
        LOG,
        'floating player did-finish-load: re-apply macOS all-workspaces / full-screen-visible hints'
      )
      applyMacFloatOverFullScreenWorkspaces(w)
      bumpMacFloatingStack(w)
    })
    console.info(LOG, 'floating player window geometry', geom)

    const thisWin = state.floatingPlayerWindow
    thisWin.on('closed', () => {
      const reason = state.floatingPlayerCloseReason
      const skipNotify = state.floatingPlayerSkipNextClosedNotify
      if (skipNotify) state.floatingPlayerSkipNextClosedNotify = false
      // A replaced window closes after its successor exists; leave the new window's state alone.
      const isCurrent = state.floatingPlayerWindow === thisWin || state.floatingPlayerWindow === null
      console.info(LOG, 'floating player closed', { reason, skipNotify, isCurrent })
      if (isCurrent) {
        state.floatingPlayerWindow = null
        saveFloatingSpot(true)
        floatingRelPath = null
      }
      if (skipNotify) {
        state.floatingPlayerCloseReason = 'user'
        return
      }
      if (reason === 'ended') {
        sendToMainRenderer('playback:floatingPlayerEnded')
      } else if (reason === 'replace') {
        /* Should not happen without skipNotify; no renderer notify */
      } else {
        sendToMainRenderer('playback:floatingPlayerClosed', {
          currentTime: state.lastFloatingPlayerReportedTime,
          resumePlaying: state.floatingPlayerResumePlaying
        })
      }
      state.floatingPlayerCloseReason = 'user'
    })

    // Dev must use the Vite origin first: a leftover `out/renderer/floating-player.html` from an old build
    // would otherwise win via loadFile and hide in-editor HTML changes (e.g. PiP timeline).
    if (devBase) {
      const u = `${devBase.replace(/\/$/, '')}/floating-player.html`
      console.info(LOG, 'floating player loadURL (dev)', u)
      await state.floatingPlayerWindow.loadURL(u)
    } else if (existsSync(floatingHtmlPath)) {
      await state.floatingPlayerWindow.loadFile(floatingHtmlPath)
      console.info(LOG, 'floating player loadFile', floatingHtmlPath)
    } else {
      throw new Error(`floating-player.html not found at ${floatingHtmlPath}`)
    }
    const initPayload = toFloatingPlayerInitPayload(opts)
    state.floatingPlayerWindow.webContents.send('floating-player:init', initPayload)
    try {
      state.floatingPlayerWindow.setTitle(initialTitle)
    } catch (e) {
      console.warn(LOG, 'floating player setTitle after init', e)
    }
    state.floatingPlayerWindow.show()
    applyMacFloatOverFullScreenWorkspaces(state.floatingPlayerWindow)
    bumpMacFloatingStack(state.floatingPlayerWindow)
    console.info(LOG, 'floating player opened', { displayTitle: initialTitle.slice(0, 80) })
    return { ok: true as const }
  } catch (e) {
    console.error(LOG, 'playback:openFloatingPlayer', e)
    state.floatingPlayerWindow?.destroy()
    state.floatingPlayerWindow = null
    return { ok: false as const, error: String(e) }
  }
}

function isFloatingControlPayload(raw: unknown): raw is FloatingPlayerControlPayload {
  if (!raw || typeof raw !== 'object') return false
  const a = (raw as { action?: string }).action
  if (a === 'play' || a === 'pause' || a === 'togglePlay' || a === 'release') return true
  if (a === 'seek') {
    const t = (raw as { currentTime?: unknown }).currentTime
    return typeof t === 'number' && Number.isFinite(t)
  }
  if (a === 'setRate') {
    const r = (raw as { playbackRate?: unknown }).playbackRate
    return typeof r === 'number' && Number.isFinite(r) && r > 0
  }
  return false
}

async function handleControlFloatingPlayer(
  _event: IpcMainInvokeEvent,
  raw: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const win = state.floatingPlayerWindow
  if (!win || win.isDestroyed()) {
    console.info(LOG, 'playback:controlFloatingPlayer: no floating window')
    return { ok: false as const, error: 'no floating player' }
  }
  if (!isFloatingControlPayload(raw)) {
    console.warn(LOG, 'playback:controlFloatingPlayer: invalid payload', raw)
    return { ok: false as const, error: 'invalid payload' }
  }
  try {
    win.webContents.send('floating-player:control', raw)
    console.debug(LOG, 'playback:controlFloatingPlayer → child', raw)
    return { ok: true as const }
  } catch (e) {
    console.error(LOG, 'playback:controlFloatingPlayer', e)
    return { ok: false as const, error: String(e) }
  }
}

/**
 * Destroy floating PiP (and any other non-main BrowserWindows) during main-window shutdown.
 *
 * Must use `destroy()`, not `close()`. The PiP page listens for `beforeunload`; `close()` can
 * cancel that close and abort `app.quit()` on Windows, leaving PiP running after the main
 * window is already gone. `destroy()` skips `beforeunload` / `close` and still emits `closed`.
 */
export function closeFloatingPlayerBecauseMainWindowClosed(): void {
  const main = state.mainWindow
  const win = state.floatingPlayerWindow
  if (win && !win.isDestroyed()) {
    console.info(LOG, 'destroying floating PiP so it cannot outlive the main window', {
      id: win.id
    })
    state.floatingPlayerSkipNextClosedNotify = true
    state.floatingPlayerCloseReason = 'user'
    persistFloatingPlayerBoundsFromWindow(win)
    // `destroy()` skips the page's `beforeunload`, so its final `closing` time never arrives.
    saveFloatingSpot(true)
    try {
      win.destroy()
    } catch (e) {
      console.warn(LOG, 'closeFloatingPlayerBecauseMainWindowClosed: destroy failed', e)
    }
  } else {
    console.info(LOG, 'no floating PiP window to destroy')
  }
  state.floatingPlayerWindow = null

  // DevTools or other leftover windows can also keep the process alive after main closes.
  for (const w of BrowserWindow.getAllWindows()) {
    if (w === main || w.isDestroyed()) continue
    console.info(LOG, 'destroy leftover BrowserWindow on main shutdown', { id: w.id })
    try {
      w.destroy()
    } catch (e) {
      console.warn(LOG, 'leftover BrowserWindow destroy failed', e)
    }
  }
}

/**
 * The main window's renderer died and is about to reload. The fresh page has no record of the
 * PiP window, so its controls and resume saves would be out of step with it. Save the spot and
 * close PiP; the reloaded page restores the session and resumes from that spot.
 */
export function closeFloatingPlayerAfterMainRendererLoss(): void {
  const win = state.floatingPlayerWindow
  if (!win || win.isDestroyed()) return
  console.warn(LOG, 'main renderer lost: saving PiP spot and closing PiP', {
    rel: floatingRelPath,
    t: state.lastFloatingPlayerReportedTime
  })
  saveFloatingSpot(true)
  state.floatingPlayerSkipNextClosedNotify = true
  state.floatingPlayerCloseReason = 'user'
  persistFloatingPlayerBoundsFromWindow(win)
  try {
    win.destroy()
  } catch (e) {
    console.warn(LOG, 'closeFloatingPlayerAfterMainRendererLoss: destroy failed', e)
  }
  state.floatingPlayerWindow = null
}

async function handleCloseFloatingPlayer(): Promise<void> {
  state.floatingPlayerCloseReason = 'user'
  if (state.floatingPlayerWindow && !state.floatingPlayerWindow.isDestroyed()) {
    try {
      const t = await state.floatingPlayerWindow.webContents.executeJavaScript(
        `(() => { const v = document.querySelector('video'); return v && typeof v.currentTime === 'number' ? v.currentTime : 0 })()`,
        true
      )
      if (typeof t === 'number' && Number.isFinite(t)) state.lastFloatingPlayerReportedTime = t
    } catch {
      /* ignore */
    }
    persistFloatingPlayerBoundsFromWindow(state.floatingPlayerWindow)
    state.floatingPlayerWindow.close()
  }
}

/**
 * True only after `ipcMain.handle` for floating player succeeded. Setting this before `handle()` could strand
 * the app with no handler if `handle` throws (then the guard blocks retries).
 */
let floatingPlayerIpcInstalled = false

/**
 * Event channels from the floating child window (always on `ipcMain`).
 * Invoke handlers: registered on both `ipcMain` (early) and `webContents.mainFrame.ipc` (before loadURL) because
 * Electron resolves renderer `invoke` in order `mainFrame.ipc` → `webContents.ipc` → `ipcMain`; some setups were
 * hitting “No handler registered” with `ipcMain` alone (Electron 39).
 */
export function registerFloatingPlayerIpc(): void {
  if (floatingPlayerIpcInstalled) {
    console.info(LOG, 'registerFloatingPlayerIpc: already installed, skipping')
    return
  }

  if (!existsSync(FLOATING_PLAYER_PRELOAD)) {
    console.error(LOG, 'floating player preload not found (run build / dev once):', FLOATING_PLAYER_PRELOAD)
  }

  ipcMain.on('floating-player:closing', onFloatingClosing)
  ipcMain.on('floating-player:ended', onFloatingEnded)
  ipcMain.on('floating-player:error', onFloatingError)
  ipcMain.on('floating-player:sync', onFloatingSync)

  try {
    ipcMain.handle('playback:openFloatingPlayer', handleOpenFloatingPlayer)
    ipcMain.handle('playback:closeFloatingPlayer', handleCloseFloatingPlayer)
    ipcMain.handle('playback:controlFloatingPlayer', handleControlFloatingPlayer)
    floatingPlayerIpcInstalled = true
    console.info(
      LOG,
      'registered playback:openFloatingPlayer / closeFloatingPlayer / controlFloatingPlayer IPC on ipcMain'
    )
  } catch (e) {
    console.error(LOG, 'ipcMain.handle (floating player) failed', e)
    throw e
  }
}

type IpcBindTarget = Pick<typeof ipcMain, 'removeHandler' | 'handle'>

function bindFloatingInvokeOnTarget(target: IpcBindTarget, label: string): void {
  try {
    target.removeHandler('playback:openFloatingPlayer')
    target.removeHandler('playback:closeFloatingPlayer')
    target.removeHandler('playback:controlFloatingPlayer')
    target.handle('playback:openFloatingPlayer', handleOpenFloatingPlayer)
    target.handle('playback:closeFloatingPlayer', handleCloseFloatingPlayer)
    target.handle('playback:controlFloatingPlayer', handleControlFloatingPlayer)
    console.info(LOG, 'floating-player invoke bound on', label)
  } catch (e) {
    console.error(LOG, 'floating-player bind failed on', label, e)
  }
}

/**
 * Electron resolves renderer `invoke` as: `mainFrame.ipc` → `webContents.ipc` → `ipcMain`.
 * After Vite full-reload / navigations the frame can be replaced and frame-level handlers disappear; `did-finish-load` must re-bind.
 */
export function bindFloatingPlayerInvokeToWebContents(webContents: WebContents): void {
  bindFloatingInvokeOnTarget(webContents.mainFrame.ipc, 'mainFrame.ipc')
  bindFloatingInvokeOnTarget(webContents.ipc, 'webContents.ipc')
}
