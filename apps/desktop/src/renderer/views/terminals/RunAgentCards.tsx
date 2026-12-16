import type { JSX } from 'react'
import { useEffect, useId, useState } from 'react'
import { useApp } from '../../store.js'
import { AgentIcon } from '../../components/brand/AgentIcon.js'
import { isTeamSavedAgent, savedAgentsApi, type SavedAgent } from '../../api/saved-agents.js'
import { RunAgentModal } from '../../components/modals/RunAgentModal.js'

/**
 * What the empty workspace offers to run: the user's saved agents as cards, with
 * the teams in a group of their own. Clicking a card opens the run modal
 * (multi-target + connectivity), then starts a primed session.
 */
export function RunAgentCards(): JSX.Element | null {
  const client = useApp((s) => s.client)
  const [agents, setAgents] = useState<SavedAgent[]>([])
  const [runFor, setRunFor] = useState<SavedAgent | null>(null)

  useEffect(() => {
    if (client === null) return
    let alive = true
    void savedAgentsApi(client)
      .list()
      .then((list) => alive && setAgents(list))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [client])

  if (agents.length === 0) return null

  const teams = agents.filter(isTeamSavedAgent)
  const solo = agents.filter((a) => !isTeamSavedAgent(a))

  return (
    <div className="mt-6 flex w-full max-w-[680px] flex-col gap-5 px-4">
      {solo.length > 0 && <CardGroup title="Run an agent" agents={solo} onRun={setRunFor} />}
      {teams.length > 0 && <CardGroup title="Run a team" agents={teams} onRun={setRunFor} />}
      {runFor !== null && <RunAgentModal agent={runFor} onClose={() => setRunFor(null)} />}
    </div>
  )
}

function CardGroup({ title, agents, onRun }: { title: string; agents: SavedAgent[]; onRun: (agent: SavedAgent) => void }): JSX.Element {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="mb-2 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        {title}
      </h3>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2.5">
        {agents.map((a) => (
          <button
            key={a.id}
            type="button"
            onClick={() => onRun(a)}
            className="glass-panel flex min-h-[72px] flex-col gap-1.5 p-3 text-left outline-none transition-colors hover:bg-glass-strong focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <div className="flex items-center gap-2">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-glass-strong">
                <AgentIcon agent={a.agent} className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{a.name}</span>
            </div>
            <p className="line-clamp-2 text-[11px] text-muted-foreground">{a.description}</p>
          </button>
        ))}
      </div>
    </section>
  )
}
