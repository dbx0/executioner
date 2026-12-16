import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { FileText, X } from 'lucide-react'
import type { ChatAttachment } from '@exe/pty'
import { useApp } from '../../store.js'
import { chatsApi } from '../../api/chats.js'
import { Spinner } from '../ui/spinner.js'

/** A URL for an attached image. The engine needs a token, so the bytes are fetched rather than linked to. */
function useImage(attachment: ChatAttachment | undefined): string | undefined {
  const client = useApp((s) => s.client)
  const id = attachment?.image === true ? attachment.id : undefined
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (client === null || id === undefined) return
    let made: string | undefined
    let live = true
    chatsApi(client)
      .image(id)
      .then((blob) => {
        if (!live) return
        made = URL.createObjectURL(blob)
        setUrl(made)
      })
      .catch(() => undefined)
    return () => {
      live = false
      if (made !== undefined) URL.revokeObjectURL(made)
    }
  }, [client, id])
  return url
}

/** One attached file: a thumbnail for an image, its name for anything else. `attachment` is absent while it uploads. */
export function AttachmentChip({
  name,
  attachment,
  onRemove,
}: {
  name: string
  attachment?: ChatAttachment | undefined
  onRemove?: () => void
}): JSX.Element {
  const image = useImage(attachment)
  return (
    <div title={name} className="relative flex h-14 max-w-48 items-center gap-2 overflow-hidden rounded-[10px] border border-glass-border bg-glass text-xs">
      {image !== undefined ? (
        <img src={image} alt={name} className="h-full max-w-40 object-cover" />
      ) : (
        <span className="flex min-w-0 items-center gap-2 px-2.5">
          {attachment === undefined ? <Spinner size="sm" /> : <FileText className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />}
          <span className={onRemove === undefined ? 'truncate' : 'truncate pr-4'}>{name}</span>
        </span>
      )}
      {onRemove !== undefined && (
        <button
          type="button"
          aria-label={`Remove ${name}`}
          onClick={onRemove}
          className="absolute right-1 top-1 grid size-4 place-items-center rounded-full bg-popover text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <X className="size-3" strokeWidth={2.5} />
        </button>
      )}
    </div>
  )
}
