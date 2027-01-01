import { spawn } from 'node:child_process'
import { Hono } from 'hono'

/**
 * The models an agent can be pinned to, and how hard each can be told to think,
 * as the agent's own CLI reports them:
 *   - claude      → the `initialize` handshake of its streaming mode, which
 *                   lists the account's models without sending a message.
 *   - codex       → `codex debug models` prints its catalog as JSON.
 *   - opencode    → its server's model list, or `opencode models` (ids only).
 *   - antigravity → `agy models` prints `id<tab>name` lines.
 * The rest cannot list theirs, so `models` is empty and the client falls back
 * to a free-text field. `source` says where the list came from.
 */
export interface AgentModel {
  id: string
  label: string
  /** A few words to tell it from the others, when the CLI has them. */
  detail?: string
  /** Who serves it and, when they resell others' models, who made it. Absent when the agent has one provider. */
  group?: string[]
  /** The exact model an alias stands for. */
  resolves?: string
  /** The effort levels it takes, lowest first. Empty when it has none to choose. */
  efforts: string[]
}

export interface AgentModelsResult {
  agent: string
  models: AgentModel[]
  /** The effort levels that can be set while the agent is left on its default model. */
  defaultEfforts: string[]
  source: 'cli' | 'known' | 'none'
}

/** What Claude is known to accept when its CLI cannot be asked. */
const CLAUDE_FALLBACK: AgentModel[] = ['opus', 'fable', 'sonnet', 'haiku'].map((id) => ({
  id,
  label: id.charAt(0).toUpperCase() + id.slice(1),
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
}))

/** The effort levels dsh takes for a model, lowest first. */
const DSH_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * What dsh runs on when its headless profile is left as shipped: DeepSeek's API route on the user's key,
 * whose two models it names `provider/model`. It lists no models from the command line.
 */
const DSH_FALLBACK: AgentModel[] = ['deepseek-flash', 'deepseek-v4-pro'].map((id) => ({ id: `deepseek-official/${id}`, label: id, efforts: DSH_EFFORTS }))

/**
 * Asks Claude for its models. Hooks are off: this is not a session of the
 * user's, and theirs may have effects.
 */
const CLAUDE_ARGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--settings',
  '{"disableAllHooks":true}',
]
const CLAUDE_INITIALIZE = `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`

/** Runs a CLI, with `input` on its stdin when given, and resolves its stdout, or null on any failure/timeout. */
export type ModelProbe = (program: string, args: string[], input?: string) => Promise<string | null>

const PROBE_TIMEOUT_MS = 15_000

const defaultProbe: ModelProbe = (program, args, input) =>
  new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS, windowsHide: true })
    let stdout = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
    child.on('error', () => resolve(null))
    child.on('close', (code) => resolve(code === 0 ? stdout : null))
    child.stdin.on('error', () => undefined)
    child.stdin.end(input)
  })

/** Parse `opencode models` output into model ids (one per line, e.g. provider/model). */
export function parseModelLines(stdout: string): string[] {
  return [
    ...new Set(
      stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '' && !l.startsWith('#') && /^[\w./:-]+$/.test(l)),
    ),
  ]
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

interface ClaudeModel {
  value: string
  resolvedModel?: string
  displayName?: string
  description?: string
  supportedEffortLevels?: string[]
}

function parseClaude(stdout: string): Pick<AgentModelsResult, 'models' | 'defaultEfforts'> {
  for (const line of stdout.split('\n')) {
    const message = parseJson<{ type?: string; response?: { response?: { models?: ClaudeModel[] } } }>(line)
    const models = message?.type === 'control_response' ? message.response?.response?.models : undefined
    if (models === undefined) continue
    return {
      // Its "default" entry is the chat's own default, offered separately.
      models: models
        .filter((m) => m.value !== 'default')
        .map((m) => ({
          id: m.value,
          label: m.displayName ?? m.value,
          ...(m.description === undefined || m.description === '' ? {} : { detail: m.description }),
          ...(m.resolvedModel === undefined ? {} : { resolves: m.resolvedModel }),
          efforts: m.supportedEffortLevels ?? [],
        })),
      defaultEfforts: models.find((m) => m.value === 'default')?.supportedEffortLevels ?? [],
    }
  }
  return { models: [], defaultEfforts: [] }
}

interface CodexModel {
  slug: string
  display_name?: string
  visibility?: string
  priority?: number
  supported_reasoning_levels?: { effort: string }[]
}

/** The models Codex offers in its own picker, in its order. */
function parseCodex(stdout: string): AgentModel[] {
  return (parseJson<{ models?: CodexModel[] }>(stdout)?.models ?? [])
    .filter((m) => m.visibility === 'list')
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
    .map((m) => ({ id: m.slug, label: m.display_name ?? m.slug, efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort) }))
}

interface OpencodeModel {
  id: string
  providerID: string
  name?: string
  type?: string
  enabled?: boolean
  variants?: { id: string }[]
}

/** The group of an opencode model: `openrouter/~anthropic/claude-x` is served by openrouter and made by anthropic. */
function opencodeGroup(id: string): string[] {
  const [provider = '', maker, model] = id.split('/')
  return model === undefined || maker === undefined ? [provider] : [provider, maker.replace(/^~/, '')]
}

function parseOpencode(stdout: string): AgentModel[] {
  return (parseJson<{ data?: OpencodeModel[] }>(stdout)?.data ?? [])
    .filter((m) => m.enabled !== false && (m.type ?? 'chat') === 'chat')
    .map((m) => ({
      id: `${m.providerID}/${m.id}`,
      label: m.name ?? m.id,
      group: opencodeGroup(`${m.providerID}/${m.id}`),
      efforts: (m.variants ?? []).map((v) => v.id),
    }))
}

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** `agy models` lists each model once per effort, as `<model>-<effort><tab><Name> (<Effort>)`; they are folded into one. */
function parseAntigravity(stdout: string): AgentModel[] {
  const models = new Map<string, AgentModel>()
  for (const line of stdout.split('\n')) {
    const [, slug, name] = /^([\w.-]+)\t(.+)$/.exec(line.trim()) ?? []
    if (slug === undefined || name === undefined) continue
    const [, base, effort] = /^(.+)-([a-z]+)$/.exec(slug) ?? []
    const tiered = base !== undefined && effort !== undefined && EFFORT_ORDER.includes(effort)
    const id = tiered ? base : slug
    const model = models.get(id) ?? { id, label: tiered ? name.replace(/\s*\([^)]*\)$/, '') : name, efforts: [] }
    if (tiered) model.efforts.push(effort)
    models.set(id, model)
  }
  for (const m of models.values()) m.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))
  return [...models.values()]
}

export async function listAgentModels(agent: string, probe: ModelProbe = defaultProbe): Promise<AgentModelsResult> {
  const read = async (program: string, args: string[], input?: string): Promise<string> => (await probe(program, args, input)) ?? ''
  const listed = (models: AgentModel[], defaultEfforts: string[] = []): AgentModelsResult => ({
    agent,
    models,
    defaultEfforts,
    source: models.length > 0 ? 'cli' : 'none',
  })
  switch (agent) {
    case 'claude': {
      const { models, defaultEfforts } = parseClaude(await read('claude', CLAUDE_ARGS, CLAUDE_INITIALIZE))
      if (models.length > 0) return listed(models, defaultEfforts)
      return { agent, models: CLAUDE_FALLBACK, defaultEfforts: CLAUDE_FALLBACK[0]!.efforts, source: 'known' }
    }
    case 'codex': {
      const models = parseCodex(await read('codex', ['debug', 'models']))
      return listed(models, models[0]?.efforts)
    }
    case 'opencode': {
      const models = parseOpencode(await read('opencode', ['api', 'GET', '/api/model']))
      if (models.length > 0) return listed(models)
      return listed(parseModelLines(await read('opencode', ['models'])).map((id) => ({ id, label: id, group: opencodeGroup(id), efforts: [] })))
    }
    case 'antigravity':
      return listed(parseAntigravity(await read('agy', ['models'])))
    case 'dsh':
      return { agent, models: DSH_FALLBACK, defaultEfforts: DSH_EFFORTS, source: 'known' }
    default:
      // gemini / cursor / hermes don't expose a parseable model list.
      return listed([])
  }
}

export interface AgentModelsDeps {
  probe?: ModelProbe
}

export function agentModelsRoutes(deps: AgentModelsDeps = {}): Hono {
  const app = new Hono()
  const probe = deps.probe ?? defaultProbe
  app.get('/agent-models', async (c) => {
    const agent = c.req.query('agent') ?? ''
    if (agent === '') return c.json({ error: 'agent required' }, 400)
    return c.json(await listAgentModels(agent, probe))
  })
  return app
}
