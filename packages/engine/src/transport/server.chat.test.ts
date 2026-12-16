import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createProject, type Project } from '@exe/project'
import { NodeRegistry, loadManifests, bundledManifestsDir } from '@exe/nodes'
import type { ChatSession, PtyRegistry } from '@exe/pty'
import { createApp } from './server.js'
import { EventBus } from './events.js'
import { AgentTokenRegistry } from './agent-tokens.js'
import { Executor } from '../execution/executor.js'

const TOKEN = 'master-token-master-token-master-tok'

let dir: string
let project: Project
let creates: string[]
let chatSessions: Map<string, ChatSession>
let agentTokens: AgentTokenRegistry
let app: ReturnType<typeof createApp>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exe-chat-wiring-'))
  project = createProject(dir, { name: 'test' })
  creates = []
  chatSessions = new Map()
  agentTokens = new AgentTokenRegistry()
  const pty = {
    create: (_id: string, o: { command: string }) => {
      creates.push(o.command)
      return { onData: () => {}, onExit: () => {}, kill: () => {} }
    },
  }
  const bus = new EventBus()
  app = createApp({
    project,
    token: TOKEN,
    bus,
    registry: new NodeRegistry(loadManifests(bundledManifestsDir())),
    executor: new Executor(project, bus),
    ptyRegistry: pty as unknown as PtyRegistry,
    chatSessions,
    connection: { port: 4100, token: TOKEN },
    agentTokens,
  })
})

afterEach(() => {
  project.close()
  rmSync(dir, { recursive: true, force: true })
})

async function post(body: unknown): Promise<{ id: string; mode?: string }> {
  const res = await app.request('/api/terminals', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return (await res.json()) as { id: string; mode?: string }
}

describe('POST /terminals with mode chat', () => {
  it.each(['claude', 'codex', 'opencode', 'gemini', 'antigravity', 'notholy', 'claude-team', 'opencode-team:x'])('opens a chat for %s without spawning a pty or holding a token', async (agent) => {
    const out = await post({ agent, mode: 'chat' })
    expect(out.mode).toBe('chat')
    expect(chatSessions.has(out.id)).toBe(true)
    expect(creates).toEqual([])
    expect(agentTokens.size).toBe(0)
  })

  it.each(['cursor', 'hermes'])('opens %s as a terminal instead', async (agent) => {
    const out = await post({ agent, mode: 'chat' })
    expect(out.mode).toBe('terminal')
    expect(chatSessions.size).toBe(0)
    expect(creates).toHaveLength(1)
  })

  it('brings the conversation back under the new id when resumed', async () => {
    project.chats.save('before-restart', { id: 'm', role: 'assistant', text: 'hello', tools: [], createdAt: 1 })
    project.chats.setResume('before-restart', 'conv', 'claude')
    const out = await post({ agent: 'claude', mode: 'chat', resume: 'conv' })
    expect(chatSessions.get(out.id)?.resumeId).toBe('conv')
    expect(project.chats.history(out.id).map((m) => m.text)).toEqual(['hello'])
  })

  it('hands back the chat that is still open when the window reloads', async () => {
    const first = await post({ agent: 'claude', mode: 'chat', resume: 'conv' })
    project.chats.save(first.id, { id: 'm', role: 'assistant', text: 'hello', tools: [], createdAt: 1 })
    const again = await post({ agent: 'claude', mode: 'chat', resume: 'conv' })
    expect(again).toEqual({ id: first.id, mode: 'chat' })
    expect(chatSessions.size).toBe(1)
    expect(project.chats.history(again.id)).toHaveLength(1)
  })

  it('ends when the chat is closed', async () => {
    const out = await post({ agent: 'claude', mode: 'chat' })
    await app.request(`/api/terminals/${out.id}/chat`, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } })
    expect(chatSessions.has(out.id)).toBe(false)
  })
})
