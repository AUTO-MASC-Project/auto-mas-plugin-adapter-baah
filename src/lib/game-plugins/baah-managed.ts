import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'

/**
 * BAAH 托管配置：运行前写入关键项，运行结束后按键还原。
 * 取值与上游 AUTO-MAS-BAAH-Adapter 的 MANAGED_USER_VALUES / MANAGED_SOFTWARE_VALUES 保持一致。
 * BAAH 读取配置时会吞掉所有异常并退回默认值，所以写盘前后都要自校验，且不能带 BOM。
 */
type Value = string | number | boolean
export type ManagedValues = Record<string, Value>

/** 结束后自动退出，失败重试与通知收归 MASC。 */
export const managedUserValues: ManagedValues = {
  CLOSE_BAAH_FINISH: true,
  CLOSE_BAAH_ERROR: true,
  RETRY_WHEN_ERROR: 0,
  NOTI_WHEN_SUCCESS: false,
  NOTI_WHEN_ERROR: false,
}

/** 设备由 MASC 编排（账号绑定了模拟器或安卓设备）时才托管的项。 */
export const managedDeviceValues: ManagedValues = {
  CLOSE_EMULATOR_FINISH: false,
  CLOSE_EMULATOR_ERROR: false,
  CLOSE_GAME_FINISH: false,
  CLOSE_GAME_ERROR: false,
  TARGET_EMULATOR_PATH: '',
  KILL_PORT_IF_EXIST: false,
  ADB_DIRECT_USE_SERIAL_NUMBER: false,
}

/** BAAH 默认不把日志写入文件，而任务节点依赖日志文件。 */
export const managedSoftwareValues: ManagedValues = { SAVE_LOG_TO_FILE: true }

/** 把 MASC 解析出的设备地址折算成 BAAH 的目标设备键。形如 emulator-5554 的串号走串号直连。 */
export function deviceValues(address: string | undefined): ManagedValues {
  const value = address?.trim()
  if (!value || /[\u0000-\u001f]/u.test(value)) return {}
  const separator = value.lastIndexOf(':')
  const host = separator > 0 ? value.slice(0, separator) : ''
  const port = separator > 0 ? value.slice(separator + 1) : ''
  if (!host || !/^\d{1,5}$/u.test(port)) return { ...managedDeviceValues, ADB_SEIAL_NUMBER: value, ADB_DIRECT_USE_SERIAL_NUMBER: true }
  return { ...managedDeviceValues, TARGET_IP_PATH: host, TARGET_PORT: Number(port) }
}

type Change = { had: boolean; original?: unknown; managed: Value }
type FileChanges = { path: string; changes: Record<string, Change>; existed: boolean }
type Journal = { id: string; files: FileChanges[] }

function parseObject(text: string, path: string): Record<string, unknown> {
  let parsed: unknown
  try { parsed = JSON.parse(text.replace(/^﻿/u, '')) }
  catch (error) { throw new Error(`BAAH 配置内容损坏，无法解析：${path}`, { cause: error }) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`BAAH 配置顶层不是对象：${path}`)
  return parsed as Record<string, unknown>
}

async function readText(path: string) {
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!info) return undefined
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('BAAH 配置不是普通文件')
  return readFile(path, 'utf8')
}

async function writeText(path: string, text: string) {
  JSON.parse(text)
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.masc.tmp`
  await writeFile(temporary, text, 'utf8')
  try { await rename(temporary, path) }
  catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

function edit(text: string, key: string, value: unknown) {
  return applyEdits(text, modify(text, [key], value, { formattingOptions: { insertSpaces: true, tabSize: 4 } }))
}

async function prepareFile(path: string, values: ManagedValues): Promise<{ file: FileChanges; text: string } | undefined> {
  const source = await readText(path)
  const current = source === undefined ? {} : parseObject(source, path)
  const changes: Record<string, Change> = {}
  let text = source === undefined ? '{}' : source.replace(/^﻿/u, '')
  const stripped = source !== undefined && source.charCodeAt(0) === 0xFEFF
  for (const [key, managed] of Object.entries(values)) {
    if (Object.hasOwn(current, key) && current[key] === managed) continue
    changes[key] = { had: Object.hasOwn(current, key), original: current[key], managed }
    text = edit(text, key, managed)
  }
  if (!Object.keys(changes).length && !stripped) return undefined
  return { file: { path, changes, existed: source !== undefined }, text }
}

async function restoreFile(file: FileChanges) {
  const source = await readText(file.path)
  if (source === undefined) return
  const current = parseObject(source, file.path)
  let text = source.replace(/^﻿/u, '')
  let changed = false
  for (const [key, change] of Object.entries(file.changes)) {
    // 运行期间 BAAH 或用户改过的键不再回滚，避免覆盖他们的修改
    if (!Object.hasOwn(current, key) || current[key] !== change.managed) continue
    text = edit(text, key, change.had ? change.original : undefined)
    changed = true
  }
  if (!changed) return
  // 配置本是本次运行新建的，且已无其他内容：删除而不是留下空文件
  if (!file.existed && !Object.keys(parseObject(text, file.path)).length) await unlink(file.path)
  else await writeText(file.path, text)
}

const journalName = (path: string) => `${createHash('sha256').update(path.toLowerCase()).digest('hex').slice(0, 24)}.json`

async function discard(directory: string, name: string) { await unlink(join(directory, name)).catch(() => {}) }

/** 恢复上次异常中断（崩溃、强杀）后遗留的托管取值。恢复失败时保留日志以便下次重试。 */
export async function recoverManagedConfig(journalDirectory: string, log: (line: string) => void = () => {}) {
  const names = await readdir(journalDirectory).catch(() => [] as string[])
  for (const name of names.filter(entry => entry.endsWith('.json'))) {
    try {
      const journal = JSON.parse(await readFile(join(journalDirectory, name), 'utf8')) as Journal
      for (const file of journal.files) await restoreFile(file)
      await discard(journalDirectory, name)
      log('已恢复上次中断运行遗留的 BAAH 托管配置')
    } catch (error) {
      log(`恢复遗留的 BAAH 托管配置失败：${(error as Error).message}`)
    }
  }
}

export type ManagedSession = { restore(): Promise<string[]> }

/**
 * 写入托管项并返回还原句柄。任一文件写入失败会回滚已写入的文件并抛出。
 * 先把全部配置读完再动手：读取阶段不改任何文件，不会留下半托管状态。
 */
export async function applyManagedConfig(journalDirectory: string,
  targets: { path: string; values: ManagedValues }[]): Promise<ManagedSession> {
  await recoverManagedConfig(journalDirectory)
  const prepared: NonNullable<Awaited<ReturnType<typeof prepareFile>>>[] = []
  for (const target of targets) {
    const item = await prepareFile(target.path, target.values)
    if (item) prepared.push(item)
  }
  if (!prepared.length) return { restore: async () => [] }
  const id = journalName(prepared.map(item => item.file.path).join('\0'))
  const journal: Journal = { id, files: prepared.map(item => item.file) }
  await mkdir(journalDirectory, { recursive: true })
  await writeFile(join(journalDirectory, id), JSON.stringify(journal), 'utf8')
  const written: FileChanges[] = []
  try {
    for (const item of prepared) {
      await writeText(item.file.path, item.text)
      written.push(item.file)
    }
  } catch (error) {
    for (const file of written) await restoreFile(file).catch(() => {})
    await discard(journalDirectory, id)
    throw error
  }
  return {
    async restore() {
      const failures: string[] = []
      for (const file of journal.files) {
        try { await restoreFile(file) }
        catch (error) { failures.push(`${file.path.split(/[\\/]/u).pop()}（${(error as Error).message}）`) }
      }
      if (!failures.length) await discard(journalDirectory, id)
      return failures
    },
  }
}
