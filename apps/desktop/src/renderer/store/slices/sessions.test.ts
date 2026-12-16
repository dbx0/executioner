import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useApp } from '../create.js'
import type { OpenEngagement } from '../types.js'

vi.mock('../../lib/monaco-setup.js', () => ({
  monaco: { editor: { getModel: () => null }, Uri: { parse: (v: string) => v } },
}))

let nextTerminal = 0
/** Answers like an engine that can chat with every agent but `downgrade`. */
let downgrade = ''
const post = vi.fn(async (_url: string, spec: { agent?: string; mode?: string }) => {
  nextTerminal += 1
  return { data: { id: `t${nextTerminal}`, mode: spec.agent === downgrade ? 'terminal' : spec.mode } }
})
const del = vi.fn(async () => ({ data: {} }))

function seed(): void {
  nextTerminal = 0
  downgrade = ''
  post.mockClear()
  del.mockClear()
  const engagement = {
    root: '/r',
    name: 'r',
    connection: {} as OpenEngagement['connection'],
    client: { post, delete: del } as unknown as OpenEngagement['client'],
    sessions: [],
    activeSessionId: null,
    sessionState: {},
    subagents: {},
    files: [],
    browsers: [],
    browserActivity: {},
    browserAsks: {},
    activeTab: null,
    tabMeta: {},
    editorDrafts: {},
    diskBaselines: {},
    externalMutation: {},
    layouts: [],
    activeLayoutId: null,
  } satisfies OpenEngagement
  useApp.setState({
    open: [engagement],
    activeRoot: '/r',
    client: engagement.client,
    sessions: [],
    activeSessionId: null,
    sessionState: {},
    subagents: {},
    files: [],
    activeTab: null,
    tabMeta: {},
    layouts: [],
    activeLayoutId: null,
  })
}

const state = () => useApp.getState()

beforeEach(seed)

describe('session mode', () => {
  it('opens every chat agent as a chat when that is the preference, and nothing else', async () => {
    useApp.setState({ interactionMode: 'chat' })
    for (const agent of ['claude', 'codex', 'opencode', 'gemini', 'cursor', 'claude-team:x', 'opencode-team:x']) await state().createSession({ agent })
    await state().createSession({ kind: 'shell' })
    expect(state().sessions.map((s) => [s.agent, s.mode])).toEqual([
      ['claude', 'chat'],
      ['codex', 'chat'],
      ['opencode', 'chat'],
      ['gemini', 'chat'],
      ['cursor', 'terminal'],
      ['claude-team:x', 'chat'],
      ['opencode-team:x', 'chat'],
      ['shell', undefined],
    ])
    expect(state().sessions[6]?.label).toBe('opencode team 7')
  })

  it('follows the engine when it opens a terminal instead', async () => {
    downgrade = 'codex'
    await state().createSession({ agent: 'codex' }, { mode: 'chat' })
    expect(state().sessions[0]?.mode).toBe('terminal')
  })

  it('goes to the tab of a past session, or opens one that continues it', async () => {
    const past = { id: 'conv', agent: 'codex', chat: true, title: 'scan the host' }
    await state().openPastSession(past)
    expect(post).toHaveBeenLastCalledWith('/terminals', { agent: 'codex', resume: 'conv', mode: 'chat' })
    expect(state().sessions[0]).toMatchObject({ id: 't1', resume: 'conv', title: 'scan the host', mode: 'chat' })

    await state().createSession({ kind: 'shell' })
    useApp.setState({ activeView: 'settings' })
    await state().openPastSession(past)
    expect(state().sessions).toHaveLength(2)
    expect(state().activeSessionId).toBe('t1')
    expect(state().activeView).toBe('terminals')

    // A terminal's conversation opens the way the operator likes new ones to.
    useApp.setState({ interactionMode: 'terminal' })
    await state().openPastSession({ ...past, id: 'other', agent: 'claude', chat: false })
    expect(state().sessions.at(-1)?.mode).toBe('terminal')
  })

  it('ends the agent when a chat is closed, and only then', async () => {
    await state().createSession({ agent: 'claude' }, { mode: 'chat' })
    await state().createSession({ agent: 'claude' }, { mode: 'terminal' })
    state().closeSession('t1')
    state().closeSession('t2')
    expect(del.mock.calls).toEqual([['/terminals/t1/chat']])
  })
})
