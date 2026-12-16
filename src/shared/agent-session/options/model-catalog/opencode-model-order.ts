type OpenCodeModel = { id: string }
type GptParts = { version: number[]; family: string }

const LITELLM_PREFIX = 'litellm/'
const GPT_NAME = /^gpt-(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9-]*))?$/

function modelName(id: string): string {
  return id.startsWith(LITELLM_PREFIX) ? id.slice(LITELLM_PREFIX.length) : id
}

function gptParts(name: string): GptParts | null {
  const match = GPT_NAME.exec(name)
  return match ? { version: match[1].split('.').map(Number), family: match[2] ?? '' } : null
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) {
      return difference
    }
  }
  return 0
}

function compareNewestGpt(left: GptParts, right: GptParts): number {
  const version = compareVersions(right.version, left.version)
  if (version !== 0) {
    return version
  }
  return left.family < right.family ? -1 : left.family > right.family ? 1 : 0
}

// Local models first, then current ChatGPT, Alibaba, older ChatGPT, and the rest in host order.
function modelGroup(name: string, currentGpt: boolean): number {
  if (name === 'local-flash') {
    return 0
  }
  if (name === 'local-flash-uncensored') {
    return 1
  }
  if (name.startsWith('local-')) {
    return 2
  }
  if (gptParts(name)) {
    return currentGpt ? 3 : 5
  }
  if (name.startsWith('alibaba-')) {
    return 4
  }
  return 6
}

/** opencode2 lists its litellm catalog alphabetically; locals, current GPT, Alibaba, then legacy GPT. */
export function orderOpenCode2Models<T extends OpenCodeModel>(models: readonly T[]): T[] {
  const entries = models.map((model, index) => {
    const name = modelName(model.id)
    return { model, index, name, gpt: gptParts(name) }
  })
  const newestMajor = entries.reduce(
    (newest, { gpt }) => (gpt ? Math.max(newest, gpt.version[0] ?? 0) : newest),
    -1
  )
  const newestByFamily = new Map<string, number[]>()
  for (const { gpt } of entries) {
    if (!gpt) {
      continue
    }
    const newest = newestByFamily.get(gpt.family)
    if (!newest || compareVersions(gpt.version, newest) > 0) {
      newestByFamily.set(gpt.family, gpt.version)
    }
  }
  const isCurrentGpt = (gpt: GptParts | null): boolean =>
    gpt !== null &&
    (gpt.version[0] ?? 0) === newestMajor &&
    compareVersions(gpt.version, newestByFamily.get(gpt.family) ?? []) === 0
  return entries
    .sort((left, right) => {
      const leftGroup = modelGroup(left.name, isCurrentGpt(left.gpt))
      const rightGroup = modelGroup(right.name, isCurrentGpt(right.gpt))
      if (leftGroup !== rightGroup) {
        return leftGroup - rightGroup
      }
      if (left.gpt && right.gpt && (leftGroup === 3 || leftGroup === 5)) {
        const order = compareNewestGpt(left.gpt, right.gpt)
        if (order !== 0) {
          return order
        }
      }
      return left.index - right.index
    })
    .map(({ model }) => model)
}
