import type { DragEvent, JSX, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronsDownUp,
  ClipboardPaste,
  Copy,
  CopyPlus,
  File,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Link,
  PencilLine,
  RotateCw,
  Scissors,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { friendlyError } from '../../lib/api-error.js'
import { cn } from '../../lib/utils.js'
import { useApp } from '../../store.js'
import { filesApi, type FileEntry } from '../../api/files.js'
import { Button } from '../ui/button.js'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '../ui/context-menu.js'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog.js'
import { ScrollArea } from '../ui/scroll-area.js'
import { Spinner } from '../ui/spinner.js'
import { Tip } from '../ui/tip.js'
import { FileSearchResults, type SearchKind } from './FileSearchResults.js'
import {
  absolutePath,
  baseName,
  copyName,
  isUnder,
  joinPath,
  nameProblem,
  parentOf,
  remapPath,
  stemLength,
  visibleRows,
  type TreeRow,
} from './file-tree.js'
import { Panel, PanelNote, PanelRefresh, PanelRow, PanelRowsSkeleton } from './panel-parts.js'

const ICON = 'size-3.5 shrink-0'
/** How often the tree re-lists what is on screen, so files an agent writes show up on their own. */
const POLL_MS = 3000

/** A name being typed into the tree: a new entry under `parent`, or a new name for `path`. */
type Editing =
  | { kind: 'create'; parent: string; type: 'file' | 'dir' }
  | { kind: 'rename'; path: string; type: 'file' | 'dir' }

/** What Copy or Cut put aside for a later Paste. */
interface Clip {
  path: string
  mode: 'copy' | 'cut'
}

/** The sentence for a failed file operation: a name clash reads as one, the rest fall back. */
function opError(e: unknown, fallback: string): string {
  const status = (e as { response?: { status?: number } })?.response?.status
  if (status === 409) return 'Something with that name already exists there.'
  if (status === 404) return 'That file or folder is no longer there.'
  return fallback
}

/** Whether two directory caches list the same entries, so a poll that found nothing new changes nothing. */
function sameDirs(a: Record<string, FileEntry[]>, b: Record<string, FileEntry[]>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => {
    const x = a[key] as FileEntry[]
    const y = b[key]
    return y !== undefined && x.length === y.length && x.every((e, i) => e.name === y[i]?.name && e.type === y[i]?.type)
  })
}

/** One icon button of the panel header. */
function HeaderAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }): JSX.Element {
  return (
    <Tip label={label}>
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground hover:text-foreground"
        aria-label={label}
        onClick={onClick}
      >
        {children}
      </Button>
    </Tip>
  )
}

/**
 * The inline name box of a new entry or a rename. Enter commits, Escape
 * cancels, and clicking away commits a usable name and drops anything else.
 */
function NameField({
  initial,
  taken,
  label,
  onCommit,
  onCancel,
}: {
  initial: string
  /** Sibling names the new one must not collide with. */
  taken: readonly string[]
  label: string
  onCommit: (name: string) => void
  onCancel: () => void
}): JSX.Element {
  const [value, setValue] = useState(initial)
  const ref = useRef<HTMLInputElement>(null)
  const mountedAt = useRef(0)
  const settled = useRef(false)
  const problem = value.trim() === initial ? null : nameProblem(value, taken)

  // Focus a frame late: the menu that started this edit is still closing and
  // would take the focus straight back.
  useEffect(() => {
    mountedAt.current = Date.now()
    const frame = requestAnimationFrame(() => {
      ref.current?.focus()
      ref.current?.setSelectionRange(0, stemLength(initial))
    })
    return () => cancelAnimationFrame(frame)
  }, [initial])

  const finish = (commit: boolean): void => {
    if (settled.current) return
    const name = value.trim()
    if (!commit || name === '' || name === initial) {
      settled.current = true
      onCancel()
      return
    }
    if (nameProblem(name, taken) !== null) return
    settled.current = true
    onCommit(name)
  }

  return (
    <span className="relative flex min-w-0 flex-1">
      <input
        ref={ref}
        value={value}
        aria-label={label}
        aria-invalid={problem !== null}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          'h-5 w-full min-w-0 rounded-[5px] border bg-glass px-1 font-mono text-[11.5px] text-foreground outline-none',
          problem === null ? 'border-ring' : 'border-status-error',
        )}
        onChange={(e) => setValue(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') finish(true)
          else if (e.key === 'Escape') finish(false)
        }}
        onBlur={() => {
          // A blur in the first moments is the closing menu, not the operator.
          if (Date.now() - mountedAt.current < 250) {
            ref.current?.focus()
            return
          }
          if (nameProblem(value, taken) !== null) finish(false)
          else finish(true)
        }}
      />
      {problem !== null && (
        <span
          role="alert"
          className="absolute left-0 top-full z-10 mt-0.5 rounded-[5px] border border-status-error bg-popover px-1.5 py-0.5 text-[11px] text-status-error shadow-floating"
        >
          {problem}
        </span>
      )}
    </span>
  )
}

/** A tree row that is being typed into, indented like the row it stands for. */
function EditRow({ depth, type, children }: { depth: number; type: 'file' | 'dir'; children: ReactNode }): JSX.Element {
  const Icon = type === 'dir' ? Folder : File
  return (
    <div className="flex h-7 items-center gap-1.5 pr-2.5" style={{ paddingLeft: `${String(8 + depth * 12)}px` }}>
      <span aria-hidden className="size-3 shrink-0" />
      <Icon className={cn(ICON, 'text-muted-foreground')} strokeWidth={1.75} />
      {children}
    </div>
  )
}

/**
 * The engagement folder as a tree, with the file management of a code editor:
 * create, rename, delete, duplicate, copy, cut, paste, drag to move, a context
 * menu and keyboard shortcuts for all of it, plus a search over names or file
 * contents. Backed by the engine's /files routes; deleting and revealing go
 * through the desktop shell, so a delete lands in the system trash.
 *
 * The tree re-lists what is on screen every few seconds, so what agents write
 * appears without a manual refresh. Selecting a file opens it as a workspace tab.
 */
export function FileExplorer(): JSX.Element {
  const client = useApp((s) => s.client)
  const root = useApp((s) => s.activeRoot)
  const openFileTab = useApp((s) => s.openFile)
  const retargetFiles = useApp((s) => s.retargetFiles)
  const closeFilesUnder = useApp((s) => s.closeFilesUnder)

  const [dirs, setDirs] = useState<Record<string, FileEntry[]>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [clip, setClip] = useState<Clip | null>(null)
  const [menuRow, setMenuRow] = useState<TreeRow | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<TreeRow | null>(null)
  const [trashing, setTrashing] = useState(false)
  const [query, setQuery] = useState('')
  const [searchKind, setSearchKind] = useState<SearchKind>('name')

  const treeRef = useRef<HTMLDivElement>(null)
  const dragged = useRef<string | null>(null)
  // Read by callbacks that outlive a render (the poll, a menu closing).
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const editingRef = useRef(editing)
  editingRef.current = editing
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  // Bumped when the engagement changes, so a listing from the last one is dropped.
  const generation = useRef(0)

  /**
   * Re-list the root and every expanded folder, in place: open folders and the
   * selection survive, and a folder that has gone away drops out. Quiet by
   * default (the poll); `spinner` is the refresh button.
   */
  const sync = useCallback(
    async (opts: { spinner?: boolean } = {}): Promise<void> => {
      if (client === null) return
      const mine = generation.current
      const spinner = opts.spinner === true
      if (spinner) {
        setError(null)
        setLoading(true)
      }
      const api = filesApi(client)
      const paths = ['', ...expandedRef.current]
      let rootFailure: unknown = null
      const results = await Promise.all(
        paths.map((path) =>
          api.list(path).then(
            (listing) => ({ path, entries: listing.entries }),
            (e: unknown) => {
              if (path === '') rootFailure = e
              return null
            },
          ),
        ),
      )
      if (mine !== generation.current) return
      if (spinner) setLoading(false)
      const next: Record<string, FileEntry[]> = {}
      for (const result of results) {
        if (result !== null) next[result.path] = result.entries
      }
      if (next[''] === undefined) {
        // Keep showing the last good tree; only a deliberate refresh reports it.
        if (spinner) setError(friendlyError(rootFailure, 'Couldn’t load files.'))
        return
      }
      setDirs((prev) => (sameDirs(prev, next) ? prev : next))
    },
    [client],
  )

  // Start over on mount and whenever the connection or engagement changes.
  useEffect(() => {
    generation.current++
    setDirs({})
    setExpanded(new Set())
    expandedRef.current = new Set()
    setSelected(null)
    setEditing(null)
    setClip(null)
    setError(null)
    if (client === null) return
    void sync({ spinner: true })
  }, [client, root, sync])

  // Keep the tree current while the window is in view.
  useEffect(() => {
    if (client === null) return
    const tick = (): void => {
      if (!document.hidden) void sync()
    }
    const timer = setInterval(tick, POLL_MS)
    window.addEventListener('focus', tick)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  }, [client, sync])

  const rows = useMemo(() => visibleRows(dirs, expanded), [dirs, expanded])
  const rowAt = useCallback((path: string | null) => rows.find((r) => r.path === path) ?? null, [rows])

  const focusRow = useCallback((path: string) => {
    // Next frame: the row may only exist once this render commits.
    requestAnimationFrame(() => {
      for (const el of treeRef.current?.querySelectorAll<HTMLElement>('[data-path]') ?? []) {
        if (el.dataset.path === path) {
          el.focus()
          return
        }
      }
    })
  }, [])

  const select = useCallback(
    (path: string) => {
      setSelected(path)
      focusRow(path)
    },
    [focusRow],
  )

  /** Open a folder and make sure its children are listed. */
  const expand = useCallback(
    async (path: string): Promise<void> => {
      if (path === '' || client === null) return
      setExpanded((prev) => (prev.has(path) ? prev : new Set(prev).add(path)))
      expandedRef.current = new Set(expandedRef.current).add(path)
      try {
        const listing = await filesApi(client).list(path)
        setDirs((d) => ({ ...d, [path]: listing.entries }))
      } catch (e) {
        setError(friendlyError(e, 'Couldn’t load files.'))
      }
    },
    [client],
  )

  const collapse = useCallback((path: string) => {
    setExpanded((prev) => {
      if (!prev.has(path)) return prev
      const next = new Set(prev)
      next.delete(path)
      return next
    })
  }, [])

  const toggleDir = useCallback(
    (path: string) => {
      if (expandedRef.current.has(path)) collapse(path)
      else void expand(path)
    },
    [collapse, expand],
  )

  /** Open every folder on the way to `path` and put the selection on it. */
  const revealInTree = useCallback(
    async (path: string): Promise<void> => {
      const parts = parentOf(path) === '' ? [] : parentOf(path).split('/')
      let dir = ''
      for (const part of parts) {
        dir = joinPath(dir, part)
        await expand(dir)
      }
      select(path)
    },
    [expand, select],
  )

  // Single-click opens (or reuses) the ephemeral preview tab; double-click opens
  // it permanently.
  const openFile = useCallback(
    (path: string, permanent: boolean) => {
      setSelected(path)
      openFileTab(path, baseName(path), { preview: !permanent })
    },
    [openFileTab],
  )

  /** Where a new entry or a paste lands for a row: the folder itself, or the folder a file sits in. */
  const folderFor = useCallback((row: TreeRow | null): string => {
    if (row === null) return ''
    return row.type === 'dir' ? row.path : parentOf(row.path)
  }, [])

  /** The names already in a folder, listing it first if the tree has not. */
  const namesIn = useCallback(
    async (dir: string): Promise<string[]> => {
      const cached = dirs[dir]
      if (cached !== undefined) return cached.map((e) => e.name)
      if (client === null) return []
      const listing = await filesApi(client).list(dir)
      return listing.entries.map((e) => e.name)
    },
    [client, dirs],
  )

  const startCreate = useCallback(
    (parent: string, type: 'file' | 'dir') => {
      setQuery('')
      setError(null)
      void expand(parent).then(() => setEditing({ kind: 'create', parent, type }))
    },
    [expand],
  )

  const startRename = useCallback((row: TreeRow) => {
    setError(null)
    setEditing({ kind: 'rename', path: row.path, type: row.type })
  }, [])

  const commitCreate = useCallback(
    async (parent: string, type: 'file' | 'dir', name: string): Promise<void> => {
      setEditing(null)
      if (client === null) return
      const path = joinPath(parent, name)
      try {
        if (type === 'file') await filesApi(client).create(path)
        else await filesApi(client).mkdir(path)
        await sync()
        select(path)
        if (type === 'file') openFileTab(path, name, { preview: false })
      } catch (e) {
        setError(opError(e, type === 'file' ? 'Couldn’t create the file.' : 'Couldn’t create the folder.'))
      }
    },
    [client, sync, select, openFileTab],
  )

  /** Carry a rename or move through everything that names the old path. */
  const afterMove = useCallback(
    async (from: string, to: string): Promise<void> => {
      retargetFiles(from, to)
      const moved = new Set([...expandedRef.current].map((p) => remapPath(p, from, to)))
      expandedRef.current = moved
      setExpanded(moved)
      setClip((c) => (c !== null && isUnder(c.path, from) ? null : c))
      await sync()
      const current = selectedRef.current
      if (current !== null && isUnder(current, from)) select(remapPath(current, from, to))
    },
    [retargetFiles, sync, select],
  )

  const commitRename = useCallback(
    async (path: string, name: string): Promise<void> => {
      setEditing(null)
      if (client === null) return
      const to = joinPath(parentOf(path), name)
      try {
        await filesApi(client).move(path, to)
        await afterMove(path, to)
      } catch (e) {
        setError(opError(e, 'Couldn’t rename it.'))
      }
    },
    [client, afterMove],
  )

  /** Whether `from` may be moved into folder `dir`: not where it already is, and never into itself. */
  const canMoveInto = useCallback((from: string, dir: string): boolean => {
    return parentOf(from) !== dir && !isUnder(dir, from)
  }, [])

  const moveInto = useCallback(
    async (from: string, dir: string): Promise<void> => {
      if (client === null || !canMoveInto(from, dir)) return
      const to = joinPath(dir, baseName(from))
      try {
        await filesApi(client).move(from, to)
        await expand(dir)
        await afterMove(from, to)
      } catch (e) {
        setError(opError(e, 'Couldn’t move it.'))
      }
    },
    [client, canMoveInto, expand, afterMove],
  )

  /** Copy `from` into `dir`, under a "copy" name when its own is taken there. */
  const copyInto = useCallback(
    async (from: string, dir: string): Promise<void> => {
      if (client === null) return
      try {
        const taken = await namesIn(dir)
        const name = taken.includes(baseName(from)) ? copyName(baseName(from), taken) : baseName(from)
        const to = joinPath(dir, name)
        await filesApi(client).copy(from, to)
        await expand(dir)
        await sync()
        select(to)
      } catch (e) {
        setError(opError(e, 'Couldn’t copy it.'))
      }
    },
    [client, namesIn, expand, sync, select],
  )

  const paste = useCallback(
    (dir: string) => {
      if (clip === null) return
      if (clip.mode === 'copy') {
        void copyInto(clip.path, dir)
        return
      }
      setClip(null)
      void moveInto(clip.path, dir)
    },
    [clip, copyInto, moveInto],
  )

  const confirmTrash = useCallback(async (): Promise<void> => {
    if (deleting === null || root === null) return
    const { path } = deleting
    setTrashing(true)
    try {
      await window.executioner.trashFile({ root, path })
      closeFilesUnder(path)
      setExpanded((prev) => new Set([...prev].filter((p) => !isUnder(p, path))))
      setClip((c) => (c !== null && isUnder(c.path, path) ? null : c))
      if (selectedRef.current !== null && isUnder(selectedRef.current, path)) setSelected(null)
      setDeleting(null)
      await sync()
    } catch {
      setDeleting(null)
      setError('Couldn’t move it to the trash.')
    } finally {
      setTrashing(false)
    }
  }, [deleting, root, closeFilesUnder, sync])

  const copyPath = useCallback(
    (path: string, absolute: boolean) => {
      const text = absolute && root !== null ? absolutePath(root, path) : path
      void window.executioner.clipboardWrite(text).catch(() => setError('Couldn’t copy the path.'))
    },
    [root],
  )

  const reveal = useCallback(
    (path: string) => {
      if (root === null) return
      void window.executioner.revealFile({ root, path }).catch(() => setError('Couldn’t show it in the file manager.'))
    },
    [root],
  )

  const collapseAll = useCallback(() => {
    expandedRef.current = new Set()
    setExpanded(new Set())
  }, [])

  // Arrow keys walk the tree; the rest are the editor shortcuts for the selected row.
  const onTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target instanceof HTMLInputElement) return
    const row = rowAt(selected)
    const index = row === null ? -1 : rows.indexOf(row)
    const mod = e.ctrlKey || e.metaKey

    const move = (to: TreeRow | undefined): void => {
      e.preventDefault()
      if (to !== undefined) select(to.path)
    }

    if (e.key === 'ArrowDown') return move(rows[index + 1] ?? rows[index])
    if (e.key === 'ArrowUp') return move(index <= 0 ? rows[0] : rows[index - 1])
    if (e.key === 'Home') return move(rows[0])
    if (e.key === 'End') return move(rows[rows.length - 1])
    if (e.key === 'Escape' && clip !== null) {
      setClip(null)
      return
    }
    if (mod && e.key.toLowerCase() === 'v') {
      e.preventDefault()
      paste(folderFor(row))
      return
    }
    if (row === null) return

    if (e.key === 'ArrowRight') {
      e.preventDefault()
      if (row.type !== 'dir') return
      if (!expanded.has(row.path)) void expand(row.path)
      else if (rows[index + 1] !== undefined && rows[index + 1]?.depth === row.depth + 1) select((rows[index + 1] as TreeRow).path)
      return
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      if (row.type === 'dir' && expanded.has(row.path)) collapse(row.path)
      else if (parentOf(row.path) !== '') select(parentOf(row.path))
      return
    }
    if (e.key === 'F2') {
      e.preventDefault()
      startRename(row)
    } else if (e.key === 'Delete') {
      e.preventDefault()
      setDeleting(row)
    } else if (mod && e.key.toLowerCase() === 'c') {
      e.preventDefault()
      setClip({ path: row.path, mode: 'copy' })
    } else if (mod && e.key.toLowerCase() === 'x') {
      e.preventDefault()
      setClip({ path: row.path, mode: 'cut' })
    }
  }

  // One menu serves the whole tree: which row it is about is read off the click.
  const onTreeContextMenu = (e: MouseEvent<HTMLDivElement>): void => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-path]') : null
    const row = el === null ? null : rowAt(el.dataset.path ?? null)
    setMenuRow(row)
    if (row !== null) setSelected(row.path)
  }

  const dragOver = (e: DragEvent<HTMLElement>, dir: string): void => {
    const from = dragged.current
    if (from === null || !canMoveInto(from, dir)) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
    if (dropTarget !== dir) setDropTarget(dir)
  }

  const drop = (e: DragEvent<HTMLElement>, dir: string): void => {
    const from = dragged.current
    dragged.current = null
    setDropTarget(null)
    if (from === null || !canMoveInto(from, dir)) return
    e.preventDefault()
    e.stopPropagation()
    void moveInto(from, dir)
  }

  if (client === null) {
    return (
      <Panel title="Explorer">
        <PanelNote fill>Open an engagement</PanelNote>
      </Panel>
    )
  }

  const rootEntries = dirs['']
  const searching = query.trim() !== ''
  const menuFolder = folderFor(menuRow)

  const createRow =
    editing?.kind === 'create' ? (
      <EditRow
        key="\u0000create"
        depth={editing.parent === '' ? 0 : editing.parent.split('/').length}
        type={editing.type}
      >
        <NameField
          initial=""
          taken={(dirs[editing.parent] ?? []).map((entry) => entry.name)}
          label={editing.type === 'file' ? 'New file name' : 'New folder name'}
          onCommit={(name) => void commitCreate(editing.parent, editing.type, name)}
          onCancel={() => setEditing(null)}
        />
      </EditRow>
    ) : null

  const renderRow = (row: TreeRow): JSX.Element => {
    const isDir = row.type === 'dir'
    const isExpanded = expanded.has(row.path)
    if (editing?.kind === 'rename' && editing.path === row.path) {
      const siblings = (dirs[parentOf(row.path)] ?? []).map((entry) => entry.name).filter((n) => n !== row.name)
      return (
        <EditRow key={row.path} depth={row.depth} type={row.type}>
          <NameField
            initial={row.name}
            taken={siblings}
            label={`Rename ${row.name}`}
            onCommit={(name) => void commitRename(row.path, name)}
            onCancel={() => {
              setEditing(null)
              focusRow(row.path)
            }}
          />
        </EditRow>
      )
    }
    const Icon = !isDir ? File : isExpanded ? FolderOpen : Folder
    return (
      <PanelRow
        key={row.path}
        data-path={row.path}
        depth={row.depth}
        selected={selected === row.path}
        chevron={!isDir ? 'none' : isExpanded ? 'open' : 'closed'}
        icon={<Icon className={ICON} strokeWidth={1.75} />}
        label={row.name}
        className={cn(
          'font-mono text-[11.5px]',
          clip?.mode === 'cut' && isUnder(row.path, clip.path) && 'opacity-50',
          isDir && dropTarget === row.path && 'bg-glass-strong ring-1 ring-ring/60',
        )}
        aria-expanded={isDir ? isExpanded : undefined}
        draggable
        onDragStart={(e) => {
          dragged.current = row.path
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', row.path)
        }}
        onDragEnd={() => {
          dragged.current = null
          setDropTarget(null)
        }}
        onDragOver={(e) => dragOver(e, folderFor(row))}
        onDrop={(e) => drop(e, folderFor(row))}
        onClick={() => {
          setSelected(row.path)
          if (isDir) toggleDir(row.path)
          else openFile(row.path, false)
        }}
        onDoubleClick={() => (isDir ? undefined : openFile(row.path, true))}
      />
    )
  }

  // The create box sits first inside its folder, ahead of the entries already there.
  const treeRows: JSX.Element[] = []
  if (editing?.kind === 'create' && editing.parent === '' && createRow !== null) treeRows.push(createRow)
  for (const row of rows) {
    treeRows.push(renderRow(row))
    if (editing?.kind === 'create' && editing.parent === row.path && createRow !== null) treeRows.push(createRow)
  }

  return (
    <Panel
      title="Explorer"
      actions={
        <div className="flex items-center">
          <HeaderAction label="New file" onClick={() => startCreate(folderFor(rowAt(selected)), 'file')}>
            <FilePlus className="size-3.5" strokeWidth={1.75} />
          </HeaderAction>
          <HeaderAction label="New folder" onClick={() => startCreate(folderFor(rowAt(selected)), 'dir')}>
            <FolderPlus className="size-3.5" strokeWidth={1.75} />
          </HeaderAction>
          <HeaderAction label="Collapse all folders" onClick={collapseAll}>
            <ChevronsDownUp className="size-3.5" strokeWidth={1.75} />
          </HeaderAction>
          <PanelRefresh label="Refresh explorer" loading={loading} onClick={() => void sync({ spinner: true })} />
        </div>
      }
    >
      <div className="flex shrink-0 items-center gap-1 px-2 pb-1.5">
        <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-control border border-glass-border bg-glass px-2 focus-within:border-ring">
          <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('')
            }}
            placeholder={searchKind === 'name' ? 'Filter by name' : 'Search in files'}
            aria-label={searchKind === 'name' ? 'Filter files by name' : 'Search in file contents'}
            spellCheck={false}
            className="h-full min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-muted-foreground"
          />
          {query !== '' && (
            <button
              type="button"
              aria-label="Clear search"
              className="shrink-0 text-muted-foreground outline-none hover:text-foreground"
              onClick={() => setQuery('')}
            >
              <X className="size-3.5" strokeWidth={1.75} />
            </button>
          )}
        </label>
        <Tip label={searchKind === 'content' ? 'Searching file contents' : 'Search in file contents'}>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Search in file contents"
            aria-pressed={searchKind === 'content'}
            className={cn(
              'shrink-0',
              searchKind === 'content' ? 'bg-glass-active text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
            onClick={() => setSearchKind((kind) => (kind === 'content' ? 'name' : 'content'))}
          >
            <FolderSearch className="size-3.5" strokeWidth={1.75} />
          </Button>
        </Tip>
      </div>

      {error !== null && <PanelNote tone="error">{error}</PanelNote>}

      {searching ? (
        <FileSearchResults
          client={client}
          query={query.trim()}
          kind={searchKind}
          onOpenFile={(path) => openFile(path, false)}
          onRevealFolder={(path) => {
            setQuery('')
            void revealInTree(path)
          }}
        />
      ) : (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <ScrollArea
              className={cn('min-h-0 flex-1 px-1.5 pb-2', dropTarget === '' && 'bg-glass')}
              onContextMenu={onTreeContextMenu}
              onDragOver={(e) => dragOver(e, '')}
              onDragLeave={() => setDropTarget(null)}
              onDrop={(e) => drop(e, '')}
            >
              <div ref={treeRef} role="tree" aria-label="Files" onKeyDown={onTreeKeyDown}>
                {loading && rootEntries === undefined && <PanelRowsSkeleton label="Loading files" />}
                {rootEntries !== undefined && rootEntries.length === 0 && editing === null && (
                  <PanelNote>Empty directory</PanelNote>
                )}
                {treeRows}
              </div>
            </ScrollArea>
          </ContextMenuTrigger>

          <ContextMenuContent
            aria-label={menuRow === null ? 'Explorer actions' : `Actions for ${menuRow.name}`}
            onCloseAutoFocus={(e) => {
              // Radix would hand focus to the whole tree; a row (or the name
              // box an action just opened) is where it belongs.
              e.preventDefault()
              if (editingRef.current === null && selectedRef.current !== null) focusRow(selectedRef.current)
            }}
          >
            <ContextMenuItem onSelect={() => startCreate(menuFolder, 'file')}>
              <FilePlus />
              New file
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => startCreate(menuFolder, 'dir')}>
              <FolderPlus />
              New folder
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => reveal(menuRow?.path ?? '')}>
              <FolderOpen />
              Show in file manager
            </ContextMenuItem>

            <ContextMenuSeparator />

            {menuRow !== null && (
              <>
                <ContextMenuItem onSelect={() => setClip({ path: menuRow.path, mode: 'cut' })}>
                  <Scissors />
                  Cut
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => setClip({ path: menuRow.path, mode: 'copy' })}>
                  <Copy />
                  Copy
                </ContextMenuItem>
              </>
            )}
            <ContextMenuItem disabled={clip === null} onSelect={() => paste(menuFolder)}>
              <ClipboardPaste />
              Paste
            </ContextMenuItem>

            {menuRow === null ? (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => void sync({ spinner: true })}>
                  <RotateCw />
                  Refresh
                </ContextMenuItem>
              </>
            ) : (
              <>
                <ContextMenuItem onSelect={() => void copyInto(menuRow.path, parentOf(menuRow.path))}>
                  <CopyPlus />
                  Duplicate
                </ContextMenuItem>

                <ContextMenuSeparator />

                <ContextMenuItem onSelect={() => copyPath(menuRow.path, true)}>
                  <Link />
                  Copy path
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => copyPath(menuRow.path, false)}>
                  <Link />
                  Copy relative path
                </ContextMenuItem>

                <ContextMenuSeparator />

                <ContextMenuItem onSelect={() => startRename(menuRow)}>
                  <PencilLine />
                  Rename
                </ContextMenuItem>
                <ContextMenuItem destructive onSelect={() => setDeleting(menuRow)}>
                  <Trash2 />
                  Delete
                </ContextMenuItem>
              </>
            )}
          </ContextMenuContent>
        </ContextMenu>
      )}

      {deleting !== null && (
        <Dialog size="sm" dismissable={!trashing} onClose={() => setDeleting(null)}>
          <DialogHeader title={deleting.type === 'dir' ? 'Delete this folder?' : 'Delete this file?'} />
          <DialogBody>
            <p className="text-[13px] text-muted-foreground">
              <span className="break-all font-mono text-foreground">{deleting.path}</span>
              {deleting.type === 'dir' ? ' and everything in it move' : ' moves'} to the system trash. You can restore
              it from there.
            </p>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={trashing} onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" disabled={trashing} autoFocus onClick={() => void confirmTrash()}>
              {trashing && <Spinner size="sm" />}
              Move to trash
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </Panel>
  )
}
