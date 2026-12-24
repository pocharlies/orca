import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { podSleepAfterMs } from './pod-sleep-setting'
import { PodSleeper } from './pod-sleeper'

describe('idle sleep', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pod-sleep-'))
    vi.stubEnv('ORCA_PODS_ENV', join(root, 'env.sh'))
    vi.stubEnv('ORCA_ACTIVADOR_URL', 'http://127.0.0.1:1')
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

  it('is off without its file, and without an activator to order a queue out', () => {
    expect(podSleepAfterMs()).toBe(0)

    setting('ORCA_PODS_SLEEP_AFTER_SECONDS=7200')
    vi.stubEnv('ORCA_ACTIVADOR_URL', '')

    expect(podSleepAfterMs()).toBe(0)
  })

  it('keeps the deadline across a restart and only an event moves it', async () => {
    vi.useFakeTimers()
    setting('ORCA_PODS_SLEEP_AFTER_SECONDS=100')
    const slept: string[] = []
    const sleep = async (id: string): Promise<boolean> => slept.push(id) > 0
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

  it.each([
    ['fails', () => Promise.reject(new Error('no answer'))],
    ['finds it busy', async () => false],
    ['reads a broken record as asleep', async () => true],
    ['never ends', () => new Promise<boolean>(() => {})]
  ])('tries a pod that stays up once per wait when the attempt %s', async (_case, outcome) => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    setting('ORCA_PODS_SLEEP_AFTER_SECONDS=100')
    const tried: string[] = []
    const sleeper = new PodSleeper(root, (id) => {
      tried.push(id)
      return id === 'broken' ? outcome() : Promise.resolve(true)
    })
    sleeper.sync(['broken', 'healthy'])
    // Every change to the pods arms them again, also while one is being tried.
    await vi.advanceTimersByTimeAsync(100_000)
    sleeper.sync(['broken'])
    await vi.advanceTimersByTimeAsync(60_000)
    sleeper.sync(['broken'])
    await vi.advanceTimersByTimeAsync(39_000)
    sleeper.stop()

    expect(tried).toEqual(['broken', 'healthy'])
  })
})
