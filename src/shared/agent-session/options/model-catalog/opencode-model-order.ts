type OpenCodeModel = { id: string }

const LITELLM_PREFIX = 'litellm/'
const GPT_NAME = /^gpt-(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9-]*))?$/

function modelName(id: string): string {
  return id.startsWith(LITELLM_PREFIX) ? id.slice(LITELLM_PREFIX.length) : id
}

// Local models first, then ChatGPT, then Alibaba's gateway aliases; other models keep host order.
function modelGroup(name: string): number {
  if (name === 'local-flash') {
    return 0
  }
  if (name === 'local-flash-uncensored') {
    return 1
  }
  if (name.startsWith('local-')) {
    return 2
  }
  if (name.startsWith('gpt-')) {
    return 3
  }
  if (name.startsWith('alibaba-')) {
    return 4
  }
  return 5
}

function gptVersion(name: string): { version: number[]; family: string } | null {
  const match = GPT_NAME.exec(name)
  return match ? { version: match[1].split('.').map(Number), family: match[2] ?? '' } : null
}

function compareNewestFirst(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (right[index] ?? 0) - (left[index] ?? 0)
    if (difference !== 0) {
      return difference
    }
  }
  return 0
}

/** opencode2 lists its litellm catalog alphabetically; group the common choices and newest GPT first. */
export function orderOpenCode2Models<T extends OpenCodeModel>(models: readonly T[]): T[] {
  return models
    .map((model, index) => ({ model, index, name: modelName(model.id) }))
    .sort((left, right) => {
      const leftGroup = modelGroup(left.name)
      const rightGroup = modelGroup(right.name)
      if (leftGroup !== rightGroup) {
        return leftGroup - rightGroup
      }
      if (leftGroup === 3) {
        const leftGpt = gptVersion(left.name)
        const rightGpt = gptVersion(right.name)
        if (leftGpt && rightGpt) {
          const version = compareNewestFirst(leftGpt.version, rightGpt.version)
          if (version !== 0) {
            return version
          }
          if (leftGpt.family !== rightGpt.family) {
            return leftGpt.family < rightGpt.family ? -1 : 1
          }
        }
      }
      return left.index - right.index
    })
    .map(({ model }) => model)
}
