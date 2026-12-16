import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { AxiosInstance } from 'axios'
import { useApp } from '../../store.js'
import { RunAgentCards } from './RunAgentCards.js'

vi.mock('../../api/targets.js', () => ({ targetsApi: () => ({ list: () => Promise.resolve([]) }) }))
vi.mock('../../api/backends.js', () => ({ backendsApi: () => ({ list: () => Promise.resolve([]) }) }))

const saved = (name: string, agent: string) => ({ id: name, name, agent, description: '', prompt: '' })
let agents: ReturnType<typeof saved>[] = []
const get = vi.fn(() => Promise.resolve({ data: { agents } }))

beforeEach(() => {
  useApp.setState({ client: { get } as unknown as AxiosInstance })
})

const names = (group: HTMLElement) => within(group).getAllByRole('button').map((b) => b.textContent)

it('keeps agents and teams in groups of their own', async () => {
  agents = [saved('Operator', 'claude'), saved('Red Team', 'claude-team:r'), saved('Scout', 'codex'), saved('Strike', 'opencode-team:s')]
  render(<RunAgentCards />)
  expect(names(await screen.findByRole('region', { name: 'Run an agent' }))).toEqual(['Operator', 'Scout'])
  expect(names(screen.getByRole('region', { name: 'Run a team' }))).toEqual(['Red Team', 'Strike'])
  fireEvent.click(screen.getByText('Strike'))
  expect(await screen.findByText(/Run .Strike./)).toBeTruthy()
})

it('leaves out a group with nothing in it', async () => {
  agents = [saved('Strike', 'claude-team:s')]
  render(<RunAgentCards />)
  expect(await screen.findByRole('region', { name: 'Run a team' })).toBeTruthy()
  expect(screen.queryByRole('region', { name: 'Run an agent' })).toBeNull()
})
