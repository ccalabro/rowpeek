import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { cleanUpEarlierRuns, openTarget, runCheck } from './check.js'
import { messageOf, Refused } from './errors.js'
import { formatText } from './report.js'
import { sendCount } from './count.js'
import { resolveTarget } from './target.js'

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], isError })
const fail = (e: unknown) => text(`${e instanceof Refused ? 'Refused: ' : 'Could not check: '}${messageOf(e)}`, true)
const projectRef = z.string().optional().describe('Leave out: the local Supabase is checked. Hosted projects are not supported yet, and passing one is refused.')
const VERSION = '0.1.1'

/** Keys come only from this process's environment. No tool takes a key or a web address. */
export function createServer(env: Record<string, string | undefined> = process.env): McpServer {
  const server = new McpServer({ name: 'rowpeek', version: VERSION })
  let running = false
  const once = async (f: () => Promise<ReturnType<typeof text>>) => {
    if (running) return text('A check is already running.', true)
    running = true
    try {
      return await f()
    } catch (e) {
      return fail(e)
    } finally {
      running = false
    }
  }

  server.registerTool(
    'check_privacy',
    {
      title: 'Check whether users can reach each other’s data',
      description:
        'Creates two temporary users in the local Supabase, tries to read, change, delete and create one user’s rows as the other user and as a visitor, then removes everything. Refuses live apps. A table reported "not tested" must never be described as safe.',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: { project_ref: projectRef, public_tables: z.array(z.string()).optional().describe('Tables everyone is meant to read. Ask the user before setting this.') },
    },
    async ({ project_ref, public_tables }: { project_ref?: string; public_tables?: string[] }, extra) =>
      once(async () => {
        const report = await runCheck(resolveTarget(env, project_ref), { publicRead: public_tables, signal: extra.signal })
        await sendCount(report, { env })
        return text(formatText(report))
      }),
  )

  server.registerTool(
    'clean_up',
    { title: 'Remove leftovers of an interrupted check', description: 'Removes temporary users and rows left by a check that did not finish.', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }, inputSchema: { project_ref: projectRef } },
    async ({ project_ref }: { project_ref?: string }) =>
      once(async () => {
        const target = resolveTarget(env, project_ref)
        const db = await openTarget(target)
        try {
          const r = await cleanUpEarlierRuns(db, target)
          return text(r.verified ? (r.runs ? 'Cleaned up and confirmed.' : 'Nothing to clean up.') : `Not finished: ${r.problems.join('; ')}`, !r.verified)
        } finally {
          await db.close()
        }
      }),
  )
  return server
}

export async function serve(): Promise<void> {
  await createServer().connect(new StdioServerTransport())
}
