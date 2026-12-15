import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultClaudeConfigDir } from '../structured/launch/claude-config-dir-pin'

// The CLI's own settings say which effort each model wants (`modelSettings.<model>.effortLevel`).
// Orca never read them, so picking a model started its effort at the first rung of its ladder.
// shortcut: only the user's settings.json is read; when a per-project effort is wanted, read the
//   settings the CLI resolves instead of the file.
export function claudeSettingsModelEfforts(
  configDir: string = defaultClaudeConfigDir()
): Record<string, string> {
  try {
    const settings: unknown = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'))
    const modelSettings = (settings as { modelSettings?: unknown })?.modelSettings
    if (typeof modelSettings !== 'object' || modelSettings === null) {
      return {}
    }
    const efforts: Record<string, string> = {}
    for (const [model, value] of Object.entries(modelSettings as Record<string, unknown>)) {
      const level = (value as { effortLevel?: unknown } | null)?.effortLevel
      if (typeof level === 'string' && level.trim()) {
        efforts[model] = level.trim()
      }
    }
    return efforts
  } catch {
    return {}
  }
}
