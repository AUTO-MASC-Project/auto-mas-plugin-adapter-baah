import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { Environment } from '@auto-mas/plugin-sdk/server/environment'
import { field, text, ui, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { baah, baahNativeConfiguration, describeBaahBackup, createBaahRecommended, updateBaahPipeline } from './lib/game-plugins/baah.ts'
import { baahKind, baahProvider } from './lib/game-plugins/baah-program.ts'
import { registerNativeConfiguration } from '@auto-mas/plugin-sdk/server/native-config'
import { windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(baah, { icon: new URL('./assets/baah.png', import.meta.url), apply(ctx) {
    registerNativeConfiguration(ctx, dataDir, baah.id, baahNativeConfiguration, updateBaahPipeline, describeBaahBackup)
    ctx.inject(['mas.environment'], scope => {
      const environment = scope.get('mas.environment') as Environment
      scope.effect(() => environment.installations.register(baahKind, baahProvider(dataDir)))
    })
    ctx.inject(['mas.ui', 'mas.scripts'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      ui(scope).scope(scope, undefined, {}, {
        async 'baah.recommended.for-account'(input) {
          const unavailable = windowsOnly()
          if (unavailable) throw new Error(unavailable)
          const script = scripts.get(text(input, 'scriptId', '托管 ID'))
          if (!script || script.adapter !== baah.id) throw new Error('未找到对应 BAAH 托管')
          const name = await createBaahRecommended(script.installationId ? scripts.installation(script.installationId) : undefined)
          return { name, message: `已生成「${name}」。请在 BAAH 中核对区服与设备，再选择它并保存。` }
        },
      }, { level: 3 })
    })
    ctx.inject(['mas.ui'], scope => ui(scope).panel(scope, baah.id, [
      { type: 'form', title: '生成 BAAH 推荐配置', action: 'baah.recommended', result: true, submitLabel: '生成推荐配置',
        fields: [field('path', 'BAAH 安装目录', { required: true, kind: 'hostpath', directory: true })] },
    ], {}, { async 'baah.recommended'(input) {
      const unavailable = windowsOnly()
      if (unavailable) throw new Error(unavailable)
      return { name: await createBaahRecommended({ path: text(input, 'path', 'BAAH 安装目录') }) }
    } }))
  } })
}
