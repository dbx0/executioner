import type { AxiosInstance } from 'axios'

export interface FileEntry {
  name: string
  type: 'file' | 'dir'
}
export interface DirListing {
  path: string
  entries: FileEntry[]
}
/** mtime + size: the cheap change hint an open tab polls for. */
export interface FileStat {
  path: string
  mtimeMs: number
  size: number
}
export interface FileContent {
  path: string
  content: string
  truncated: boolean
  mtimeMs: number
  size: number
}

export interface FileWriteResult {
  path: string
  ok: boolean
  mtimeMs: number
  size: number
}

export interface NameMatch {
  path: string
  type: 'file' | 'dir'
}
export interface ContentMatch {
  path: string
  /** 1-based line number. */
  line: number
  text: string
}
export interface FileSearchResult {
  query: string
  kind: 'name' | 'content'
  names: NameMatch[]
  matches: ContentMatch[]
  /** The tree was too large to search completely; narrow the query. */
  truncated: boolean
}

export const filesApi = (client: AxiosInstance) => ({
  list: (path?: string) =>
    client.get<DirListing>('/files', { params: path ? { path } : {} }).then((r) => r.data),
  read: (path: string) => client.get<FileContent>('/files/read', { params: { path } }).then((r) => r.data),
  stat: (path: string) => client.get<FileStat>('/files/stat', { params: { path } }).then((r) => r.data),
  write: (path: string, content: string) =>
    client.put<FileWriteResult>('/files', { path, content }).then((r) => r.data),
  /** Create an empty file; fails with 409 rather than overwrite an existing one. */
  create: (path: string) =>
    client.put<FileWriteResult>('/files', { path, content: '', create: true }).then((r) => r.data),
  mkdir: (path: string) => client.post<{ path: string }>('/files/mkdir', { path }).then((r) => r.data),
  /** Rename or move. Never replaces what is already at `to`. */
  move: (from: string, to: string) => client.post<{ path: string }>('/files/move', { from, to }).then((r) => r.data),
  copy: (from: string, to: string) => client.post<{ path: string }>('/files/copy', { from, to }).then((r) => r.data),
  search: (q: string, kind: 'name' | 'content', signal?: AbortSignal) =>
    client
      .get<FileSearchResult>('/files/search', { params: { q, kind }, ...(signal ? { signal } : {}) })
      .then((r) => r.data),
})
