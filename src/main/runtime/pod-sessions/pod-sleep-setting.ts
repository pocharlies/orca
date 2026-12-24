import { readFileSync, watch } from 'node:fs'
import { dirname } from 'node:path'

// One setting turns on both the idle sleep and the queue for automatic messages. It is read each
// time, so editing the recipe's ConfigMap applies it without a restart. Never run as a script.
const settingFile = (): string => process.env.ORCA_PODS_ENV ?? '/opt/orca-pods/conf/env.sh'

let logged: string | undefined

function off(why: string): number {
  if (logged !== why) {
    logged = why
    console.warn('[pod-sessions] idle sleep and queue are off:', why)
  }
  return 0
}

/** How long a pod stays idle before it sleeps, in ms; 0 is off. */
export function podSleepAfterMs(): number {
  let text: string
  try {
    text = readFileSync(settingFile(), 'utf8')
  } catch {
    return off(`${settingFile()} was not read`)
  }
  const line = /^ORCA_PODS_SLEEP_AFTER_SECONDS=(.*)$/m.exec(text)?.[1].trim()
  const value = line?.replace(/^(["'])(.*)\1$/, '$2')
  if (value === undefined || !/^\d{1,7}$/.test(value)) {
    return off(`ORCA_PODS_SLEEP_AFTER_SECONDS is not a number of seconds: ${value ?? 'missing'}`)
  }
  const ms = Number(value) * 1000
  if (ms > 0 && !process.env.ORCA_ACTIVADOR_URL) {
    return off('ORCA_ACTIVADOR_URL is not set, so nothing would order a queued message out')
  }
  return ms
}

/** Calls back when the setting changes: a ConfigMap update swaps a link in its folder. */
export function watchPodSleepSetting(changed: () => void): () => void {
  let last = podSleepAfterMs()
  try {
    const watcher = watch(dirname(settingFile()), () => {
      const next = podSleepAfterMs()
      if (next !== last) {
        last = next
        changed()
      }
    })
    watcher.unref()
    return () => watcher.close()
  } catch (error) {
    console.warn('[pod-sessions] the sleep setting is not watched', error)
    return () => {}
  }
}
