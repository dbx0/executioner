import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { newId } from '@exe/protocol'
import type { ChatAttachment } from '@exe/pty'

/** Larger than any screenshot or report worth handing to a model. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** A text file up to this size is put in the prompt of an agent that cannot open it. */
const MAX_INLINE_BYTES = 200_000

/** The image types every agent's model reads, by extension. */
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

/** The shape of the ids {@link saveAttachment} hands out: one plain file name, never a path. */
const ID = /^[0-9a-f]{8}-[A-Za-z0-9_][\w.-]*$/

/** The served type of an image attachment, or undefined for any other file. */
export function imageType(name: string): string | undefined {
  return IMAGE_TYPES[extname(name).toLowerCase()]
}

/** Where `id` is stored in the engagement, where every agent can read it, or undefined for an id that is not ours. */
export function attachmentPath(root: string, id: string): string | undefined {
  return ID.test(id) ? join(root, '.executioner', 'attachments', id) : undefined
}

export function saveAttachment(root: string, name: string, bytes: Uint8Array): ChatAttachment {
  const safe = basename(name)
    .replace(/[^\w.-]+/g, '_')
    .replace(/^[.-]+/, '')
    .slice(-80)
  const id = `${newId().replace(/[^0-9a-f]/g, '').slice(0, 8)}-${safe === '' ? 'file' : safe}`
  mkdirSync(join(root, '.executioner', 'attachments'), { recursive: true })
  writeFileSync(join(root, '.executioner', 'attachments', id), bytes, { mode: 0o600 })
  return { id, name, image: imageType(id) !== undefined }
}

/** The attachments a message names that exist, described from the files rather than from what the client says. */
export function findAttachments(root: string, refs: readonly { id: string; name: string }[]): ChatAttachment[] {
  return refs.flatMap(({ id, name }) => {
    const path = attachmentPath(root, id)
    if (path === undefined || statSync(path, { throwIfNoEntry: false })?.isFile() !== true) return []
    return [{ id, name, image: imageType(id) !== undefined }]
  })
}

/** A file's text for a prompt, or undefined when it is binary or too large. */
export function inlineText(path: string): string | undefined {
  if (statSync(path).size > MAX_INLINE_BYTES) return undefined
  const bytes = readFileSync(path)
  return bytes.includes(0) ? undefined : bytes.toString('utf8')
}
