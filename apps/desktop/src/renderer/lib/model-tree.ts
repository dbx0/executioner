import type { AgentModel } from '../api/agent-models.js'

export type ModelRow =
  | { kind: 'group'; key: string; name: string; depth: number; count: number; open: boolean }
  | { kind: 'model'; model: AgentModel; depth: number }

/** The key of each group on the way to a model, outermost first. */
export function groupKeys(model: AgentModel): string[] {
  return (model.group ?? []).map((_, i, path) => path.slice(0, i + 1).join('/'))
}

/**
 * The model list as rows: each provider, then its makers when it resells
 * several, then the models of the groups that are open. Models with no group
 * come first, in the order given; groups are in alphabetical order.
 */
export function modelRows(models: readonly AgentModel[], open: ReadonlySet<string>, depth = 0, prefix = ''): ModelRow[] {
  const rows: ModelRow[] = []
  const groups = new Map<string, AgentModel[]>()
  for (const model of models) {
    const name = model.group?.[depth]
    if (name === undefined) rows.push({ kind: 'model', model, depth })
    else groups.set(name, [...(groups.get(name) ?? []), model])
  }
  for (const [name, members] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const key = prefix + name
    const isOpen = open.has(key)
    rows.push({ kind: 'group', key, name, depth, count: members.length, open: isOpen })
    if (isOpen) rows.push(...modelRows(members, open, depth + 1, `${key}/`))
  }
  return rows
}
