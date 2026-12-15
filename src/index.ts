import { fileURLToPath } from 'node:url'
import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { field, text, ui, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { baah, baahNativeConfiguration, configureBaahRuntime, describeBaahBackup, baahPipelines, baahProfiles, createBaahRecommended, updateBaahPipeline } from './lib/game-plugins/baah.ts'
import { registerNativeConfiguration } from '@auto-mas/plugin-sdk/server/native-config'
import { scopedProfileOptions } from '@auto-mas/plugin-sdk/server/profile-options'
import { windowsOnly } from './shared/game-plugins/native.ts'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(baah, { icon: new URL('./assets/baah.png', import.meta.url), apply(ctx) {
    scopedProfileOptions(ctx, baah.id, 'baah.profiles', baahProfiles)
    registerNativeConfiguration(ctx, dataDir, baah.id, baahNativeConfiguration, updateBaahPipeline, describeBaahBackup)
    ctx.effect(() => configureBaahRuntime(dataDir))
    ctx.inject(['mas.ui', 'mas.scripts'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      const registry = ui(scope)
      registry.fieldEditor(scope, 'baah-account-profile', {
        root: fileURLToPath(new URL('./client/', import.meta.url)), entry: 'baah-account-profile.js',
        access: { capability: 'workspace.manage' },
      })
      const configFor = (input: Input) => {
        const script = scripts.get(text(input, 'scriptId', '托管 ID'))
        if (!script || script.adapter !== baah.id) throw new Error('未找到对应 BAAH 托管')
        return script.adapterConfig as Input ?? {}
      }
      registry.scope(scope, undefined, {
        'baah.pipelines': input => baahPipelines(configFor(input), input.profile),
        'baah.account.profiles': input => baahProfiles(configFor(input)),
      }, {
        async 'baah.recommended.for-account'(input) {
          const unavailable = windowsOnly()
          if (unavailable) throw new Error(unavailable)
          return { name: await createBaahRecommended(configFor(input)) }
        },
      }, {
        queries: { 'baah.account.profiles': accountProfileAccess },
        actions: { 'baah.recommended.for-account': accountProfileAccess },
      })
    })
    ctx.inject(['mas.ui'], scope => ui(scope).panel(scope, baah.id, [
      { type: 'form', title: '生成 BAAH 推荐配置', action: 'baah.recommended', result: true, submitLabel: '生成推荐配置',
        fields: [field('command', 'BAAH.exe', { required: true, kind: 'hostpath' })] },
    ], {}, { async 'baah.recommended'(input) {
      const unavailable = windowsOnly()
      if (unavailable) throw new Error(unavailable)
      return { name: await createBaahRecommended(input) }
    } }))
  } })
}

function accountProfileAccess(input: Input) {
  if (typeof input.scriptId === 'string' && /^[\w-]+$/u.test(input.scriptId)) {
    return { capability: 'workspace.manage' as const, scriptId: input.scriptId }
  }
}
