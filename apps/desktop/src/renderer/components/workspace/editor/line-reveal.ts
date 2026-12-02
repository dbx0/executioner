/**
 * "Open this file at line N", for a search hit. The request is parked by path
 * and picked up by that file's editor: on mount when the click opens the file,
 * or through the listener when it is already showing. Kept out of the store so
 * a one-shot scroll never becomes persisted state.
 */
const pending = new Map<string, number>()
const listeners = new Set<(path: string) => void>()

export function requestLineReveal(path: string, line: number): void {
  pending.set(path, line)
  for (const listener of listeners) listener(path)
}

/** The line waiting for `path`, consumed so it applies once. */
export function takeLineReveal(path: string): number | null {
  const line = pending.get(path)
  if (line === undefined) return null
  pending.delete(path)
  return line
}

export function onLineReveal(listener: (path: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
