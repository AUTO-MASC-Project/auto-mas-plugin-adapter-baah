import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { CredentialVault } from '@auto-mas/plugin-sdk/server/community/vault'
import { recoverManagedConfig } from './lib/game-plugins/baah-managed.ts'
import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { field, text, ui, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { baah, baahNativeConfiguration, configureBaahRuntime, describeBaahBackup, baahPipelines, baahProfiles, createBaahRecommended, updateBaahPipeline } from './lib/game-plugins/baah.ts'
import { scopedProfileOptions } from './shared/game-plugins/profile-options.ts'
import { windowsOnly } from './shared/game-plugins/native.ts'
import { registerNativeConfiguration } from './shared/game-plugins/native-config.ts'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(baah, { icon: new URL('./assets/baah.png', import.meta.url), apply(ctx) {
    scopedProfileOptions(ctx, baah.id, 'baah.profiles', baahProfiles)
    registerNativeConfiguration(ctx, dataDir, baah.id, baahNativeConfiguration, updateBaahPipeline, describeBaahBackup)
    const journal = join(dataDir, 'baah-managed')
    ctx.effect(() => {
      void recoverManagedConfig(journal)
      return configureBaahRuntime(journal, new CredentialVault(dataDir, 'plugin'), dataDir)
    })
    ctx.inject(['mas.ui', 'mas.scripts'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      const registry = ui(scope)
      const workspaceAccess: { capability: 'workspace.manage'; scriptId?: string } = { capability: 'workspace.manage' }
      const supportsWorkspaceAccess = 'supportsAccountScopes' in registry
      registry.client(scope, 'builtin:field.baah-account-profile', {
        root: fileURLToPath(new URL('./client/', import.meta.url)), entry: 'baah-account-profile.js',
        access: supportsWorkspaceAccess ? workspaceAccess : undefined,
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
      }, supportsWorkspaceAccess ? {
        queries: { 'baah.account.profiles': accountProfileAccess },
        actions: { 'baah.recommended.for-account': accountProfileAccess },
      } : undefined)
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
