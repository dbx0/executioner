import { expect, it } from 'vitest'
import { searchSkills, skillQuery } from './skill-search.js'

const at = (text: string) => skillQuery(text.replace('|', ''), text.indexOf('|'))

it('finds the skill being typed at the caret, anywhere in the message', () => {
  expect(at('/|')).toEqual({ start: 0, query: '' })
  expect(at('/Sup:br|')).toEqual({ start: 0, query: 'sup:br' })
  expect(at('scan it with /rec|')).toEqual({ start: 13, query: 'rec' })
  expect(at('use /rec| on this')).toEqual({ start: 4, query: 'rec' })
  expect(at('line\n/rec|')).toEqual({ start: 5, query: 'rec' })
})

it('leaves paths, urls and finished names alone', () => {
  for (const text of ['|', '/recon |', '/etc/pass|', 'http://x|', 'and/or|', '/re|con']) expect(at(text)).toBeNull()
})

it('ranks names first, and reads descriptions only for a message that opens with the slash', () => {
  const skill = (name: string, description = '') => ({ name, description })
  const skills = [skill('audit', 'web recon'), skill('deep-recon'), skill('recon'), skill('report')]
  const names = (start: number) => searchSkills(skills, { start, query: 'recon' }).map((s) => s.name)
  expect(names(0)).toEqual(['recon', 'deep-recon', 'audit'])
  expect(names(5)).toEqual(['recon', 'deep-recon'])
})
