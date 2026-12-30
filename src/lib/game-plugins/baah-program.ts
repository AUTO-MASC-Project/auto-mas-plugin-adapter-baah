import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { releaseUpdater, type InstallationProvider } from '@auto-mas/plugin-sdk/server/environment'
import { assertWindowsProgramIdle } from '@auto-mas/plugin-sdk/server/native-program'

/**
 * BAAH 脚本程序类型：识别 BAAH、读出版本、检查并安装更新。查询 Mirror酱和 GitHub、下载与校验用 SDK 的 releaseUpdater，
 * 按上游 AUTO-MAS-BAAH-Adapter 的 program_update 安装官方更新包：更新包只覆盖程序文件，
 * 不得覆盖 BAAH 原生配置和运行数据，安装失败时还原已改动的文件。
 */
export const baahKind = 'baah'
const repository = 'BlueArchiveArisHelper/BAAH'
const protectedPrefixes = ['baah_configs/', 'data/logs/', 'data/user_storage/', 'data/crash_reports/', 'data/tmp/', '.git/']
const protectedFiles = ['data/configs/software_config.json']

type Version = { numbers: number[]; stage: number; stageNumber: number; text: string }
const stages: Record<string, number> = { dev: 0, a: 1, alpha: 1, b: 2, beta: 2, c: 3, rc: 3, pre: 3, preview: 3 }

export function parseVersion(value: unknown): Version | undefined {
  if (typeof value !== 'string') return
  const text = value.trim().replace(/^BAAH/iu, '').replace(/^v/iu, '').trim()
  const match = /^(\d+(?:\.\d+){0,4})(?:[-.]?(dev|alpha|beta|preview|pre|rc|a|b|c)[-.]?(\d*))?$/iu.exec(text)
  if (!match) return
  return { numbers: match[1].split('.').map(Number), stage: match[2] ? stages[match[2].toLowerCase()] : 99,
    stageNumber: Number(match[3] || 0), text }
}

export function compareVersions(left: Version, right: Version) {
  const length = Math.max(left.numbers.length, right.numbers.length)
  for (let index = 0; index < length; index++) {
    const difference = (left.numbers[index] ?? 0) - (right.numbers[index] ?? 0)
    if (difference) return difference
  }
  return left.stage - right.stage || left.stageNumber - right.stageNumber
}

/** BAAH 的版本号（如 BAAH2.5.19、1.9.2-beta1）不是语义化版本，按上游规则比较。 */
export function compareBaahVersions(remote: string, current: string) {
  const left = parseVersion(remote)
  const right = parseVersion(current)
  if (!left || !right) throw new Error(`无法识别 BAAH 版本：${left ? current : remote}`)
  return compareVersions(left, right)
}

const recordFile = (dataDir: string, root: string) =>
  join(dataDir, 'baah-update', `${createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)}.json`)

async function fileDigest(path: string) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

/** 当前版本：优先用 MASuzuran 安装记录（与主程序哈希绑定），否则读取 BAAH 软件配置里的 NOWVERSION。 */
async function installedVersion(root: string, dataDir: string) {
  const exe = join(root, 'BAAH.exe')
  const recorded = await readFile(recordFile(dataDir, root), 'utf8').then(text => JSON.parse(text) as { version?: string; exeSha256?: string }, () => undefined)
  if (recorded?.version && recorded.exeSha256 === await fileDigest(exe)) return parseVersion(recorded.version)
  const software = await readFile(join(root, 'DATA', 'CONFIGS', 'software_config.json'), 'utf8').then(
    text => JSON.parse(text.replace(/^\uFEFF/u, '')) as { NOWVERSION?: unknown }, () => undefined)
  return parseVersion(software?.NOWVERSION)
}

function tar(args: string[], signal: AbortSignal) {
  const program = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  return new Promise<string>((resolve, reject) => execFile(program, args, { windowsHide: true, signal, maxBuffer: 16 * 1024 * 1024,
    timeout: 10 * 60_000, encoding: 'utf8' }, (error, stdout) => error ? reject(new Error('解包更新包失败', { cause: error })) : resolve(stdout)))
}

function normalized(name: string) {
  const parts = name.replace(/\\/gu, '/').split('/').filter(part => part && part !== '.')
  if (parts.some(part => part === '..' || /[:*?"<>|\u0000-\u001f]/u.test(part)) || /^[a-z]:|^\//iu.test(name.replace(/\\/gu, '/'))) {
    throw new Error('更新包含不安全的路径')
  }
  return parts.join('/')
}

function assertAllowed(name: string) {
  const lower = name.toLowerCase()
  if (protectedFiles.includes(lower) || protectedPrefixes.some(prefix => `${lower}/`.startsWith(prefix))) {
    throw new Error('BAAH 更新包试图覆盖 BAAH 原生配置或运行数据')
  }
}

/** 读取 PE 头确认主程序是 x86_64 Windows 程序。 */
async function assertX64(path: string) {
  const handle = await open(path, 'r')
  try {
    const header = Buffer.alloc(64)
    await handle.read(header, 0, 64, 0)
    if (header.toString('latin1', 0, 2) !== 'MZ') throw new Error('BAAH 更新包程序格式无效')
    const peOffset = header.readUInt32LE(0x3c)
    const pe = Buffer.alloc(6)
    await handle.read(pe, 0, 6, peOffset)
    if (pe.toString('latin1', 0, 4) !== 'PE\0\0' || pe.readUInt16LE(4) !== 0x8664) throw new Error('BAAH 更新包程序架构无效')
  } finally { await handle.close() }
}

async function walk(directory: string, base = directory, found: string[] = []) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const info = await lstat(path)
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw new Error('更新包含链接或特殊文件')
    const rel = relative(base, path)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('更新包含不安全的路径')
    if (info.isDirectory()) await walk(path, base, found)
    else found.push(rel.split(sep).join('/'))
  }
  return found
}

async function verifyAndExtract(archive: string, extracted: string, signal: AbortSignal) {
  const listed = (await tar(['-tf', archive], signal)).split(/\r?\n/u).filter(Boolean)
  const names = new Set<string>()
  for (const entry of listed) {
    const name = normalized(entry)
    if (!name) continue
    assertAllowed(name)
    names.add(name.toLowerCase())
  }
  if (!names.has('baah.exe')) throw new Error('BAAH 更新包缺少主程序')
  await mkdir(extracted, { recursive: true })
  await tar(['-xf', archive, '-C', extracted], signal)
  const files = await walk(extracted)
  for (const file of files) assertAllowed(file)
  if (!files.some(file => file.toLowerCase() === 'baah.exe')) throw new Error('BAAH 更新包缺少主程序')
  await assertX64(join(extracted, files.find(file => file.toLowerCase() === 'baah.exe')!))
  return files
}

/** 逐个文件覆盖安装，失败时按备份还原已改动的文件。 */
async function install(root: string, extracted: string, files: string[], backup: string) {
  const touched: { path: string; existed: boolean }[] = []
  await mkdir(backup, { recursive: true })
  try {
    for (const [index, file] of files.entries()) {
      const destination = join(root, ...file.split('/'))
      if (relative(root, destination).startsWith('..')) throw new Error('更新包含不安全的路径')
      const current = await lstat(destination).catch(error => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (current && (!current.isFile() || current.isSymbolicLink())) throw new Error('安装目录中的同名项不是普通文件')
      if (current) await copyFile(destination, join(backup, String(index)))
      touched.push({ path: destination, existed: Boolean(current) })
      await mkdir(dirname(destination), { recursive: true })
      await copyFile(join(extracted, ...file.split('/')), destination)
    }
  } catch (error) {
    const failures: string[] = []
    for (const [index, item] of touched.entries()) {
      try {
        if (item.existed) await copyFile(join(backup, String(index)), item.path)
        else await unlink(item.path).catch(() => {})
      } catch { failures.push(item.path) }
    }
    if (failures.length) throw new Error(`安装失败且 ${failures.length} 个文件未能还原，请手动检查 BAAH 安装`, { cause: error })
    throw new Error('安装更新包失败，已还原原有文件', { cause: error })
  }
}


export function baahProvider(dataDir: string): InstallationProvider {
  return {
    label: 'BAAH', pathKind: 'directory', pathHint: '包含 BAAH.exe 的 BAAH 安装目录。',
    async inspect(path) {
      const exe = await stat(join(path, 'BAAH.exe')).catch(() => undefined)
      if (!exe?.isFile()) throw new Error('目录中没有 BAAH.exe')
      return { version: (await installedVersion(path, dataDir))?.text, name: 'BAAH' }
    },
    // 完整包按平台发布，只有不带平台的更新包才适合覆盖已有安装。
    catalog: [{ id: 'baah', label: 'BAAH', description: 'Blue Archive Aris Helper',
      mirrorchyan: { rid: 'BAAH' }, github: { repository, asset: name => /^BAAH[\d.]+\.zip$/iu.test(name) } }],
    updater: releaseUpdater({
      mirrorchyan: () => ({ rid: 'BAAH', platform: {} }),
      github: () => ({ repository, asset: name => /^BAAH.*_update\.zip$/iu.test(name) }),
      compareVersions: compareBaahVersions,
      requires: ['BAAH.exe', '_internal', 'tools'],
      preserve: ['BAAH_CONFIGS', 'DATA/LOGS', 'DATA/USER_STORAGE', 'DATA/CRASH_REPORTS', 'DATA/TMP', 'DATA/CONFIGS/software_config.json'],
      async install(installation, artifact, context) {
        const root = installation.path
        const assertIdle = async () => {
          await assertWindowsProgramIdle(join(root, 'BAAH.exe'), context.signal)
          await assertWindowsProgramIdle(join(root, 'BAAH_Updater.exe'), context.signal).catch(() => {})
        }
        if (artifact.type === 'incremental') {
          await assertIdle()
          await context.installArchive(artifact.file, 'incremental')
        } else {
          const extracted = join(context.work, 'extracted')
          const files = await verifyAndExtract(artifact.file, extracted, context.signal)
          context.signal.throwIfAborted()
          await assertIdle()
          await install(root, extracted, files, join(context.work, 'backup'))
        }
        await mkdir(dirname(recordFile(dataDir, root)), { recursive: true })
        await writeFile(recordFile(dataDir, root), JSON.stringify({ version: artifact.version, exeSha256: await fileDigest(join(root, 'BAAH.exe')) }), 'utf8')
      },
    }),
  }
}
