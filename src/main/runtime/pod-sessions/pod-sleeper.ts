import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { writeFileAtomically } from '../../filesystem/atomic-file-publication'
import { podSleepAfterMs } from './pod-sleep-setting'

// When each pod that is up was last seen busy. On disk, so a restart does not start the wait over.
const IdleSince = lazyZodSchema(() => z.record(z.string(), z.number()))

const MAX_TIMER_MS = 2 ** 31 - 1
/** Every keystroke is an event; the deadline is not rewritten more often than this. */
const TOUCH_GRAIN_MS = 10_000
export type PodSleepOutcome = 'slept' | 'busy' | 'unreachable' | 'kept'

/** Arms one shot per pod at its idle deadline; only an event moves it. */
export class PodSleeper {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private due: Promise<void> = Promise.resolve()
  private up = new Set<string>()
  /** Being put to sleep: no deadline of theirs runs until that attempt ends. */
  private readonly trying = new Set<string>()
  /** Found busy once: it gets one more whole wait. */
  private readonly foundBusy = new Set<string>()
  /** Still up after its attempts: only an event arms it again, never the clock. */
  private readonly resting = new Set<string>()

  constructor(
    private readonly userDataPath: string,
    /** One attempt, bounded by the recipe's own time limit. */
    private readonly sleep: (id: string) => Promise<PodSleepOutcome>
  ) {}

  /** Something happened in the pod: its idle time starts over. */
  touch(id: string): void {
    this.foundBusy.delete(id)
    this.resting.delete(id)
    this.startOver(id)
  }

  private startOver(id: string): void {
    const since = Date.now()
    const held = this.read()
    if (since - (held[id] ?? 0) < TOUCH_GRAIN_MS && this.timers.has(id)) {
      return
    }
    this.write({ ...held, [id]: since })
    this.arm(id, since)
  }

  /** Arms the pods that are up, each from when it was last seen busy, and forgets the rest. */
  sync(up: readonly string[]): void {
    this.up = new Set(up)
    const held = this.read()
    const next = Object.fromEntries(up.map((id) => [id, held[id] ?? Date.now()]))
    if (JSON.stringify(next) !== JSON.stringify(held)) {
      this.write(next)
    }
    for (const id of [...this.timers.keys(), ...this.resting, ...this.foundBusy]) {
      if (!(id in next)) {
        this.disarm(id)
        this.resting.delete(id)
        this.foundBusy.delete(id)
      }
    }
    for (const [id, since] of Object.entries(next)) {
      this.arm(id, since)
    }
  }

  stop(): void {
    for (const id of this.timers.keys()) {
      this.disarm(id)
    }
  }

  private disarm(id: string): void {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
  }

  private arm(id: string, since: number): void {
    this.disarm(id)
    const after = podSleepAfterMs()
    if (after === 0 || this.trying.has(id) || this.resting.has(id)) {
      return
    }
    const wait = Math.min(Math.max(0, since + after - Date.now()), MAX_TIMER_MS)
    const timer = setTimeout(() => this.expire(id), wait)
    timer.unref?.()
    this.timers.set(id, timer)
  }

  private expire(id: string): void {
    this.timers.delete(id)
    this.trying.add(id)
    // One at a time: after a restart many are overdue at once.
    this.due = this.due.then(() => this.attempt(id))
  }

  private async attempt(id: string): Promise<void> {
    const began = this.read()[id]
    let outcome: PodSleepOutcome | 'off' = 'unreachable'
    try {
      outcome = podSleepAfterMs() > 0 ? await this.sleep(id) : 'off'
    } catch (error) {
      console.warn('[pod-sessions] idle pod not put to sleep', id, error)
    }
    this.trying.delete(id)
    // Asleep, it left `up`.
    if (!this.up.has(id) || outcome === 'off') {
      return
    }
    const since = this.read()[id]
    if (since !== began) {
      this.arm(id, since)
    } else if (outcome === 'busy' && !this.foundBusy.has(id)) {
      this.foundBusy.add(id)
      this.startOver(id)
    } else {
      this.resting.add(id)
    }
  }

  private read(): Record<string, number> {
    try {
      return IdleSince.parse(JSON.parse(readFileSync(this.path(), 'utf8')))
    } catch {
      // Losing it only starts the wait over.
      return {}
    }
  }

  private write(since: Record<string, number>): void {
    writeFileAtomically(this.path(), JSON.stringify(since), { mode: 0o600 })
  }

  private path(): string {
    return join(this.userDataPath, 'pod-idle.json')
  }
}
