import { describe, expect, it, vi } from 'vitest'
import { listAgentModels, parseModelLines, type ModelProbe } from './agent-models.js'

const answer =
  (out: string | null): ModelProbe =>
  () =>
    Promise.resolve(out)

describe('agent-models', () => {
  it('parses model lines, dropping blanks/comments/garbage and de-duping', () => {
    const out = 'anthropic/claude-3-5-sonnet\n# a comment\n\nopenai/gpt-4o\nanthropic/claude-3-5-sonnet\nnot a model line'
    expect(parseModelLines(out)).toEqual(['anthropic/claude-3-5-sonnet', 'openai/gpt-4o'])
  })

  it('reads Claude’s models, by name and version, from its handshake', async () => {
    const models = [
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', supportedEffortLevels: ['low', 'max'] },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work', supportedEffortLevels: ['low', 'max'] },
      { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: '' },
    ]
    const out = ['{"type":"system"}', 'noise', JSON.stringify({ type: 'control_response', response: { response: { models } } })].join('\n')
    expect(await listAgentModels('claude', answer(out))).toEqual({
      agent: 'claude',
      models: [
        { id: 'opus', label: 'Opus 5.5', detail: 'For complex work', resolves: 'claude-opus-5-5', efforts: ['low', 'max'] },
        { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] },
      ],
      defaultEfforts: ['low', 'max'],
      source: 'cli',
    })
  })

  it('falls back to Claude’s aliases when its CLI does not answer', async () => {
    const result = await listAgentModels('claude', answer(null))
    expect(result.source).toBe('known')
    expect(result.models.map((m) => m.id)).toEqual(['opus', 'fable', 'sonnet', 'haiku'])
  })

  it('lists the models Codex shows in its own picker', async () => {
    const models = [
      { slug: 'b', display_name: 'B', visibility: 'list', priority: 2 },
      { slug: 'h', visibility: 'hide', priority: 0 },
      { slug: 'a', display_name: 'A', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
    ]
    expect(await listAgentModels('codex', answer(JSON.stringify({ models })))).toMatchObject({
      models: [{ id: 'a', label: 'A', efforts: ['low', 'high'] }, { id: 'b', label: 'B', efforts: [] }],
      defaultEfforts: ['low', 'high'],
    })
    expect(await listAgentModels('codex', answer('not json'))).toMatchObject({ models: [], source: 'none' })
  })

  it('lists opencode’s chat models with their variants, or just ids from an older CLI', async () => {
    const data = [
      { id: '~x/y', providerID: 'openrouter', name: 'Y', type: 'chat', enabled: true, variants: [{ id: 'low' }] },
      { id: 'free', providerID: 'opencode' },
      { id: 'off', providerID: 'p', enabled: false },
      { id: 'voice', providerID: 'p', type: 'speech' },
    ]
    expect((await listAgentModels('opencode', answer(JSON.stringify({ data })))).models).toEqual([
      { id: 'openrouter/~x/y', label: 'Y', group: ['openrouter', 'x'], efforts: ['low'] },
      { id: 'opencode/free', label: 'free', group: ['opencode'], efforts: [] },
    ])
    const old: ModelProbe = (_program, args) => Promise.resolve(args[0] === 'models' ? 'anthropic/x\n' : '<!doctype html>')
    expect((await listAgentModels('opencode', old)).models).toEqual([{ id: 'anthropic/x', label: 'anthropic/x', group: ['anthropic'], efforts: [] }])
  })

  it('folds Antigravity’s one line per effort into one model', async () => {
    const out = 'Fetching available models...\ng-4-high\tG 4 (High)\ng-4-xhigh\tG 4 (XHigh)\ng-4-low\tG 4 (Low)\norchestrator\tOrchestrator (Carbon)\n'
    expect((await listAgentModels('antigravity', answer(out))).models).toEqual([
      { id: 'g-4', label: 'G 4', efforts: ['low', 'high', 'xhigh'] },
      { id: 'orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
    ])
  })

  it('names the two models dsh ships with, and their efforts, without asking the CLI', async () => {
    const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const probe = vi.fn(answer(null))
    expect(await listAgentModels('dsh', probe)).toEqual({
      agent: 'dsh',
      models: [
        { id: 'deepseek-official/deepseek-flash', label: 'deepseek-flash', efforts },
        { id: 'deepseek-official/deepseek-v4-pro', label: 'deepseek-v4-pro', efforts },
      ],
      defaultEfforts: efforts,
      source: 'known',
    })
    expect(probe).not.toHaveBeenCalled()
  })

  it('returns no models for agents that cannot be enumerated', async () => {
    expect(await listAgentModels('gemini', answer(null))).toEqual({ agent: 'gemini', models: [], defaultEfforts: [], source: 'none' })
  })
})
