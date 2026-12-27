import { describe, expect, it } from 'vitest'
import { serveSimExecArgs } from './serve-sim-execution'

describe('serveSimExecArgs', () => {
  it('always puts the serve-sim subcommand first', () => {
    for (const command of [
      'tap 0.5 0.5',
      "'tap 0.5 0.5'",
      'serve-sim tap 0.5 0.5',
      'emulator tap 0.5 0.5',
      'orca emulator exec tap 0.5 0.5 --device X'
    ]) {
      expect(serveSimExecArgs(command)).toEqual(['tap', '0.5', '0.5'])
    }
  })
})
