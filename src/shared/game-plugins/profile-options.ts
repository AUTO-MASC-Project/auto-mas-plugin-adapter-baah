import type { Context } from 'cordis'
import { readdir } from 'node:fs/promises'
import { extname } from 'node:path'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Field, Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'

export function profileOption(key: string, label: string, source: string, scope: 'command' | 'scriptId', required = false): Field {
  return { key, label, kind: 'select', source, sourceBy: scope, required }
}

export function scopedProfileOptions(ctx: Context, adapter: string, name: string, find: (input: Input) => unknown | Promise<unknown>) {
  ctx.inject(['mas.ui', 'mas.scripts'], scope => {
    const scripts = scope.get('mas.scripts') as ScriptManager
    const ui = scope.get('mas.ui') as UiRegistry
    ui.scope(scope, undefined, { [name]: input => {
      if (typeof input.scriptId !== 'string') return find(input)
      const script = scripts.get(input.scriptId)
      if (!script || script.adapter !== adapter) throw new Error('未找到对应专项托管')
      return find(script.adapterConfig as Input ?? {})
    } })
  })
}

export async function profilesIn(directory: string, extensions = ['.json']) {
  const profiles = new Map<string, number>()
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    const ext = extname(entry.name)
    if (!entry.isFile() || !extensions.includes(ext)) continue
    const name = entry.name.slice(0, -ext.length)
    if (!name.trim() || name !== name.trim() || name.startsWith('-') || name.endsWith('.') || /[\u0000-\u001f/\\:*?"<>|]/u.test(name)) continue
    profiles.set(name, (profiles.get(name) ?? 0) + 1)
  }
  return [...profiles].filter(([, count]) => count === 1).sort(([a], [b]) => a.localeCompare(b))
    .map(([name]) => ({ value: name, label: name }))
}
