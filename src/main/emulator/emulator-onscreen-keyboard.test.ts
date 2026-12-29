import { describe, expect, it } from 'vitest'
import { planOnScreenKeyTaps } from './emulator-onscreen-keyboard'
import { normalizeServeSimAxTree } from './serve-sim-ax-normalization'

const button = (label: string, x: number, y: number, id?: string) => ({
  type: 'Button',
  AXLabel: label,
  AXUniqueId: id,
  frame: { x, y, width: 10, height: 10 }
})

const tree = normalizeServeSimAxTree([
  {
    type: 'Application',
    frame: { x: 0, y: 0, width: 100, height: 100 },
    children: [button('X', 80, 20), button('A', 0, 70), button(' ', 40, 80, 'space')]
  }
])

describe('planOnScreenKeyTaps', () => {
  it('taps each key only when the whole text is on the keyboard', () => {
    expect(planOnScreenKeyTaps(tree, 'a ')?.map((p) => [p.type, p.x, p.y])).toEqual([
      ['begin', 0.05, 0.75],
      ['end', 0.05, 0.75],
      ['begin', 0.45, expect.closeTo(0.85)],
      ['end', 0.45, expect.closeTo(0.85)]
    ])
    // "x" is a button outside the keyboard, "A" needs shift.
    for (const text of ['x', 'A', 'a1']) {
      expect(planOnScreenKeyTaps(tree, text)).toBeNull()
    }
  })
})
