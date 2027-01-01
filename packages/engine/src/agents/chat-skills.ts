import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { discoverSkills, parseSkillMd, readSkillsConfig } from '../infra/skills.js'

export interface ChatSkill {
  name: string
  description: string
  /** The folder holding its SKILL.md. */
  path: string
  /** The agent's own CLI knows the skill, so `/name` can be passed straight to it. */
  native: boolean
}

/** The skills directly inside `dir`. Follows links, which is how shared skills are usually installed. */
function skillsIn(dir: string, native: boolean, prefix = ''): ChatSkill[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.flatMap((entry) => {
    const path = join(dir, entry)
    try {
      const { name, description } = parseSkillMd(readFileSync(join(path, 'SKILL.md'), 'utf8'))
      return [{ name: prefix + (name ?? basename(path)), description: description ?? '', path, native }]
    } catch {
      return []
    }
  })
}

function readJson(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The skills of Claude's installed plugins, named `plugin:skill` as Claude names them. */
function claudePluginSkills(configDir: string): ChatSkill[] {
  const enabled = (readJson(join(configDir, 'settings.json')).enabledPlugins ?? {}) as Record<string, unknown>
  const installed = (readJson(join(configDir, 'plugins', 'installed_plugins.json')).plugins ?? {}) as Record<string, unknown>
  return Object.entries(installed).flatMap(([key, installs]) => {
    const path = (Array.isArray(installs) ? (installs.at(-1) as { installPath?: unknown } | undefined) : undefined)?.installPath
    if (enabled[key] !== true || typeof path !== 'string') return []
    return skillsIn(join(path, 'skills'), true, `${key.split('@')[0] ?? key}:`)
  })
}

/**
 * The skills a chat with `cli` can call as `/name`: the folder set in Settings,
 * the engagement's own, and the ones the user installed for that CLI. The first
 * of a name wins.
 */
export function chatSkills(cli: string, root: string, home: string = homedir()): ChatSkill[] {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude')
  const shared = join(home, '.agents', 'skills')
  const claude = cli === 'claude'
  const own: Record<string, () => ChatSkill[]> = {
    claude: () => [...skillsIn(join(claudeDir, 'skills'), true), ...claudePluginSkills(claudeDir)],
    codex: () => [...skillsIn(join(process.env.CODEX_HOME ?? join(home, '.codex'), 'skills'), false), ...skillsIn(shared, false)],
    opencode: () => [...skillsIn(join(home, '.config', 'opencode', 'skills'), false), ...skillsIn(shared, false)],
    gemini: () => [...skillsIn(join(home, '.gemini', 'skills'), false), ...skillsIn(shared, false)],
  }
  own.antigravity = own.gemini!
  // dsh keeps the user's skills under its harness home, and like the others reads `~/.agents/skills`.
  own.dsh = () => [...skillsIn(join(process.env.DSH_HOME ?? join(home, '.dsh'), 'skills'), false), ...skillsIn(shared, false)]
  const all = [
    ...discoverSkills(readSkillsConfig(root).folder).map((s) => ({ ...s, native: false })),
    ...skillsIn(join(root, '.claude', 'skills'), claude),
    ...skillsIn(join(root, '.agents', 'skills'), false),
    ...(own[cli]?.() ?? []),
  ]
  const byName = new Map<string, ChatSkill>()
  for (const skill of all) if (!byName.has(skill.name)) byName.set(skill.name, skill)
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** A `/name` at the start of a word. Not a path: nothing but the name may follow the slash. */
const SKILL_MENTION = /(?:^|\s)\/([\w:.-]*\w)(?![\w:/-])/g

function instructionsOf(skill: ChatSkill, args: string): string {
  const body = readFileSync(join(skill.path, 'SKILL.md'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/^---\n[\s\S]*?\n---\n?/, '')
    .trim()
    // As a function, so a `$&` in the message is not read as a pattern.
    .replaceAll('$ARGUMENTS', () => args)
  return `<skill name="${skill.name}" files="${skill.path}">\n${body}\n</skill>`
}

/**
 * A message that names skills, turned into the prompt that uses them. A skill
 * the CLI knows is left for it to expand where it would, at the very start; any
 * other, or one named later in the message, has its instructions written out.
 * Text that names no known skill comes back as it was.
 */
export function expandSkills(text: string, skills: readonly ChatSkill[]): string {
  const named = new Set([...text.matchAll(SKILL_MENTION)].map((m) => m[1]))
  const used = skills.filter((s) => named.has(s.name) && existsSync(join(s.path, 'SKILL.md')))
  const opening = used.find((s) => text.startsWith(`/${s.name}`) && !/^[\w:/-]/.test(text.slice(s.name.length + 1)))
  const args = opening === undefined ? text : text.slice(opening.name.length + 1).trim()
  const native = opening?.native === true
  const written = used.filter((s) => !(native && s === opening))
  if (written.length === 0) return text

  const names = written.map((s) => `"${s.name}"`).join(', ')
  const intro = `Use the ${names} skill${written.length === 1 ? '' : 's'} for this request. If your file tools cannot open one of a skill's files, read it with \`run_command\`.`
  const blocks = [intro, ...written.map((s) => instructionsOf(s, args))]
  // The CLI only expands its own skill when the message still opens with it.
  if (native) return [text, ...blocks].join('\n\n')
  return [...blocks, args === '' ? 'Follow the skill now.' : `Request: ${args}`].join('\n\n')
}
