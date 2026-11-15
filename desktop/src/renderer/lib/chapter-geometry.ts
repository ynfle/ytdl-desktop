import type { MediaChapter } from '../../../shared/ytdl-api'

/**
 * Shared chapter-bar math for the main transport and both PiP windows.
 * A single implementation so a seek in the floating player lands on the same
 * slice the main window would highlight.
 */

/** One painted slice of the seek bar. `chapter` is null for the lead-in before the first marker. */
export type ChapterSegment = {
  chapter: MediaChapter | null
  startSec: number
  endSec: number
}

/** Lead-in shorter than this is absorbed into chapter 1 so the bar doesn't open with a hairline. */
const LEAD_IN_ABSORB_SEC = 0.75

/**
 * Chapter that contains `timeSec`: the last marker at or before the playhead.
 * A small epsilon keeps the highlight from lagging a frame behind the boundary.
 */
export function activeMediaChapter(
  chapters: readonly MediaChapter[],
  timeSec: number
): MediaChapter | null {
  if (!Number.isFinite(timeSec) || chapters.length === 0) return null
  let found: MediaChapter | null = null
  for (const ch of chapters) {
    if (ch.startSec <= timeSec + 0.25) found = ch
    else break
  }
  return found
}

/**
 * Tile `[0, duration]` into chapter spans.
 * Fewer than two real slices means "use the plain slider" — a single chapter has nothing to split.
 */
export function buildChapterSegments(
  chapters: readonly MediaChapter[],
  duration: number
): ChapterSegment[] {
  if (!(duration > 0) || chapters.length < 2) return []
  const markers = chapters
    .filter((ch) => Number.isFinite(ch.startSec) && ch.startSec >= 0 && ch.startSec < duration - 0.05)
    .sort((a, b) => a.startSec - b.startSec)
  if (markers.length < 2) return []

  const segments: ChapterSegment[] = []
  const firstStart = markers[0]!.startSec
  // A real gap before the first marker stays unlabeled; a tiny one is just rounding.
  if (firstStart > LEAD_IN_ABSORB_SEC) {
    segments.push({ chapter: null, startSec: 0, endSec: firstStart })
  }

  for (let i = 0; i < markers.length; i++) {
    const ch = markers[i]!
    const start = i === 0 ? (firstStart > LEAD_IN_ABSORB_SEC ? firstStart : 0) : ch.startSec
    const end = i + 1 < markers.length ? markers[i + 1]!.startSec : duration
    if (!(end > start)) continue
    segments.push({ chapter: ch, startSec: start, endSec: end })
  }
  return segments.length >= 2 ? segments : []
}

/**
 * Hairline between segments, like YouTube's split progress bar.
 * Crowded lists give the gap back so the slices stay grabbable.
 */
export function segmentGapPx(segmentCount: number, trackWidthPx: number): number {
  if (segmentCount <= 1) return 0
  const preferred = segmentCount > 30 ? 1 : 2
  if (!(trackWidthPx > 0)) return preferred
  const maxGap = Math.floor((trackWidthPx * 0.18) / (segmentCount - 1))
  return Math.max(0, Math.min(preferred, maxGap))
}

/** Index of the slice that contains `timeSec` (last slice also owns the final sample). */
export function segmentIndexAtTime(segments: readonly ChapterSegment[], timeSec: number): number {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    const last = i === segments.length - 1
    if (timeSec >= seg.startSec && (timeSec < seg.endSec || last)) return i
  }
  return 0
}

/**
 * Map a time onto the gapped bar.
 * Slice `i` occupies `[(start/duration)*inner + i*gap, (end/duration)*inner + i*gap]`.
 */
export function timeToX(
  timeSec: number,
  segmentIndex: number,
  duration: number,
  trackWidth: number,
  gapPx: number,
  gapCount: number
): number {
  const inner = Math.max(1, trackWidth - gapCount * gapPx)
  return (timeSec / duration) * inner + segmentIndex * gapPx
}

/**
 * Inverse of {@link timeToX}. A pointer in the gap snaps to the next chapter's start
 * so the title you see is the slice you're about to enter.
 */
export function timeAtClientX(
  clientX: number,
  rect: DOMRect,
  segments: readonly ChapterSegment[],
  duration: number
): number {
  const gapCount = Math.max(0, segments.length - 1)
  const gapPx = segmentGapPx(segments.length, rect.width)
  const inner = Math.max(1, rect.width - gapCount * gapPx)
  const x = Math.min(rect.width, Math.max(0, clientX - rect.left))
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    const left = (seg.startSec / duration) * inner + i * gapPx
    const right = (seg.endSec / duration) * inner + i * gapPx
    const last = i === segments.length - 1
    // Past this slice (and not standing in the gap before it): try the next one.
    if (x > right && !last) continue
    const span = Math.max(0.001, right - left)
    const clamped = Math.min(right, Math.max(left, x))
    const t = seg.startSec + ((clamped - left) / span) * (seg.endSec - seg.startSec)
    return Math.min(duration, Math.max(0, t))
  }
  return 0
}

/** How much of a slice is covered by `timeSec`, as 0–1. */
export function fillRatio(seg: ChapterSegment, timeSec: number): number {
  if (timeSec <= seg.startSec) return 0
  if (timeSec >= seg.endSec) return 1
  const span = seg.endSec - seg.startSec
  if (!(span > 0)) return 0
  return (timeSec - seg.startSec) / span
}
