import type { ChatSkill } from '../api/chats.js'

/** The skill name being typed at the caret: what follows the `/`, and where that slash is. */
export interface SkillQuery {
  start: number
  query: string
}

/**
 * The skill being typed at `caret`, or null when there is none. A slash counts
 * at the start of a word anywhere in the message, until the name ends.
 */
export function skillQuery(text: string, caret: number): SkillQuery | null {
  const query = /(?:^|\s)\/([\w:.-]*)$/.exec(text.slice(0, caret))?.[1]
  // With more of the word after the caret, the name is already there.
  if (query === undefined || /^[^\s]/.test(text.slice(caret))) return null
  return { start: caret - query.length - 1, query: query.toLowerCase() }
}

/**
 * The skills matching what is typed: names that start with it, then names that
 * contain it. Descriptions count too when the message opens with the slash; in
 * the middle of a sentence it may as well be a path.
 */
export function searchSkills(skills: readonly ChatSkill[], { start, query }: SkillQuery): ChatSkill[] {
  const rank = ({ name, description }: ChatSkill): number => {
    const n = name.toLowerCase()
    if (n.startsWith(query)) return 0
    if (n.includes(query)) return 1
    return start === 0 && description.toLowerCase().includes(query) ? 2 : 3
  }
  return skills
    .map((skill) => ({ skill, rank: rank(skill) }))
    .filter((r) => r.rank < 3)
    .sort((a, b) => a.rank - b.rank)
    .map((r) => r.skill)
}
