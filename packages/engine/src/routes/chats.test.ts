import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Project } from '@exe/project'
import type { ChatAttachment } from '@exe/pty'
import { findAttachments, MAX_ATTACHMENT_BYTES } from '../agents/chat-attachments.js'
import { chatRoutes } from './chats.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'exe-chats-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const app = () => chatRoutes({ root } as Project)
const attach = async (name: string, body: Uint8Array<ArrayBuffer>): Promise<ChatAttachment> =>
  (await (await app().request(`/chats/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', body })).json()) as ChatAttachment

it('stores a file under a plain name and serves it back when it is an image', async () => {
  const shot = await attach('../../my shot.png', new Uint8Array([1, 2, 0]))
  expect(shot).toMatchObject({ name: '../../my shot.png', image: true })
  expect(shot.id).toMatch(/^[0-9a-f]{8}-my_shot\.png$/)
  const res = await app().request(`/chats/attachments/${shot.id}`)
  expect(res.headers.get('content-type')).toBe('image/png')
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 0])

  const page = await attach('x.html', new Uint8Array([60]))
  expect(page.image).toBe(false)
  expect((await app().request(`/chats/attachments/${page.id}`)).status).toBe(404)
})

it('refuses a file that is too large, or has no name', async () => {
  const big = await app().request('/chats/attachments?name=a', { method: 'POST', body: new Uint8Array(MAX_ATTACHMENT_BYTES + 1) })
  expect(big.status).toBe(413)
  expect((await app().request('/chats/attachments', { method: 'POST', body: 'x' })).status).toBe(400)
})

it('finds only files it stored, whatever id a message names', async () => {
  const note = await attach('note.txt', new Uint8Array([65]))
  writeFileSync(join(root, '.executioner', 'secret'), 'x')
  const ids = [note.id, '../secret', '00000000-../../secret', '00000000-missing.txt']
  expect(findAttachments(root, ids.map((id) => ({ id, name: 'n' })))).toEqual([{ id: note.id, name: 'n', image: false }])
})
