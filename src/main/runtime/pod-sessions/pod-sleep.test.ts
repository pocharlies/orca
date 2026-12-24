import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { podSleepAfterMs } from './pod-sleep-setting'
import { PodSleeper, type PodSleepOutcome } from './pod-sleeper'

describe('idle sleep', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pod-sleep-'))
    vi.stubEnv('ORCA_PODS_ENV', join(root, 'env.sh'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  const setting = (line: string): void => writeFileSync(join(root, 'env.sh'), `A=1\n${line}\n`)

  it.each([
    ['ORCA_PODS_SLEEP_AFTER_SECONDS=7200', 7_200_000],
    ['ORCA_PODS_SLEEP_AFTER_SECONDS="60"', 60_000],
    ['ORCA_PODS_SLEEP_AFTER_SECONDS=0', 0],
    ['ORCA_PODS_SLEEP_AFTER_SECONDS=', 0],
    ['ORCA_PODS_SLEEP_AFTER_SECONDS=-1', 0],
    ['ORCA_PODS_SLEEP_AFTER_SECONDS=2h', 0],
    ['ORCA_PODS_SLEEP_AFTER_SECONDS=$(touch never)', 0],
    ['OTHER=7200', 0]
  ])('reads %s as %i ms', (line, expected) => {
    setting(line)

    expect(podSleepAfterMs()).toBe(expected)
  })

  it('is off without its file, and sleeps with no activator to tell', () => {
    expect(podSleepAfterMs()).toBe(0)

    setting('ORCA_PODS_SLEEP_AFTER_SECONDS=7200')
    vi.stubEnv('ORCA_ACTIVADOR_URL', '')

    expect(podSleepAfterMs()).toBe(7_200_000)
  })

  it('keeps the deadline across a restart and only an event moves it', async () => {
    vi.useFakeTimers()
    setting('ORCA_PODS_SLEEP_AFTER_SECONDS=100')
    const slept: string[] = []
    const sleep = async (id: string): Promise<PodSleepOutcome> => {
      slept.push(id)
      return 'slept'
    }
    const before = new PodSleeper(root, sleep)
    before.sync(['pod'])
    await vi.advanceTimersByTimeAsync(60_000)
    before.touch('pod')
    await vi.advanceTimersByTimeAsync(60_000)
    before.stop()

    new PodSleeper(root, sleep).sync(['pod'])
    await vi.advanceTimersByTimeAsync(39_000)
    expect(slept).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)

    expect(slept).toEqual(['pod'])
  })

  it('forgets a destroyed pod, so its successor does not inherit the deadline', async () => {
    vi.useFakeTimers()
    setting('ORCA_PODS_SLEEP_AFTER_SECONDS=100')
    let tried = 0
    const sleeper = new PodSleeper(root, () => {
      tried += 1
      return Promise.resolve('slept')
    })
    sleeper.sync(['pod'])
    await vi.advanceTimersByTimeAsync(90_000)
    sleeper.sync([])
    sleeper.sync(['pod'])
    await vi.advanceTimersByTimeAsync(99_000)
    expect(tried).toBe(0)

    await vi.advanceTimersByTimeAsync(1_000)
    sleeper.stop()

    expect(tried).toBe(1)
  })

  it.each([
    ['fails', () => Promise.reject(new Error('no answer')), 1],
    ['gets no answer', () => Promise.resolve<PodSleepOutcome>('unreachable'), 1],
    ['is refused', () => Promise.resolve<PodSleepOutcome>('kept'), 1],
    ['finds it busy', () => Promise.resolve<PodSleepOutcome>('busy'), 2]
  ])(
    'stops trying a pod that stays up when the attempt %s, until an event',
    async (_case, outcome, attempts) => {
      vi.useFakeTimers()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      setting('ORCA_PODS_SLEEP_AFTER_SECONDS=100')
      let tried = 0
      const sleeper = new PodSleeper(root, () => {
        tried += 1
        return outcome()
      })
      sleeper.sync(['pod'])
      await vi.advanceTimersByTimeAsync(1_000_000)
      // A change to the other pods is not an event of this one.
      sleeper.sync(['pod'])
      await vi.advanceTimersByTimeAsync(1_000_000)
      expect(tried).toBe(attempts)

      sleeper.touch('pod')
      await vi.advanceTimersByTimeAsync(100_000)
      sleeper.stop()

      expect(tried).toBe(attempts + 1)
    }
  )

  it('starts no attempt before the one under way has ended', async () => {
    vi.useFakeTimers()
    setting('ORCA_PODS_SLEEP_AFTER_SECONDS=100')
    const tried: string[] = []
    let end = (): void => {}
    const sleeper = new PodSleeper(root, (id) => {
      tried.push(id)
      return new Promise((resolve) => {
        end = () => resolve('slept')
      })
    })
    sleeper.sync(['first', 'second'])
    await vi.advanceTimersByTimeAsync(1_000_000)
    expect(tried).toEqual(['first'])

    end()
    await vi.advanceTimersByTimeAsync(0)
    sleeper.stop()

    expect(tried).toEqual(['first', 'second'])
  })
})
