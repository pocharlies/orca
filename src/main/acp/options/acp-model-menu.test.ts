import { describe, expect, it } from 'vitest'
import type { SessionConfigOption } from '../generated/acp-protocol.generated'
import { OPENCODE2_ACP_DIALECT } from '../acp-dialects/opencode-dialect'
import { acpChatModel, buildAcpOptionsMenu } from './acp-model-menu'

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>

const MODEL = 'p/m'
const HASHED = 'custom/model#2'
const flat: SelectOption = {
  id: 'model',
  name: 'Model',
  type: 'select',
  currentValue: MODEL,
  options: [MODEL, HASHED].map((value) => ({ value, name: value }))
}
const grouped: SelectOption = {
  ...flat,
  options: [{ group: 'custom', name: 'Custom', options: [{ value: HASHED, name: HASHED }] }]
}
const splits = { chatModelSplitsVariant: true } as const

describe('acpChatModel', () => {
  it.each([
    ['splits a #variant', splits, 'p/m#v', flat, 'p/m/v'],
    ['splits without a model option', splits, 'p/m#v', null, 'p/m/v'],
    ['keeps a listed # id whole', splits, HASHED, flat, HASHED],
    ['keeps a grouped listed # id whole', splits, HASHED, grouped, HASHED],
    ['keeps a leading #', splits, '#v', flat, '#v'],
    ['leaves other dialects unchanged', {}, 'p/m#v', flat, 'p/m#v'],
    [
      'maps through chatModelIds first',
      { ...splits, chatModelIds: new Map([['cli', 'p/m#v']]) },
      'cli',
      flat,
      'p/m/v'
    ]
  ])('%s', (_name, dialect, value, option, expected) => {
    expect(acpChatModel(dialect, value, option)).toBe(expected)
  })
})

describe('buildAcpOptionsMenu', () => {
  it('applies the opencode2 model ordering before menus are built', () => {
    const values = [
      'litellm/tooling',
      'litellm/gpt-6-sol',
      'litellm/local-flash',
      'litellm/alibaba-q4-max',
      'litellm/gpt-6.3-astra',
      'opencode/big-pickle'
    ]
    const modelOption: SelectOption = {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'litellm/local-flash',
      options: values.map((value) => ({ value, name: value }))
    }
    const menu = buildAcpOptionsMenu(OPENCODE2_ACP_DIALECT, [modelOption], null, 'unknown')
    expect(menu.models.map(({ id }) => id)).toEqual([
      'litellm/local-flash',
      'litellm/gpt-6.3-astra',
      'litellm/gpt-6-sol',
      'litellm/alibaba-q4-max',
      'litellm/tooling',
      'opencode/big-pickle'
    ])
  })
})
