import { useEffect } from 'react'
import {
  subscribeDatabase,
  isAuthenticated,
  isPersonalAccount,
  getCurrentUserId,
} from '@/database/client'
import {
  clearContributionCache,
  syncContributions,
} from '@/database/contributions'
import { getActiveCourse } from '@/lib/course-selection'
import { getCourseLevel } from '@/database/notes-tools'
/**
 * The server owns indexing. This only refreshes shared course snapshots.
 *
 * A hidden tab gets no polling at all: the interval was firing into Chrome's
 * background throttling for as long as the tab lived, and every sync that
 * found a change (or an error) re-rendered the whole app for nobody. The
 * snapshot catches up the moment the tab is visible again, so nothing stale
 * is ever shown.
 */
export default function ContributionWorker() {
  useEffect(() => {
    let user = '',
      session = ''
    const tick = (force = false) => {
      // Personal accounts never talk to the school's shared notes service.
      const nextUser = isAuthenticated() && !isPersonalAccount() ? getCurrentUserId() : ''
      if (user !== nextUser) {
        user = nextUser
        session = ''
        clearContributionCache()
      }
      if (!user) return
      const course = getActiveCourse().id,
        nextSession = `${course}::${getCourseLevel(course) ?? ''}`
      if (force || session !== nextSession) {
        session = nextSession
        void syncContributions(course)
      }
    }
    const intervalTick = () => {
      if (document.visibilityState === 'hidden') return
      tick(true)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick(true)
    }
    const unsubscribe = subscribeDatabase(() => tick())
    const interval = window.setInterval(intervalTick, 4000)
    document.addEventListener('visibilitychange', onVisible)
    tick()
    return () => {
      unsubscribe()
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])
  return null
}
