import type { JSX } from 'react'
import { useEffect, useMemo, useState } from 'react'
import type { AxiosInstance } from 'axios'
import { File, Folder } from 'lucide-react'
import { filesApi, type ContentMatch, type FileSearchResult } from '../../api/files.js'
import { friendlyError } from '../../lib/api-error.js'
import { requestLineReveal } from '../workspace/editor/line-reveal.js'
import { ScrollArea } from '../ui/scroll-area.js'
import { baseName, parentOf } from './file-tree.js'
import { PanelNote, PanelRow, PanelRowsSkeleton } from './panel-parts.js'

export type SearchKind = 'name' | 'content'

const ICON = 'size-3.5 shrink-0'
/** Typing pauses this long before the engine is asked. */
const DEBOUNCE_MS = 250

/**
 * What the explorer shows while its search box holds text: entries whose name
 * matches, or the lines of files whose contents do. A file hit opens the file
 * (at the matching line for a content hit); a folder hit goes to it in the tree.
 */
export function FileSearchResults({
  client,
  query,
  kind,
  onOpenFile,
  onRevealFolder,
}: {
  client: AxiosInstance
  query: string
  kind: SearchKind
  onOpenFile: (path: string) => void
  onRevealFolder: (path: string) => void
}): JSX.Element {
  const [result, setResult] = useState<FileSearchResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    const timer = setTimeout(() => {
      filesApi(client)
        .search(query, kind, controller.signal)
        .then((found) => {
          if (controller.signal.aborted) return
          setResult(found)
          setLoading(false)
        })
        .catch((e: unknown) => {
          if (controller.signal.aborted) return
          setError(friendlyError(e, 'Couldn’t search the files.'))
          setLoading(false)
        })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [client, query, kind])

  // Content hits arrive in file order; group them under their file.
  const groups = useMemo(() => {
    const byFile = new Map<string, ContentMatch[]>()
    for (const match of result?.matches ?? []) {
      const list = byFile.get(match.path)
      if (list === undefined) byFile.set(match.path, [match])
      else list.push(match)
    }
    return [...byFile.entries()]
  }, [result])

  // A result for the previous query or kind is not an answer to this one.
  const current = result !== null && result.query === query && result.kind === kind ? result : null
  const empty = current !== null && current.names.length === 0 && current.matches.length === 0

  return (
    <ScrollArea className="min-h-0 flex-1 px-1.5 pb-2">
      {error !== null && <PanelNote tone="error">{error}</PanelNote>}
      {loading && current === null && error === null && <PanelRowsSkeleton label="Searching files" rows={4} />}
      {empty && <PanelNote>{kind === 'name' ? 'No file or folder has that in its name' : 'No file contains that text'}</PanelNote>}

      {current !== null &&
        kind === 'name' &&
        current.names.map((hit) => {
          const Icon = hit.type === 'dir' ? Folder : File
          const dir = parentOf(hit.path)
          return (
            <PanelRow
              key={hit.path}
              icon={<Icon className={ICON} strokeWidth={1.75} />}
              label={<span className="font-mono text-[11.5px]">{baseName(hit.path)}</span>}
              detail={dir === '' ? undefined : dir}
              onClick={() => (hit.type === 'dir' ? onRevealFolder(hit.path) : onOpenFile(hit.path))}
            />
          )
        })}

      {current !== null &&
        kind === 'content' &&
        groups.map(([path, matches]) => (
          <div key={path}>
            <PanelRow
              icon={<File className={ICON} strokeWidth={1.75} />}
              label={<span className="font-mono text-[11.5px]">{baseName(path)}</span>}
              detail={parentOf(path) === '' ? undefined : parentOf(path)}
              trailing={<span className="text-[11px] tabular-nums text-tertiary-foreground">{matches.length}</span>}
              onClick={() => onOpenFile(path)}
            />
            {matches.map((match) => (
              <PanelRow
                key={`${String(match.line)}:${match.text}`}
                depth={1}
                icon={<span className="w-7 shrink-0 text-right text-[10.5px] tabular-nums text-tertiary-foreground">{match.line}</span>}
                label={<span className="font-mono text-[11px]">{match.text}</span>}
                onClick={() => {
                  // Parked first, so the editor finds it whether it mounts now or is already showing.
                  requestLineReveal(match.path, match.line)
                  onOpenFile(match.path)
                }}
              />
            ))}
          </div>
        ))}

      {current?.truncated === true && <PanelNote>Showing the first results. Narrow the search to see the rest.</PanelNote>}
    </ScrollArea>
  )
}
