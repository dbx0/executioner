import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { z } from 'zod'
import type { ApprovalOutcome, ChatApproval } from '@exe/pty'
import {
  BROWSER_APP_CLOSED,
  canonicaliseAsset,
  evaluateScope,
  isCanonicalAsset,
  scopeEffectSchema,
  scopePatternProblem,
  targetKindSchema,
  type BackendProfile,
  type ScopeRule,
  type ToolManifest,
} from '@exe/protocol'
import { graphSchema, validateGraph, withStartNode } from '@exe/graph'
import { writeProgramDescription, type Project } from '@exe/project'
import { killGroup, launcherForProfile, type CommandLauncher } from '../infra/launcher.js'
import { buildNodeTypes } from './node-types.js'
import { CREDENTIAL_KINDS, normaliseScopePattern, type RunRepository } from '@exe/db'
import type { CredentialVault } from '../vault/vault.js'
import { BrowserTools, type BrowserToolName } from '../browser/tools.js'
import type { BrowserRegistry } from '../browser/registry.js'
import type { BrowserHostHub } from '../browser/host-hub.js'
import type { AgentSessionSinks, ScopeDraftSink } from './agent-sessions.js'

export interface RunWorkflowFn {
  (workflowId: string, targetId: string, backend?: string): Promise<{ executionId: string; status: 'success' | 'error' }>
}

/** A proposal captured from the assistant's propose_workflow call. */
export interface WorkflowProposal {
  name?: string
  graph: unknown
  summary: string
}

export interface ToolsetDeps {
  project: Project
  runWorkflow: RunWorkflowFn
  /**
   * Where each headless run's set_node_output, propose_workflow and
   * get_workflow_graph calls land, keyed by the calling token's session. The
   * runners bind a session for the length of one run; a call from any other
   * session, or from a caller with none, reaches no run.
   */
  sessions?: AgentSessionSinks
  /** Supplies the engine tool manifests for list_node_types (bundled + custom). */
  manifests?: () => ToolManifest[]
  /** Backs list_executions/get_execution so the assistant can diagnose runs. */
  executionStore?: RunRepository
  /** Builds the launcher for a resolved backend profile. Injectable for tests;
   *  defaults to {@link launcherForProfile}. */
  launcherFactory?: (profile: BackendProfile | undefined) => CommandLauncher
  /** Hard timeout for run_command (ms). Defaults to 120s. */
  commandTimeoutMs?: number
  /** The embedded browsers behind the browser_* tools. Absent, those tools report the app closed. */
  browsers?: { registry: BrowserRegistry; hub: BrowserHostHub }
  /** The credential vault behind list_credentials and request_credential, and the scrubber on every result. */
  vault?: CredentialVault
  /**
   * The credential proxy environment for a session, so a local run_command is
   * authenticated the same way the agent's own shell is. Absent when the proxy is off.
   */
  proxyEnv?: (sessionId: string | undefined) => Record<string, string> | undefined
  /** Asks the operator of chat `sessionId` before a dangerous tool runs. Absent, chats get none. */
  approve?: (sessionId: string, call: Omit<ChatApproval, 'id'>, signal?: AbortSignal) => Promise<ApprovalOutcome>
}

/**
 * Who is making an MCP call, from the scoped token it presented. Empty for the
 * engine's master token.
 */
export interface ToolCaller {
  profile?: AgentProfile
  sessionId?: string
  /** Aborts when the caller's request goes away, so a long wait can stop. */
  signal?: AbortSignal
}

/**
 * The `source` a target gets when a headless agent records it. It shows on the
 * target so the operator can tell it apart, and the engine does not fire
 * `on_create` schedules for it: a headless agent reads target output nobody
 * vets, so a prompt injection could otherwise pick a target and launch saved
 * workflows at it.
 */
export const HEADLESS_AGENT_TARGET_SOURCE = 'headless-agent'

/** Whether creating a target from `source` may fire `on_create` schedules. */
export function firesOnCreate(source: string): boolean {
  return source !== HEADLESS_AGENT_TARGET_SOURCE
}

function isHeadless(caller: ToolCaller): boolean {
  return caller.profile !== undefined && caller.profile !== 'interactive'
}

/** run_command's structured result. */
export interface RunCommandResult {
  stdout: string
  stderr: string
  exit_code: number | null
  backend: string
}

const upsertArgs = z.object({ kind: targetKindSchema, value: z.string().min(1), parent: z.string().optional() })
// The target is optional: an agent may prove something before it knows which
// asset owns it, and a finding outlives the target it was found on.
const findingArgs = z.object({
  target: z.string().min(1).optional(),
  severity: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  details: z.string().optional(),
})
const updateFindingArgs = z.object({
  id: z.string().min(1),
  title: z.string().min(1).optional(),
  severity: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  description: z.string().optional(),
  details: z.string().optional(),
})
const DEFAULT_CREDENTIAL_WAIT_SEC = 45
const MAX_CREDENTIAL_WAIT_SEC = 50
const requestCredentialArgs = z.object({
  name: z.string().min(1),
  kind: z.enum(CREDENTIAL_KINDS),
  host: z.string().min(1),
  username: z.string().optional(),
  headerName: z.string().optional(),
  reason: z.string().min(1),
  includeSubdomains: z.boolean().optional(),
  allowInvalidCert: z.boolean().optional(),
  digits: z.number().int().positive().optional(),
  replace: z.boolean().optional(),
  timeoutSec: z
    .number()
    .positive()
    .default(DEFAULT_CREDENTIAL_WAIT_SEC)
    .transform((sec) => Math.min(sec, MAX_CREDENTIAL_WAIT_SEC)),
})
const listFindingArgs = z.object({ status: z.string().optional(), severity: z.string().optional() })
const runArgs = z.object({
  workflowId: z.string().min(1),
  targetId: z.string().min(1),
  backend: z.string().optional(),
})
const getArgs = z.object({ value: z.string().min(1) })
const scopeRuleArgs = z.object({
  effect: scopeEffectSchema,
  pattern: z.string().min(1),
  note: z.string().optional(),
})
const programArgs = z.object({ markdown: z.string().min(1) })
const nodeOutputArgs = z.object({ data: z.record(z.string(), z.unknown()) })
const proposeArgs = z.object({ name: z.string().optional(), graph: z.unknown(), summary: z.string().min(1) })
const runCommandArgs = z.object({ command: z.string().min(1), backend: z.string().optional() })

/**
 * What a project MCP tool can do, which decides who may call it.
 * - `read`: returns project state and changes nothing.
 * - `record`: writes data into the engagement (targets, findings, scope rules,
 *   the program description) or hands a result to the caller (node output, a
 *   workflow proposal the operator reviews). Nothing runs.
 * - `dangerous`: starts processes on this machine or a backend. A prompt
 *   injection that reaches one of these runs code, so only an agent the
 *   operator is watching gets them, and a chat asks before each call.
 */
export type ToolAccess = 'read' | 'record' | 'dangerous'

export const TOOL_ACCESS = {
  list_targets: 'read',
  get_target: 'read',
  list_scope_rules: 'read',
  list_findings: 'read',
  list_workflows: 'read',
  list_executions: 'read',
  get_execution: 'read',
  list_node_types: 'read',
  get_workflow_graph: 'read',
  // Ids, hosts and env key names only; secrets never leave the store.
  list_backends: 'read',
  // Names, hosts and usernames only; a secret never leaves the vault.
  list_credentials: 'read',
  upsert_target: 'record',
  add_scope_rule: 'record',
  // Writes one file at a fixed name inside the engagement.
  set_program_description: 'record',
  add_finding: 'record',
  update_finding: 'record',
  set_node_output: 'record',
  // Only captured for the operator to review and apply.
  propose_workflow: 'record',
  // sh -lc on the local machine or a saved backend.
  run_command: 'dangerous',
  // Runs a saved workflow's tool and script nodes.
  run_workflow: 'dangerous',
  // Drive a browser the operator sees, on pages an attacker controls.
  browser_open: 'dangerous',
  browser_navigate: 'dangerous',
  browser_snapshot: 'dangerous',
  browser_click: 'dangerous',
  browser_type: 'dangerous',
  browser_press: 'dangerous',
  browser_select: 'dangerous',
  browser_eval: 'dangerous',
  browser_wait: 'dangerous',
  browser_screenshot: 'dangerous',
  browser_log: 'dangerous',
  browser_network: 'dangerous',
  browser_response_body: 'dangerous',
  browser_rewrite_rules: 'dangerous',
  browser_upload: 'dangerous',
  browser_mouse: 'dangerous',
  browser_drag: 'dangerous',
  browser_emulate: 'dangerous',
  browser_ask_operator: 'dangerous',
  // Types a vault credential into the page the agent is driving.
  browser_fill_credential: 'dangerous',
  // Opens, switches and closes tabs of the browser the agent drives.
  browser_tabs: 'dangerous',
  // Raises a pop-up asking the operator to type a secret, so only an agent they are watching may.
  request_credential: 'dangerous',
} as const satisfies Record<string, ToolAccess>

export type ToolName = keyof typeof TOOL_ACCESS

/**
 * Who an agent session is, which fixes the tools it may call.
 * - `interactive`: a terminal the operator opened and watches. Every tool; the
 *   agent CLI's own permission prompts still apply.
 * - `workflow`: a headless agent node. Reads, plus reporting its result and
 *   what it found.
 * - `assistant`: the headless workflow assistant. Reads, plus proposing a graph.
 * - `scope`: the headless scope parser. Reads, plus recording the scope.
 * - `chat`: a chat the operator talks to. Reads, plus recording targets and
 *   findings, plus running commands and workflows. Its CLI runs headless and
 *   cannot prompt, so the engine asks the operator in the chat instead.
 * The other headless agents read attacker-influenced tool output with nobody
 * approving their calls, so none of them gets a `dangerous` tool.
 */
export type AgentProfile = 'interactive' | 'workflow' | 'assistant' | 'scope' | 'chat'

const READ_TOOLS = (Object.keys(TOOL_ACCESS) as ToolName[]).filter((name) => TOOL_ACCESS[name] === 'read')

export const PROFILE_TOOLS: Record<AgentProfile, readonly ToolName[]> = {
  interactive: Object.keys(TOOL_ACCESS) as ToolName[],
  workflow: [...READ_TOOLS, 'set_node_output', 'add_finding', 'update_finding', 'upsert_target'],
  assistant: [...READ_TOOLS, 'propose_workflow'],
  scope: [...READ_TOOLS, 'upsert_target', 'add_scope_rule', 'set_program_description'],
  chat: [...READ_TOOLS, 'upsert_target', 'add_finding', 'update_finding', 'run_command', 'run_workflow'],
}

const APPROVAL_PENDING_NEXT =
  'The operator has not answered yet. Make this same call again, with the same arguments, to keep waiting. It has not run.'
const APPROVAL_DENIED =
  'The operator declined this, so it did not run. Do not try it again or work around it; ask what they would like instead.'

/** Default hard cap so a run_command call can never hang the agent. */
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000
/** Grace period after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2_000

/** Maps MCP tool calls to project operations. Transport-agnostic and pure of process concerns. */
export class ProjectToolset {
  private readonly browserTools: BrowserTools | undefined

  constructor(private readonly deps: ToolsetDeps) {
    this.browserTools =
      deps.browsers === undefined
        ? undefined
        : new BrowserTools({ ...deps.browsers, project: deps.project, ...(deps.vault === undefined ? {} : { vault: deps.vault }) })
  }

  private browser(name: BrowserToolName, args: Record<string, unknown>, caller: ToolCaller): Promise<unknown> {
    if (this.browserTools === undefined) throw new Error(BROWSER_APP_CLOSED)
    return this.browserTools.call(name, args, caller)
  }

  private ownerByValue(value: string) {
    const p = this.deps.project.targets
    return (
      p.findByValue('subdomain', value) ??
      p.findByValue('domain', value) ??
      p.findByValue('ip', value) ??
      p.findByValue('url', value)
    )
  }

  /** The boundary as the matcher wants it: the stored rules plus the drafted ones. */
  private draftedRules(draft: ScopeDraftSink): ScopeRule[] {
    const stored = this.deps.project.scopeRules.all()
    const drafted = draft.rules.map((r, i) => ({ id: `draft-${i}`, effect: r.effect, pattern: r.pattern, note: r.note ?? '' }))
    return [...stored, ...drafted]
  }

  /** Propose mode: validate and remember a rule the way the repository would, without writing it. */
  private draftRule(draft: ScopeDraftSink, a: z.infer<typeof scopeRuleArgs>): unknown {
    const pattern = normaliseScopePattern(a.pattern)
    const problem = scopePatternProblem(pattern)
    if (problem !== null) throw new Error(problem)
    const known = (r: { effect: string; pattern: string }): boolean => r.effect === a.effect && r.pattern === pattern
    const note = a.note === undefined ? {} : { note: a.note }
    if (!this.deps.project.scopeRules.all().some(known) && !draft.rules.some(known)) {
      draft.rules.push({ effect: a.effect, pattern, ...note })
    }
    return { draft: true, effect: a.effect, pattern, ...note }
  }

  /** Propose mode: judge a target against the stored and drafted rules, and remember it, without writing it. */
  private draftTarget(draft: ScopeDraftSink, a: z.infer<typeof upsertArgs>): unknown {
    const asset = canonicaliseAsset({ kind: a.kind, value: a.value })
    if (!isCanonicalAsset(asset)) throw new Error(asset.error)
    const verdict = evaluateScope(asset, this.draftedRules(draft))
    if (!draft.targets.some((t) => t.value === asset.value)) draft.targets.push({ kind: asset.kind, value: asset.value })
    return { draft: true, kind: asset.kind, value: asset.value, scopeStatus: verdict.status, scopeReason: verdict.reason }
  }

  /** Where an approved call would run, in words the operator knows. A workflow without a backend uses the engagement's default. */
  private approvalPlace(tool: string, backend: unknown): string | undefined {
    if (backend === 'local') return 'this machine'
    if (backend === undefined || backend === '') return tool === 'run_command' ? 'this machine' : undefined
    const profile = this.deps.project.backends.get(String(backend))
    if (profile === undefined) throw new Error(`unknown backend: ${String(backend)}`)
    return profile.name
  }

  async call(name: string, args: Record<string, unknown>, caller: ToolCaller = {}): Promise<unknown> {
    const { project } = this.deps
    const session = this.deps.sessions?.get(caller.sessionId)
    if (caller.profile === 'chat' && TOOL_ACCESS[name as ToolName] === 'dangerous') {
      const where = this.approvalPlace(name, args.backend)
      const call = { tool: name, input: JSON.stringify(args), ...(where === undefined ? {} : { where }) }
      const outcome = (await this.deps.approve?.(caller.sessionId ?? '', call, caller.signal)) ?? 'denied'
      if (outcome === 'pending') return { status: 'pending', next: APPROVAL_PENDING_NEXT }
      if (outcome === 'denied') throw new Error(APPROVAL_DENIED)
    }
    switch (name) {
      case 'list_targets':
        return project.targets.all().map((t) => ({ id: t.id, kind: t.kind, value: t.value, source: t.source }))

      case 'get_target': {
        const { value } = getArgs.parse(args)
        const target = this.ownerByValue(value)
        if (target === undefined) return null
        return { ...target, facts: project.facts.forTarget(target.id), findings: project.findings.forTarget(target.id) }
      }

      case 'upsert_target': {
        const a = upsertArgs.parse(args)
        // A named parent is only a hint: the repository derives parentage from
        // the value itself, and won't nest a target under itself.
        const parent = a.parent === undefined ? undefined : this.ownerByValue(a.parent)
        const parentId = parent === undefined || parent.value.toLowerCase() === a.value.toLowerCase() ? null : parent.id
        // The verdict rides back with the target so an agent learns it has
        // drifted off the engagement at the moment it drifts, not at report time.
        if (session?.scopeDraft !== undefined) return this.draftTarget(session.scopeDraft, a)
        const source = isHeadless(caller) ? HEADLESS_AGENT_TARGET_SOURCE : 'agent'
        return project.targets.upsert({ kind: a.kind, value: a.value, source, parentId })
      }

      case 'add_scope_rule': {
        const a = scopeRuleArgs.parse(args)
        if (session?.scopeDraft !== undefined) return this.draftRule(session.scopeDraft, a)
        const rule = project.scopeRules.add({
          effect: a.effect,
          pattern: a.pattern,
          ...(a.note === undefined ? {} : { note: a.note }),
          source: 'agent',
        })
        // A boundary that only applied to future writes would leave whatever is
        // already in the tree judged against a rule set that no longer exists.
        const rejudged = project.targets.reevaluateScope()
        return { ...rule, rejudged }
      }

      case 'list_scope_rules':
        return project.scopeRules.all()

      case 'set_program_description': {
        const a = programArgs.parse(args)
        // A proposal only drafts rules and targets; it never rewrites the program.
        if (session?.scopeDraft !== undefined) return { ok: true, draft: true }
        const path = writeProgramDescription(project.root, a.markdown)
        return { ok: true, path: basename(path) }
      }

      case 'add_finding': {
        const a = findingArgs.parse(args)
        let targetId: string | null = null
        if (a.target !== undefined) {
          const owner = this.ownerByValue(a.target)
          if (owner === undefined) throw new Error(`no target matches ${a.target}`)
          targetId = owner.id
        }
        // record(), not create(): an agent re-reporting something it already
        // filed refreshes that finding instead of adding a second copy.
        const { finding, created } = project.findings.record({
          targetId,
          severity: a.severity,
          title: a.title,
          ...(a.description === undefined ? {} : { description: a.description }),
          ...(a.details === undefined ? {} : { details: a.details }),
          source: 'agent',
        })
        return { ...finding, created }
      }

      case 'update_finding': {
        const a = updateFindingArgs.parse(args)
        const updated = project.findings.update(a.id, {
          ...(a.title === undefined ? {} : { title: a.title }),
          ...(a.severity === undefined ? {} : { severity: a.severity }),
          ...(a.status === undefined ? {} : { status: a.status }),
          ...(a.description === undefined ? {} : { description: a.description }),
          ...(a.details === undefined ? {} : { details: a.details }),
        })
        if (updated === undefined) throw new Error(`no finding with id ${a.id}`)
        return updated
      }

      case 'list_workflows':
        return project.workflows.list().map((w) => ({ id: w.id, name: w.name }))

      case 'run_workflow': {
        const a = runArgs.parse(args)
        return this.deps.runWorkflow(a.workflowId, a.targetId, a.backend)
      }

      case 'list_findings': {
        const a = listFindingArgs.parse(args)
        return project.findings.list({
          ...(a.status === undefined ? {} : { status: a.status }),
          ...(a.severity === undefined ? {} : { severity: a.severity }),
        })
      }

      case 'list_executions': {
        const store = this.deps.executionStore
        if (store === undefined) return []
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 50) : 10
        return store.listExecutions().slice(0, limit).map((e) => ({
          id: e.id,
          workflowId: e.workflowId,
          targetId: e.targetId,
          status: e.status,
          startedAt: e.startedAt,
          finishedAt: e.finishedAt,
          error: e.error,
        }))
      }

      case 'get_execution': {
        const store = this.deps.executionStore
        if (store === undefined) return null
        // Default to the most recent execution so the agent can "check the last run".
        const id =
          typeof args.executionId === 'string' && args.executionId !== ''
            ? args.executionId
            : store.listExecutions()[0]?.id
        if (id === undefined) return null
        const exec = store.getExecution(id)
        if (exec === undefined) return null
        const CAP = 4000
        const tail = (p: string | null): string => {
          if (p === null) return ''
          try {
            const text = readFileSync(p, 'utf8')
            return text.length > CAP ? text.slice(-CAP) : text
          } catch {
            return ''
          }
        }
        const nodes = store.nodesFor(id).map((n) => ({
          nodeId: n.nodeId,
          status: n.status,
          exitCode: n.exitCode,
          stdout: tail(n.stdoutPath),
          stderr: tail(n.stderrPath),
        }))
        return {
          id: exec.id,
          workflowId: exec.workflowId,
          targetId: exec.targetId,
          status: exec.status,
          error: exec.error,
          startedAt: exec.startedAt,
          finishedAt: exec.finishedAt,
          nodes,
        }
      }

      case 'set_node_output': {
        const a = nodeOutputArgs.parse(args)
        // Only the agent node that launched this session is listening; there is
        // no shared slot another session could write into.
        if (session?.nodeOutput === undefined) {
          throw new Error('set_node_output is only accepted from a running workflow agent node, for its own output')
        }
        session.nodeOutput(a.data)
        return { ok: true }
      }

      case 'list_node_types': {
        const manifests = this.deps.manifests === undefined ? [] : this.deps.manifests()
        return buildNodeTypes(manifests)
      }

      case 'get_workflow_graph':
        return session?.graph ?? { nodes: [], edges: [] }

      case 'propose_workflow': {
        const a = proposeArgs.parse(args)
        // The graph must satisfy the same schema the workflow table stores.
        const parsedGraph = graphSchema.safeParse(a.graph)
        if (!parsedGraph.success) {
          return { ok: false, errors: parsedGraph.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }
        }
        const validation = validateGraph(parsedGraph.data)
        if (!validation.ok) return { ok: false, errors: validation.errors }
        // A graph with no start node runs all the same, so nothing ever tells the
        // assistant it left one out. Add it here instead of asking for it.
        const graph = withStartNode(parsedGraph.data)
        if (session?.proposal === undefined) {
          throw new Error('propose_workflow is only accepted from a running workflow assistant turn')
        }
        session.proposal({
          ...(a.name === undefined ? {} : { name: a.name }),
          graph,
          summary: a.summary,
        })
        return { ok: true }
      }

      case 'list_backends': {
        // `local` is always available and is what run_command uses when the
        // backend argument is omitted, so it belongs in the list. Secrets stay
        // out: `env` is reported by key only, and nothing here carries a
        // password (SSH profiles authenticate with an identity file).
        return [
          { id: 'local', name: 'Local', kind: 'local', description: 'this machine (run_command default)' },
          ...project.backends.list().map((b) => ({
            id: b.id,
            name: b.name,
            kind: b.kind,
            ...(b.host !== undefined ? { host: b.host } : {}),
            ...(b.port !== undefined ? { port: b.port } : {}),
            ...(b.user !== undefined ? { user: b.user } : {}),
            ...(b.image !== undefined ? { image: b.image } : {}),
            ...(b.workdir !== undefined ? { workdir: b.workdir } : {}),
            ...(b.env !== undefined && Object.keys(b.env).length > 0 ? { envKeys: Object.keys(b.env).sort() } : {}),
          })),
        ]
      }

      case 'list_credentials': {
        if (this.deps.vault === undefined) return []
        return this.deps.vault.list(caller.sessionId ?? '').map((c) => ({
          name: c.name,
          kind: c.kind,
          host: c.host,
          includeSubdomains: c.includeSubdomains,
          username: c.username,
          ...(c.kind === 'header' ? { headerName: c.headerName } : {}),
          sessionOnly: c.sessionOnly,
        }))
      }

      case 'request_credential': {
        const vault = this.deps.vault
        if (vault === undefined) throw new Error('The credential vault is not available in this session.')
        const sessionId = caller.sessionId
        if (sessionId === undefined || sessionId === '') throw new Error('request_credential needs an agent session.')
        const a = requestCredentialArgs.parse(args)
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), a.timeoutSec * 1000)
        // A caller that hangs up stops waiting; the pop-up stays for its next call.
        const signal = caller.signal === undefined ? ctrl.signal : AbortSignal.any([ctrl.signal, caller.signal])
        try {
          return await vault.request(
            sessionId,
            {
              name: a.name,
              kind: a.kind,
              host: a.host,
              reason: a.reason,
              ...(a.username === undefined ? {} : { username: a.username }),
              ...(a.headerName === undefined ? {} : { headerName: a.headerName }),
              ...(a.replace === undefined ? {} : { replace: a.replace }),
              ...(a.includeSubdomains === undefined ? {} : { includeSubdomains: a.includeSubdomains }),
              ...(a.allowInvalidCert === undefined ? {} : { allowInvalidCert: a.allowInvalidCert }),
              ...(a.digits === undefined ? {} : { digits: a.digits }),
            },
            signal,
          )
        } finally {
          clearTimeout(timer)
        }
      }

      case 'run_command': {
        const a = runCommandArgs.parse(args)
        return this.runCommand(a.command, a.backend, caller)
      }

      case 'browser_open':
      case 'browser_navigate':
      case 'browser_snapshot':
      case 'browser_click':
      case 'browser_type':
      case 'browser_press':
      case 'browser_select':
      case 'browser_eval':
      case 'browser_wait':
      case 'browser_screenshot':
      case 'browser_log':
      case 'browser_network':
      case 'browser_response_body':
      case 'browser_rewrite_rules':
      case 'browser_upload':
      case 'browser_mouse':
      case 'browser_drag':
      case 'browser_emulate':
      case 'browser_ask_operator':
      case 'browser_fill_credential':
      case 'browser_tabs':
        return this.browser(name, args, caller)

      default:
        throw new Error(`unknown tool: ${name}`)
    }
  }

  /**
   * Execute a shell command on the chosen backend and return its captured
   * output. `backend` undefined/'local' runs locally; any other id resolves a
   * saved backend profile and runs `sh -lc <command>` there via the profile's
   * launcher (SSH/Docker/local). Unknown ids throw (mapped to an isError result
   * by the rpc layer). A hard timeout (SIGTERM→SIGKILL) guarantees the call
   * never hangs.
   */
  /** Send every open browser the current credentials: the vault changed, or a browser changed hands. */
  syncBrowserCredentials(): void {
    this.browserTools?.credentials?.syncAll()
  }

  /** Take known credential values out of a result on its way to the agent. */
  scrub(text: string): string {
    return this.deps.vault === undefined ? text : this.deps.vault.scrub(text)
  }

  private runCommand(command: string, backend: string | undefined, caller: ToolCaller = {}): Promise<RunCommandResult> {
    const { project } = this.deps
    const isLocal = backend === undefined || backend === '' || backend === 'local'
    let profile: BackendProfile | undefined
    if (!isLocal) {
      profile = project.backends.get(backend!)
      if (profile === undefined) throw new Error(`unknown backend: ${backend!}`)
    }
    const label = isLocal ? 'local' : backend!
    const factory = this.deps.launcherFactory ?? launcherForProfile
    const launcher = factory(profile)
    const timeoutMs = this.deps.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS

    return new Promise<RunCommandResult>((resolve) => {
      let child: ChildProcessWithoutNullStreams
      try {
        // Local runs go through the credential proxy like the agent's own shell.
        // A remote backend cannot reach this machine's loopback, so it gets nothing.
        const proxyEnv = isLocal ? this.deps.proxyEnv?.(caller.sessionId) : undefined
        child = launcher.launch({
          program: 'sh',
          args: ['-lc', command],
          cwd: project.root,
          ownGroup: true,
          ...(proxyEnv === undefined ? {} : { env: proxyEnv }),
        })
      } catch (error) {
        resolve({ stdout: '', stderr: (error as Error).message, exit_code: null, backend: label })
        return
      }

      let stdout = ''
      let stderr = ''
      let settled = false
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString()
      })
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString()
      })

      const finish = (exit_code: number | null): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        clearTimeout(graceTimer)
        if (caller.profile === 'chat') caller.signal?.removeEventListener('abort', stop)
        resolve({ stdout, stderr, exit_code, backend: label })
      }

      // Hard timeout: SIGTERM, then SIGKILL after a grace period.
      const killTimer = setTimeout(() => {
        stderr += `\n[run_command timed out after ${timeoutMs}ms]`
        try {
          killGroup(child, 'SIGTERM')
        } catch {
          /* already gone */
        }
      }, timeoutMs)
      const graceTimer = setTimeout(() => {
        try {
          killGroup(child, 'SIGKILL')
        } catch {
          /* already gone */
        }
      }, timeoutMs + KILL_GRACE_MS)

      // Stopping a chat's turn drops its call, which must stop the command too.
      const stop = (): void => {
        killGroup(child, 'SIGTERM')
        setTimeout(() => {
          if (!settled) killGroup(child, 'SIGKILL')
        }, KILL_GRACE_MS).unref()
      }
      if (caller.profile === 'chat') caller.signal?.addEventListener('abort', stop)

      child.on('error', (error: Error) => {
        stderr += (stderr === '' ? '' : '\n') + error.message
        finish(null)
      })
      child.on('close', (code: number | null) => finish(code))
    })
  }
}
