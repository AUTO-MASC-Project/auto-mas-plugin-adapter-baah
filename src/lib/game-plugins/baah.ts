import { link, mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { CredentialVault, EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'
import { assertWindowsProgramIdle, configName, executableField, existingPath, nativeAdapter, optionalText, prepareExecutable, requiredText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { archiveNativeConfiguration, readNativeConfigurationFile } from '../../shared/game-plugins/native-config.ts'
import { profileOption, profilesIn } from '../../shared/game-plugins/profile-options.ts'
import { baahRecommended } from './baah-recommended.ts'
import { applyManagedConfig, deviceValues, managedSoftwareValues, managedUserValues, type ManagedSession } from './baah-managed.ts'
import { BaahTaskTracker } from './baah-tasks.ts'
import { updateBeforeRun } from './baah-update.ts'

const baahProgram = (input: Input) => prepareExecutable(input, 'BAAH.exe', ['baah.exe'])
const configDirectory = (root: string) => join(root, 'BAAH_CONFIGS')
const softwareDirectory = (root: string) => join(root, 'DATA', 'CONFIGS')
const softwareConfig = 'software_config.json'

/** 插件启动时注入：托管配置的崩溃恢复日志目录与 Mirror 酱 CDK 的加密库。 */
const runtime: { journal?: string; vault?: CredentialVault; dataDir?: string } = {}
export function configureBaahRuntime(journal: string, vault: CredentialVault, dataDir: string) {
  runtime.journal = journal
  runtime.vault = vault
  runtime.dataDir = dataDir
  return () => { runtime.journal = undefined; runtime.vault = undefined; runtime.dataDir = undefined }
}
const cdkContext = 'baah:mirror-cdk'

function isSecret(value: unknown): value is EncryptedCredential {
  return !!value && typeof value === 'object' && (value as EncryptedCredential).version === 1
    && ['nonce', 'cipher', 'tag'].every(key => typeof (value as Record<string, unknown>)[key] === 'string')
}

/** 解出托管保存的 Mirror 酱 CDK；未设置时返回空串。 */
export async function baahMirrorCdk(config: Input) {
  const secret = config.mirrorCdkSecret
  if (!isSecret(secret) || !runtime.vault) return ''
  return runtime.vault.reveal(cdkContext, secret)
}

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
  const file = profileFilename(config, input)
  if (file.toLowerCase() === softwareConfig) throw new Error('BAAH 配置名称不能与软件配置重名')
  return { root, directory: configDirectory(root), file, command,
    extras: [{ directory: softwareDirectory(root), file: softwareConfig }],
    additionalPrograms: [join(root, 'jsoneditor.exe')], open: false as const }
}

const behaviorLabels: Record<string, string> = {
  CLOSE_BAAH_FINISH: '运行结束自动关闭 BAAH', CLOSE_BAAH_ERROR: '出错自动关闭 BAAH',
  CLOSE_EMULATOR_FINISH: '结束自动关闭模拟器', CLOSE_EMULATOR_ERROR: '出错自动关闭模拟器',
  CLOSE_GAME_FINISH: '结束自动关闭游戏', CLOSE_GAME_ERROR: '出错自动关闭游戏',
  RETRY_WHEN_ERROR: '出错自动重试次数', KILL_PORT_IF_EXIST: '启动前清理占用端口的进程',
  ADB_DIRECT_USE_SERIAL_NUMBER: '按串号直连设备',
}
const summaryText = (value: unknown) => {
  const text = String(value)
  return text.length > 50 ? `${text.slice(0, 49)}…` : text
}
const parseJson = (text: string) => {
  try { return record(JSON.parse(text.replace(/^﻿/u, ''))) } catch { return undefined }
}

/** 备份预览：与上游 build_native_preview 一致，只反读设备、行为开关、启用任务与日志开关。 */
export function describeBaahBackup(files: Record<string, string>) {
  const rows: { label: string; value: string | number }[] = []
  const name = Object.keys(files).find(file => file !== softwareConfig)
  if (name) {
    rows.push({ label: '配置文件名', value: name.replace(/\.json$/iu, '') })
    const data = parseJson(files[name])
    if (!data) rows.push({ label: '配置内容', value: '无法解析（非 JSON 对象）' })
    else {
      if (data.ADB_DIRECT_USE_SERIAL_NUMBER) rows.push({ label: '目标设备', value: summaryText(data.ADB_SEIAL_NUMBER ?? '') })
      else if (data.TARGET_IP_PATH) rows.push({ label: '目标设备', value: summaryText(`${data.TARGET_IP_PATH}:${data.TARGET_PORT ?? ''}`) })
      if (data.TARGET_EMULATOR_PATH) rows.push({ label: '模拟器路径', value: summaryText(data.TARGET_EMULATOR_PATH) })
      for (const [key, label] of Object.entries(behaviorLabels)) {
        if (!Object.hasOwn(data, key)) continue
        rows.push({ label, value: typeof data[key] === 'boolean' ? data[key] ? '开启' : '关闭' : summaryText(data[key]) })
      }
      const order = data.TASK_ORDER
      const activate = data.TASK_ACTIVATE
      if (Array.isArray(order) && order.length && Array.isArray(activate)) {
        const enabled = order.filter((task, index) => typeof task === 'string' && task && Boolean(activate[index]))
        rows.push({ label: '已启用任务', value: summaryText(enabled.join('、') || '无') })
      } else {
        try {
          const group = record(data.TASK_ORDER_GROUP)
          const active = profilePipelines(files[name], name).options.find(option => option.index === group?.ACTIVATE_IND)
          if (active) rows.push({ label: '启用的原生流程', value: summaryText(active.label.replace('（当前）', '')) })
        } catch { /* 流程结构不识别时不反读 */ }
      }
    }
  }
  const software = files[softwareConfig] === undefined ? undefined : parseJson(files[softwareConfig])
  if (software && software.SAVE_LOG_TO_FILE !== undefined && software.SAVE_LOG_TO_FILE !== null) {
    rows.push({ label: '日志写文件', value: software.SAVE_LOG_TO_FILE ? '开启' : '关闭' })
  }
  return rows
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
  // 与上游一致：命中成功标记后留 60 秒让 BAAH 自行退出并执行 POST_COMMAND，出错则立即收尾
  return { command, cwd, args: [filename], logs: {
    directory: join(cwd, 'DATA', 'LOGS'), filenames: /^log_.+\.txt$/u,
    success: /所有任务结束|All tasks are finished/u, failure: /运行出错:|Error occurred:/u, successClearsFailure: true,
    closeOnCompletion: 60_000, closeOnFailure: true,
  } }
}

function errorText(error: unknown) { return error instanceof Error ? error.message : String(error) }

/** 单次尝试：运行前归档 → 写入托管项 → 启动并跟读日志 → 还原托管项。重试与日志停滞超时由宿主负责。 */
async function runBaah(script: Script, options: RunOptions) {
  options.signal.throwIfAborted()
  const config = script.adapterConfig as Input ?? {}
  const account = script.accountConfig as Input ?? {}
  if (config.takeoverUpdate === true && process.platform === 'win32') {
    if (!runtime.dataDir) throw new Error('BAAH 插件尚未就绪')
    const channel = config.updateChannel === 'beta' ? 'beta' : 'stable'
    const root = requiredText(config, 'installRoot', 'BAAH 安装目录')
    const message = await updateBeforeRun({
      root, dataDir: runtime.dataDir, channel, cdk: await baahMirrorCdk(config).catch(() => ''),
      signal: options.signal, log: options.log,
      assertIdle: async () => {
        await assertWindowsProgramIdle(requiredText(config, 'command', 'BAAH.exe'), options.signal)
        await assertWindowsProgramIdle(join(root, 'BAAH_Updater.exe'), options.signal).catch(() => {})
      },
    })
    options.log(message)
  }
  const launch = await blueArchiveLaunch(config, account)
  const tracker = new BaahTaskTracker({ task: options.task, result: options.result }, config.pushLog !== false)
  try {
    await archiveNativeConfiguration(baah.id, config, account, 'run')
  } catch (error) {
    options.log(`运行前归档 BAAH 配置失败，已跳过：${errorText(error)}`)
  }
  let session: ManagedSession | undefined
  if (config.manageConfig !== false) {
    if (!runtime.journal) throw new Error('BAAH 插件尚未就绪')
    const address = (script as { address?: unknown }).address
    try {
      session = await applyManagedConfig(runtime.journal, [
        { path: join(configDirectory(launch.cwd), launch.args[0]),
          values: { ...managedUserValues, ...deviceValues(typeof address === 'string' ? address : undefined) } },
        { path: join(softwareDirectory(launch.cwd), softwareConfig), values: managedSoftwareValues },
      ])
    } catch (error) {
      throw new Error(`写入 BAAH 托管配置失败：${errorText(error)}`, { cause: error })
    }
  }
  try {
    await nativeAdapter(() => launch, line => tracker.line(line))(script, options)
    tracker.finish('success')
  } catch (error) {
    tracker.finish(options.signal.aborted ? 'cancelled' : 'error', errorText(error))
    throw error
  } finally {
    const failures = await session?.restore().catch(error => [errorText(error)]) ?? []
    if (failures.length) {
      const text = `恢复 BAAH 配置失败，请检查配置文件是否可写：${failures.join('；')}`
      options.log(text)
      options.notice?.({ key: 'baah-restore', title: 'BAAH 配置未能还原', text: text.slice(0, 500), failed: true })
    }
  }
}

/** 保存 Mirror 酱 CDK：留空沿用已保存的，勾选清除则删除。明文不进入托管配置。 */
async function prepareCdk(input: Input, previous?: Input) {
  const output: Input = { ...input }
  const raw = typeof output.mirrorCdk === 'string' ? output.mirrorCdk.trim() : ''
  const clear = output.clearMirrorCdk === true
  delete output.mirrorCdk
  delete output.clearMirrorCdk
  if (raw && (raw.length > 256 || /[\s\u0000-\u001f]/u.test(raw))) throw new Error('Mirror 酱 CDK 格式无效')
  if (clear) delete output.mirrorCdkSecret
  else if (raw) {
    if (!runtime.vault) throw new Error('BAAH 插件尚未就绪')
    output.mirrorCdkSecret = await runtime.vault.seal(cdkContext, raw)
  } else if (isSecret(previous?.mirrorCdkSecret)) output.mirrorCdkSecret = previous.mirrorCdkSecret
  else delete output.mirrorCdkSecret
  return output
}

/** 原版 BAAHConfig / BAAHUserConfig 到本专项字段。加密保存的 Mirror 酱 CDK 不迁移。 */
export function baahFromLegacy(legacy: { type: string; config: Input }, scope: 'script' | 'account'): Input {
  const data = legacy.config
  if (scope === 'account') {
    const name = record(data.Info)?.ConfigName
    if (typeof name !== 'string' || !name.trim()) return {}
    try { return { profile: configName(name.trim().replace(/\.json$/iu, ''), 'BAAH 配置') } } catch { return {} }
  }
  const script = record(data.Script) ?? {}
  const update = record(data.Update) ?? {}
  const output: Input = {}
  if (typeof script.BAAHPath === 'string' && /baah\.exe$/iu.test(script.BAAHPath.trim())) output.command = script.BAAHPath.trim()
  const flags: [string, unknown][] = [['manageConfig', script.IfManageConfig], ['pushLog', script.PushLogEnabled], ['takeoverUpdate', update.TakeoverEnabled]]
  for (const [key, value] of flags) if (typeof value === 'boolean') output[key] = value
  if (update.Channel === 'stable' || update.Channel === 'beta') output.updateChannel = update.Channel
  return output
}

const updateEnabled = { key: 'takeoverUpdate', equals: true }
const managedSection = '托管与报告'
const updateSection = '自动更新'
const scriptProfile = (script: Script) => optionalText(script.adapterConfig as Input ?? {}, 'profile').replace(/\.json$/iu, '')

export const baah: AdapterSpec = {
  id: 'baah', title: '蔚蓝档案 · BAAH 原生配置', group: '游戏专项', supports: windowsOnly,
  description: '运行 BAAH_CONFIGS 内的配置。运行时托管自动退出、日志落盘与目标设备，结束后还原。',
  runDefaults: { attempts: 2, idleMinutes: 60 },
  scriptFields: [
    executableField('BAAH.exe'),
    profileOption('profile', '默认配置名称', 'baah.profiles', 'command', true),
    { key: 'manageConfig', label: '托管运行所需的关键配置项', kind: 'boolean', default: true, section: managedSection,
      hint: '运行前写入自动退出、关闭 BAAH 自身重试与通知、日志落盘，并按关联设备写入目标设备；结束后还原。' },
    { key: 'pushLog', label: '在任务报告中展示任务节点详情', kind: 'boolean', default: true, section: managedSection,
      hint: '按 BAAH 日志列出各任务的成功、跳过与失败，需要日志写入文件。' },
    { key: 'takeoverUpdate', label: '运行前更新 BAAH', kind: 'boolean', default: false, section: updateSection,
      hint: '下载并校验官方更新包后安装，不覆盖配置；下载失败时沿用当前版本。' },
    { key: 'updateChannel', label: 'BAAH 更新通道', kind: 'select', default: 'stable', visibleWhen: updateEnabled, section: updateSection,
      options: [{ value: 'stable', label: '稳定版' }, { value: 'beta', label: '公测版' }] },
    { key: 'mirrorCdk', label: 'Mirror 酱 CDK', kind: 'password', visibleWhen: updateEnabled, section: updateSection,
      hint: '可选，失败时改用 GitHub。已保存的内容不会回显，留空保持不变。' },
    { key: 'clearMirrorCdk', label: '清除已保存的 Mirror 酱 CDK', kind: 'boolean', visibleWhen: updateEnabled, section: updateSection },
  ],
  scriptSections: [
    { title: managedSection, description: '托管运行时临时改写的 BAAH 配置，结束后还原。' },
    { title: updateSection, description: '运行前自动检查并安装 BAAH 更新。', collapsed: true },
  ],
  accountFields: [{ key: 'profile', label: 'BAAH 配置', kind: 'baah-account-profile' }],
  accountTags: (config, account) => {
    const name = [account.profile, config.profile].find(value => typeof value === 'string' && value.trim()) as string | undefined
    return name ? [{ text: `配置：${name.trim().replace(/\.json$/iu, '')}`, tone: 'info' }] : []
  },
  usesAccountAdbTarget: () => true,
  fromLegacy: baahFromLegacy,
  detailComponents: script => [
    { type: 'metrics', title: '检测原生配置', query: 'baah.native.info', queryInput: { scriptId: script.id } },
    { type: 'form', title: '生成 BAAH 推荐配置', action: 'baah.recommended',
      fixed: { command: (script.adapterConfig as Input | undefined)?.command }, result: true, submitLabel: '生成推荐配置' },
    { type: 'form', title: 'BAAH 原生任务流程', action: 'baah.native.edit', fixed: { scriptId: script.id },
      initial: { profile: scriptProfile(script) },
      fields: [
        profileOption('profile', '要修改的 BAAH 配置', 'baah.profiles', 'scriptId', true),
        { key: 'pipeline', label: '启用的原生流程', kind: 'select', source: 'baah.pipelines', sourceBy: 'profile', sourceInputs: ['scriptId'], required: true,
          hint: '保存会修改所选配置文件。使用同一文件的账号会沿用这个流程。' },
        { key: 'confirmed', label: '确认保存到原生档案', kind: 'boolean' },
      ],
      result: true, submitLabel: '保存到 BAAH 配置',
    },
    { type: 'form', title: '预览 BAAH 配置备份', action: 'baah.native.preview', fixed: { scriptId: script.id },
      initial: { profile: scriptProfile(script) },
      fields: [
        profileOption('profile', 'BAAH 配置', 'baah.profiles', 'scriptId', true),
        { key: 'backupId', label: '档案备份', kind: 'select', source: 'baah.native.snapshots', sourceBy: 'profile', sourceInputs: ['scriptId'], required: true,
          hint: '每次运行前会自动归档一次，内容无变化时不重复保存，最多保留 30 份。' },
      ], submitLabel: '查看备份摘要', result: true,
    },
    { type: 'form', title: '恢复 BAAH 原生流程备份', action: 'baah.native.restore', fixed: { scriptId: script.id },
      initial: { profile: scriptProfile(script) },
      fields: [
        profileOption('profile', 'BAAH 配置', 'baah.profiles', 'scriptId', true),
        { key: 'backupId', label: '档案备份', kind: 'select', source: 'baah.native.snapshots', sourceBy: 'profile', sourceInputs: ['scriptId'], required: true },
        { key: 'confirmed', label: '确认恢复此原生档案', kind: 'boolean' },
      ], submitLabel: '恢复原生档案', result: true,
    },
  ],
  prepare: async (input, previous) => {
    const paths = await baahProgram(input)
    const channel = input.updateChannel ?? 'stable'
    if (channel !== 'stable' && channel !== 'beta') throw new Error('BAAH 更新通道无效')
    const config = await prepareCdk({
      ...paths, profile: requiredText(input, 'profile', 'BAAH 配置名称'),
      manageConfig: input.manageConfig !== false, pushLog: input.pushLog !== false, takeoverUpdate: input.takeoverUpdate === true,
      updateChannel: channel, mirrorCdk: input.mirrorCdk, clearMirrorCdk: input.clearMirrorCdk,
    }, previous)
    await blueArchiveLaunch(config, {})
    return config
  },
  async validateRun(script) { await blueArchiveLaunch(script.adapterConfig as Input ?? {}, script.accountConfig as Input ?? {}) },
  run: runBaah,
}
