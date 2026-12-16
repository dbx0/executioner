import type { Project } from '@exe/project'
import { PROFILE_TOOLS, type AgentProfile, type ToolName } from '../mcp/toolset.js'
import { engineLog, errorFields } from '../infra/log.js'

/**
 * The orientation an agent gets at launch.
 *
 * A spawned agent starts in the engagement directory with the `project` MCP
 * server attached, but nothing tells it what the engagement *is*: which target
 * it is working, that the tooling lives on a remote backend rather than this
 * laptop, or that an asset inventory and a findings list already exist. It has
 * the tools to discover all of that and no reason to call them, so it behaves
 * like a fresh shell in an unfamiliar folder.
 *
 * This builds a short briefing passed via `claude --append-system-prompt`. It
 * is a snapshot: the MCP tools stay the source of truth, and the briefing says
 * so rather than pretending to be current.
 */

/**
 * One line per project MCP tool, for the tool list in the briefing. Keyed by
 * every tool so a new tool cannot ship without one; the list an agent sees is
 * filtered to its profile's tools, so it is never told about one it lacks.
 */
const TOOL_BRIEFS: Record<ToolName, string> = {
  list_targets: 'the asset inventory',
  get_target: 'one target with its recorded facts and findings',
  upsert_target: 'record an asset you confirmed',
  list_scope_rules: 'the engagement boundary',
  add_scope_rule: 'record a scope include or exclude',
  set_program_description: 'record the program brief',
  list_findings: 'what has been proven so far',
  add_finding:
    'record a proven issue with a severity, a short description and the evidence in `details`; re-reporting one you already filed refreshes it rather than duplicating it. Write `description` and `details` as Markdown, with a fenced code block around every command, request, response and payload',
  update_finding: 'change a finding, such as setting its status once triaged',
  list_backends: 'the execution backends',
  list_credentials: 'the credentials in the vault, by name, host and username; never the secret',
  request_credential: 'ask the operator for a credential through a pop-up; you get a name back, never the value',
  run_command: 'run a shell command on a backend',
  list_workflows: 'the saved workflows',
  run_workflow: 'run a saved workflow against a target',
  list_executions: 'past workflow runs',
  get_execution: 'what one past run did, node by node',
  list_node_types: 'the node types a workflow can use',
  get_workflow_graph: 'the workflow graph this run is editing',
  propose_workflow: 'hand the operator a workflow graph to review and apply',
  set_node_output: 'return this agent node’s structured result to the workflow',
  browser_open: 'open the browser the operator shares with you, optionally at a url',
  browser_navigate: 'go to a url in the shared browser; the result reports scope without blocking',
  browser_snapshot: 'read the page as text with refs for its elements',
  browser_click: 'click an element by its snapshot ref',
  browser_type: 'type into an element by its snapshot ref',
  browser_press: 'press a key on the page',
  browser_select: 'choose options in a select by its snapshot ref',
  browser_eval: 'evaluate JavaScript in the page',
  browser_wait: 'wait for a selector or a navigation',
  browser_screenshot: 'save a screenshot as evidence and see it',
  browser_log: 'console messages and dialogs, including ones the operator triggered',
  browser_network: 'list the requests the page made, with ids for response bodies',
  browser_response_body: 'read the response body of a request from the network list',
  browser_rewrite_rules: 'replace the rules that rewrite this browser’s requests and responses',
  browser_upload: 'set files on a file input by its snapshot ref',
  browser_mouse: 'move, click, press or scroll the mouse at viewport coordinates',
  browser_drag: 'drag from one element or point to another',
  browser_emulate: 'override the user agent, geolocation, locale or timezone',
  browser_tabs: 'list, switch, open and close the tabs of your browser; the other browser tools act on the tab in front',
  browser_fill_credential: 'sign in to a login form with a vault credential; the app types it, you never see it',
  browser_ask_operator: 'ask the operator to do one short thing only they can do in the browser, like a CAPTCHA or a push approval — never for questions, decisions, credentials or setting up accounts',
}

/** Targets listed inline before the briefing switches to "call list_targets". */
const MAX_TARGETS = 25

/** Order findings worst-first regardless of how they were recorded. */
const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info']

function severityBreakdown(severities: readonly string[]): string {
  const counts = new Map<string, number>()
  for (const s of severities) {
    const key = s.trim().toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const known = SEVERITY_ORDER.filter((s) => counts.has(s)).map((s) => `${counts.get(s)!} ${s}`)
  const other = [...counts.keys()]
    .filter((s) => !SEVERITY_ORDER.includes(s))
    .sort()
    .map((s) => `${counts.get(s)!} ${s}`)
  return [...known, ...other].join(', ')
}

/**
 * One line per backend. `env` values are deliberately omitted — a profile's
 * environment can carry credentials, and the agent only needs to know the
 * variable exists.
 */
function backendLines(project: Project): string[] {
  const lines = ['- `local` — this machine (the default when `backend` is omitted)']
  for (const b of project.backends.list()) {
    const where =
      b.kind === 'ssh'
        ? `ssh ${b.user ?? '?'}@${b.host ?? '?'}${b.port !== undefined ? `:${b.port}` : ''}`
        : b.kind === 'docker'
          ? `docker ${b.image ?? '?'}`
          : 'local'
    const workdir = b.workdir !== undefined && b.workdir !== '' ? `, workdir ${b.workdir}` : ''
    const env = b.env !== undefined && Object.keys(b.env).length > 0 ? `, env ${Object.keys(b.env).sort().join('/')}` : ''
    lines.push(`- \`${b.id}\` — ${b.name}: ${where}${workdir}${env}`)
  }
  return lines
}

/**
 * Build the launch briefing for an engagement. Never throws: a repository that
 * cannot be read is simply left out rather than blocking the spawn.
 *
 * `mcp` (default true) tailors the briefing to whether this agent actually has
 * the project MCP toolset. With it on, the briefing tells the agent to read and
 * write engagement state through the MCP tools. With it off — an agent that gets
 * the context but not the toolset — those instructions are dropped: the agent is
 * oriented with the same snapshot, but never told to call tools it does not have.
 *
 * `profile` (default `interactive`) names which tools the agent has: every
 * tool the briefing mentions is taken from that profile's PROFILE_TOOLS, so a
 * headless agent is never told to call `run_command` or anything else it would
 * be refused.
 */
export function buildProjectBriefing(
  project: Project,
  memoryDir?: string,
  opts?: { mcp?: boolean; profile?: AgentProfile },
): string {
  const mcp = opts?.mcp ?? true
  const profile = opts?.profile ?? 'interactive'
  const tools: readonly ToolName[] = mcp ? PROFILE_TOOLS[profile] : []
  const has = (tool: ToolName): boolean => tools.includes(tool)
  const canWriteFiles = profile === 'interactive'
  const sections: string[] = [
    'You are running inside Executioner, a workspace for an authorised offensive-security engagement. This briefing orients you; act on the operator’s request, not on the briefing alone.',
    `Engagement: ${project.config.name}\nEngagement directory: ${project.root} (your working directory)`,
  ]

  // The backend section only makes sense with the MCP `run_command` tool; a
  // non-MCP agent can only run things itself in the working directory, and a
  // headless one cannot run commands at all.
  if (has('run_command')) {
    try {
      const backends = backendLines(project)
      sections.push(
        [
          'Execution backends — pass the id as `backend` to the `run_command` MCP tool:',
          ...backends,
          backends.length > 1
            ? 'Scanning and exploitation tooling is generally installed on the configured backends rather than on this machine, so prefer a backend over `local` for tool runs and check with `run_command` before assuming a binary is missing.'
            : 'No remote backend is configured, so commands run on this machine.',
        ].join('\n'),
      )
    } catch (e) {
      /* a backend read failure must not block the launch */
      engineLog.warn('agents', 'Briefing could not read backends', errorFields(e))
    }
  }

  try {
    const targets = project.targets.all()
    if (targets.length === 0) {
      sections.push(
        has('upsert_target')
          ? 'Targets: none recorded yet. Record each asset you confirm with `upsert_target` so the rest of the workspace sees it.'
          : 'Targets: none recorded yet.',
      )
    } else {
      const shown = targets.slice(0, MAX_TARGETS).map((t) => `- ${t.kind} ${t.value}`)
      const more =
        targets.length > MAX_TARGETS
          ? has('list_targets')
            ? `\n…and ${targets.length - MAX_TARGETS} more — call \`list_targets\` for the full inventory.`
            : `\n…and ${targets.length - MAX_TARGETS} more.`
          : ''
      sections.push(`Targets recorded (${targets.length}):\n${shown.join('\n')}${more}`)
    }
  } catch (e) {
    /* target read failure: fall through to the tool list below */
    engineLog.warn('agents', 'Briefing could not read targets', errorFields(e))
  }

  try {
    const findings = project.findings.list()
    sections.push(
      findings.length === 0
        ? has('add_finding')
          ? 'Findings: none recorded yet. Record what you prove with `add_finding`.'
          : 'Findings: none recorded yet.'
        : has('list_findings')
          ? `Findings recorded: ${findings.length} (${severityBreakdown(findings.map((f) => f.severity))}). Call \`list_findings\` before reporting so you do not duplicate one.`
          : `Findings recorded: ${findings.length} (${severityBreakdown(findings.map((f) => f.severity))}).`,
    )
  } catch (e) {
    /* finding read failure: fall through */
    engineLog.warn('agents', 'Briefing could not read findings', errorFields(e))
  }

  if (has('request_credential')) {
    sections.push(
      [
        'Credentials: this engagement has a vault, and you use what is in it without ever holding the values.',
        '- When you meet a 401, a 403 or a login wall, call `list_credentials`. If nothing covers that host, call `request_credential`: the operator types the secret into a pop-up and you get back only a name. If it returns `pending`, call it again straight away and keep calling until it is answered; do not stop and ask the operator to tell you when they are done. Never ask for a password, token or key in chat, and never ask the operator to paste one.',
        '- Your shell is already routed through a local proxy (`$HTTP_PROXY`). For a host a credential is bound to, it adds the header for you and removes the value from responses, so send no credential yourself: plain `curl https://host/` is authenticated. A tool that ignores the proxy variables takes it through its own flag, for example `ffuf -x "$HTTP_PROXY"` or `nuclei -proxy "$HTTP_PROXY"`.',
        '- The same applies to `run_command` on `local`. A remote backend does not go through the proxy, so run requests that need a vault credential from your own shell or on `local`.',
        '- A header you send yourself always wins, so testing other credentials works as usual. To send a request with no credential at all, bypass the proxy (`curl --noproxy "*"`). When a host has several identities, pick one with the request header `X-Executioner-Credential: <name>`.',
        ...(has('browser_fill_credential')
          ? ['- In the shared browser, HTTP basic auth prompts and header credentials are answered from the vault on their own. For a login form, take a snapshot and call `browser_fill_credential` with the refs of the fields; never type a password with `browser_type`. For an MFA, SMS or email code, call `request_credential` with kind `code` and type it with `browser_fill_credential` and `fieldRef`: the operator enters it in a pop-up and it never passes through you.']
          : []),
        '- If the target rejects a stored credential, call `request_credential` again with `replace: true` rather than asking in chat.',
      ].join('\n'),
    )
  }

  if (memoryDir !== undefined) {
    sections.push(
      [
        `Engagement memory: ${memoryDir}`,
        'Its `MEMORY.md` is the index — one line per memory, with the memory itself in its own file alongside. It carries across agents and sessions in this engagement, so it is how the next agent starts from what you learned instead of from nothing. An empty index is normal on a new engagement, not a missing file.',
        ...(canWriteFiles
          ? [
              'Worth recording: which backend actually has which tooling installed, scope decisions and what the programme excluded, credentials already verified (and how), target quirks such as a WAF that blocks a technique, and dead ends so they are not re-run.',
              has('upsert_target') && has('add_finding')
                ? 'Not worth recording: anything the project already holds. Confirmed assets belong in `upsert_target` and proven issues in `add_finding` — memory is for what those cannot express.'
                : 'Not worth recording: anything the project already holds — memory is for what the target and finding records cannot express.',
            ]
          : ['This run cannot edit files, so read the memory for what earlier agents learned but do not try to add to it.']),
      ].join('\n'),
    )
  }

  if (tools.length > 0) {
    const lines = tools.map((tool) => `- \`${tool}\`: ${TOOL_BRIEFS[tool]}`)
    const records = (['upsert_target', 'add_finding'] as const).filter(has)
    sections.push(
      [
        'The `project` MCP server is this engagement’s live state and the source of truth — the numbers above are a snapshot taken when you launched. These are the tools you have:',
        ...lines,
        ...(has('run_command')
          ? []
          : ['You cannot run commands or workflows in this session; any other project tool is refused.']),
        ...(profile === 'chat'
          ? [
              'The operator is talking to you in a chat and approves each `run_command` and `run_workflow` call there. Use `run_command` for every shell command, not a shell of your own. Just make the call: the app asks for you, so do not ask for permission in words first. If it returns `pending`, make the same call again.',
            ]
          : []),
        ...(records.length > 0
          ? [
              `Record ${records.map((t) => (t === 'upsert_target' ? 'confirmed assets' : 'findings')).join(' and ')} through those tools rather than only in chat, or the work is invisible to the rest of the workspace and to the next agent.`,
            ]
          : []),
      ].join('\n'),
    )
  } else {
    sections.push(
      'The numbers above are a snapshot from when you launched. You do not have this engagement’s MCP toolset, so work from your own tools in the engagement directory and report what you find to the operator.',
    )
  }

  return sections.join('\n\n')
}
