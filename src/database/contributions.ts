import { cacheSharedNotes, clearSharedNotes, getCurrentUser } from './client'
import { getCourseLevel } from './notes-tools'
import { notesRequest } from '@/lib/notes-api'
import type { NotePacket } from './contribution-types'
import type { UnitNote } from './types'
export const ACTIVE_STATUSES = ['queued', 'indexing', 'reviewing']
export interface Contributor {
  id: string
  name: string
  avatarUrl?: string
  initials: string
}
interface SharedSnapshot {
  workerError?: string
  notes: UnitNote[]
  packets: NotePacket[]
  contributors: Contributor[]
}
const snapshots = new Map<string, SharedSnapshot>()
/**
 * Content signature of the last snapshot that was announced to the app.
 *
 * `cacheSharedNotes` invalidates the merged database and dispatches the global
 * change event, which re-renders the whole route tree. The worker syncs every
 * few seconds even when the tab is idle, and the answer is almost always
 * "nothing changed" — announcing it anyway put the entire app through a
 * re-render and re-merge cycle per tick for as long as the tab lived. Only a
 * genuine change earns an announcement now.
 */
const announced = new Map<string, string>()
let lastError = ''
let syncing = false
let generation = 0

/**
 * Everything a subscriber can render from a snapshot, as one string.
 * `serverTime` is deliberately excluded: it changes on every response and
 * would make every sync look like a change.
 */
function signatureOf(snapshot: SharedSnapshot, error: string) {
  return JSON.stringify([
    snapshot.notes,
    snapshot.packets,
    snapshot.contributors,
    snapshot.workerError ?? '',
    error,
  ])
}
function sessionKey(courseId: string) {
  return `${courseId}::${getCourseLevel(courseId) ?? ''}`
}
export function contributionActorId() {
  const user = getCurrentUser()
  return user?.launchpadSub
    ? `launchpad-${user.launchpadSub}`
    : (user?.id ?? '')
}
export function packetsForCourse(courseId: string) {
  return snapshots.get(sessionKey(courseId))?.packets ?? []
}
export function contributorsForCourse(courseId: string) {
  return snapshots.get(sessionKey(courseId))?.contributors ?? []
}
export function contributionSyncError() {
  return lastError
}
export function packetScore(packet: NotePacket) {
  return packet.ledger.reduce((sum, entry) => sum + entry.points, 0)
}
export function clearContributionCache() {
  generation++
  snapshots.clear()
  announced.clear()
  lastError = ''
  clearSharedNotes()
}
export async function syncContributions(courseId: string) {
  if (syncing) return
  syncing = true
  const current = generation,
    actor = contributionActorId(),
    key = sessionKey(courseId)
  try {
    const result = await notesRequest<SharedSnapshot>(
      `/state?courseId=${encodeURIComponent(courseId)}&level=${encodeURIComponent(getCourseLevel(courseId) ?? '')}`,
    )
    if (
      current !== generation ||
      actor !== contributionActorId() ||
      key !== sessionKey(courseId)
    )
      return
    lastError = result.workerError ?? ''
    snapshots.set(key, result)
    const signature = signatureOf(result, '')
    if (announced.get(key) !== signature) {
      announced.set(key, signature)
      cacheSharedNotes(key, result.notes)
    }
  } catch (error) {
    if (current === generation && actor === contributionActorId()) {
      // A cached snapshot stays announced as-is; a NEW error still has to
      // reach the subscribers that render it (the reconnect banner), but the
      // same failure repeating on every tick must not re-render the app.
      const message = (error as Error).message
      if (message !== lastError) {
        lastError = message
        const cached = snapshots.get(key)
        if (cached) announced.set(key, signatureOf(cached, message))
        cacheSharedNotes(key, cached?.notes ?? [])
      }
    }
  } finally {
    syncing = false
  }
}
export async function enqueuePacket(input: {
  courseId: string
  note?: UnitNote
  title: string
  source: string
  fileName: string
  mode?: NotePacket['mode']
  quote?: string
}): Promise<string> {
  const result = await notesRequest<{ id: string }>('/packets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      courseId: input.courseId,
      level: input.note?.level ?? getCourseLevel(input.courseId),
      noteId: input.note?.id,
      title: input.title,
      source: input.source,
      fileName: input.fileName,
      mode: input.mode ?? 'upload',
      quote: input.quote,
    }),
  })
  await syncContributions(input.courseId)
  return result.id
}
async function action(id: string, operation: string) {
  await notesRequest(`/packets/${encodeURIComponent(id)}/${operation}`, {
    method: 'POST',
  })
  const snapshot = [...snapshots.values()]
    .flatMap((item) => item.packets)
    .find((packet) => packet.id === id)
  if (snapshot) await syncContributions(snapshot.courseId)
}
export function cancelPacket(id: string) {
  return action(id, 'cancel')
}
export function retryPacket(id: string) {
  return action(id, 'retry')
}
export function publishPacket(id: string) {
  return action(id, 'publish')
}
