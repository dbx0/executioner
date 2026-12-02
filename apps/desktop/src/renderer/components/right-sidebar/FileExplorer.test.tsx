import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AxiosInstance } from 'axios'
import { useApp } from '../../store.js'
import type { DirListing, FileEntry } from '../../api/files.js'

let listings: Record<string, FileEntry[]>

const list = vi.fn(
  (path?: string): Promise<DirListing> =>
    Promise.resolve({ path: path ?? '', entries: listings[path ?? ''] ?? [] }),
)
const create = vi.fn((path: string) => {
  listings[''] = [...(listings[''] ?? []), { name: path, type: 'file' }]
  return Promise.resolve({ path, ok: true, mtimeMs: 1, size: 0 })
})
const move = vi.fn((from: string, to: string) => {
  listings[''] = (listings[''] ?? []).map((e) => (e.name === from ? { ...e, name: to } : e))
  return Promise.resolve({ path: to })
})
const search = vi.fn(() =>
  Promise.resolve({
    query: 'needle',
    kind: 'content',
    names: [],
    matches: [{ path: 'src/index.ts', line: 7, text: 'const needle = 1' }],
    truncated: false,
  }),
)
const fakeApi = { list, create, move, search, mkdir: vi.fn(), copy: vi.fn() }
vi.mock('../../api/files.js', () => ({ filesApi: () => fakeApi }))

const { FileExplorer } = await import('./FileExplorer.js')

const trashFile = vi.fn(() => Promise.resolve())
const openFile = vi.fn()
const retargetFiles = vi.fn()
const closeFilesUnder = vi.fn()

describe('FileExplorer', () => {
  beforeEach(() => {
    listings = {
      '': [
        { name: 'src', type: 'dir' },
        { name: 'readme.md', type: 'file' },
      ],
      src: [{ name: 'index.ts', type: 'file' }],
    }
    vi.clearAllMocks()
    ;(window as unknown as { executioner: unknown }).executioner = { trashFile, clipboardWrite: vi.fn(), revealFile: vi.fn() }
    // The tab actions are stubbed: with no engagement in the store the real ones
    // would reset the connection this test just faked.
    useApp.setState({
      client: {} as AxiosInstance,
      activeRoot: '/eng/acme',
      openFile,
      retargetFiles,
      closeFilesUnder,
    })
  })

  it('keeps expanded folders open across a refresh', async () => {
    render(<FileExplorer />)

    // Expand the "src" folder and wait for its child to appear.
    fireEvent.click(await screen.findByText('src'))
    await waitFor(() => expect(screen.getByText('index.ts')).toBeTruthy())

    // Refresh the explorer.
    fireEvent.click(screen.getByRole('button', { name: /refresh explorer/i }))

    // The folder stays expanded: its child is still shown after the refresh.
    await waitFor(() => expect(screen.getByText('index.ts')).toBeTruthy())
    expect(screen.getByText('readme.md')).toBeTruthy()
  })

  it('creates a file from the header button', async () => {
    render(<FileExplorer />)
    await screen.findByText('readme.md')

    fireEvent.click(screen.getByRole('button', { name: 'New file' }))
    const field = await screen.findByLabelText('New file name')
    fireEvent.change(field, { target: { value: 'notes.txt' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    await waitFor(() => expect(create).toHaveBeenCalledWith('notes.txt'))
    expect(await screen.findByText('notes.txt')).toBeTruthy()
    expect(openFile).toHaveBeenCalledWith('notes.txt', 'notes.txt', { preview: false })
  })

  it('refuses a name that is already taken', async () => {
    render(<FileExplorer />)
    await screen.findByText('readme.md')

    fireEvent.click(screen.getByRole('button', { name: 'New file' }))
    const field = await screen.findByLabelText('New file name')
    fireEvent.change(field, { target: { value: 'readme.md' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    expect(screen.getByRole('alert').textContent).toMatch(/already taken/i)
    expect(create).not.toHaveBeenCalled()
  })

  it('renames the selected row with F2', async () => {
    render(<FileExplorer />)
    const row = await screen.findByText('readme.md')
    fireEvent.click(row)
    fireEvent.keyDown(row, { key: 'F2' })

    const field = await screen.findByLabelText('Rename readme.md')
    fireEvent.change(field, { target: { value: 'README.txt' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    await waitFor(() => expect(move).toHaveBeenCalledWith('readme.md', 'README.txt'))
    expect(retargetFiles).toHaveBeenCalledWith('readme.md', 'README.txt')
    expect(await screen.findByText('README.txt')).toBeTruthy()
  })

  it('asks before deleting, then sends the entry to the trash', async () => {
    render(<FileExplorer />)
    const row = await screen.findByText('readme.md')
    fireEvent.click(row)
    fireEvent.keyDown(row, { key: 'Delete' })

    expect(trashFile).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(trashFile).toHaveBeenCalledWith({ root: '/eng/acme', path: 'readme.md' }))
    await waitFor(() => expect(closeFilesUnder).toHaveBeenCalledWith('readme.md'))
  })

  it('moves the selection with the arrow keys', async () => {
    render(<FileExplorer />)
    const first = await screen.findByText('src')
    fireEvent.click(first)
    await screen.findByText('index.ts')

    fireEvent.keyDown(first, { key: 'ArrowDown' })
    const child = screen.getByText('index.ts').closest('[data-path]')
    await waitFor(() => expect(child?.getAttribute('aria-current')).toBe('true'))
  })

  it('shows content matches for a search in files', async () => {
    render(<FileExplorer />)
    await screen.findByText('readme.md')

    fireEvent.click(screen.getByRole('button', { name: 'Search in file contents' }))
    fireEvent.change(screen.getByLabelText('Search in file contents', { selector: 'input' }), {
      target: { value: 'needle' },
    })

    expect(await screen.findByText('const needle = 1')).toBeTruthy()
    expect(search.mock.calls[0]?.slice(0, 2)).toEqual(['needle', 'content'])
  })
})
