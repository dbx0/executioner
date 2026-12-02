import { describe, expect, it } from 'vitest'
import { absolutePath, copyName, nameProblem, parentOf, remapPath, stemLength, visibleRows } from './file-tree.js'

describe('file-tree helpers', () => {
  it('finds the parent of a path', () => {
    expect(parentOf('a/b/c.txt')).toBe('a/b')
    expect(parentOf('c.txt')).toBe('')
  })

  it('remaps a path under a renamed folder and leaves lookalikes alone', () => {
    expect(remapPath('src/a/x.ts', 'src/a', 'src/b')).toBe('src/b/x.ts')
    expect(remapPath('src/a', 'src/a', 'lib')).toBe('lib')
    expect(remapPath('src/ab/x.ts', 'src/a', 'src/b')).toBe('src/ab/x.ts')
  })

  it('rejects unusable names', () => {
    expect(nameProblem('  ', [])).not.toBeNull()
    expect(nameProblem('..', [])).not.toBeNull()
    expect(nameProblem('a/b', [])).not.toBeNull()
    expect(nameProblem('notes.txt', ['notes.txt'])).not.toBeNull()
    expect(nameProblem('notes.txt', ['other.txt'])).toBeNull()
  })

  it('names a copy before the extension and counts up', () => {
    expect(copyName('notes.txt', ['notes.txt'])).toBe('notes copy.txt')
    expect(copyName('notes.txt', ['notes.txt', 'notes copy.txt'])).toBe('notes copy 2.txt')
    expect(copyName('.env', ['.env'])).toBe('.env copy')
    expect(copyName('loot', ['loot'])).toBe('loot copy')
  })

  it('pre-selects the stem of a name', () => {
    expect(stemLength('notes.txt')).toBe(5)
    expect(stemLength('.env')).toBe(4)
    expect(stemLength('Makefile')).toBe(8)
  })

  it('lists only rows whose ancestors are expanded', () => {
    const dirs = {
      '': [
        { name: 'src', type: 'dir' as const },
        { name: 'readme.md', type: 'file' as const },
      ],
      src: [{ name: 'index.ts', type: 'file' as const }],
    }
    expect(visibleRows(dirs, new Set()).map((r) => r.path)).toEqual(['src', 'readme.md'])
    expect(visibleRows(dirs, new Set(['src'])).map((r) => `${String(r.depth)}:${r.path}`)).toEqual([
      '0:src',
      '1:src/index.ts',
      '0:readme.md',
    ])
  })

  it('builds an absolute path with the root separator', () => {
    expect(absolutePath('/home/op/acme', 'recon/hosts.txt')).toBe('/home/op/acme/recon/hosts.txt')
    expect(absolutePath('C:\\eng\\acme', 'recon/hosts.txt')).toBe('C:\\eng\\acme\\recon\\hosts.txt')
    expect(absolutePath('/home/op/acme', '')).toBe('/home/op/acme')
  })
})
