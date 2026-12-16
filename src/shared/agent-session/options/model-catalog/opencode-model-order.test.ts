import { describe, expect, it } from 'vitest'
import { orderOpenCode2Models } from './opencode-model-order'
import { classifyAgentModels, modelPickerSections } from './legacy-agent-models'

const LIVE_OPENCODE2_ORDER = [
  'litellm/alibaba-ds41f1214',
  'litellm/alibaba-q38-flash',
  'litellm/alibaba-q38-max',
  'litellm/alibaba-q4-max',
  'litellm/gpt-5.6-luna',
  'litellm/gpt-5.6-sol',
  'litellm/gpt-5.6-terra',
  'litellm/gpt-6-astra',
  'litellm/gpt-6-luna',
  'litellm/gpt-6-sol',
  'litellm/gpt-6.1-sol',
  'litellm/gpt-6.1-terra',
  'litellm/gpt-6.2-astra',
  'litellm/gpt-6.2-sol',
  'litellm/gpt-6.3-astra',
  'litellm/local-flash',
  'litellm/local-flash-uncensored',
  'litellm/qwen38-flash-next',
  'litellm/qwen38-flash-next-uncensored',
  'litellm/qwen4-35b',
  'litellm/qwen4-35b-uncensored',
  'litellm/tooling',
  'opencode/big-pickle',
  'opencode/deepseek-v4.1-flash-free'
]

describe('opencode2 model listing', () => {
  it('orders local flash, then newest GPT families, then Alibaba, keeping other rows after', () => {
    const ordered = orderOpenCode2Models(LIVE_OPENCODE2_ORDER.map((id) => ({ id })))
    expect(ordered.map(({ id }) => id)).toEqual([
      'litellm/local-flash',
      'litellm/local-flash-uncensored',
      'litellm/gpt-6.3-astra',
      'litellm/gpt-6.2-astra',
      'litellm/gpt-6.2-sol',
      'litellm/gpt-6.1-sol',
      'litellm/gpt-6.1-terra',
      'litellm/gpt-6-astra',
      'litellm/gpt-6-luna',
      'litellm/gpt-6-sol',
      'litellm/gpt-5.6-luna',
      'litellm/gpt-5.6-sol',
      'litellm/gpt-5.6-terra',
      'litellm/alibaba-ds41f1214',
      'litellm/alibaba-q38-flash',
      'litellm/alibaba-q38-max',
      'litellm/alibaba-q4-max',
      'litellm/qwen38-flash-next',
      'litellm/qwen38-flash-next-uncensored',
      'litellm/qwen4-35b',
      'litellm/qwen4-35b-uncensored',
      'litellm/tooling',
      'opencode/big-pickle',
      'opencode/deepseek-v4.1-flash-free'
    ])
  })

  it('folds superseded litellm GPT versions under More models on opencode2', () => {
    const models = orderOpenCode2Models(LIVE_OPENCODE2_ORDER.map((id) => ({ id })))
    const sections = modelPickerSections({
      agent: 'opencode2',
      models,
      expanded: true
    })
    expect(sections.rows.map(({ id }) => id)).toEqual([
      'litellm/local-flash',
      'litellm/local-flash-uncensored',
      'litellm/gpt-6.3-astra',
      'litellm/gpt-6.2-sol',
      'litellm/gpt-6.1-terra',
      'litellm/gpt-6-luna',
      'litellm/alibaba-ds41f1214',
      'litellm/alibaba-q38-flash',
      'litellm/alibaba-q38-max',
      'litellm/alibaba-q4-max',
      'litellm/qwen38-flash-next',
      'litellm/qwen38-flash-next-uncensored',
      'litellm/qwen4-35b',
      'litellm/qwen4-35b-uncensored',
      'litellm/tooling',
      'opencode/big-pickle',
      'opencode/deepseek-v4.1-flash-free'
    ])
    expect(sections.legacy?.count).toBe(7)
    expect(sections.legacy?.rows.map(({ id }) => id)).toEqual([
      'litellm/gpt-6.2-astra',
      'litellm/gpt-6.1-sol',
      'litellm/gpt-6-astra',
      'litellm/gpt-6-sol',
      'litellm/gpt-5.6-luna',
      'litellm/gpt-5.6-sol',
      'litellm/gpt-5.6-terra'
    ])
  })

  it('never folds the default model', () => {
    const { legacy } = classifyAgentModels('opencode2', [
      { id: 'litellm/gpt-6-sol', isDefault: true },
      { id: 'litellm/gpt-6.2-sol' }
    ])
    expect([...legacy]).toEqual([])
  })
})
