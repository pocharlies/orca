import { sendEmulatorGestureSequence, type EmulatorGesturePoint } from './emulator-gesture-sender'
import { requestServeSimAccessibilityTree } from './serve-sim-accessibility-tree'
import type { NormalizedAxNode } from './serve-sim-ax-normalization'

const KEY_ROWS_ABOVE_SPACE = 0.2

function flatten(nodes: NormalizedAxNode[]): NormalizedAxNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)])
}

/**
 * Taps that type `text` on the visible iOS keyboard, or null when a character has no key there.
 * Lowercase only: iOS decides the shift state (autocapitalization), so a capital cannot be promised.
 */
export function planOnScreenKeyTaps(
  tree: NormalizedAxNode[],
  text: string
): EmulatorGesturePoint[] | null {
  const buttons = flatten(tree).filter((node) => node.type === 'Button')
  const space = buttons.find((node) => node.id === 'space')
  if (!space || !text || text !== text.toLowerCase()) {
    return null
  }
  const keys = new Map([[' ', space]])
  for (const node of buttons) {
    const aboveSpace = space.frame.y - node.frame.y
    if (node.label.length === 1 && aboveSpace > 0 && aboveSpace < KEY_ROWS_ABOVE_SPACE) {
      keys.set(node.label.toLowerCase(), node)
    }
  }
  const points: EmulatorGesturePoint[] = []
  for (const character of text) {
    const key = keys.get(character)
    if (!key) {
      return null
    }
    const x = key.frame.x + key.frame.width / 2
    const y = key.frame.y + key.frame.height / 2
    points.push({ type: 'begin', x, y }, { type: 'end', x, y })
  }
  return points
}

export async function tapOnScreenKeys(wsUrl: string | null, text: string): Promise<boolean> {
  if (!wsUrl) {
    return false
  }
  const axUrl = wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '/ax')
  // An unreadable tree means no keyboard to tap; the key and paste routes report their own errors.
  const tree = await requestServeSimAccessibilityTree(axUrl).catch(() => [])
  const points = planOnScreenKeyTaps(tree, text)
  if (!points) {
    return false
  }
  await sendEmulatorGestureSequence(wsUrl, points)
  return true
}
