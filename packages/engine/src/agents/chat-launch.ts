import { claudeAllowedTools } from '../mcp/agent-config.js'
import type { McpInjection } from '../mcp/agent-mcp-injection.js'
import { antigravityLaunch, codexHeadlessFlags, dshLaunch, geminiLaunch, OPENCODE_HEADLESS_AGENT, type HeadlessCliLaunch } from './headless-cli.js'
import { inlineText } from './chat-attachments.js'
import type { AgentDefinition } from './agent-team.js'
import type { DeferCleanup } from './launch-cleanup.js'

/** A chat's tool call may wait on the operator and then run a command; see APPROVAL_WAIT_MS in ChatSession. */
export const CHAT_TOOL_TIMEOUT_SEC = 300

export interface ChatLaunchOptions {
  model?: string | undefined
  effort?: string | undefined
  /** Files sent with the message, by absolute path. */
  files?: readonly { path: string; name: string; image: boolean }[]
  /** The agent's own id for the conversation to continue. */
  resume?: string | undefined
  defer: DeferCleanup
  /** The project MCP wiring, for every agent but claude. */
  mcp?: McpInjection | undefined
  claude?: { mcpConfig: string; briefing?: string; team?: Record<string, AgentDefinition> }
}

/**
 * The message with its files, in the way the agent can open them. Codex has no
 * file tool in a chat, so it gets text files written out; its images, and all
 * of opencode's files, go through flags instead.
 */
function promptWithFiles(agent: string, prompt: string, files: NonNullable<ChatLaunchOptions['files']>): string {
  if (files.length === 0 || agent === 'opencode') return prompt
  if (agent === 'gemini') return [prompt, ...files.map((f) => `@${f.path.replaceAll(' ', '\\ ')}`)].join('\n')
  if (agent === 'codex') {
    const texts = files
      .filter((f) => !f.image)
      .map((f) => {
        const text = inlineText(f.path)
        return text === undefined
          ? `Attached file ${f.name}, at ${f.path}. Open it with \`run_command\`.`
          : `<attached_file name=${JSON.stringify(f.name)}>\n${text}\n</attached_file>`
      })
    return [prompt, ...texts].join('\n\n').trim() || 'See the attached image.'
  }
  return `${prompt}\n\nAttached files. Read them before answering:\n${files.map((f) => `- ${f.path}`).join('\n')}`.trim()
}

/**
 * The command for one chat turn: the agent's headless lockdown (see
 * headless-cli.ts), so commands go through the project's `run_command`, which
 * asks the operator in the chat. It runs printing structured output, with the conversation saved so
 * the next turn can resume it.
 */
export function chatLaunch(agent: string, text: string, options: ChatLaunchOptions): HeadlessCliLaunch {
  const { resume, defer, mcp, claude, model, effort, files = [] } = options
  const prompt = promptWithFiles(agent, text, files)
  const modelFlag = model === undefined ? [] : ['--model', model]
  const effortFlag = effort === undefined ? [] : ['--effort', effort]
  const env = mcp?.env === undefined ? {} : { env: mcp.env }
  switch (agent) {
    case 'claude':
      if (claude === undefined) throw new Error('claude needs its MCP config')
      return {
        argv: [
          'claude',
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--settings',
          // Without it the thinking blocks arrive empty.
          JSON.stringify({ showThinkingSummaries: true }),
          ...modelFlag,
          ...effortFlag,
          ...(resume === undefined ? [] : ['--resume', resume]),
          ...(claude.briefing === undefined ? [] : ['--append-system-prompt', claude.briefing]),
          ...(claude.team === undefined ? [] : ['--agents', JSON.stringify(claude.team)]),
          // Both variadic; `--` ends the last one so the prompt is not read as a config path.
          '--allowedTools',
          ...claudeAllowedTools('chat'),
          ...(claude.team === undefined ? [] : ['Agent']),
          '--mcp-config',
          claude.mcpConfig,
          '--',
          prompt,
        ],
        env: { MCP_TOOL_TIMEOUT: String(CHAT_TOOL_TIMEOUT_SEC * 1000) },
      }
    case 'codex':
      return {
        argv: [
          'codex',
          'exec',
          ...(resume === undefined ? [] : ['resume']),
          '--json',
          ...codexHeadlessFlags({ persist: true }),
          '-c',
          'model_reasoning_summary="auto"',
          ...(effort === undefined ? [] : ['-c', `model_reasoning_effort="${effort}"`]),
          ...modelFlag,
          ...files.filter((f) => f.image).map((f) => `--image=${f.path}`),
          ...(mcp?.args ?? []),
          '--',
          ...(resume === undefined ? [] : [resume]),
          prompt,
        ],
        ...env,
      }
    case 'opencode':
      return {
        argv: [
          'opencode',
          'run',
          // The restrictions arrive through the environment, which opencode's
          // shared background service never sees.
          '--standalone',
          '--format',
          'json',
          '--agent',
          OPENCODE_HEADLESS_AGENT,
          '--thinking',
          // opencode names an effort as a variant of the model, so it needs one picked.
          ...(model === undefined ? [] : ['--model', effort === undefined ? model : `${model}#${effort}`]),
          ...files.map((f) => `--file=${f.path}`),
          ...(resume === undefined ? [] : ['--session', resume]),
          '--',
          prompt,
        ],
        ...env,
      }
    case 'gemini':
      return geminiLaunch(prompt, defer, mcp, { outputFormat: 'stream-json', resume, model })
    case 'antigravity':
      return antigravityLaunch(prompt, mcp, { outputFormat: 'stream-json', resume, model, effort })
    case 'dsh':
      return dshLaunch(prompt, defer, mcp, { outputFormat: 'json', resume, model, effort })
    default:
      throw new Error(`${agent} has no chat mode`)
  }
}
