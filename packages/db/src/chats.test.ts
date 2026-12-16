import { beforeEach, describe, expect, it } from 'vitest'
import { ChatRepository, openDatabase, type StoredChatMessage } from './index.js'

const message = (id: string, over: Partial<StoredChatMessage> = {}): StoredChatMessage => ({
  id,
  role: 'assistant',
  text: id,
  tools: [],
  createdAt: 1,
  ...over,
})

describe('ChatRepository', () => {
  let chats: ChatRepository
  beforeEach(() => {
    chats = new ChatRepository(openDatabase(':memory:'))
  })

  it('keeps messages in order, updating one in place', () => {
    chats.save('s', message('a'))
    const attachments = [{ id: 'f1', name: 'shot.png', image: true }]
    chats.save('s', message('b', { role: 'user', attachments }))
    chats.save('other', message('a'))
    const tools = [{ id: 't', tool: 'Bash', input: '{}', output: '', error: 'no', status: 'error' as const }]
    chats.save('s', message('a', { text: 'longer', thinking: 'hmm', tools }))
    expect(chats.history('s')).toEqual([message('a', { text: 'longer', thinking: 'hmm', tools }), message('b', { role: 'user', attachments })])
    expect(chats.history('unknown')).toEqual([])
  })

  it('moves a resumed conversation to its new chat, stopping calls left running', () => {
    chats.save('old', message('a', { tools: [{ id: 't', tool: 'Bash', input: '{}', output: '', status: 'running' }] }))
    chats.setResume('old', 'conv', 'claude')
    chats.adopt('conv', 'new', 'claude')
    expect(chats.history('old')).toEqual([])
    expect(chats.history('new')[0]?.tools[0]).toMatchObject({ status: 'error', error: 'Stopped' })
    // The new chat can itself be resumed after the next restart.
    chats.adopt('conv', 'newer', 'claude')
    expect(chats.history('newer')).toHaveLength(1)
  })

  it('joins a conversation that was split over several chats, in order', () => {
    chats.save('one', message('a'))
    chats.setResume('one', 'conv', 'claude')
    chats.save('two', message('b'))
    chats.setResume('two', 'conv', 'claude')
    chats.adopt('conv', 'new', 'claude')
    expect(chats.history('new').map((m) => m.id)).toEqual(['a', 'b'])
  })

  it('lists the chats that can be continued, the latest first', () => {
    chats.save('s1', message('a', { role: 'user', text: 'scan it', createdAt: 1 }))
    chats.save('s1', message('b', { createdAt: 5 }))
    chats.setResume('s1', 'conv-1', 'codex')
    chats.save('s2', message('c', { role: 'user', text: 'later', createdAt: 9 }))
    chats.setResume('s2', 'conv-2', 'claude-team:x')
    chats.setResume('empty', 'conv-3', 'claude')
    chats.save('never-answered', message('d', { role: 'user' }))
    expect(chats.list()).toEqual([
      { resumeId: 'conv-2', agent: 'claude-team:x', firstPrompt: 'later', messageCount: 1, modifiedAt: 9 },
      { resumeId: 'conv-1', agent: 'codex', firstPrompt: 'scan it', messageCount: 2, modifiedAt: 5 },
    ])
  })
})
