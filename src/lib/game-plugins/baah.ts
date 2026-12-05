import { link, mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { configName, executableField, existingPath, nativeAdapter, optionalText, prepareExecutable, requiredText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { readNativeConfigurationFile } from '../../shared/game-plugins/native-config.ts'
import { profileOption, profilesIn } from '../../shared/game-plugins/profile-options.ts'
import { baahRecommended } from './baah-recommended.ts'

const baahProgram = (input: Input) => prepareExecutable(input, 'BAAH.exe', ['baah.exe'])
const configDirectory = (root: string) => join(root, 'BAAH_CONFIGS')

export async function baahProfiles(input: Input) { return profilesIn(configDirectory((await baahProgram(input)).installRoot)) }

export async function createBaahRecommended(input: Input) {
  const directory = configDirectory((await baahProgram(input)).installRoot)
  await mkdir(directory, { recursive: true })
  if ((await realpath(directory)).toLowerCase() !== directory.toLowerCase()) throw new Error('BAAH_CONFIGS 指向其他目录，请检查 BAAH 安装')
  const temporary = join(directory, `.mas-${randomUUID()}.tmp`)
  await writeFile(temporary, JSON.stringify(baahRecommended, null, 4) + '\n', { flag: 'wx', mode: 0o600 })
  try {
    for (let index = 1; ; index++) {
      const name = index === 1 ? '推荐配置' : `推荐配置_${index}`
      try {
        await link(temporary, join(directory, `${name}.json`))
        return name
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  } finally { await unlink(temporary) }
}

function profileFilename(config: Input, account: Input) {
  const name = optionalText(account, 'profile') || optionalText(config, 'profile')
  return `${configName(name.replace(/\.json$/iu, ''), 'BAAH 配置')}.json`
}

function record(value: unknown): Input | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Input : undefined
}

export async function baahNativeConfiguration(config: Input, input: Input) {
  const { command, installRoot: root } = await baahProgram(config)
  return { root, directory: configDirectory(root), file: profileFilename(config, input), command,
    additionalPrograms: [join(root, 'jsoneditor.exe')], open: false as const }
}

function profilePipelines(contents: string, filename: string) {
  const json = contents.replace(/^\uFEFF/u, '')
  const document = record(JSON.parse(json))
  if (!document) throw new Error('BAAH 配置内容无效')
  const group = record(document.TASK_ORDER_GROUP)
  const pipelines = Array.isArray(group?.ALL_PIPELINES) ? group.ALL_PIPELINES : []
  const revision = createHash('sha256').update(filename).update('\0').update(contents).digest('hex')
  const options = pipelines.flatMap((entry: unknown, index: number) => {
    const item = record(entry)
    const tasks = item?.TASK_PIPELINE
    const flags = item?.TASK_ONOFF
    if (!Array.isArray(tasks) || !Array.isArray(flags) || tasks.length !== flags.length
      || tasks.some(value => typeof value !== 'string') || flags.some(value => typeof value !== 'boolean')) return []
    const runnable = tasks.filter((_, position) => flags[position])
    if (!runnable.length) return []
    const summary = runnable.slice(0, 3).join('、')
    const value = `${revision}:${index}`
    return [{ index, value, label: `流程 ${index + 1}${group?.ACTIVATE_IND === index ? '（当前）' : ''} · ${summary}${runnable.length > 3 ? `等 ${runnable.length} 项` : ''}` }]
  })
  return { json, options }
}

export async function baahPipelines(config: Input, profile?: unknown) {
  try {
    const source = await baahNativeConfiguration(config, { profile })
    const { options } = profilePipelines(await readNativeConfigurationFile(source), source.file)
    return options.map(({ value, label }) => ({ value, label }))
  } catch { return [] }
}

export function updateBaahPipeline(contents: string, input: Input, filename: string) {
  const expected = profilePipelines(contents, filename)
  const selected = expected.options.find(option => option.value === input.pipeline)
  if (!selected) throw new Error('BAAH 任务流程已变更或不存在，请重新选择')
  const updated = applyEdits(expected.json, modify(expected.json, ['TASK_ORDER_GROUP', 'ACTIVATE_IND'], selected.index, {}))
  return (contents.startsWith('\uFEFF') ? '\uFEFF' : '') + updated
}

export async function blueArchiveLaunch(config: Input, account: Input) {
  const command = requiredText(config, 'command', 'BAAH.exe')
  const cwd = requiredText(config, 'installRoot', 'BAAH 安装目录')
  const filename = profileFilename(config, account)
  await existingPath(join(configDirectory(cwd), filename), 'BAAH 配置文件')
  return { command, cwd, args: [filename], logs: {
    directory: join(cwd, 'DATA', 'LOGS'), filenames: /^log_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.txt$/u,
    success: /所有任务结束|All tasks are finished/u, failure: /运行出错:|Error occurred:/u, successClearsFailure: true,
  } }
}

export const baah: AdapterSpec = {
  id: 'baah', title: '蔚蓝档案 · BAAH 原生配置', group: '游戏专项', supports: windowsOnly,
  description: '运行 BAAH_CONFIGS 内的配置。用 BAAH 设置模拟器、任务和结束后自动退出。',
  scriptFields: [executableField('BAAH.exe'), profileOption('profile', '默认配置名称', 'baah.profiles', 'command', true)],
  accountFields: [profileOption('profile', 'BAAH 配置名称覆盖（可选）', 'baah.profiles', 'scriptId')],
  detailComponents: script => [
    { type: 'form', title: '生成 BAAH 推荐配置', action: 'baah.recommended',
      fixed: { command: (script.adapterConfig as Input | undefined)?.command }, result: true, submitLabel: '生成推荐配置' },
    { type: 'form', title: 'BAAH 原生任务流程', action: 'baah.native.edit', fixed: { scriptId: script.id },
      initial: { profile: optionalText(script.adapterConfig as Input ?? {}, 'profile').replace(/\.json$/iu, '') },
      fields: [
        profileOption('profile', '要修改的 BAAH 配置', 'baah.profiles', 'scriptId', true),
        { key: 'pipeline', label: '启用的原生流程', kind: 'select', source: 'baah.pipelines', sourceBy: 'profile', sourceInputs: ['scriptId'], required: true,
          hint: '保存会修改所选配置文件。使用同一文件的账号会沿用这个流程。' },
        { key: 'confirmed', label: '确认保存到原生档案', kind: 'boolean' },
      ],
      result: true, submitLabel: '保存到 BAAH 配置',
    },
    { type: 'form', title: '恢复 BAAH 原生流程备份', action: 'baah.native.restore', fixed: { scriptId: script.id },
      initial: { profile: optionalText(script.adapterConfig as Input ?? {}, 'profile').replace(/\.json$/iu, '') },
      fields: [
        profileOption('profile', 'BAAH 配置', 'baah.profiles', 'scriptId', true),
        { key: 'backupId', label: '档案备份', kind: 'select', source: 'baah.native.snapshots', sourceBy: 'profile', sourceInputs: ['scriptId'], required: true },
        { key: 'confirmed', label: '确认恢复此原生档案', kind: 'boolean' },
      ], submitLabel: '恢复原生档案', result: true,
    },
  ],
  prepare: async input => {
    const paths = await baahProgram(input)
    const config = { ...paths, profile: requiredText(input, 'profile', 'BAAH 配置名称') }
    await blueArchiveLaunch(config, {})
    return config
  },
  async validateRun(script) { await blueArchiveLaunch(script.adapterConfig as Input ?? {}, script.accountConfig as Input ?? {}) },
  run: nativeAdapter(blueArchiveLaunch),
}
