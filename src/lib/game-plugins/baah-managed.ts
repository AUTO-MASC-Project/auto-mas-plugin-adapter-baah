import { lstat, readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { ManagedFiles } from '@auto-mas/plugin-sdk/server/adapters'
import { assertWindowsProgramIdle } from '@auto-mas/plugin-sdk/server/native-program'

/**
 * BAAH 托管配置：运行前经宿主的托管文件会话写入关键项，运行结束后由宿主按键还原，崩溃后由宿主恢复。
 * 取值与上游 AUTO-MAS-BAAH-Adapter 的 MANAGED_USER_VALUES / MANAGED_SOFTWARE_VALUES 保持一致。
 * BAAH 读取配置时会吞掉所有异常并退回默认值，所以写盘前要自校验，且运行期间不能带 BOM。
 */
type Value = string | number | boolean
export type ManagedValues = Record<string, Value>

/** 结束后自动退出，失败重试与通知收归 MASuzuran。 */
export const managedUserValues: ManagedValues = {
  CLOSE_BAAH_FINISH: true,
  CLOSE_BAAH_ERROR: true,
  RETRY_WHEN_ERROR: 0,
  NOTI_WHEN_SUCCESS: false,
  NOTI_WHEN_ERROR: false,
}

/** 设备由 MASuzuran 编排（账号绑定了模拟器或安卓设备）时才托管的项。 */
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

/** 把 MASuzuran 解析出的设备地址折算成 BAAH 的目标设备键。形如 emulator-5554 的串号走串号直连。 */
export function deviceValues(address: string | undefined): ManagedValues {
  const value = address?.trim()
  if (!value || /[\u0000-\u001f]/u.test(value)) return {}
  const separator = value.lastIndexOf(':')
  const host = separator > 0 ? value.slice(0, separator) : ''
  const port = separator > 0 ? value.slice(separator + 1) : ''
  if (!host || !/^\d{1,5}$/u.test(port)) return { ...managedDeviceValues, ADB_SEIAL_NUMBER: value, ADB_DIRECT_USE_SERIAL_NUMBER: true }
  return { ...managedDeviceValues, TARGET_IP_PATH: host, TARGET_PORT: Number(port) }
}

function parseObject(text: string, path: string): Record<string, unknown> {
  let parsed: unknown
  try { parsed = JSON.parse(text.replace(/^\uFEFF/u, '')) }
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

/**
 * 通过宿主会话写入托管项；已是托管值的键不动。
 * 先把全部配置读完并校验再动手：读取阶段不改任何文件，不会留下半托管状态。
 */
export async function applyManagedConfig(files: ManagedFiles, targets: { path: string; values: ManagedValues }[]) {
  const prepared: { path: string; bom: boolean; leaves: [string[], Value][] }[] = []
  for (const target of targets) {
    const source = await readText(target.path)
    const current = source === undefined ? {} : parseObject(source, target.path)
    const leaves = Object.entries(target.values)
      .filter(([key, managed]) => !Object.hasOwn(current, key) || current[key] !== managed)
      .map(([key, managed]): [string[], Value] => [[key], managed])
    const bom = source?.charCodeAt(0) === 0xFEFF
    if (leaves.length || bom) prepared.push({ path: target.path, bom, leaves })
  }
  for (const item of prepared) {
    // BAAH 读不了带 BOM 的配置：运行期间去掉，结束后由宿主放回
    if (item.bom) await files.replace(item.path, /^\uFEFF/u, () => '')
    if (item.leaves.length) await files.patch(item.path, item.leaves, { format: 'json', create: true })
  }
}

/** 托管文件所在的 BAAH 安装目录：BAAH_CONFIGS/<配置>.json 或 DATA/CONFIGS/software_config.json 的上级。 */
function installRootOf(file: string) {
  const parts = file.split(/[\\/]/u)
  const index = parts.findLastIndex((part, at) => /^BAAH_CONFIGS$/iu.test(part)
    || /^DATA$/iu.test(part) && /^CONFIGS$/iu.test(parts[at + 1] ?? ''))
  return index > 0 ? parts.slice(0, index).join(sep) : undefined
}

/** 宿主恢复遗留托管值前的空闲检查：对应安装目录的 BAAH.exe 未在运行。 */
export async function baahIdle(files: string[]): Promise<true | string> {
  if (process.platform !== 'win32') return true
  const roots = new Set(files.map(installRootOf).filter(root => root !== undefined))
  for (const root of roots) {
    try { await assertWindowsProgramIdle(join(root, 'BAAH.exe'), AbortSignal.timeout(10_000)) }
    catch (error) { return error instanceof Error ? error.message : String(error) }
  }
  return true
}
