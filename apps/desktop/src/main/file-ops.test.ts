import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { engagementEntry } from './file-ops.js'

let root: string
let outside: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'exe-fileops-'))
  outside = mkdtempSync(join(tmpdir(), 'exe-fileops-out-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

describe('engagementEntry', () => {
  it('resolves an entry inside the engagement', () => {
    writeFileSync(join(root, 'a.txt'), '')
    expect(engagementEntry(root, 'a.txt')).toBe(join(root, 'a.txt'))
  })

  it('refuses a traversal and the root itself', () => {
    expect(engagementEntry(root, '../x')).toBeNull()
    expect(engagementEntry(root, '')).toBeNull()
    expect(engagementEntry(root, '', true)).toBe(root)
  })

  it('refuses an entry reached through a folder linked outside', () => {
    writeFileSync(join(outside, 'victim.txt'), '')
    symlinkSync(outside, join(root, 'link'))
    expect(engagementEntry(root, 'link/victim.txt')).toBeNull()
    // The link itself lives in the engagement, so it may be acted on.
    expect(engagementEntry(root, 'link')).toBe(join(root, 'link'))
  })

  it('accepts a nested entry', () => {
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'sub', 'b.txt'), '')
    expect(engagementEntry(root, 'sub/b.txt')).toBe(join(root, 'sub', 'b.txt'))
  })
})
