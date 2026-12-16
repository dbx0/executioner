import { terminalsApi } from '../../api/terminals.js'
import { isTeamAgentString, teamBaseOf } from '../../api/saved-agents.js'
import { isChatAgent } from '../../lib/chat-agents.js'
import { errorFields, rlog } from '../../lib/log.js'
import type { TerminalSpec } from '../../api/terminals.js'
import type { AppState, InteractionMode, Session } from '../types.js'
import type { SliceCtx } from './context.js'
import { dropItem, healLayouts, placeItem, relayout } from './layouts.js'

const pulseTimers = new Map<string, ReturnType<typeof setTimeout>>()
const lastActivityAt = new Map<string, number>()
/** Continuous output within this gap counts as the agent actively streaming. */
const STREAM_GAP_MS = 450
/** Drop back to idle after this much quiet. */
const IDLE_AFTER_MS = 1000

/** Agent/terminal sessions: create, close, select, and the idle/working pulse. */
export function createSessionsSlice(ctx: SliceCtx): Pick<AppState, 'createSession' | 'openPastSession' | 'updateSessionResume' | 'updateSessionModel' | 'closeSession' | 'setActiveSession' | 'pulseSession'> {
  const { set, get, patchActive, persistSessions, persistTabMeta } = ctx

  return {
    createSession: async (spec, opts) => {
      const client = get().client
      if (client === null) return
      const agent = 'agent' in spec ? spec.agent : 'shell'
      const wanted: InteractionMode = isChatAgent(agent) ? (opts?.mode ?? get().interactionMode) : 'terminal'
      const finalSpec: TerminalSpec = 'agent' in spec ? { ...spec, mode: wanted } : spec
      try {
        const { id, mode = 'terminal' } = await terminalsApi(client).create(finalSpec)
        const n = get().sessions.length + 1
        const label =
          agent === 'shell' ? `terminal ${n}` : isTeamAgentString(agent) ? `${teamBaseOf(agent)} team ${n}` : `${agent} ${n}`
        const session: Session = { id, label, agent }
        if (agent !== 'shell') session.mode = mode
        if ('agent' in spec && spec.resume !== undefined) session.resume = spec.resume
        if (opts?.title !== undefined) session.title = opts.title
        patchActive((e) =>
          relayout(e, (x) =>
            placeItem(
              { ...x, sessions: [...x.sessions.filter((s) => s.id !== id), session], activeSessionId: id },
              { kind: 'terminal', id },
              opts?.into,
            ),
          ),
        )
        persistSessions(get().activeRoot)
        set({ activeView: 'terminals' })
      } catch (e) {
        set({ error: (e as Error).message })
      }
    },

    openPastSession: async ({ id, agent, chat, title }) => {
      const open = get().sessions.find((s) => s.resume === id)
      if (open === undefined) {
        await get().createSession({ agent, resume: id }, { title: title.slice(0, 60), ...(chat ? { mode: 'chat' } : {}) })
        return
      }
      get().setActiveSession(open.id)
      set({ activeView: 'terminals' })
    },

    // ChatPane reports the agent's session id so a restart can resume it.
    updateSessionResume: (sessionId, resumeId) => {
      if (resumeId === '') return
      let changed = false
      patchActive((e) => ({
        ...e,
        sessions: e.sessions.map((s) => {
          if (s.id !== sessionId || s.resume === resumeId) return s
          changed = true
          return { ...s, resume: resumeId }
        }),
      }))
      if (changed) persistSessions(get().activeRoot)
    },

    // The model is the engine's to keep; this copy is what a restart starts the chat on.
    updateSessionModel: (sessionId, model, effort) => {
      const current = get().sessions.find((s) => s.id === sessionId)
      if (current === undefined || ((current.model ?? null) === model && (current.effort ?? null) === effort)) return
      patchActive((e) => ({
        ...e,
        sessions: e.sessions.map((s) => {
          if (s.id !== sessionId) return s
          const { model: _model, effort: _effort, ...rest } = s
          return { ...rest, ...(model === null ? {} : { model }), ...(effort === null ? {} : { effort }) }
        }),
      }))
      persistSessions(get().activeRoot)
    },

    // Only a user-initiated close removes a session from the persisted set, so
    // it does not come back on the next restart.
    closeSession: (id) => {
      const { client, sessions: open } = get()
      if (client !== null && open.some((s) => s.id === id && s.mode === 'chat')) {
        terminalsApi(client)
          .closeChat(id)
          .catch((e: unknown) => rlog.warn('sessions', 'Could not close the chat', errorFields(e)))
      }
      patchActive((e0) => {
        const e = healLayouts(e0)
        const sessions = e.sessions.filter((x) => x.id !== id)
        const { [id]: _drop, ...rest } = e.sessionState
        const activeSessionId =
          e.activeSessionId === id ? (sessions[sessions.length - 1]?.id ?? null) : e.activeSessionId
        // The pane goes with the session; the layout code picks what to show next.
        return relayout({ ...e, sessions, sessionState: rest, activeSessionId }, (x) =>
          dropItem(x, { kind: 'terminal', id }),
        )
      })
      persistSessions(get().activeRoot)
      persistTabMeta(get().activeRoot)
    },

    setActiveSession: (id) => get().setActiveTab({ kind: 'terminal', id }),

    pulseSession: (id) => {
      const now = Date.now()
      const prev = lastActivityAt.get(id)
      lastActivityAt.set(id, now)
      // Only sustained/continuous output (a real stream) counts as "working";
      // an isolated TUI repaint after a gap is ignored so an idle agent does
      // not flash.
      if (prev !== undefined && now - prev < STREAM_GAP_MS) {
        patchActive((e) => (e.sessionState[id] === 'working' ? e : { ...e, sessionState: { ...e.sessionState, [id]: 'working' } }))
      }
      const existing = pulseTimers.get(id)
      if (existing !== undefined) clearTimeout(existing)
      pulseTimers.set(
        id,
        setTimeout(() => {
          pulseTimers.delete(id)
          lastActivityAt.delete(id)
          patchActive((e) => ({ ...e, sessionState: { ...e.sessionState, [id]: 'idle' } }))
        }, IDLE_AFTER_MS),
      )
    },
  }
}
