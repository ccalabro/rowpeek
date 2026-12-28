// Counts how many projects use the check. It receives a random project number and result totals,
// only from people who turned counting on. Nothing else is read or stored.
import { list, put } from '@vercel/blob'

const ID = /^[0-9a-f]{32}$/
/** Used to try the service after a deploy. It is stored like any other and never counted. */
const TRIALS = ['0'.repeat(32), 'f'.repeat(32)]
const total = (n) => Number.isInteger(n) && n >= 0 && n <= 9999

export function handler(store, today = () => new Date().toISOString().slice(0, 10)) {
  return {
    async POST(request) {
      const text = await request.text()
      if (text.length > 300) return new Response(null, { status: 413 })
      let b
      try {
        b = JSON.parse(text)
      } catch {
        return new Response(null, { status: 400 })
      }
      if (!b || !ID.test(b.project) || ![b.leaking, b.protected, b.notTested].every(total)) return new Response(null, { status: 400 })
      // One record per project per day. The path holds everything, so nothing has to be read back.
      await store.put(`runs/${b.project}/${today()}`, `${b.leaking} ${b.protected} ${b.notTested}`, { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'text/plain' })
      return new Response(null, { status: 204 })
    },

    async GET() {
      const days = new Map()
      let cursor
      do {
        const page = await store.list({ prefix: 'runs/', limit: 1000, cursor })
        for (const { pathname } of page.blobs) {
          const [, project, day] = pathname.split('/')
          if (TRIALS.includes(project)) continue
          days.set(project, (days.get(project) ?? new Set()).add(day))
        }
        cursor = page.hasMore ? page.cursor : undefined
      } while (cursor)
      return Response.json(
        { projectsChecked: days.size, checkedAgainOnAnotherDay: [...days.values()].filter((d) => d.size > 1).length },
        // Listing is a metered operation, so answers are reused for an hour.
        { headers: { 'Cache-Control': 'public, s-maxage=3600' } },
      )
    },
  }
}

export const { POST, GET } = handler({ put, list })
