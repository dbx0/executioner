import { expect, it } from 'vitest'
import { placeList } from './anchored-list.js'

const field = (top: number) => ({ left: 10, width: 300, top, bottom: top + 36 })

it('hangs below the field while there is room', () => {
  expect(placeList(field(100), 900)).toEqual({ left: 10, width: 300, top: 140, maxHeight: 320 })
  expect(placeList(field(500), 800)).toMatchObject({ top: 540, maxHeight: 248 })
})

it('opens upwards near the bottom of the window', () => {
  expect(placeList(field(700), 800)).toEqual({ left: 10, width: 300, bottom: 104, maxHeight: 320 })
})
