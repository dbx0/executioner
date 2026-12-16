import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chatLaunch } from './chat-launch.js'
import { LaunchCleanup } from './launch-cleanup.js'

const cleanup = new LaunchCleanup()
const { defer } = cleanup
afterEach(cleanup.run)

const PROMPT = '--version'
const claude = { mcpConfig: '/tmp/mcp.json', briefing: 'brief' }

describe('chatLaunch', () => {
  it.each(['claude', 'codex', 'opencode', 'notholy'])('never lets %s read the prompt as a flag', (agent) => {
    const { argv } = chatLaunch(agent, PROMPT, { defer, claude })
    expect(argv.slice(-2)).toEqual(['--', PROMPT])
  })

  it('resumes each agent its own way', () => {
    const argv = (agent: string) => chatLaunch(agent, 'go', { resume: 'r1', defer, claude }).argv
    expect(argv('claude').join(' ')).toContain('--resume r1')
    expect(argv('codex').slice(0, 3)).toEqual(['codex', 'exec', 'resume'])
    expect(argv('codex').slice(-3)).toEqual(['--', 'r1', 'go'])
    expect(argv('opencode').join(' ')).toContain('--session r1')
    expect(argv('gemini').join(' ')).toContain('--resume r1')
  })

  it('gives notholy the codex launch, under its own binary', () => {
    const options = { defer, resume: 'r1', model: 'm', effort: 'high', mcp: { args: ['--project-flag'] } }
    const [binary, ...args] = chatLaunch('notholy', 'go', options).argv
    expect(binary).toBe('notholy')
    expect(args).toEqual(chatLaunch('codex', 'go', options).argv.slice(1))
  })

  it('keeps the headless restrictions', () => {
    const codex = chatLaunch('codex', 'go', { defer }).argv
    expect(codex).toContain('sandbox_mode="read-only"')
    expect(codex.some((a, i) => a === '--disable' && codex[i + 1] === 'shell_tool')).toBe(true)
    // An ephemeral session could not be resumed on the next turn.
    expect(codex).not.toContain('--ephemeral')
    expect(chatLaunch('gemini', 'go', { defer }).argv).toContain('--admin-policy')
    // Without its own server, opencode would not see the restricted agent at all.
    expect(chatLaunch('opencode', 'go', { defer }).argv).toEqual(expect.arrayContaining(['--standalone', '--agent', 'executioner-headless']))
  })

  it('lets claude record findings and run commands through the project tools', () => {
    const { argv } = chatLaunch('claude', 'go', { defer, claude })
    expect(argv).toEqual(expect.arrayContaining(['mcp__project__upsert_target', 'mcp__project__add_finding', 'mcp__project__update_finding']))
    expect(argv).toContain('mcp__project__run_command')
    expect(argv).not.toContain('Bash')
  })

  it('gives a claude team its roster and leave to delegate', () => {
    const team = { recon: { description: 'd', prompt: 'p' } }
    const { argv } = chatLaunch('claude', 'go', { defer, claude: { ...claude, team } })
    expect(argv[argv.indexOf('--agents') + 1]).toBe(JSON.stringify(team))
    expect(argv).toContain('Agent')
    expect(argv.slice(-2)).toEqual(['--', 'go'])
  })

  it('denies antigravity its own shell, writes and web, and allows the project tools by name', () => {
    const { argv } = chatLaunch('antigravity', PROMPT, { defer, resume: 'c1', mcp: { tools: ['run_command'] } })
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1] ?? '') as { permissions: { allow: string[]; deny: string[] } }
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)']))
    expect(settings.permissions.allow).toEqual(['mcp(project/run_command)'])
    expect(argv.join(' ')).toContain('--conversation c1')
    expect(argv.at(-1)).toBe(`--print=${PROMPT}`)
  })

  it('passes the picked model to each agent', () => {
    for (const agent of ['claude', 'codex', 'opencode', 'gemini', 'antigravity', 'notholy']) {
      const { argv } = chatLaunch(agent, 'go', { defer, claude, model: 'p/m' })
      expect(argv[argv.indexOf('--model') + 1]).toBe('p/m')
      expect(chatLaunch(agent, 'go', { defer, claude }).argv).not.toContain('--model')
    }
  })

  it('tells each agent how hard to think in its own way', () => {
    const argv = (agent: string, model?: string) => chatLaunch(agent, 'go', { defer, claude, model, effort: 'high' }).argv
    for (const agent of ['claude', 'antigravity']) expect(argv(agent)[argv(agent).indexOf('--effort') + 1]).toBe('high')
    expect(argv('codex')).toContain('model_reasoning_effort="high"')
    expect(argv('opencode', 'p/m')).toContain('p/m#high')
    expect(argv('opencode').join(' ')).not.toContain('#high')
  })

  it('hands each agent attached files the way it can open them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'exe-files-'))
    const note = { path: join(dir, 'note.txt'), name: 'note.txt', image: false }
    const shot = { path: join(dir, 'shot.png'), name: 'shot.png', image: true }
    writeFileSync(note.path, 'plum')
    const launch = (agent: string) => chatLaunch(agent, 'look', { defer, claude, files: [note, shot] }).argv
    expect(launch('claude').at(-1)).toContain(`- ${note.path}\n- ${shot.path}`)
    expect(launch('antigravity').at(-1)).toContain(shot.path)
    expect(launch('opencode')).toEqual(expect.arrayContaining([`--file=${note.path}`, `--file=${shot.path}`]))
    // Codex has no tool to open a file with.
    expect(launch('codex')).toContain(`--image=${shot.path}`)
    expect(launch('codex').at(-1)).toContain('plum')
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses an agent without a chat mode', () => {
    expect(() => chatLaunch('cursor', 'go', { defer })).toThrow('no chat mode')
  })
})
