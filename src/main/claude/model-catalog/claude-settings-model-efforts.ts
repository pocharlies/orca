import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultClaudeConfigDir } from '../structured/launch/claude-config-dir-pin'
import { record } from '../structured/launch/claude-structured-model-catalog'

// The CLI's own settings say which effort each model wants (`modelSettings.<model>.effortLevel`).
// Orca never read them, so picking a model started its effort at the first rung of its ladder.
// shortcut: read per probe, not watched; a settings edit reaches the picker on the next probe.
export async function readClaudeSettingsModelEfforts(
  env: Readonly<Record<string, string>> = {}
): Promise<Record<string, string>> {
  try {
    const settings = join(defaultClaudeConfigDir(env), 'settings.json')
    const parsed: unknown = JSON.parse(await readFile(settings, 'utf8'))
    const modelSettings = record(record(parsed)?.modelSettings)
    if (modelSettings === null) {
      return {}
    }
    const efforts: Record<string, string> = {}
    for (const [model, entry] of Object.entries(modelSettings)) {
      const level = record(entry)?.effortLevel
      if (typeof level === 'string' && level.trim()) {
        efforts[model] = level.trim()
      }
    }
    return efforts
  } catch {
    return {}
  }
}
