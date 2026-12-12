import { describe, expect, it } from 'vitest'
import { classifyAgentModels } from './legacy-agent-models'

function listed(...ids: string[]): { id: string; isDefault?: boolean }[] {
  return ids.map((id) => ({ id, isDefault: false }))
}

describe('classifyAgentModels', () => {
  it('keeps only the highest versioned Claude model of each family on the Claude agent', () => {
    const models = listed(
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-fable-5'
    )
    const { legacy, hidden } = classifyAgentModels('claude', models)
    expect([...legacy].sort()).toEqual([
      'claude-fable-5',
      'claude-fable-5-1',
      'claude-opus-4-7',
      'claude-opus-4-8',
      'claude-opus-5',
      'claude-sonnet-5'
    ])
    expect([...hidden]).toEqual([])
  })

  it('compares a [1m] Claude row with its base family', () => {
    const models = listed(
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'claude-opus-4-8[1m]',
      'claude-sonnet-5-5',
      'claude-sonnet-4-6[1m]'
    )
    const { legacy } = classifyAgentModels('claude', models)
    expect([...legacy].sort()).toEqual(['claude-opus-4-8[1m]', 'claude-sonnet-4-6[1m]'])
  })

  it('folds superseded ChatGPT ids listed by the Claude catalog like the Codex rule does', () => {
    const models = [
      { id: 'gpt-6.2-sol', isDefault: true },
      ...listed('gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-6-luna', 'gpt-6.1-terra')
    ]
    const { legacy } = classifyAgentModels('claude', models)
    expect([...legacy].sort()).toEqual(['gpt-5.6-sol', 'gpt-6-astra'])
  })

  it('never folds the Claude default, even when a newer version of its family is listed', () => {
    const models = [{ id: 'claude-opus-4-8', isDefault: true }, ...listed('claude-opus-5-5')]
    const { legacy } = classifyAgentModels('claude', models)
    expect(legacy.has('claude-opus-4-8')).toBe(false)
  })

  it('keeps folding covered Claude aliases as hidden', () => {
    const models = [
      { id: 'opus', resolvedModel: 'claude-opus-5-5', isDefault: false },
      { id: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', isDefault: false }
    ]
    const { legacy, hidden } = classifyAgentModels('claude', models)
    expect([...hidden]).toEqual(['opus'])
    expect(legacy.has('claude-opus-5-5')).toBe(false)
  })

  it('leaves local and other-provider ids alone on the Claude agent', () => {
    const models = listed(
      'qwen38-flash-next',
      'qwen4-35b',
      'alibaba-q4-max',
      'alibaba-ds41f1017',
      'glm-4.6',
      'glm-5',
      'tooling',
      'claude-opus-5-5'
    )
    const { legacy, hidden } = classifyAgentModels('claude', models)
    expect([...legacy]).toEqual([])
    expect([...hidden]).toEqual([])
  })

  it('keeps the Codex rule unchanged', () => {
    const models = [
      { id: 'gpt-6.2-sol', isDefault: true },
      ...listed('gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol', 'qwen38-flash-next')
    ]
    const { legacy } = classifyAgentModels('codex', models)
    expect([...legacy].sort()).toEqual(['gpt-6-astra', 'gpt-6.1-sol'])
  })

  it('classifies nothing for other agents', () => {
    const models = listed('claude-opus-4-8', 'claude-opus-5-5', 'gpt-6-astra', 'gpt-6.2-astra')
    const { legacy, hidden } = classifyAgentModels('opencode', models)
    expect([...legacy]).toEqual([])
    expect([...hidden]).toEqual([])
  })
})
