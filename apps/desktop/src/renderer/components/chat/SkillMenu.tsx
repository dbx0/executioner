import type { JSX } from 'react'
import { useEffect, useRef } from 'react'
import type { ChatSkill } from '../../api/chats.js'
import { cn } from '../../lib/utils.js'
import { POPOVER_SURFACE } from '../ui/surface.js'

/** The skills matching what is typed after `/`. The composer keeps the focus and drives `active`. */
export function SkillMenu({
  id,
  skills,
  active,
  onPick,
}: {
  id: string
  skills: readonly ChatSkill[]
  active: number
  onPick: (skill: ChatSkill) => void
}): JSX.Element {
  const activeRef = useRef<HTMLLIElement>(null)
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <ul
      id={id}
      role="listbox"
      aria-label="Skills"
      className={cn(POPOVER_SURFACE, 'scrollbar-sleek absolute bottom-full left-3 right-3 z-20 mb-1 max-h-64 overflow-y-auto p-1')}
    >
      {skills.map((skill, i) => (
        <li
          key={skill.name}
          id={`${id}-${i}`}
          ref={i === active ? activeRef : undefined}
          role="option"
          aria-selected={i === active}
          // Keeps the focus, and with it the caret, in the composer.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onPick(skill)}
          className={cn('flex cursor-pointer items-baseline gap-2 rounded-[9px] px-2.5 py-1.5 text-[13px] hover:bg-glass-strong', i === active && 'bg-glass-strong')}
        >
          <span className="shrink-0 font-mono text-[12px]">/{skill.name}</span>
          <span className="truncate text-xs text-muted-foreground">{skill.description}</span>
        </li>
      ))}
    </ul>
  )
}
