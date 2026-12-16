import { expect, it } from 'vitest'
import type { AgentModel } from '../api/agent-models.js'
import { groupKeys, modelRows } from './model-tree.js'

const model = (id: string, group?: string[]): AgentModel => ({ id, label: id, efforts: [], ...(group === undefined ? {} : { group }) })
const models = [model('r/o/1', ['router', 'openai']), model('free', ['opencode']), model('r/a/1', ['router', 'anthropic']), model('r/o/2', ['router', 'openai'])]
const show = (open: string[]) =>
  modelRows(models, new Set(open)).map((r) => ' '.repeat(r.depth) + (r.kind === 'group' ? `${r.name} ${r.count}` : r.model.id))

it('shows only what is open, one level at a time', () => {
  expect(show([])).toEqual(['opencode 1', 'router 3'])
  expect(show(['router', 'router/openai'])).toEqual(['opencode 1', 'router 3', ' anthropic 1', ' openai 2', '  r/o/1', '  r/o/2'])
  // A maker left open stays out of sight while its provider is closed.
  expect(show(['router/openai'])).toEqual(['opencode 1', 'router 3'])
})

it('lists models without a provider plainly', () => {
  expect(modelRows([model('a'), model('b')], new Set())).toEqual([
    { kind: 'model', model: model('a'), depth: 0 },
    { kind: 'model', model: model('b'), depth: 0 },
  ])
})

it('names every group that leads to a model', () => {
  expect(groupKeys(models[0]!)).toEqual(['router', 'router/openai'])
  expect(groupKeys(model('a'))).toEqual([])
})
