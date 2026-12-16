import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import type { AxiosInstance } from 'axios'
import { Command } from 'cmdk'
import { Check, ChevronDown, ChevronRight } from 'lucide-react'
import type { ChatModelState } from '@exe/pty'
import { useApp } from '../../store.js'
import { agentModelsApi, type AgentModel, type AgentModelsResult } from '../../api/agent-models.js'
import { groupKeys, modelRows } from '../../lib/model-tree.js'
import { cn } from '../../lib/utils.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu.js'
import { Spinner } from '../ui/spinner.js'
import { EffortSlider, effortLabel } from './EffortSlider.js'

const ITEM = 'flex cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-[13px] data-[selected=true]:bg-glass-strong'

/** Providers whose own spelling is not just their id. */
const GROUP_NAMES: Record<string, string> = { openrouter: 'OpenRouter', opencode: 'OpenCode' }
const groupName = (id: string): string => GROUP_NAMES[id] ?? id

/** How far each level of the list sits from the edge. A model lines up with the name of its group, past the arrow. */
const GROUP_INDENT = ['pl-2.5', 'pl-6']
const MODEL_INDENT = ['pl-2.5', 'pl-8', 'pl-[46px]']

/** Listing models starts the agent's CLI, so each agent is asked once. */
const lists = new Map<string, Promise<AgentModelsResult>>()

function listModels(client: AxiosInstance, cli: string): Promise<AgentModelsResult> {
  const known = lists.get(cli)
  if (known !== undefined) return known
  const asked = agentModelsApi(client).list(cli)
  lists.set(cli, asked)
  // An empty or failed answer is asked for again next time: the CLI may have just been installed or signed in.
  asked.then(
    (r) => r.models.length === 0 && lists.delete(cli),
    () => lists.delete(cli),
  )
  return asked
}

const Selected = (): JSX.Element => <Check className="ml-auto size-3.5 shrink-0" strokeWidth={2} />

/**
 * The chat's model and how hard it thinks, in one small panel: the model's name
 * over an effort slider. The name opens the list of models, and picking one
 * comes back to the panel, where its effort can be set. A pick applies from the
 * next message. The search box also takes a model id that is not in the list,
 * since some agents cannot list theirs.
 */
export function ModelPicker({
  cli,
  model,
  onSelect,
}: {
  /** The agent CLI whose models these are; for a team, its lead's. */
  cli: string
  model: ChatModelState
  onSelect: (model: string | null, effort: string | null) => void
}): JSX.Element {
  const client = useApp((s) => s.client)
  const [listing, setListing] = useState(false)
  const [query, setQuery] = useState('')
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set())
  const [result, setResult] = useState<AgentModelsResult>()

  // Asked for up front, not on open: the effort levels depend on it.
  useEffect(() => {
    if (client === null) return
    let live = true
    listModels(client, cli).then(
      (r) => live && setResult(r),
      () => live && setResult({ agent: cli, models: [], defaultEfforts: [], source: 'none' }),
    )
    return () => {
      live = false
    }
  }, [client, cli])

  const find = (id: string): AgentModel | undefined => result?.models.find((m) => m.id === id) ?? result?.models.find((m) => m.resolves === id)
  const label = (id: string): string => find(id)?.label ?? id
  const effortsOf = (id: string | null): string[] => (id === null ? result?.defaultEfforts : find(id)?.efforts) ?? []
  const choose = (id: string | null): void => {
    // Keep the effort when the new model has that level too.
    onSelect(id, model.effort !== null && effortsOf(id).includes(model.effort) ? model.effort : null)
    setListing(false)
  }
  const toggle = (key: string): void =>
    setOpenGroups((g) => {
      const next = new Set(g)
      if (!next.delete(key)) next.add(key)
      return next
    })
  const typed = query.trim()
  const all = result?.models ?? []
  // A search looks through every group, so it leaves them behind.
  const rows = typed === '' ? modelRows(all, openGroups) : all.map((m) => ({ kind: 'model' as const, model: m, depth: 0 }))
  const current = model.selected ?? model.using
  const efforts = effortsOf(model.selected)

  const name = current === null ? 'Default model' : label(current)

  return (
    <DropdownMenu onOpenChange={() => setListing(false)}>
      <DropdownMenuTrigger
        aria-label="Model"
        title="Model and effort for the next message"
        className="flex min-w-0 max-w-72 items-center gap-1.5 rounded-control px-2 py-1 text-foreground outline-none hover:bg-glass-active focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <span className="truncate">{name}</span>
        {model.effort !== null && <span className="shrink-0 text-muted-foreground">{effortLabel(model.effort)}</span>}
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={2} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
        {/* The menu would otherwise take letters and arrows as moves between its rows. Escape is left to it. */}
        <div onKeyDown={(e) => e.key !== 'Escape' && e.stopPropagation()}>
          {listing ? (
            <Command loop label="Models">
              <Command.Input
                autoFocus
                value={query}
                onValueChange={setQuery}
                placeholder="Search or type a model id"
                className="mb-1 h-8 w-full border-b border-glass-border bg-transparent px-2.5 text-[13px] outline-none placeholder:text-muted-foreground"
              />
              <Command.List className="scrollbar-sleek max-h-80 overflow-y-auto">
                <Command.Item value="default model" onSelect={() => choose(null)} className={ITEM}>
                  <span className="shrink-0">Default</span>
                  {model.selected === null && model.using !== null && <span className="truncate text-xs text-muted-foreground">{label(model.using)}</span>}
                  {model.selected === null && <Selected />}
                </Command.Item>
                {result === undefined && (
                  <div role="status" className="flex items-center gap-2 px-2.5 py-1.5 text-xs text-muted-foreground">
                    <Spinner size="sm" />
                    Loading models
                  </div>
                )}
                {rows.map((row) => {
                  if (row.kind === 'group') {
                    return (
                      <Command.Item
                        key={`group ${row.key}`}
                        value={`group ${row.key}`}
                        aria-expanded={row.open}
                        onSelect={() => toggle(row.key)}
                        className={cn(ITEM, GROUP_INDENT[row.depth])}
                      >
                        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', row.open && 'rotate-90')} strokeWidth={2} />
                        <span className="truncate">{groupName(row.name)}</span>
                        <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{row.count}</span>
                      </Command.Item>
                    )
                  }
                  const m = row.model
                  const detail = m.detail ?? (typed === '' ? undefined : m.group?.map(groupName).join(' / '))
                  return (
                    <Command.Item key={m.id} value={m.id} keywords={[m.label]} title={m.resolves ?? m.id} onSelect={() => choose(m.id)} className={cn(ITEM, MODEL_INDENT[row.depth])}>
                      <span className={cn('truncate', detail !== undefined && 'max-w-[75%] shrink-0')}>{m.label}</span>
                      {detail !== undefined && <span className="truncate text-xs text-muted-foreground">{detail}</span>}
                      {model.selected === m.id && <Selected />}
                    </Command.Item>
                  )
                })}
                {typed !== '' && result?.models.some((m) => m.id === typed) !== true && (
                  <Command.Item value={typed} onSelect={() => choose(typed)} className={ITEM}>
                    <span className="truncate">Use “{typed}”</span>
                  </Command.Item>
                )}
              </Command.List>
            </Command>
          ) : (
            <>
              <button
                type="button"
                autoFocus
                aria-label={`Change model, ${name}`}
                onClick={() => {
                  setQuery('')
                  // Show where the chat's model is without folding anything the operator opened.
                  const chosen = model.selected === null ? undefined : find(model.selected)
                  if (chosen !== undefined) setOpenGroups((g) => new Set([...g, ...groupKeys(chosen)]))
                  setListing(true)
                }}
                className="flex w-full items-center gap-2 rounded-[9px] px-2.5 py-2 text-left text-[13px] font-medium outline-none hover:bg-glass-strong focus-visible:bg-glass-strong"
              >
                <span className="truncate">{name}</span>
                <ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground" strokeWidth={2} />
              </button>
              {efforts.length > 0 && <EffortSlider efforts={efforts} value={model.effort} onChange={(effort) => onSelect(model.selected, effort)} />}
            </>
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
