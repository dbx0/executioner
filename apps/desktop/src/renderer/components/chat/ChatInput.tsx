import type { DragEvent, JSX, KeyboardEvent } from 'react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, Paperclip, Square } from 'lucide-react'
import type { ChatAttachment } from '@exe/pty'
import { useApp } from '../../store.js'
import { attachProblem, chatsApi, type ChatSkill } from '../../api/chats.js'
import { searchSkills, skillQuery } from '../../lib/skill-search.js'
import { cn } from '../../lib/utils.js'
import { AttachmentChip } from './AttachmentChip.js'
import { SkillMenu } from './SkillMenu.js'

const MAX_HEIGHT = 200

const ROUND_BUTTON =
  'grid size-9 shrink-0 place-items-center rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'

/** A file in the composer; `attachment` arrives once the engine has stored it. */
interface Draft {
  key: number
  name: string
  attachment?: ChatAttachment
}

let nextKey = 0

/**
 * The chat composer. It stays usable while the agent works: a message sent then
 * waits its turn, and a stop button appears beside it. Files come from the
 * button, a paste or a drop; `/` at the start of any word offers the agent's
 * skills.
 */
export function ChatInput({
  cli,
  onSend,
  onInterrupt,
  working,
}: {
  /** The agent CLI whose skills are offered; for a team, its lead's. */
  cli: string
  /** Returns false when the message could not be sent, so it is kept. */
  onSend: (text: string, attachments: ChatAttachment[]) => boolean
  onInterrupt: () => void
  working: boolean
}): JSX.Element {
  const client = useApp((s) => s.client)
  const [text, setText] = useState('')
  const [caret, setCaret] = useState(0)
  /** Where to put the caret once a picked skill is in the text. */
  const nextCaret = useRef<number | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [skills, setSkills] = useState<ChatSkill[] | null>(null)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const menuId = useId()

  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`
    if (nextCaret.current !== null) {
      el.setSelectionRange(nextCaret.current, nextCaret.current)
      nextCaret.current = null
    }
  }, [text])

  const start = skillQuery(text, caret)?.start
  const query = skillQuery(text, caret)?.query
  const wantsSkills = query !== undefined
  // Read again each time the menu opens, so a skill installed meanwhile shows up.
  useEffect(() => {
    if (!wantsSkills || client === null) return
    let live = true
    chatsApi(client)
      .skills(cli)
      .then((s) => live && setSkills(s))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [wantsSkills, client, cli])
  const matches = useMemo(
    () => (start === undefined || query === undefined || skills === null ? [] : searchSkills(skills, { start, query })),
    [start, query, skills],
  )
  const menuOpen = matches.length > 0 && !dismissed
  const index = Math.min(active, matches.length - 1)

  const type = (value: string, at: number): void => {
    setText(value)
    setCaret(at)
    setActive(0)
    setDismissed(false)
  }
  const pick = (skill: ChatSkill): void => {
    if (start === undefined) return
    const before = `${text.slice(0, start)}/${skill.name} `
    nextCaret.current = before.length
    type(before + text.slice(caret).trimStart(), before.length)
    ref.current?.focus()
  }

  const attach = (files: Iterable<File>): void => {
    if (client === null) return
    setProblem(null)
    for (const file of files) {
      const key = nextKey++
      setDrafts((d) => [...d, { key, name: file.name }])
      chatsApi(client)
        .attach(file)
        .then((attachment) => setDrafts((d) => d.map((x) => (x.key === key ? { ...x, attachment } : x))))
        .catch((e: unknown) => {
          setDrafts((d) => d.filter((x) => x.key !== key))
          setProblem(attachProblem(file.name, e))
        })
    }
  }

  const attachments = drafts.flatMap((d) => (d.attachment === undefined ? [] : [d.attachment]))
  const uploading = attachments.length < drafts.length
  const ready = !uploading && (text.trim() !== '' || attachments.length > 0)
  const send = (): void => {
    if (!ready || !onSend(text.trim(), attachments)) return
    type('', 0)
    setDrafts([])
    setProblem(null)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return
    if (menuOpen) {
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
      if (step !== 0) {
        e.preventDefault()
        setActive((index + step + matches.length) % matches.length)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissed(true)
        return
      }
      const skill = matches[index]!
      // Enter on a name typed in full sends it; a partial one is completed first.
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && query !== skill.name.toLowerCase())) {
        e.preventDefault()
        pick(skill)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  }

  const onDrop = (e: DragEvent): void => {
    if (e.dataTransfer.files.length === 0) return
    e.preventDefault()
    attach([...e.dataTransfer.files])
  }

  return (
    <div
      className="relative flex shrink-0 flex-col gap-2 border-t border-glass-border px-3 py-2"
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDrop={onDrop}
    >
      {menuOpen && <SkillMenu id={menuId} skills={matches} active={index} onPick={pick} />}
      {drafts.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {drafts.map((d) => (
            <AttachmentChip
              key={d.key}
              name={d.name}
              attachment={d.attachment}
              onRemove={() => setDrafts((all) => all.filter((x) => x.key !== d.key))}
            />
          ))}
        </div>
      )}
      {problem !== null && (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
      <div className="flex items-end gap-2">
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          aria-label="Files to attach"
          onChange={(e) => {
            attach([...(e.target.files ?? [])])
            // Lets the same file be chosen again after it is removed.
            e.target.value = ''
          }}
        />
        <button
          type="button"
          aria-label="Attach files"
          title="Attach files, or paste an image"
          onClick={() => fileRef.current?.click()}
          className={cn(ROUND_BUTTON, 'text-muted-foreground hover:bg-glass-active hover:text-foreground')}
        >
          <Paperclip className="size-4" strokeWidth={1.75} />
        </button>
        <textarea
          ref={ref}
          value={text}
          rows={1}
          placeholder={working ? 'Send a follow-up' : 'Message the agent, or / for skills'}
          aria-label="Message"
          aria-autocomplete="list"
          aria-controls={menuOpen ? menuId : undefined}
          aria-activedescendant={menuOpen ? `${menuId}-${index}` : undefined}
          onChange={(e) => type(e.target.value, e.target.selectionStart)}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            if (e.clipboardData.files.length === 0) return
            e.preventDefault()
            attach([...e.clipboardData.files])
          }}
          className="scrollbar-sleek min-h-9 flex-1 resize-none rounded-[10px] border border-glass-border bg-glass px-3 py-2 text-[13px] outline-none placeholder:text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        />
        {working && (
          <button type="button" aria-label="Stop" title="Stop" onClick={onInterrupt} className={cn(ROUND_BUTTON, 'bg-glass-active hover:bg-glass')}>
            <Square className="size-3.5 fill-current" strokeWidth={2} />
          </button>
        )}
        <button
          type="button"
          aria-label="Send"
          disabled={!ready}
          onClick={send}
          className={cn(ROUND_BUTTON, 'bg-glass-active', !ready && 'opacity-40')}
        >
          <ArrowUp className="size-4" strokeWidth={2} />
        </button>
      </div>
    </div>
  )
}
