import { Hono } from 'hono'
import { z } from 'zod'

export interface TerminalRequest {
  /** 'shell' spawns the user's shell; 'agent' (default) spawns an agent CLI. */
  kind?: 'shell' | 'agent'
  agent?: string
  /**
   * Resume the agent's prior conversation by its own session id (interactive
   * agents only). A stale/invalid id falls back to a fresh launch rather than
   * erroring — see createTerminal in server.ts.
   */
  resume?: string
  /**
   * Prime a FRESH interactive agent launch with an initial prompt (the TUI opens
   * already primed with this task). Ignored on a resume. Non-agent kinds ignore it.
   */
  prompt?: string
  /**
   * 'chat' runs the agent as a headless chat session behind /chat/{id} instead
   * of a PTY. An agent without a chat driver falls back to 'terminal'.
   */
  mode?: 'terminal' | 'chat'
  /** The model a chat starts on. A terminal picks its model in the agent's own interface. */
  model?: string
  /** How hard that chat's agent thinks, in its CLI's own terms. */
  effort?: string
}

/**
 * A resume id or prompt is handed to an agent CLI as an argument, so one that
 * starts with '-' would be read as a flag rather than as text.
 */
const notAFlag = z.string().refine((v) => !v.startsWith('-'), 'must not start with -')

/** A model id as the CLIs write them, such as `provider/model:tag`. Never a flag. */
export const chatModelSchema = z.string().regex(/^[A-Za-z0-9~][\w~.:/@#+-]{0,199}$/)

export const chatEffortSchema = z.string().regex(/^[a-z]{1,20}$/)

const terminalSchema = z.object({
  kind: z.enum(['shell', 'agent']).optional(),
  agent: z.string().min(1).optional(),
  resume: notAFlag.optional(),
  prompt: notAFlag.optional(),
  mode: z.enum(['terminal', 'chat']).optional(),
  model: chatModelSchema.optional(),
  effort: chatEffortSchema.optional(),
})

export interface TerminalCreated {
  id: string
  /** The mode actually used; 'terminal' when a chat request was downgraded. */
  mode?: 'terminal' | 'chat'
}

export type TerminalCreator = (input: TerminalRequest) => Promise<TerminalCreated> | TerminalCreated

/**
 * POST /terminals: create a free-standing PTY session (shell or agent), return its id.
 * DELETE /terminals/:id/chat: end a chat session and whatever its agent is doing.
 */
export function terminalRoutes(createTerminal: TerminalCreator, closeChat?: (id: string) => void): Hono {
  const app = new Hono()

  app.post('/terminals', async (c) => {
    const raw: unknown = await c.req.json().catch(() => ({}))
    const parsed = terminalSchema.safeParse(raw ?? {})
    if (!parsed.success) return c.json({ error: 'invalid terminal request' }, 400)
    const request: TerminalRequest = {}
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value !== undefined) Object.assign(request, { [key]: value })
    }
    const { id, mode } = await createTerminal(request)
    return c.json(mode === undefined ? { id } : { id, mode })
  })

  app.delete('/terminals/:id/chat', (c) => {
    closeChat?.(c.req.param('id'))
    return c.json({ ok: true })
  })

  return app
}
