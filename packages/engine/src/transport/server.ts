import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { graphSchema } from '@exe/graph'
import type { Project } from '@exe/project'
import type { NodeRegistry } from '@exe/nodes'
import { agentAdapters, chatDriverFor, ChatSession, type ChatLaunch, type ChatTurn, type PtyRegistry } from '@exe/pty'
import { newId } from '@exe/protocol'
import { bearerAuth, isAllowedOrigin, loopbackHostOnly } from './auth.js'
import { AgentTokenRegistry } from './agent-tokens.js'
import type { EventBus } from './events.js'
import { publishChanges } from './change-events.js'
import type { Executor } from '../execution/executor.js'
import { AgentRunner } from '../agents/agent-runner.js'
import { AssistantRunner } from '../agents/assistant-runner.js'
import { assistantRoutes } from '../routes/assistant.js'
import { GraphExecutor } from '../execution/graph-executor.js'
import { resolveRunBackend } from '../execution/backend-profile.js'
import { CancellationRegistry } from '../execution/cancellation.js'
import { healthRoutes } from '../routes/health.js'
import { targetRoutes } from '../routes/targets.js'
import { projectRoutes } from '../routes/project.js'
import { overviewRoutes } from '../routes/overview.js'
import { nodeRoutes } from '../routes/nodes.js'
import { executionRoutes } from '../routes/executions.js'
import { workflowRoutes } from '../routes/workflows.js'
import { backendRoutes } from '../routes/backends.js'
import { customNodeRoutes } from '../routes/custom-nodes.js'
import { buildManifestMap } from '../infra/manifests.js'
import { shQuote } from '../infra/launcher.js'
import { secretRoutes } from '../routes/secrets.js'
import { findingRoutes } from '../routes/findings.js'
import { agentRoutes } from '../routes/agents.js'
import { agentModelsRoutes } from '../routes/agent-models.js'
import { toolRoutes } from '../routes/tools.js'
import { filesRoutes } from '../routes/files.js'
import { gitRoutes } from '../routes/git.js'
import { sessionRoutes } from '../routes/sessions.js'
import { usageRoutes } from '../routes/usage.js'
import { skillRoutes } from '../routes/skills.js'
import { readSkillsConfig, writeClaudeSkillsPlugin } from '../infra/skills.js'
import { usageLimitsRoutes } from '../routes/usage-limits.js'
import { logLevelRoutes } from '../routes/log-level.js'
import { collectMasks, engineLog, errorFields } from '../infra/log.js'
import { requestLog } from './request-log.js'
import { routePath } from 'hono/route'
import { scheduleRoutes } from '../routes/schedules.js'
import { actionRoutes, STANDALONE_BUILTIN_NODES } from '../routes/actions.js'
import { savedAgentRoutes } from '../routes/saved-agents.js'
import { SavedAgentsStore } from '../agents/saved-agents-store.js'
import { Scheduler } from '../execution/scheduler.js'
import { terminalRoutes, type TerminalCreator } from '../routes/terminals.js'
import { persistChatEvents, publishChatStatus } from './chat-ws.js'
import {
  PROFILE_TOOLS,
  ProjectToolset,
  firesOnCreate,
  type AgentProfile,
  type ToolName,
  type ToolsetDeps,
} from '../mcp/toolset.js'
import { scopeRoutes, type RunAgentFactory } from '../routes/scope.js'
import { scopeRuleRoutes } from '../routes/scope-rules.js'
import { buildScopePrompt } from '../agents/agent-scope-runner.js'
import { mcpRoute } from '../mcp/route.js'
import { claudeAllowedTools, writeAgentBriefingFile, writeAgentMcpConfig } from '../mcp/agent-config.js'
import { buildAgentMcpInjection, isMcpInjectableAgent, type McpInjection } from '../mcp/agent-mcp-injection.js'
import { isAgentWiringEnabled, readAgentMcpWiring } from '../infra/agent-mcp.js'
import { agentMcpRoutes } from '../routes/agent-mcp.js'
import { buildProjectBriefing } from '../agents/project-briefing.js'
import { contextFileForAgent, writeBriefingContextBlock } from '../agents/agent-context-file.js'
import { ensureEngagementMemory } from '../agents/agent-memory.js'
import { CLAUDE_SESSION_MARKERS } from '../agents/agent-env.js'
import { LaunchCleanup, type DeferCleanup } from '../agents/launch-cleanup.js'
import { HEADLESS_CLI_RESTRICTION, codexHeadlessFlags, headlessCliLaunch } from '../agents/headless-cli.js'
import { readTranscript } from '../agents/claude-transcript.js'
import { attachmentPath } from '../agents/chat-attachments.js'
import { chatSkills, expandSkills } from '../agents/chat-skills.js'
import { chatRoutes } from '../routes/chats.js'
import { CHAT_TOOL_TIMEOUT_SEC, chatLaunch } from '../agents/chat-launch.js'
import { writeAgentHookConfig } from '../mcp/agent-hook-config.js'
import { agentHookRoutes } from '../routes/agent-hooks.js'
import { TranscriptWatchers } from '../infra/transcript-watch.js'
import {
  isTeamAgent,
  teamBaseOf,
  resolveTeam,
  buildAgentsPayload,
  buildAgentsPayloadFromMembers,
  type AgentDefinition,
} from '../agents/agent-team.js'
import { opencodeTeamMembers, writeOpencodeTeamAgents, type OpencodeMember } from '../agents/opencode-agents.js'
import type { SavedAgent, SavedAgentMember } from '@exe/db'
import { teamRoutes } from '../routes/teams.js'
import { BrowserHostHub } from '../browser/host-hub.js'
import { BrowserRegistry, busBrowserPublisher } from '../browser/registry.js'
import { browserRoutes } from '../routes/browsers.js'
import { credentialRoutes } from '../routes/credentials.js'
import { CredentialVault } from '../vault/vault.js'
import { vaultKey } from '../vault/crypto.js'
import type { CredentialProxy } from '../vault/proxy.js'
import { isVaultProxyEnabled } from '../vault/config.js'
import { canonicaliseAsset, evaluateScope, isCanonicalAsset } from '@exe/protocol'

export interface AppOptions {
  project: Project
  token: string
  bus: EventBus
  registry: NodeRegistry
  executor: Executor
  /**
   * The registry the `executor` was built with, so a standalone run started
   * through it is stoppable by the cancel route. Omitted, the app makes its own
   * and only graph runs are cancellable — which is what tests want.
   */
  runs?: CancellationRegistry
  agentRunner?: AgentRunner
  createTerminal?: TerminalCreator
  ptyRegistry?: PtyRegistry
  /** Live chat sessions, shared with the /chat socket the caller attaches. Omitted, agents only open as terminals. */
  chatSessions?: Map<string, ChatSession>
  /** Filled in by the caller after the http server binds; port may start at 0. */
  connection?: { port: number; token: string }
  /** The scoped tokens issued to spawned agents. Injectable for tests. */
  agentTokens?: AgentTokenRegistry
  /** The embedded browsers and their desktop host. Omitted, the app makes its own. */
  browsers?: { registry: BrowserRegistry; hub: BrowserHostHub }
  /** The credential vault. Omitted, the app makes one over the project's credentials. */
  vault?: CredentialVault
  /** The injecting proxy agent terminals are routed through. Omitted, agents get no proxy. */
  credentialProxy?: CredentialProxy
}

/**
 * The /api routes a scoped agent token may call: the hook forwarder's event
 * post. Everything else under /api needs the master token.
 */
const AGENT_API_ROUTES: ReadonlySet<string> = new Set(['POST /api/agent-events'])

/**
 * A headless agent's token is revoked when its process exits; this caps its
 * life should that exit never be seen. Interactive tokens have no cap, since a
 * terminal may stay open for days, and end with the terminal.
 */
const HEADLESS_TOKEN_TTL_MS = 6 * 60 * 60 * 1000

/** The engine app, with the workflow Scheduler the caller starts once bound. */
export type EngineApp = Hono & { scheduler: Scheduler }

export function createApp(options: AppOptions): EngineApp {
  const app = new Hono()
  // The engine's own bearer token must never appear in a log line.
  engineLog.addMask(options.token)

  // First, so it times and sees the status of every response, rejected ones too.
  app.use('*', requestLog())

  // Node start/finish for verbose logs. Only the status vocabulary is logged:
  // stdout, stderr and agent events carry tool output and prompts.
  options.bus.subscribe((e) => {
    if ((e.type !== 'status' && e.type !== 'done') || engineLog.level() !== 'debug') return
    engineLog.debug('workflow', e.type === 'done' ? 'Node finished' : 'Node status', {
      execution: e.executionId,
      node: e.nodeId,
      status: e.data.slice(0, 64),
    })
  })

  // A browser page can only reach this engine by naming it, so anything that
  // arrives under another hostname is a DNS-rebinding attempt.
  app.use('*', loopbackHostOnly())

  // The Electron renderer talks to this loopback engine cross-origin: its
  // origin is the Vite dev server on loopback in dev and file:// ("null") when
  // packaged. Only those get a CORS grant; any other web page the operator has
  // open cannot read a response, and every /api route is bearer-guarded too.
  app.use(
    '*',
    cors({
      origin: (origin) => (isAllowedOrigin(origin) ? origin : null),
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  )

  // An unexpected throw answers with a generic JSON error: the message of an
  // fs, SQLite or parser error can carry absolute paths and internals, so it
  // goes to the engine log rather than to the client.
  app.onError((err, c) => {
    engineLog.error('http', 'Request failed', {
      method: c.req.method,
      route: routePath(c),
      ...errorFields(err),
      ...(err.stack !== undefined ? { stack: err.stack } : {}),
    })
    return c.json({ error: 'internal error' }, 500)
  })

  app.route('/', healthRoutes())

  const mcpStore = options.project.runs

  // One registry for the whole engine: a run is stoppable through the same call
  // whether the run route, the scheduler, the /mcp tool or a standalone Tools
  // run started it. The caller passes the one the executor already holds.
  const runs = options.runs ?? new CancellationRegistry()

  // Read per request: the port is 0 until the server binds.
  const bound = options.connection
  const enginePort = bound !== undefined ? (): number => bound.port : undefined

  // Built once and shared: the /mcp ProjectToolset and the executor's
  // AgentRunner both read/write through this same deps object. An agent's
  // set_node_output call lands in the run bound to its own token's session
  // (deps.sessions), never in whichever node happens to be running.
  /**
   * Load a saved workflow graph and run it through a fresh GraphExecutor.
   * Shared by the /mcp run tool and the Scheduler so both take the identical
   * path: bundled + custom nodes are merged fresh per run, so custom nodes are
   * runnable without a restart.
   */
  const runGraphWorkflow = async (workflowId: string, targetId: string | null, backendProfileId?: string | null) => {
    const workflow = options.project.workflows.get(workflowId)
    if (workflow === undefined) throw new Error(`unknown workflow: ${workflowId}`)
    const graph = graphSchema.parse(JSON.parse(workflow.graph))
    // An unknown profile id throws here (never a silent fall back to local), so
    // an MCP or scheduled run aimed at a remote host fails loudly instead.
    const backendProfile = resolveRunBackend(options.project, backendProfileId)
    const executor = new GraphExecutor({
      project: options.project,
      bus: options.bus,
      manifests: buildManifestMap(options.registry, options.project),
      store: mcpStore,
      runs,
      ...(enginePort !== undefined ? { enginePort } : {}),
    })
    return executor.run({ graph, workflowId, targetId, testMode: false, ...(backendProfile !== undefined ? { backendProfile } : {}) })
  }

  const browsers = options.browsers ?? {
    registry: new BrowserRegistry(busBrowserPublisher(options.bus)),
    hub: new BrowserHostHub(),
  }
  const vault = options.vault ?? createVault(options.project, options.bus)
  const credentialProxy = options.credentialProxy
  /**
   * The proxy environment for one agent session, with a token that ends with
   * it. Undefined when there is no proxy or the operator switched it off.
   */
  const sessionProxyEnv = (sessionId: string, defer: DeferCleanup): Record<string, string> | undefined => {
    if (credentialProxy === undefined || !isVaultProxyEnabled()) return undefined
    const issued = credentialProxy.issue(sessionId)
    defer(issued.revoke)
    return credentialProxy.envFor(issued.token)
  }
  /** session id → its proxy environment, so that session's run_command calls are routed the same way. */
  const sessionProxyEnvs = new Map<string, Record<string, string>>()
  const toolsetDeps: ToolsetDeps = {
    project: options.project,
    browsers,
    vault,
    proxyEnv: (sessionId) => (sessionId === undefined ? undefined : sessionProxyEnvs.get(sessionId)),
    // Reads the shared executions tables so the assistant can inspect past runs.
    executionStore: mcpStore,
    // Fresh each call so newly-created custom nodes appear in the assistant's
    // node-type catalog without a restart.
    manifests: () => [...buildManifestMap(options.registry, options.project).values()],
    approve: async (sessionId, call, signal) => options.chatSessions?.get(sessionId)?.requestApproval(call, signal) ?? 'denied',
    runWorkflow: async (workflowId, targetId, backend) => {
      const result = await runGraphWorkflow(workflowId, targetId, backend)
      return { executionId: result.executionId, status: result.status === 'succeeded' ? 'success' : 'error' }
    },
  }

  // Fires interval + on_create workflow triggers. Runs workflows through the
  // same GraphExecutor path as the /mcp run tool and the run route. The caller
  // (serve) calls scheduler.start() after the http server binds; on_create is
  // driven live by the project.targets.upsert wrap below.
  /**
   * Run one node on its own, as an action that names a tool does. It goes
   * through the same GraphExecutor as a workflow, as a graph of that single
   * node, so a tool and a built-in recon node behave exactly as on a canvas.
   */
  const runSingleNode = async (
    nodeType: string,
    params: Record<string, unknown>,
    targetId: string | null,
    backendProfileId?: string | null,
  ) => {
    const graph = graphSchema.parse({ nodes: [{ id: nodeType, type: nodeType, data: params }], edges: [] })
    const backendProfile = resolveRunBackend(options.project, backendProfileId)
    const executor = new GraphExecutor({
      project: options.project,
      bus: options.bus,
      manifests: buildManifestMap(options.registry, options.project),
      store: mcpStore,
      runs,
      ...(enginePort !== undefined ? { enginePort } : {}),
    })
    return executor.run({ graph, workflowId: null, targetId, testMode: false, ...(backendProfile !== undefined ? { backendProfile } : {}) })
  }

  const scheduler = new Scheduler({
    project: options.project,
    runWorkflow: runGraphWorkflow,
    runNode: runSingleNode,
  })

  // Publish coalesced `change` events so the renderer refetches live. Installed
  // before the on_create wrap below so that wrap sits on top of it.
  publishChanges(options.project, options.bus)

  // Drive `on_create` schedules from EVERY genuine target creation, not just the
  // POST /targets route. Tool nodes discover targets by calling
  // `project.targets.upsert` directly (subdomain enumeration, port scans, etc.),
  // bypassing the HTTP route entirely; without this wrap those newly-discovered
  // targets would never fire on_create. Wrapping the shared repository instance
  // catches the route, the executor, graph nodes and the /mcp add_target tool in
  // one place. Re-discovery (an already-known target) does not fire. The
  // Scheduler suppresses cascades from within its own runs (see scheduledRun).
  // A target a headless agent recorded does not fire either (see
  // HEADLESS_AGENT_TARGET_SOURCE): a prompt-injected agent must not be able to
  // aim saved workflows at a host of its choosing. The operator sees the
  // target, marked with that source, and runs a workflow on it by hand.
  {
    const targets = options.project.targets
    const upstream = targets.upsert.bind(targets)
    targets.upsert = (input) => {
      const isNew = targets.findByValue(input.kind, input.value) === undefined
      const target = upstream(input)
      if (isNew && firesOnCreate(input.source)) void scheduler.onTargetCreated(target)
      return target
    }
  }

  const ptyRegistry = options.ptyRegistry
  const connection = options.connection
  const agentTokens = options.agentTokens ?? new AgentTokenRegistry()

  // Every spawned agent gets its own scoped token, never the master token: it
  // opens the MCP endpoint with its profile's tools and the hook event post for
  // its own session, and nothing else.
  const issueAgentToken = (profile: AgentProfile, sessionId?: string) =>
    agentTokens.issue({
      profile,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(profile === 'interactive' ? {} : { ttlMs: HEADLESS_TOKEN_TTL_MS }),
    })

  /**
   * Issue a scoped token for one Claude launch, bound to `session.id`, and
   * write the MCP config (and, with `hooks`, the hook settings) that carry it.
   * The cleanup handed to `defer` revokes the token and deletes those files
   * once the agent exits; it is registered before anything is written, so a
   * throw part way through still leaves nothing behind.
   */
  function claudeLaunchFiles(
    port: number,
    profile: AgentProfile,
    defer: DeferCleanup,
    session: { id: string; hooks: true },
  ): { mcpConfig: string; settings: string }
  function claudeLaunchFiles(
    port: number,
    profile: AgentProfile,
    defer: DeferCleanup,
    session: { id: string; hooks?: false },
  ): { mcpConfig: string }
  function claudeLaunchFiles(
    port: number,
    profile: AgentProfile,
    defer: DeferCleanup,
    session: { id: string; hooks?: boolean },
  ): { mcpConfig: string; settings?: string } {
    const issued = issueAgentToken(profile, session.id)
    const dirs: string[] = []
    defer(() => {
      issued.revoke()
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    })
    const mcpConfig = writeAgentMcpConfig({ port, token: issued.token })
    dirs.push(dirname(mcpConfig))
    if (session.hooks !== true) return { mcpConfig }
    const settings = writeAgentHookConfig({ port, token: issued.token, sessionId: session.id })
    dirs.push(dirname(settings))
    return { mcpConfig, settings }
  }

  // Whether `agent` gets the project MCP at launch: a non-Claude agent this
  // engine can inject, with its wiring toggle on (the default).
  const projectMcpWired = (agent: string): boolean =>
    connection !== undefined && isMcpInjectableAgent(agent) && isAgentWiringEnabled(readAgentMcpWiring(), agent)

  // The per-launch injection (project MCP, and opencode's engagement briefing)
  // for a non-Claude agent launching in `cwd`. Gated by the per-agent wiring
  // toggle (default on); returns undefined when the agent is not injectable,
  // the toggle is off, or there is no connection. opencode's briefing is the
  // same orientation Claude gets via --append-system-prompt, delivered through
  // its `instructions`; the others read theirs from a context file (see
  // writeAgentContext). Best-effort throughout: nothing here blocks a spawn.
  const agentLaunchInjection = (
    agent: string,
    profile: AgentProfile,
    sessionId: string,
    defer: DeferCleanup,
    cwd: string,
    team?: readonly OpencodeMember[],
  ): McpInjection | undefined => {
    if (connection === undefined) return undefined
    if (agent === 'claude' || !isMcpInjectableAgent(agent)) return undefined
    // The MCP server is gated by the wiring toggle; the briefing (context) is
    // not — an agent always gets oriented, and the briefing is rendered to match
    // whether it actually has the toolset.
    const wired = projectMcpWired(agent)
    const instructionsFiles: string[] = []
    if (contextFileForAgent(agent) === undefined) {
      try {
        const memoryDir = ensureEngagementMemory(options.project.root, options.project.config.name)
        // The briefing names exactly the tools this launch's profile has.
        const briefing = buildProjectBriefing(options.project, memoryDir, wired ? { profile } : { mcp: false })
        instructionsFiles.push(writeAgentBriefingFile(briefing, options.project.root, profile))
      } catch (e) {
        /* launch without the briefing rather than not at all */
        engineLog.warn('agents', 'Launching without the briefing', { cli: agent, ...errorFields(e) })
      }
    }
    const headless = profile !== 'interactive'
    let mcp: { port: number; token: string; tools?: readonly ToolName[]; timeoutSec?: number } | undefined
    if (wired) {
      const issued = issueAgentToken(profile, sessionId)
      defer(issued.revoke)
      mcp = {
        port: connection.port,
        token: issued.token,
        ...(headless ? { tools: PROFILE_TOOLS[profile] } : {}),
        ...(profile === 'chat' ? { timeoutSec: CHAT_TOOL_TIMEOUT_SEC } : {}),
      }
    }
    return buildAgentMcpInjection(agent, {
      ...(mcp !== undefined ? { mcp } : {}),
      ...(instructionsFiles.length > 0 ? { instructionsFiles } : {}),
      ...(headless ? { headless } : {}),
      ...(team === undefined ? {} : { team }),
      cwd,
    })
  }

  // Deliver the engagement briefing to an agent that has no system-prompt flag
  // and instead reads a working-directory context file (codex/gemini/cursor/
  // hermes → AGENTS.md / GEMINI.md). Written into the agent's launch `cwd` as a
  // managed block that coexists with the user's file and the skills block. The
  // briefing lists the launch profile's tools when this agent is wired to the
  // project MCP, and is MCP-free otherwise (hermes, or the toggle off).
  // Best-effort and unconditional: context does not depend on the MCP toggle.
  // codex, cursor and hermes share AGENTS.md, so it reflects the last launch.
  const writeAgentContext = (agent: string, cwd: string, profile: AgentProfile = 'interactive'): void => {
    const filename = contextFileForAgent(agent)
    if (filename === undefined) return
    try {
      const memoryDir = ensureEngagementMemory(options.project.root, options.project.config.name)
      const briefing = buildProjectBriefing(
        options.project,
        memoryDir,
        projectMcpWired(agent) ? { profile } : { mcp: false },
      )
      writeBriefingContextBlock(cwd, filename, briefing)
    } catch (e) {
      /* context is best-effort; never block the spawn */
      engineLog.warn('agents', 'Could not write the agent context file', { cli: agent, ...errorFields(e) })
    }
  }

  // One saved-agents store shared by the CRUD routes and the team launcher, so a
  // team's edited roster is what actually gets passed to `claude --agents`.
  const savedAgentsStore = new SavedAgentsStore()

  /**
   * The saved roster for a team `agent` string (`<base>-team:<id>`), matched
   * across the local DB and the global file, or undefined when none is found.
   */
  const findTeamMembers = (agentStr: string): SavedAgentMember[] | undefined => {
    let global: SavedAgent[]
    try {
      global = savedAgentsStore.list()
    } catch (e) {
      engineLog.warn('agents', 'Could not read saved agents', errorFields(e))
      global = []
    }
    const saved = [...options.project.savedAgents.list(), ...global].find(
      (a) => a.agent === agentStr && a.members !== undefined && a.members.length > 0,
    )
    return saved?.members !== undefined && saved.members.length > 0 ? saved.members : undefined
  }

  /**
   * Resolve the `--agents` payload for a Claude team launch. Prefers the saved
   * team's edited roster; falls back to the built-in constant when none is found,
   * so a launch never dies.
   */
  const resolveTeamAgents = (agentStr: string): Record<string, AgentDefinition> => {
    const members = findTeamMembers(agentStr)
    return members !== undefined ? buildAgentsPayloadFromMembers(members) : buildAgentsPayload(resolveTeam(agentStr))
  }

  // When the caller supplies a pty registry and connection info (the real
  // `serve` command), build the internal AgentRunner from the shared
  // toolsetDeps so agent nodes reach the same MCP-backed project as /mcp.
  const agentRunner: AgentRunner | undefined =
    options.agentRunner ??
    (ptyRegistry !== undefined && connection !== undefined
      ? new AgentRunner({
          bus: options.bus,
          project: options.project,
          registry: ptyRegistry,
          toolsetDeps,
          buildArgv: ({ prompt, agent, sessionId, allowUnrestrictedCli, defer, cwd }) => {
            const requested = agent ?? 'claude'
            // An unknown name runs claude, as the adapter lookup always has.
            const name = HEADLESS_CLI_RESTRICTION[requested] === undefined ? 'claude' : requested
            // Every other CLI runs with its own shell, edit and web tools locked
            // down as far as it allows, or is refused (see headless-cli.ts),
            // and gets the project MCP limited to the workflow profile's tools.
            if (name !== 'claude') {
              return headlessCliLaunch(name, prompt, {
                allowUnrestricted: allowUnrestrictedCli,
                defer,
                mcp: () => agentLaunchInjection(name, 'workflow', sessionId, defer, cwd),
              })
            }
            const { mcpConfig } = claudeLaunchFiles(connection.port, 'workflow', defer, { id: sessionId })
            // Pre-allow the workflow profile's tools one by one so set_node_output
            // isn't denied in headless mode while run_command stays denied.
            // --allowedTools is variadic, so keep --mcp-config last.
            return ['claude', '-p', prompt, '--allowedTools', ...claudeAllowedTools('workflow'), '--mcp-config', mcpConfig]
          },
        })
      : undefined)

  // The AI workflow assistant runner: spawns the selected agent headless with
  // the project MCP config and the SAME shared toolsetDeps, so its
  // list_node_types/get_workflow_graph/propose_workflow MCP calls reach this
  // project. Only Claude speaks our --mcp-config toolset (so it can propose);
  // Codex runs headless best-effort and its stdout is taken as advice only.
  const assistantRunner: AssistantRunner | undefined =
    ptyRegistry !== undefined && connection !== undefined
      ? new AssistantRunner({
          registry: ptyRegistry,
          toolsetDeps,
          cwd: options.project.root,
          buildArgv: ({ prompt, agent, resume, sessionId, defer }) => {
            if (agent === 'codex') {
              // Best-effort headless Codex: no MCP wiring, advice only, and its
              // own shell, writes, network and user MCP servers locked down
              // like a codex agent node.
              return resume !== undefined && resume !== ''
                ? ['codex', 'exec', 'resume', ...codexHeadlessFlags(), resume, prompt]
                : ['codex', 'exec', '--sandbox', 'read-only', ...codexHeadlessFlags(), '--', prompt]
            }
            const { mcpConfig } = claudeLaunchFiles(connection.port, 'assistant', defer, { id: sessionId })
            // `--mcp-config <configs...>` is variadic: it consumes every arg that
            // follows it, so the prompt must NOT come after it (else Claude reads
            // the prompt as a config file path — ENAMETOOLONG). Pass the prompt as
            // the positional right after -p and keep --mcp-config last (the proven
            // order the agent-node runner uses).
            const base = ['claude', '-p', prompt, '--output-format', 'json']
            const withResume = resume !== undefined && resume !== '' ? [...base, '--resume', resume] : base
            // Headless claude has no interactive approval, so pre-allow the
            // assistant profile's tools by name or every tool call is denied.
            // --allowedTools is also variadic, so keep --mcp-config last.
            return [...withResume, '--allowedTools', ...claudeAllowedTools('assistant'), '--mcp-config', mcpConfig]
          },
        })
      : undefined

  /** The CLI a chat runs: a team's is its lead's. */
  const chatCliOf = (agent: string): string => (isTeamAgent(agent) ? teamBaseOf(agent) : agent)

  /**
   * The command for one chat turn. Each turn is its own headless process, so it
   * gets its own scoped token and temp files, released when the turn ends.
   */
  const chatTurnLaunch = (agent: string, id: string, turn: ChatTurn, resume: string | undefined): ChatLaunch => {
    const cleanup = new LaunchCleanup()
    try {
      const isTeam = isTeamAgent(agent)
      const cli = chatCliOf(agent)
      const { root } = options.project
      const prompt = turn.text.includes('/') ? expandSkills(turn.text, chatSkills(cli, root)) : turn.text
      const files = turn.attachments.map((a) => ({ ...a, path: attachmentPath(root, a.id) ?? '' }))
      const common = { resume, defer: cleanup.defer, model: turn.model, effort: turn.effort, files }
      const { argv, env } =
        cli === 'claude'
          ? chatLaunch(cli, prompt, {
              ...common,
              claude: { ...claudeChatFiles(id, cleanup.defer), ...(isTeam ? { team: resolveTeamAgents(agent) } : {}) },
            })
          : chatLaunch(cli, prompt, {
              ...common,
              mcp: agentLaunchInjection(
                cli,
                'chat',
                id,
                cleanup.defer,
                options.project.root,
                isTeam ? opencodeTeamMembers(findTeamMembers(agent) ?? []) : undefined,
              ),
            })
      return { argv, ...(env === undefined ? {} : { env }), cleanup: cleanup.run }
    } catch (e) {
      cleanup.run()
      throw e
    }
  }

  const claudeChatFiles = (id: string, defer: DeferCleanup): { mcpConfig: string; briefing?: string } => {
    if (connection === undefined) throw new Error('the engine has no connection')
    const { mcpConfig } = claudeLaunchFiles(connection.port, 'chat', defer, { id })
    try {
      const memoryDir = ensureEngagementMemory(options.project.root, options.project.config.name)
      return { mcpConfig, briefing: buildProjectBriefing(options.project, memoryDir, { profile: 'chat' }) }
    } catch (e) {
      /* launch without the briefing rather than not at all */
      engineLog.warn('agents', 'Launching without the briefing', { cli: 'claude', ...errorFields(e) })
      return { mcpConfig }
    }
  }

  const createTerminal: TerminalCreator | undefined =
    options.createTerminal ??
    (ptyRegistry !== undefined && connection !== undefined
      ? ({ kind, agent, resume, prompt, mode, model, effort }) => {
          const id = newId()
          // Chat needs a driver for the agent's structured output. Any other agent
          // opens as a plain terminal.
          const chatAgent = agent ?? 'claude'
          const driver = chatDriverFor(chatCliOf(chatAgent))
          const { chatSessions } = options
          if (mode === 'chat' && kind !== 'shell' && driver !== undefined && chatSessions !== undefined) {
            // A reloaded window restores its chats while this engine still has them
            // open, maybe mid-turn: hand the same one back.
            const open = resume === undefined || resume === '' ? undefined : [...chatSessions].find(([, s]) => s.resumeId === resume)
            if (open !== undefined) return { id: open[0], mode: 'chat' }
            writeAgentContext(chatCliOf(chatAgent), options.project.root, 'chat')
            const session = new ChatSession({
              driver,
              cwd: options.project.root,
              unsetEnv: CLAUDE_SESSION_MARKERS,
              resumeId: resume === '' ? undefined : resume,
              launch: (turn, resumeId) => chatTurnLaunch(chatAgent, id, turn, resumeId),
              model,
              effort,
            })
            if (session.resumeId !== undefined) {
              const { chats, root } = options.project
              chats.adopt(session.resumeId, id, chatAgent)
              // The conversation may have been held in a terminal until now.
              if (chatCliOf(chatAgent) === 'claude' && chats.history(id).length === 0) {
                for (const message of readTranscript(root, session.resumeId)) chats.save(id, message)
              }
            }
            chatSessions.set(id, session)
            const persistence = persistChatEvents(id, chatAgent, session, options.project.chats)
            const status = publishChatStatus(id, session, options.bus)
            session.onClose(() => {
              persistence.dispose()
              status.dispose()
              chatSessions.delete(id)
            })
            if (prompt !== undefined && prompt !== '' && session.resumeId === undefined) session.sendMessage(prompt)
            return { id, mode: 'chat' }
          }
          if (kind === 'shell') {
            // A plain interactive shell in the engagement directory.
            const shell = process.env.SHELL ?? (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash')
            ptyRegistry.create(id, {
              command: shell,
              args: [],
              cwd: options.project.root,
              unsetEnv: CLAUDE_SESSION_MARKERS,
            })
            return { id, ...(mode === 'chat' ? { mode: 'terminal' as const } : {}) }
          }
          const isTeam = isTeamAgent(agent)
          // A team launches its base CLI (claude or opencode); a plain agent runs
          // its own CLI. Claude and Claude teams take the Claude Code flag tail.
          const teamBase = isTeam ? teamBaseOf(agent ?? '') : undefined
          const adapterName = isTeam ? teamBase ?? 'claude' : agent ?? 'claude'
          const adapter = agentAdapters[adapterName] ?? agentAdapters.claude
          if (adapter === undefined) throw new Error('claude agent adapter is not registered')
          const isClaude = adapterName === 'claude'
          // `--mcp-config`, `--settings` (hooks) and `--agents` are Claude Code
          // flags. Appending them to another agent's CLI (codex, gemini, …) makes
          // it error out and exit — the tab would blink and close. So only Claude
          // (and Claude teams, which launch the claude CLI) get this tail.
          const tail: string[] = []
          // The terminal's scoped token and its temp files end with the terminal.
          // Every launch below goes through `spawn`, which also strips the
          // launching session's Claude markers. Until a pty is running, the
          // `finally` below owns the cleanup: any throw between issuing the
          // token and the spawn (a briefing, a team roster, the spawn itself)
          // revokes it there instead of leaving it valid until a restart.
          const cleanup = new LaunchCleanup()
          let spawned = false
          const spawn = (spawnOptions: Omit<Parameters<typeof ptyRegistry.create>[1], 'unsetEnv'>): void => {
            ptyRegistry.create(id, { ...spawnOptions, unsetEnv: CLAUDE_SESSION_MARKERS }).onExit(cleanup.run)
            spawned = true
          }
          try {
            if (isClaude) {
              // Hooks report the agent's lifecycle (and its sub-agents) back so the
              // desktop can show real status. The operator watches this terminal,
              // so it gets the interactive profile: every tool, behind Claude's
              // own permission prompts.
              const { mcpConfig, settings } = claudeLaunchFiles(connection.port, 'interactive', cleanup.defer, { id, hooks: true })
              tail.push('--mcp-config', mcpConfig, '--settings', settings)
              // Tell the agent what engagement it is in: which backends it can run
              // on, what is already in the inventory, and that the MCP server holds
              // the live state. Without it the agent has the tools but no reason to
              // call them, so it starts blind in the engagement directory.
              // Best-effort — a briefing that cannot be built never blocks a spawn.
              try {
                // Seed the engagement's memory index before briefing the agent
                // about it, so it finds an empty index rather than a missing file.
                const memoryDir = ensureEngagementMemory(options.project.root, options.project.config.name)
                tail.push('--append-system-prompt', buildProjectBriefing(options.project, memoryDir))
              } catch (e) {
                /* launch without the briefing rather than not at all */
                engineLog.warn('agents', 'Launching without the briefing', { cli: adapterName, ...errorFields(e) })
              }
              if (isTeam) tail.push('--agents', JSON.stringify(resolveTeamAgents(agent ?? 'claude-team')))
            }
            // An opencode team reads its roster from `.opencode/agent/*.md` in the
            // engagement dir (opencode has no inline flag), so materialise the saved
            // members there before launch. Best-effort: never block the spawn.
            if (isTeam && teamBase === 'opencode') {
              try {
                const members = findTeamMembers(agent ?? '')
                if (members !== undefined) writeOpencodeTeamAgents(options.project.root, members)
              } catch (e) {
                /* roster write is best-effort */
                engineLog.warn('agents', 'Could not write the team roster', { cli: teamBase, ...errorFields(e) })
              }
            }
            // Agent Skills: when a skills folder is configured and this agent is
            // enabled, append the native skill flag. Claude (incl. teams) loads
            // skills from a wrapped plugin (--plugin-dir); Hermes takes --skills
            // directly. Guard all fs so a skills failure never breaks the launch.
            try {
              // A team uses its base CLI's skills toggle (claude teams → claude).
              const skillAgentId = isTeam ? teamBase ?? 'claude' : agent ?? ''
              const skillsCfg = readSkillsConfig(options.project.root)
              if (skillsCfg.folder !== null && skillsCfg.enabled[skillAgentId] === true) {
                if (skillAgentId === 'claude') {
                  const pluginDir = writeClaudeSkillsPlugin(skillsCfg.folder)
                  if (pluginDir !== null) tail.push('--plugin-dir', pluginDir)
                } else if (skillAgentId === 'hermes') {
                  tail.push('--skills', skillsCfg.folder)
                }
              }
            } catch (e) {
              /* skills wiring is best-effort; never block the spawn */
              engineLog.warn('agents', 'Could not wire agent skills', { cli: adapterName, ...errorFields(e) })
            }
            // Non-Claude agents get the project MCP (and opencode its briefing)
            // wired in the same spirit as Claude's flag tail: per launch, gated
            // by the wiring toggle.
            const mcpInjection = agentLaunchInjection(adapterName, 'interactive', id, cleanup.defer, options.project.root)
            // Route the agent's shell through the credential proxy, and let go of
            // everything the vault holds for this session when the terminal ends.
            cleanup.defer(() => {
              sessionProxyEnvs.delete(id)
              vault.endSession(id)
            })
            const proxyEnv = sessionProxyEnv(id, cleanup.defer)
            if (proxyEnv !== undefined) sessionProxyEnvs.set(id, proxyEnv)
            const mcpSpawnEnv =
              proxyEnv === undefined && mcpInjection?.env === undefined ? undefined : { ...proxyEnv, ...mcpInjection?.env }
            if (mcpInjection?.args !== undefined) tail.push(...mcpInjection.args)
            // Agents without a system-prompt flag get the briefing through the
            // context file they read from the launch directory (the engagement
            // root, this terminal's cwd). No-op for claude/opencode.
            writeAgentContext(adapterName, options.project.root)
            const wantResume = typeof resume === 'string' && resume !== ''
            // Fresh interactive launch: prime with the caller's prompt (if any) as
            // the interactive positional, so e.g. `claude "<prompt>"` opens the TUI
            // already primed with the task.
            const freshArgv = [...adapter.buildArgv({ prompt: prompt ?? '', headless: false }), ...tail]
            if (!wantResume) {
              const [command, ...args] = freshArgv
              spawn({
                command: command ?? process.execPath,
                args,
                cwd: options.project.root,
                ...(mcpSpawnEnv !== undefined ? { env: mcpSpawnEnv } : {}),
              })
              return { id, ...(mode === 'chat' ? { mode: 'terminal' as const } : {}) }
            }
            // Resume the prior conversation by id. A stale/invalid id makes the CLI
            // exit non-zero, so on POSIX we OR into a fresh launch (`resume || exec
            // fresh`) in the same cwd — the pane always opens instead of dying. On
            // win32 we spawn the resume argv directly (no shell fallback).
            const resumeArgv = [...adapter.buildArgv({ prompt: '', headless: false, resume }), ...tail]
            if (process.platform === 'win32') {
              const [command, ...args] = resumeArgv
              spawn({
                command: command ?? process.execPath,
                args,
                cwd: options.project.root,
                ...(mcpSpawnEnv !== undefined ? { env: mcpSpawnEnv } : {}),
              })
              return { id, ...(mode === 'chat' ? { mode: 'terminal' as const } : {}) }
            }
            const line = `${resumeArgv.map(shQuote).join(' ')} || exec ${freshArgv.map(shQuote).join(' ')}`
            spawn({
              command: '/bin/sh',
              args: ['-c', line],
              cwd: options.project.root,
              ...(mcpSpawnEnv !== undefined ? { env: mcpSpawnEnv } : {}),
            })
            return { id, ...(mode === 'chat' ? { mode: 'terminal' as const } : {}) }
          } finally {
            if (!spawned) cleanup.run()
          }
        }
      : undefined)

  const api = new Hono()
  api.use('*', bearerAuth(options.token, { registry: agentTokens, routes: AGENT_API_ROUTES }))
  // A secret or backend env value written here must be masked in logs from the
  // next line on, so refresh the engine's mask list after any successful write.
  api.use('*', async (c, next) => {
    await next()
    if (c.req.method !== 'GET' && c.res.ok && /^\/api\/(secrets|backends|credentials|credential-asks)(\/|$)/.test(c.req.path)) {
      engineLog.setMasks([...collectMasks(options.project), ...safeMaskValues(vault)])
    }
  })
  // on_create is fired by the repository wrap above (covers this route + tool
  // nodes), so the route no longer needs its own onCreated hook.
  api.route('/', targetRoutes(options.project))
  api.route('/', scopeRuleRoutes(options.project))
  api.route('/', projectRoutes(options.project))
  api.route('/', overviewRoutes(options.project))
  api.route('/', nodeRoutes(options.project, options.registry, options.executor))
  api.route('/', workflowRoutes(options.project))
  api.route('/', backendRoutes(options.project))
  api.route('/', customNodeRoutes(options.project, options.registry))
  api.route('/', secretRoutes(options.project))
  api.route('/', credentialRoutes(vault))
  api.route('/', agentRoutes())
  api.route('/', agentModelsRoutes())
  api.route('/', chatRoutes(options.project))
  api.route(
    '/',
    toolRoutes({
      manifests: () => [...buildManifestMap(options.registry, options.project).values()],
      backends: () => options.project.backends.list(),
    }),
  )
  api.route('/', filesRoutes(options.project))
  api.route('/', gitRoutes(options.project))
  api.route('/', sessionRoutes(options.project))
  api.route('/', teamRoutes())
  api.route('/', usageRoutes(options.project))
  api.route('/', skillRoutes(options.project))
  api.route('/', agentMcpRoutes())
  api.route('/', usageLimitsRoutes())
  api.route('/', findingRoutes(options.project))
  api.route('/', logLevelRoutes())
  api.route('/', scheduleRoutes(options.project, () => scheduler.start()))
  api.route(
    '/',
    actionRoutes({
      project: options.project,
      nodeTypes: () => new Set([...buildManifestMap(options.registry, options.project).keys(), ...STANDALONE_BUILTIN_NODES]),
      onChange: () => scheduler.start(),
    }),
  )
  api.route('/', savedAgentRoutes(options.project, savedAgentsStore))
  api.route(
    '/',
    executionRoutes({
      project: options.project,
      bus: options.bus,
      registry: options.registry,
      runs,
      ...(agentRunner !== undefined ? { agentRunner } : {}),
      ...(enginePort !== undefined ? { enginePort } : {}),
    }),
  )
  if (createTerminal !== undefined) {
    api.route('/', terminalRoutes(createTerminal, (id) => options.chatSessions?.get(id)?.close()))
  }
  if (assistantRunner !== undefined) {
    api.route('/', assistantRoutes({ project: options.project, runner: assistantRunner }))
  }
  api.route('/', browserRoutes(browsers.registry, browsers.hub))
  api.route('/', agentHookRoutes(options.bus, new TranscriptWatchers(options.bus)))

  // "Start with AI": parse a free-form scope into targets. When claude is the
  // chosen agent and we have a live pty + connection, run it headless with the
  // MCP toolset + lifecycle hooks (streamed under the runId); otherwise the run
  // falls back to the deterministic parser. Either way the deterministic
  // reconcile guarantees the targets land.
  const buildScopeRunAgent: RunAgentFactory | undefined =
    ptyRegistry !== undefined && connection !== undefined
      ? (agent, runId) => {
          if (agent !== 'claude') return undefined
          return ({ scope, description }) =>
            new Promise<void>((resolve) => {
              const cleanup = new LaunchCleanup()
              try {
                const { mcpConfig, settings } = claudeLaunchFiles(connection.port, 'scope', cleanup.defer, { id: runId, hooks: true })
                // Prompt right after -p; --allowedTools + --mcp-config are variadic,
                // so keep --mcp-config last (the proven order used elsewhere).
                const argv = [
                  'claude',
                  '-p',
                  buildScopePrompt(scope, description),
                  '--output-format',
                  'json',
                  '--allowedTools',
                  ...claudeAllowedTools('scope'),
                  '--settings',
                  settings,
                  '--mcp-config',
                  mcpConfig,
                ]
                const [command, ...args] = argv
                const session = ptyRegistry.create(newId(), {
                  command: command ?? 'claude',
                  args,
                  cwd: options.project.root,
                  unsetEnv: CLAUDE_SESSION_MARKERS,
                })
                session.onExit(() => {
                  cleanup.run()
                  resolve()
                })
              } catch (e) {
                // A missing claude binary, or a launch file that could not be
                // written: revoke and clean up, then resolve so the run reports.
                engineLog.warn('agents', 'Scope agent could not launch', errorFields(e))
                cleanup.run()
                resolve()
              }
            })
        }
      : undefined
  api.route(
    '/',
    scopeRoutes({
      project: options.project,
      bus: options.bus,
      toolsetDeps,
      ...(buildScopeRunAgent !== undefined ? { buildRunAgent: buildScopeRunAgent } : {}),
    }),
  )
  app.route('/api', api)

  const toolset = new ProjectToolset(toolsetDeps)
  // The browser driver holds its own copy of the vault, so the operator's own
  // browsing is authenticated too. Refresh it when the vault changes, and when
  // a browser opens or changes hands (a session-only credential follows its owner).
  options.bus.subscribe((e) => {
    const vaultChanged = e.type === 'credential' && e.nodeId === 'changed'
    const browserChanged = e.type === 'browser' && (e.nodeId === 'opened' || e.nodeId === 'owner')
    if (vaultChanged || browserChanged) toolset.syncBrowserCredentials()
  })
  app.route('/', mcpRoute(toolset, options.token, agentTokens))

  const engineApp = app as EngineApp
  engineApp.scheduler = scheduler
  return engineApp
}

/** The vault over an engagement's credentials, with the scope verdict the pop-up shows beside a host. */
export function createVault(project: Project, bus?: EventBus): CredentialVault {
  return new CredentialVault({
    repo: project.credentials,
    key: vaultKey,
    ...(bus === undefined ? {} : { bus }),
    scopeOf: (host) => {
      const asset = canonicaliseAsset({ kind: 'url', value: `https://${host}/` })
      if (!isCanonicalAsset(asset)) return undefined
      return evaluateScope(asset, project.scopeRules.all()).status
    },
  })
}

/** The vault's values for the log masks. A vault that cannot be opened masks nothing rather than failing the request. */
export function safeMaskValues(vault: CredentialVault): string[] {
  try {
    return vault.maskValues()
  } catch {
    return []
  }
}
