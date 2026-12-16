import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ModeCards } from './ModeCards.js'

it('offers each mode as one button, with the preview out of the way of the keyboard', () => {
  const onChange = vi.fn()
  render(<ModeCards value="terminal" onChange={onChange} agent="codex" />)
  expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
  fireEvent.click(screen.getByRole('button', { name: /^Chat/ }))
  expect(onChange).toHaveBeenCalledWith('chat')
  expect(screen.queryByText(/has no chat/)).toBeNull()
})

it('says so when the chosen agent only runs in a terminal', () => {
  render(<ModeCards value="chat" onChange={() => {}} agent="cursor" />)
  expect(screen.getByText(/Cursor has no chat/)).toBeTruthy()
})
