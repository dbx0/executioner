import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import type { Project } from '@exe/project'
import { attachmentPath, imageType, MAX_ATTACHMENT_BYTES, saveAttachment } from '../agents/chat-attachments.js'
import { chatSkills } from '../agents/chat-skills.js'

/**
 * What a chat's composer needs:
 *   POST /chats/attachments?name → store the request body as a file an agent can read.
 *   GET  /chats/attachments/:id  → an attached image, for its thumbnail.
 *   GET  /chats/skills?agent     → the skills that agent's chat can call as `/name`.
 */
export function chatRoutes(project: Project): Hono {
  const app = new Hono()

  app.post('/chats/attachments', async (c) => {
    const name = c.req.query('name') ?? ''
    if (name === '') return c.json({ error: 'name required' }, 400)
    if (Number(c.req.header('content-length') ?? 0) > MAX_ATTACHMENT_BYTES) return c.json({ error: 'file too large' }, 413)
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    if (bytes.length > MAX_ATTACHMENT_BYTES) return c.json({ error: 'file too large' }, 413)
    return c.json(saveAttachment(project.root, name, bytes), 201)
  })

  app.get('/chats/attachments/:id', (c) => {
    const id = c.req.param('id')
    const path = attachmentPath(project.root, id)
    const type = imageType(id)
    if (path === undefined || type === undefined) return c.json({ error: 'not found' }, 404)
    try {
      return c.body(new Uint8Array(readFileSync(path)), 200, { 'content-type': type, 'x-content-type-options': 'nosniff' })
    } catch {
      return c.json({ error: 'not found' }, 404)
    }
  })

  app.get('/chats/skills', (c) =>
    c.json(chatSkills(c.req.query('agent') ?? '', project.root).map(({ name, description }) => ({ name, description }))),
  )

  return app
}
