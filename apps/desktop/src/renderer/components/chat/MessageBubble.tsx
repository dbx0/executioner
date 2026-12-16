import type { JSX } from 'react'
import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ChatMessage } from '@exe/pty'
import { AgentIcon } from '../brand/AgentIcon.js'
import { AttachmentChip } from './AttachmentChip.js'
import { ThinkingBlock } from './ThinkingBlock.js'
import { ToolCallCard } from './ToolCallCard.js'
import { cn } from '../../lib/utils.js'

const CODE_INLINE = 'rounded-[5px] bg-glass-active px-1 py-0.5 font-mono text-[12px]'

/** Defined once so the renderer's component map is not rebuilt on every render. */
const MD_COMPONENTS: Components = {
  p: ({ children }) => <p className="mb-2 break-words last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="mb-2 list-disc pl-4 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="mb-2 list-decimal pl-4 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="mb-0.5 break-words">{children}</li>,
  h1: ({ children }) => <h1 className="mb-1 mt-1 text-[14px] font-semibold">{children}</h1>,
  h2: ({ children }) => <h2 className="mb-1 mt-1 text-[13.5px] font-semibold">{children}</h2>,
  h3: ({ children }) => <h3 className="mb-1 mt-1 text-[13px] font-semibold">{children}</h3>,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  a: ({ children, href }) => (
    <a href={href} className="underline underline-offset-2" target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
  blockquote: ({ children }) => <blockquote className="mb-2 border-l-2 border-glass-border pl-2 text-muted-foreground">{children}</blockquote>,
  table: ({ children }) => (
    <div className="scrollbar-sleek mb-2 overflow-x-auto rounded-[10px] border border-glass-border last:mb-0">
      <table className="w-full border-collapse text-[12px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-glass-active">{children}</thead>,
  // `style` carries the column alignment written in the markdown.
  th: ({ children, style }) => <th style={style} className="whitespace-nowrap px-2.5 py-1.5 text-left font-semibold">{children}</th>,
  td: ({ children, style }) => <td style={style} className="border-t border-glass-border px-2.5 py-1.5 align-top">{children}</td>,
  code: ({ className, children }) =>
    className?.startsWith('language-') ? <code className="font-mono text-[12px]">{children}</code> : <code className={CODE_INLINE}>{children}</code>,
  pre: ({ children }) => (
    <pre className="scrollbar-sleek mb-2 overflow-x-auto rounded-[10px] border border-glass-border bg-background p-2 text-[12px] last:mb-0">{children}</pre>
  ),
}

const REMARK_PLUGINS = [remarkGfm]

function relativeTime(ts: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000))
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

/** One chat message: its reasoning or files, a bubble for the text, then its tool calls as cards. */
export const MessageBubble = memo(function MessageBubble({ message, agent }: { message: ChatMessage; agent: string }): JSX.Element {
  if (message.role === 'system') {
    return (
      <div role="alert" className="whitespace-pre-wrap break-words rounded-[10px] border border-glass-border px-3 py-2 text-xs text-destructive">
        {message.text}
      </div>
    )
  }
  const user = message.role === 'user'
  const hasText = message.text.trim() !== ''
  return (
    <div className={cn('flex flex-col gap-2', user ? 'items-end' : 'items-start')}>
      {message.thinking !== undefined && message.thinking.trim() !== '' && <ThinkingBlock text={message.thinking} />}
      {message.attachments !== undefined && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-2">
          {message.attachments.map((a) => (
            <AttachmentChip key={a.id} name={a.name} attachment={a} />
          ))}
        </div>
      )}
      {hasText && (
        <div className={cn('flex max-w-[85%] gap-2', user && 'flex-row-reverse')}>
          {!user && <AgentIcon agent={agent} className="mt-1 size-4 shrink-0" />}
          <div className={cn('min-w-0 rounded-[14px] px-3 py-2 text-[13px] leading-relaxed', user ? 'bg-glass-active' : 'bg-glass')}>
            {user ? (
              <p className="whitespace-pre-wrap break-words">{message.text}</p>
            ) : (
              <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>
                {message.text}
              </ReactMarkdown>
            )}
            <div className="mt-1 text-[11px] text-muted-foreground">{relativeTime(message.createdAt)}</div>
          </div>
        </div>
      )}
      {message.tools.length > 0 && (
        <div className="flex w-full max-w-[85%] flex-col gap-1.5 pl-6">
          {message.tools.map((t) => (
            <ToolCallCard key={t.id} tool={t} />
          ))}
        </div>
      )}
    </div>
  )
})
