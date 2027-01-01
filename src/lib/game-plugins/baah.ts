import { link, mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { serverClock } from '@auto-mas/plugin-sdk/server/game-clock'
import type { OptionContext } from '@auto-mas/plugin-sdk/server/option-sources'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import { closeRunningPrograms, configName, existingPath, optionalText, requiredText, runObservedProcess, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { archiveNativeConfiguration, readNativeConfigurationFile } from '@auto-mas/plugin-sdk/server/native-config'
import { profileOption, profileSource } from '@auto-mas/plugin-sdk/server/profile-options'
import { errorText, runLogger } from '@auto-mas/plugin-sdk/server/logging'
import { baahRecommended } from './baah-recommended.ts'
import { applyManagedConfig, baahIdle, deviceValues, managedSoftwareValues, managedUserValues } from './baah-managed.ts'
import { BaahTaskTracker } from './baah-tasks.ts'
import { baahKind } from './baah-program.ts'

/** BAAH.exe and the installation folder of the script program the script runs (`script.installation`). */
async function baahProgram(installation: Pick<InstallationSnapshot, 'path'> | undefined) {
  if (!installation?.path) throw new Error('请选择 BAAH（在「脚本程序」页登记）')
  const command = await existingPath(join(installation.path, 'BAAH.exe'), 'BAAH.exe')
  return { command, installRoot: installation.path }
}
/** The script configuration with the program paths the launch and native configuration read. */
async function withProgram(config: Input, installation: Pick<InstallationSnapshot, 'path'> | undefined): Promise<Input> {
  return { ...config, ...await baahProgram(installation) }
}
const configDirectory = (root: string) => join(root, 'BAAH_CONFIGS')
const softwareDirectory = (root: string) => join(root, 'DATA', 'CONFIGS')
const softwareConfig = 'software_config.json'

export async function createBaahRecommended(installation: Pick<InstallationSnapshot, 'path'> | undefined) {
  const directory = configDirectory((await baahProgram(installation)).installRoot)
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

export async function baahNativeConfiguration(config: Input, input: Input, installation?: InstallationSnapshot) {
  const { command, installRoot: root } = await baahProgram(installation)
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

const pipelineSource = (context: OptionContext) => baahNativeConfiguration(context.config, { profile: context.values.profile }, context.installation)

async function baahPipelines(context: OptionContext) {
  const source = await pipelineSource(context)
  const { options } = profilePipelines(await readNativeConfigurationFile(source), source.file)
  return options.map(({ value, label }) => ({ value, label }))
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
    directory: join(cwd, 'DATA', 'LOGS'), filenames: /^log_.+\.txt$/u,
    success: /所有任务结束|All tasks are finished/u, failure: /运行出错:|Error occurred:/u,
  } }
}

/** 单次尝试：运行前归档 → 写入托管项 → 启动并跟读日志。托管项的还原、重试与日志停滞超时由宿主负责。 */
async function runBaah(script: Script, options: RunOptions) {
  options.signal.throwIfAborted()
  const config = await withProgram(script.adapterConfig as Input ?? {}, script.installation)
  const account = script.accountConfig as Input ?? {}
  const launch = await blueArchiveLaunch(config, account)
  const logger = runLogger(options)
  await closeRunningPrograms([launch.command], { signal: options.signal, logger, executionTarget: script.executionTarget })
  const tracker = new BaahTaskTracker({ task: options.task, result: options.result }, config.pushLog !== false)
  try {
    await archiveNativeConfiguration(baah.id, config, account, 'run', script.installation)
  } catch (error) {
    logger.warn(`运行前归档 BAAH 配置失败，已跳过：${errorText(error)}`)
  }
  if (config.manageConfig !== false) {
    if (!options.files) throw new Error('当前 MASuzuran 版本过旧，不支持托管 BAAH 配置，请先更新 MASuzuran')
    const serial = options.target?.kind === 'emulator' ? options.target.adb.serial : undefined
    try {
      await applyManagedConfig(options.files, [
        { path: join(configDirectory(launch.cwd), launch.args[0]),
          values: { ...managedUserValues, ...deviceValues(serial) } },
        { path: join(softwareDirectory(launch.cwd), softwareConfig), values: managedSoftwareValues },
      ])
      logger.info(`已托管 BAAH 配置 ${launch.args[0]}（运行结束后还原）`)
      logger.debug(serial ? `目标设备：${serial}` : '没有关联模拟器，沿用 BAAH 自己的设备设置')
    } catch (error) {
      throw new Error(`写入 BAAH 托管配置失败：${errorText(error)}`, { cause: error })
    }
  }
  try {
    const { logs, ...command } = launch
    let success = false
    let failure: string | undefined
    // 与上游一致：命中成功标记后留 60 秒让 BAAH 自行退出并执行 POST_COMMAND
    await runObservedProcess({ ...script, ...command }, options, logs, {
      consume(line, source) {
        if (source !== 'file') return
        tracker.line(line)
        if (logs.success.test(line)) {
          success = true
          failure = undefined
        }
        if (logs.failure.test(line)) failure = line.slice(0, 400)
      },
      get complete() { return success },
      finish(processError) {
        if (failure) throw new Error(failure)
        if (processError) throw processError
        if (!success) throw new Error('上游日志未报告完成，请查看上游配置与本次运行日志')
      },
    }, { closeOnCompletion: 60_000 })
    tracker.finish('success')
  } catch (error) {
    tracker.finish(options.signal.aborted ? 'cancelled' : 'error', errorText(error))
    throw error
  }
}

/** 原版 BAAHConfig / BAAHUserConfig 到本专项字段。BAAH 路径与更新设置属于脚本程序，不在这里迁移。 */
export function baahFromLegacy(legacy: { type: string; config: Input }, scope: 'script' | 'account'): Input {
  const data = legacy.config
  if (scope === 'account') {
    const name = record(data.Info)?.ConfigName
    if (typeof name !== 'string' || !name.trim()) return {}
    try { return { profile: configName(name.trim().replace(/\.json$/iu, ''), 'BAAH 配置') } } catch { return {} }
  }
  const script = record(data.Script) ?? {}
  const output: Input = {}
  const flags: [string, unknown][] = [['manageConfig', script.IfManageConfig], ['pushLog', script.PushLogEnabled]]
  for (const [key, value] of flags) if (typeof value === 'boolean') output[key] = value
  return output
}

const managedSection = '托管与报告'
const gameServers = [{ value: 'cn', label: '国服' }, { value: 'jp', label: '日服' }, { value: 'global', label: '国际服' }]
// Server reset times: CN UTC+8, JP and Global UTC+9, all at 04:00 server time.
const gameClocks = { cn: serverClock('国服', 8, 4), jp: serverClock('日服', 9, 4), global: serverClock('国际服', 9, 4) }
const gameServer = (value: unknown): keyof typeof gameClocks => value === 'jp' || value === 'global' ? value : 'cn'
const scriptProfile = (script: Script) => optionalText(script.adapterConfig as Input ?? {}, 'profile').replace(/\.json$/iu, '')

export const baah: AdapterSpec = {
  id: 'baah', title: '蔚蓝档案 · BAAH 原生配置', group: '游戏专项', supports: windowsOnly,
  isolation: { mode: 'managed', idle: baahIdle },
  installation: { kinds: [baahKind], required: true },
  description: '运行 BAAH_CONFIGS 内的配置。运行时托管自动退出、日志落盘与目标设备，结束后还原。',
  runDefaults: { attempts: 2, idleMinutes: 60 },
  scriptFields: [
    profileOption('profile', '默认配置名称', 'baah.profiles', 'installationId', true),
    { key: 'gameServer', label: '游戏服务器', level: 3, kind: 'select', default: 'cn', options: gameServers,
      hint: '决定计划表按哪个服务器的 04:00 换日。' },
    { key: 'manageConfig', label: '托管运行所需的关键配置项', kind: 'boolean', default: true, section: managedSection,
      hint: '运行前写入自动退出、关闭 BAAH 自身重试与通知、日志落盘，并按关联设备写入目标设备；结束后还原。' },
    { key: 'pushLog', label: '在任务报告中展示任务节点详情', kind: 'boolean', default: true, section: managedSection,
      hint: '按 BAAH 日志列出各任务的成功、跳过与失败，需要日志写入文件。' },
  ],
  scriptSections: [
    { title: managedSection, description: '托管运行时临时改写的 BAAH 配置，结束后还原。' },
  ],
  accountFields: [{ key: 'profile', label: 'BAAH 配置', kind: 'select', source: 'baah.profiles', sourceBy: 'scriptId', inherit: '沿用托管默认配置',
    level: 3, plannable: true, actions: [{ id: 'baah.recommended.for-account', label: '生成推荐配置' }] }],
  exceptions: [{
    kind: 'option.local-format', summary: 'BAAH 原生流程列表读取 BAAH 配置文件的私有结构',
    reason: '流程来自配置文件中 TASK_ORDER_GROUP.ALL_PIPELINES 的 TASK_PIPELINE / TASK_ONOFF，BAAH 没有公开的格式说明，更新后可能读不出来。',
    scope: ['baah.pipelines'],
  }],
  optionSources: {
    'baah.profiles': profileSource(async context => configDirectory((await baahProgram(context.installation)).installRoot)),
    'baah.pipelines': {
      localFormat: true,
      cache: {
        key: async context => {
          const { root, file } = await pipelineSource(context)
          return JSON.stringify([root, file])
        },
        watch: async context => {
          const { directory, file } = await pipelineSource(context)
          return [join(directory, file)]
        },
      },
      resolve: baahPipelines,
    },
  },
  accountTags: (config, account) => {
    const name = [account.profile, config.profile].find(value => typeof value === 'string' && value.trim()) as string | undefined
    return name ? [{ text: `配置：${name.trim().replace(/\.json$/iu, '')}`, tone: 'info' }] : []
  },
  gameClock: ({ script }) => gameClocks[gameServer(script.gameServer)],
  targets: { supports: [{ kind: 'emulator' }, { kind: 'other', note: '由 BAAH 按自身配置连接设备' }], games: ['blue-archive'] },
  fromLegacy: baahFromLegacy,
  detailComponents: script => [
    { type: 'metrics', title: '检测原生配置', query: 'baah.native.info', queryInput: { scriptId: script.id } },
    { type: 'form', title: '生成 BAAH 推荐配置', action: 'baah.recommended.for-account',
      fixed: { scriptId: script.id }, result: true, submitLabel: '生成推荐配置' },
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
          hint: '每次运行前会自动归档一次，内容无变化时不重复保存，最多保留 10 份。' },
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
  prepare: async (input, _previous, context) => {
    const server = input.gameServer ?? 'cn'
    if (server !== 'cn' && server !== 'jp' && server !== 'global') throw new Error('游戏服务器无效')
    const config: Input = {
      profile: requiredText(input, 'profile', 'BAAH 配置名称'),
      manageConfig: input.manageConfig !== false, pushLog: input.pushLog !== false, gameServer: server,
    }
    await blueArchiveLaunch(await withProgram(config, context?.installation), {})
    return config
  },
  async validateRun(script) { await blueArchiveLaunch(await withProgram(script.adapterConfig as Input ?? {}, script.installation), script.accountConfig as Input ?? {}) },
  run: runBaah,
}
