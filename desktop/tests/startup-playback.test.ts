import { afterEach, expect, mock, test } from 'bun:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import type { PlaybackSpotSnapshot, YtdlApi } from '../shared/ytdl-api'
import { useLibrary } from '../src/renderer/hooks/useLibrary'

const snapshot: PlaybackSpotSnapshot = {
  positions: { 'videos/show/previous.mp4': { currentTime: 123, updatedAt: 1 } },
  session: {
    playlist: ['videos/show/previous.mp4', 'videos/show/upcoming.mp4'],
    cursor: 0,
    currentRel: 'videos/show/previous.mp4',
    queue: [],
    playing: true
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const originalWindow = globalThis.window
afterEach(() => { globalThis.window = originalWindow })

function setup() {
  const scan = deferred<Awaited<ReturnType<YtdlApi['scanLibrary']>>>()
  const api = {
    getDataDir: mock(async () => '/data'),
    loadPlaybackSpot: mock(async () => ({ ok: true, snapshot })),
    mediaUrl: mock(async (_rel: string) => ({ ok: true, url: 'http://127.0.0.1/video' })),
    scanLibrary: mock(() => scan.promise)
  }
  globalThis.window = { ytdl: api } as unknown as Window & typeof globalThis
  let library!: ReturnType<typeof useLibrary>
  // Server rendering provides real React hooks without mounting the Electron UI or running effects.
  function Harness() {
    library = useLibrary(() => {}, '/data', [], [])
    return null
  }
  renderToString(createElement(Harness))
  return { library, api, scan }
}

test('restores the previous video and position while the library scan is pending', async () => {
  const { library, api, scan } = setup()
  let scanFinished = false
  const scanning = library.refreshLibrary().then((result) => {
    scanFinished = true
    return result
  })
  const restore = mock(() => {})
  await library.restorePlaybackBeforeScan(restore)
  expect(scanFinished).toBe(false)
  expect(api.mediaUrl.mock.calls).toEqual([['videos/show/previous.mp4']])
  expect(restore.mock.calls).toEqual([[snapshot]])
  expect(library.allowSpotSaveRef.current).toBe(true)

  scan.resolve({ ok: true, videos: [] })
  const result = await scanning
  expect(result.freshHydrate).toBe(false)
  expect(result.reconcileSession).toBe(true)
})

test('a missing previous file leaves restoration to the completed scan', async () => {
  const { library, api, scan } = setup()
  api.mediaUrl.mockImplementation(async () => ({ ok: false, url: '' }))
  const restore = mock(() => {})
  await library.restorePlaybackBeforeScan(restore)
  expect(restore).not.toHaveBeenCalled()
  expect(library.allowSpotSaveRef.current).toBe(false)
  scan.resolve({ ok: true, videos: [] })
  expect((await library.refreshLibrary()).freshHydrate).toBe(true)
})

test('overlapping startup requests restore only once', async () => {
  const { library } = setup()
  const restore = mock(() => {})
  await Promise.all([
    library.restorePlaybackBeforeScan(restore),
    library.restorePlaybackBeforeScan(restore)
  ])
  expect(restore).toHaveBeenCalledTimes(1)
})

test('a completed scan takes priority over a late early-restore request', async () => {
  const { library, api, scan } = setup()
  const media = deferred<{ ok: boolean; url: string }>()
  api.mediaUrl.mockImplementation(() => media.promise)
  const restore = mock(() => {})
  const early = library.restorePlaybackBeforeScan(restore)
  scan.resolve({ ok: true, videos: [] })
  expect((await library.refreshLibrary()).freshHydrate).toBe(true)
  media.resolve({ ok: true, url: 'http://127.0.0.1/video' })
  await early
  expect(restore).not.toHaveBeenCalled()
})

test('changing the data root discards an outstanding early restore', async () => {
  const { library, api } = setup()
  const media = deferred<{ ok: boolean; url: string }>()
  const requested = deferred<void>()
  api.mediaUrl.mockImplementation(() => {
    requested.resolve()
    return media.promise
  })
  const restore = mock(() => {})
  const early = library.restorePlaybackBeforeScan(restore)
  await requested.promise
  library.resetHydrate()
  media.resolve({ ok: true, url: 'http://127.0.0.1/video' })
  await early
  expect(restore).not.toHaveBeenCalled()
  expect(library.allowSpotSaveRef.current).toBe(false)
})
