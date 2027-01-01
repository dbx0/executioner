import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatSkills, expandSkills } from './chat-skills.js'

let dir: string
let home: string
let root: string

function skill(folder: string, name: string, body = 'Do it.'): string {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: about ${name}\n---\n${body}\n`)
  return folder
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exe-chat-skills-'))
  home = join(dir, 'home')
  root = join(dir, 'engagement')
  mkdirSync(join(home, '.claude'), { recursive: true })
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
  vi.stubEnv('CODEX_HOME', undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const names = (cli: string) => chatSkills(cli, root, home).map((s) => s.name)

describe('chatSkills', () => {
  it('finds each CLI’s own skills, linked ones included, and the engagement’s', () => {
    skill(join(home, '.claude', 'skills', 'a'), 'claude-one')
    const elsewhere = skill(join(dir, 'elsewhere'), 'linked')
    mkdirSync(join(home, '.codex', 'skills'), { recursive: true })
    symlinkSync(elsewhere, join(home, '.codex', 'skills', 'linked'))
    skill(join(root, '.agents', 'skills', 'p'), 'project')
    expect(names('claude')).toEqual(['claude-one', 'project'])
    expect(names('codex')).toEqual(['linked', 'project'])
    expect(names('antigravity')).toEqual(['project'])
    expect(names('dsh')).toEqual(['project'])
  })

  it('finds dsh’s own skills under DSH_HOME when it is set, ahead of its folder in the home directory', () => {
    vi.stubEnv('DSH_HOME', join(dir, 'dsh-home'))
    skill(join(home, '.dsh', 'skills', 'home-one'), 'home-one')
    skill(join(dir, 'dsh-home', 'skills', 'd'), 'dsh-one')
    skill(join(home, '.agents', 'skills', 's'), 'shared')
    skill(join(root, '.agents', 'skills', 'p'), 'project')
    expect(names('dsh')).toEqual(['dsh-one', 'project', 'shared'])
  })

  it('names the skills of enabled Claude plugins the way Claude does', () => {
    const on = join(dir, 'on')
    const off = join(dir, 'off')
    skill(join(on, 'skills', 'plan'), 'plan')
    skill(join(off, 'skills', 'x'), 'x')
    mkdirSync(join(home, '.claude', 'plugins'))
    writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'on@m': [{ installPath: on }], 'off@m': [{ installPath: off }] } }))
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'on@m': true, 'off@m': false } }))
    expect(names('claude')).toEqual(['on:plan'])
  })
})

describe('expandSkills', () => {
  it('writes out a skill the CLI does not know, with what was asked', () => {
    skill(join(root, '.agents', 'skills', 'r'), 'recon', 'Map $ARGUMENTS first.')
    const prompt = expandSkills('/recon example.com', chatSkills('codex', root, home))
    expect(prompt).toContain('Map example.com first.')
    expect(prompt).toContain('Request: example.com')
    expect(prompt).not.toContain('description:')
  })

  it('leaves Claude’s own skills, unknown names and paths as typed', () => {
    skill(join(home, '.claude', 'skills', 'r'), 'recon')
    const skills = chatSkills('claude', root, home)
    for (const text of ['/recon now', '/nope now', '/etc/passwd', 'read /recon/notes', 'http://recon', 'and/recon']) expect(expandSkills(text, skills)).toBe(text)
  })

  it('writes out a skill named later in the message, even one Claude knows', () => {
    skill(join(home, '.claude', 'skills', 'r'), 'recon', 'Map it.')
    const prompt = expandSkills('check the host with /recon, then stop', chatSkills('claude', root, home))
    expect(prompt).toContain('Map it.')
    expect(prompt).toContain('Request: check the host with /recon, then stop')
  })

  it('keeps the opening skill first for Claude when others are named too', () => {
    skill(join(home, '.claude', 'skills', 'r'), 'recon', 'Map it.')
    skill(join(root, '.agents', 'skills', 'w'), 'write-up', 'Write it.')
    const prompt = expandSkills('/recon a.com and /write-up', chatSkills('claude', root, home))
    expect(prompt.startsWith('/recon a.com and /write-up\n')).toBe(true)
    expect(prompt).toContain('Write it.')
    expect(prompt).not.toContain('Map it.')
  })
})
