/** Video entry returned from main-process library scan (path relative to data dir). */
export type LibraryVideo = {
  relPath: string
  mtimeMs: number
  size: number
  /** yt-dlp sidecar image next to the media file, when present (e.g. same title, .jpg). */
  thumbRelPath: string | null
  /** From adjacent `.info.json` when present; otherwise humanized filename (no path). */
  displayTitle: string
  /** Original upload / release time from `.info.json` (`timestamp`, `upload_date`, etc.) when present. */
  uploadedAtMs: number | null
  /** Media length in seconds from `.info.json` when present. */
  duration: number | null
}

/**
 * One chapter marker for the player.
 * Times are seconds from the start of the file. `title` is never empty after normalization.
 */
export type MediaChapter = {
  /** Start offset in seconds. */
  startSec: number
  /** End offset in seconds when the container or sidecar provided one. */
  endSec: number | null
  title: string
}

/** One row from channels.txt with optional title resolved via yt-dlp (no download). */
export type ChannelInfoRow = {
  /** Line from channels.txt (e.g. @handle, channel/UC…, c/name). */
  identifier: string
  /** Same URL used for downloads: …/IDENT/videos */
  videosUrl: string
  /** YouTube channel / uploader display name when yt-dlp could read it. */
  displayName: string | null
  /** Link to channel page when yt-dlp provides it. */
  channelPageUrl: string | null
  error: string | null
  /**
   * Loopback URL to a **downloaded** avatar on disk (main process fetches yt3 → userData, then serves here).
   * Null until a file exists; the renderer never loads CDN URLs directly.
   */
  logoUrl: string | null
}

/** One subscribed podcast (line in podcasts.txt) with metadata from cache / yt-dlp. */
export type PodcastInfoRow = {
  /** Canonical feed URL as stored in podcasts.txt. */
  feedUrl: string
  /** Stable folder segment under videos/podcasts/<folderId>/ (hash of feed URL). */
  folderId: string
  displayName: string | null
  /** Apple / publisher page when known (optional). */
  feedPageUrl: string | null
  error: string | null
  /** Loopback URL to downloaded cover art in userData, when present. */
  logoUrl: string | null
}

/** One hit from the iTunes Search API (podcast entity). */
export type ApplePodcastSearchResult = {
  collectionId: number
  title: string
  artistName: string | null
  feedUrl: string
  artworkUrl: string | null
}

/** Persisted playback resume + session (one bucket per resolved data dir in userData). */
export type PlaybackSpotSession = {
  /** Legacy: explicit-queue tail only for older readers; renderer restores from `playlist` + `explicitStartIndex`. */
  queue: string[]
  playlist: string[]
  cursor: number
  currentRel: string | null
  playing: boolean
  /** First index in `playlist` of user-queued items (library “Up next” is `cursor+1..explicitStartIndex-1`). Omitted on old files → treat as `playlist.length`. */
  explicitStartIndex?: number
}

export type PlaybackSpotPositionEntry = {
  currentTime: number
  updatedAt: number
}

export type PlaybackSpotSnapshot = {
  positions: Record<string, PlaybackSpotPositionEntry>
  session: PlaybackSpotSession
}

/** Partial merge: `positionUpdates[rel]=null` removes that resume point. */
export type PlaybackSpotPatch = {
  positionUpdates?: Record<string, { currentTime: number } | null>
  session?: PlaybackSpotSession
}

/** Opens the always-on-top floating player (Electron only): same loopback URL as the main `<video>`. */
export type FloatingPlayerOpenPayload = {
  url: string
  currentTime: number
  volume: number
  playing: boolean
  /** Shown in the floating window title bar (e.g. library file name without path). */
  displayTitle?: string | null
  /** Episode sidecar or podcast show cover (loopback URLs); shown when audio has no video track. */
  artworkUrl?: string | null
  /**
   * Chapter markers for this file. The floating window draws the split scrubber and chapter
   * menu from this list. Empty or omitted means a plain seek bar.
   */
  chapters?: MediaChapter[]
  /** Speed multiplier the floating `<video>` starts at (see {@link PLAYBACK_RATES}). */
  playbackRate?: number
  /**
   * Electron: hot-swap media in the existing floating `BrowserWindow` instead of closing and
   * creating a new one (keeps on-screen position). Ignored if no window exists; full open then.
   */
  reuseExisting?: boolean
  /**
   * Library path of this file. The main process saves the PiP position under it, so the
   * resume spot survives even if the main window's renderer hangs or crashes.
   */
  relPath?: string | null
}

/** Drop malformed chapter rows before they are sent to a PiP window. */
const PIP_MAX_CHAPTERS = 500
/** Ignore chapter starts past this; timescale mix-ups show up as multi-day offsets. */
const PIP_MAX_CHAPTER_START_SEC = 48 * 60 * 60

/** Speeds offered by the main-window and PiP speed dropdowns. */
export const PLAYBACK_RATES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3]

/** Snap any input to a supported speed; anything unusable becomes 1×. */
export function sanitizePlaybackRate(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 1
  let best = 1
  for (const r of PLAYBACK_RATES) {
    if (Math.abs(r - raw) < Math.abs(best - raw)) best = r
  }
  return best
}

/** Dropdown label, e.g. `1×`, `1.25×`. */
export function formatPlaybackRate(rate: number): string {
  return `${rate}×`
}

/**
 * Keep only finite, titled chapter rows.
 * The main process already normalizes chapters; this is the last check before the PiP document renders them.
 */
export function sanitizeMediaChapters(raw: unknown): MediaChapter[] {
  if (!Array.isArray(raw)) return []
  const out: MediaChapter[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<MediaChapter>
    const startSec = rec.startSec
    const title = rec.title
    if (
      typeof startSec !== 'number' ||
      !Number.isFinite(startSec) ||
      startSec < 0 ||
      startSec > PIP_MAX_CHAPTER_START_SEC
    ) {
      continue
    }
    if (typeof title !== 'string') continue
    const trimmed = title.trim()
    if (!trimmed) continue
    const end = rec.endSec
    const endSec =
      typeof end === 'number' && Number.isFinite(end) && end > startSec && end <= PIP_MAX_CHAPTER_START_SEC
        ? end
        : null
    out.push({ startSec, endSec, title: trimmed.slice(0, 400) })
    if (out.length >= PIP_MAX_CHAPTERS) break
  }
  return out
}

/** Main window receives this when the user closes the floating player (not when the track ends). */
export type FloatingPlayerClosedPayload = {
  currentTime: number
  resumePlaying: boolean
}

/** Throttled progress from the floating `<video>` so the main transport bar and resume saves stay in sync. */
export type FloatingPlayerSyncPayload = {
  currentTime: number
  duration: number
  playing: boolean
  /** Current speed of the floating `<video>` (changes when the PiP dropdown is used). */
  playbackRate: number
  /** Echo of the `relPath` from the init this progress belongs to (drops late syncs after a hot-swap). */
  relPath?: string | null
}

/** Main window → floating window: drive the PiP `<video>` (main element stays paused). */
export type FloatingPlayerControlPayload =
  | { action: 'seek'; currentTime: number }
  | { action: 'play' }
  | { action: 'pause' }
  | { action: 'togglePlay' }
  | { action: 'setRate'; playbackRate: number }
  /** Drop the PiP `<video>` src so Windows can unlink the file. */
  | { action: 'release' }

/** Preload API exposed as `window.ytdl`. */
export type YtdlApi = {
  getDataDir: () => Promise<string>
  setDataDir: (dir: string) => Promise<{ ok: boolean; error?: string }>
  pickDataDir: () => Promise<string | null>
  scanLibrary: () => Promise<{ ok: boolean; videos?: LibraryVideo[]; error?: string }>
  mediaUrl: (relPath: string) => Promise<{ ok: boolean; url?: string; error?: string }>
  /**
   * Embedded title from tags / container / yt-dlp `.info.json` / ffprobe; if none, a **humanized**
   * display string from the filename (underscores → spaces). Never empty when `ok`.
   */
  getEmbeddedMediaTitle: (relPath: string) => Promise<{
    ok: boolean
    title?: string | null
    error?: string
  }>
  /**
   * Chapters for one library file. Prefers markers embedded in the container
   * (ffprobe / music-metadata). If the file has none, uses the yt-dlp `.info.json`
   * `chapters` array. `chapters` is empty when neither source has any.
   */
  getMediaChapters: (relPath: string) => Promise<{
    ok: boolean
    chapters?: MediaChapter[]
    error?: string
  }>
  /** Remove one library media file under the data root (permanent delete). */
  deleteLibraryMedia: (relPath: string) => Promise<{ ok: boolean; error?: string }>
  syncChannels: () => Promise<{ ok: boolean; error?: string }>
  /** playlists.txt only; same archive as channel sync. */
  syncPlaylists: () => Promise<{ ok: boolean; error?: string }>
  syncYtrec: (count: number) => Promise<{ ok: boolean; error?: string }>
  syncPodcasts: () => Promise<{ ok: boolean; error?: string }>
  /** Lines from channels.txt (no network). */
  readChannelIdentifiers: () => Promise<{ ok: boolean; identifiers?: string[]; error?: string }>
  /** channels.txt rows merged with disk cache only (no yt-dlp). Use on startup / reload list. */
  hydrateChannelRowsFromCache: () => Promise<{ ok: boolean; rows?: ChannelInfoRow[]; error?: string }>
  /**
   * Starts channel name resolution; returns immediately with `{ started: true }`.
   * Rows stream via `onChannelResolveRow`; finish via `onChannelResolveDone` (do not await full resolve on invoke).
   * `force: true` skips on-disk cache (still writes fresh entries).
   */
  resolveChannelInfo: (opts?: { force?: boolean }) => Promise<{
    ok: boolean
    started?: boolean
    rows?: ChannelInfoRow[]
    error?: string
  }>
  /**
   * Resolve one channel via yt-dlp (name + avatar on loopback). Writes display cache on success.
   * Fails if the row is not fully valid for add or the channel is already in channels.txt.
   */
  previewChannel: (raw: string) => Promise<{
    ok: boolean
    identifier?: string
    row?: ChannelInfoRow
    error?: string
  }>
  /**
   * Append normalized identifier to channels.txt after re-validating metadata (cache or re-resolve).
   */
  addChannel: (identifier: string) => Promise<{ ok: boolean; error?: string; duplicate?: boolean }>
  /** Remove one line from channels.txt (exact stored identifier). */
  removeChannel: (identifier: string) => Promise<{ ok: boolean; error?: string; notFound?: boolean }>
  /** Lines from playlists.txt (no network). */
  readPlaylistUrls: () => Promise<{ ok: boolean; urls?: string[]; error?: string }>
  /** playlists.txt rows merged with channel-display cache (same bucket as channels). */
  hydratePlaylistRowsFromCache: () => Promise<{ ok: boolean; rows?: ChannelInfoRow[]; error?: string }>
  /**
   * Starts playlist title/thumbnail resolution; streams on `onPlaylistResolveRow`, done on `onPlaylistResolveDone`.
   */
  resolvePlaylistInfo: (opts?: { force?: boolean }) => Promise<{
    ok: boolean
    started?: boolean
    error?: string
  }>
  previewPlaylist: (raw: string) => Promise<{
    ok: boolean
    playlistUrl?: string
    row?: ChannelInfoRow
    error?: string
  }>
  addPlaylist: (playlistUrl: string) => Promise<{ ok: boolean; error?: string; duplicate?: boolean }>
  /** Remove one line from playlists.txt (exact stored URL). */
  removePlaylist: (playlistUrl: string) => Promise<{ ok: boolean; error?: string; notFound?: boolean }>
  onPlaylistResolveProgress: (
    cb: (p: { index: number; total: number; identifier: string }) => void
  ) => () => void
  onPlaylistResolveRow: (cb: (p: { index: number; row: ChannelInfoRow }) => void) => () => void
  onPlaylistResolveDone: (
    cb: (p: { ok: boolean; rows?: ChannelInfoRow[]; error?: string }) => void
  ) => () => void
  /** iTunes Search API; no yt-dlp. */
  searchApplePodcasts: (term: string) => Promise<{
    ok: boolean
    results?: ApplePodcastSearchResult[]
    error?: string
  }>
  /** Resolve Apple Podcasts link or RSS URL; yt-dlp + optional artwork (e.g. from Apple search hit). */
  previewPodcast: (
    raw: string,
    opts?: { artworkUrl?: string | null }
  ) => Promise<{
    ok: boolean
    feedUrl?: string
    row?: PodcastInfoRow
    error?: string
  }>
  addPodcast: (feedUrl: string) => Promise<{ ok: boolean; error?: string; duplicate?: boolean }>
  removePodcast: (feedUrl: string) => Promise<{ ok: boolean; error?: string; notFound?: boolean }>
  readPodcastFeeds: () => Promise<{ ok: boolean; feeds?: string[]; error?: string }>
  hydratePodcastRowsFromCache: () => Promise<{ ok: boolean; rows?: PodcastInfoRow[]; error?: string }>
  /**
   * Refresh podcast metadata via yt-dlp; returns immediately. Rows stream on `onPodcastResolveRow`,
   * finish on `onPodcastResolveDone`.
   */
  resolvePodcastInfo: (opts?: { force?: boolean }) => Promise<{
    ok: boolean
    started?: boolean
    error?: string
  }>
  onPodcastResolveProgress: (
    cb: (p: { index: number; total: number; feedUrl: string }) => void
  ) => () => void
  onPodcastResolveRow: (cb: (p: { index: number; row: PodcastInfoRow }) => void) => () => void
  onPodcastResolveDone: (
    cb: (p: { ok: boolean; rows?: PodcastInfoRow[]; error?: string }) => void
  ) => () => void
  openExternalUrl: (url: string) => Promise<{ ok: boolean; error?: string }>
  /** Load resume positions + last session for the current data directory. */
  loadPlaybackSpot: () => Promise<{ ok: boolean; snapshot?: PlaybackSpotSnapshot; error?: string }>
  /** Merge patch into disk cache (main read-modify-write, serialized). */
  patchPlaybackSpot: (patch: PlaybackSpotPatch) => Promise<{ ok: boolean; error?: string }>
  onSyncLog: (cb: (chunk: string) => void) => () => void
  onSyncDone: (cb: (payload: { ok: boolean; error?: string }) => void) => () => void
  /** Fires while sync runs when `videos/` changes (debounced); same rescan path as `sync:done`. */
  onSyncLibraryStale: (cb: (payload: { reason: 'watch' }) => void) => () => void
  onChannelResolveProgress: (
    cb: (p: { index: number; total: number; identifier: string }) => void
  ) => () => void
  /** Fires after each channel row is resolved (so the UI can update without waiting for the full batch). */
  onChannelResolveRow: (cb: (p: { index: number; row: ChannelInfoRow }) => void) => () => void
  /** Fires when the async resolve job finishes (success or error). */
  onChannelResolveDone: (
    cb: (p: { ok: boolean; rows?: ChannelInfoRow[]; error?: string }) => void
  ) => () => void

  /**
   * Always-on-top mini window with seek controls (Electron). URL must be the app loopback media URL.
   * Native OS video PiP cannot show custom buttons; this replaces PiP on Electron.
   */
  openFloatingPlayer: (payload: FloatingPlayerOpenPayload) => Promise<{ ok: boolean; error?: string }>
  closeFloatingPlayer: () => Promise<void>
  /** Forward play/pause/seek to the floating PiP `<video>` (no-op if no window). */
  controlFloatingPlayer: (payload: FloatingPlayerControlPayload) => Promise<{ ok: boolean; error?: string }>
  onFloatingPlayerClosed: (cb: (p: FloatingPlayerClosedPayload) => void) => () => void
  onFloatingPlayerEnded: (cb: () => void) => () => void
  onFloatingPlayerError: (cb: (p: { message: string }) => void) => () => void
  /** Live position from floating PiP (main `<video>` is paused while it runs). */
  onFloatingPlayerSync: (cb: (p: FloatingPlayerSyncPayload) => void) => () => void
}
