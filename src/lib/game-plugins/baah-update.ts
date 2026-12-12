import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'

/**
 * 运行前由 MASC 下载、校验并安装 BAAH 官方更新包。
 * 流程与上游 AUTO-MAS-BAAH-Adapter 的 program_update 一致：只认官方仓库发行版里的 `<tag>_update.zip`，
 * 以发行版声明的大小与 SHA256 校验，更新包不得覆盖 BAAH 原生配置和运行数据。
 * 下载失败时沿用当前安装；解包后的内容在安装前逐项检查，安装失败会回滚。
 */
const repository = 'BlueArchiveArisHelper/BAAH'
const releaseUserAgent = 'AUTO-MASC-BAAH-Updater'
const maxPackageBytes = 2 * 1024 ** 3
const checkInterval = 30 * 60 * 1000
const protectedPrefixes = ['baah_configs/', 'data/logs/', 'data/user_storage/', 'data/crash_reports/', 'data/tmp/', '.git/']
const protectedFiles = ['data/configs/software_config.json']
const lastChecked = new Map<string, number>()

export type UpdateOptions = {
  root: string
  dataDir: string
  channel: 'stable' | 'beta'
  cdk?: string
  signal: AbortSignal
  log: (line: string) => void
  /** 安装前确认 BAAH 与其更新器都没有在运行。 */
  assertIdle: () => Promise<void>
}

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

type Release = { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
type Asset = { name?: unknown; size?: unknown; digest?: unknown }

export function pickRelease(releases: unknown, channel: 'stable' | 'beta') {
  const candidates: { version: Version; release: Release }[] = []
  for (const release of Array.isArray(releases) ? releases as Release[] : [releases as Release]) {
    if (!release || typeof release !== 'object' || release.draft) continue
    const version = parseVersion(release.tag_name)
    if (!version) continue
    if (channel === 'stable' && (release.prerelease || version.stage !== 99)) continue
    candidates.push({ version, release })
  }
  return candidates.sort((a, b) => compareVersions(b.version, a.version))[0]
}

async function fetchJson(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { Accept: 'application/json', 'User-Agent': releaseUserAgent }, redirect: 'follow' })
  if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）`)
  return response.json() as Promise<unknown>
}

const recordFile = (dataDir: string, root: string) =>
  join(dataDir, 'baah-update', `${createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)}.json`)

async function fileDigest(path: string) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

/** 当前版本：优先用 MASC 安装记录（与主程序哈希绑定），否则读取 BAAH 软件配置里的 NOWVERSION。 */
async function installedVersion(root: string, dataDir: string) {
  const exe = join(root, 'BAAH.exe')
  const recorded = await readFile(recordFile(dataDir, root), 'utf8').then(text => JSON.parse(text) as { version?: string; exeSha256?: string }, () => undefined)
  if (recorded?.version && recorded.exeSha256 === await fileDigest(exe)) return parseVersion(recorded.version)
  const software = await readFile(join(root, 'DATA', 'CONFIGS', 'software_config.json'), 'utf8').then(
    text => JSON.parse(text.replace(/^\uFEFF/u, '')) as { NOWVERSION?: unknown }, () => undefined)
  return parseVersion(software?.NOWVERSION)
}

async function mirrorUrl(cdk: string, channel: string, target: Version, signal: AbortSignal) {
  const query = new URLSearchParams({ cdk, channel, user_agent: releaseUserAgent })
  const payload = await fetchJson(`https://mirrorchyan.com/api/resources/BAAH/latest?${query}`, signal) as
    { code?: number; msg?: string; data?: { version_name?: string; url?: string; update_type?: string } }
  if (payload.code !== 0 || !payload.data) throw new Error(`Mirror 酱拒绝请求${payload.msg ? `：${String(payload.msg).slice(0, 100)}` : ''}`)
  const version = parseVersion(payload.data.version_name)
  if (!version || compareVersions(version, target) !== 0 || payload.data.update_type !== 'full') {
    throw new Error('Mirror 酱更新包版本与 BAAH 官方发行版不一致')
  }
  const url = new URL(String(payload.data.url))
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Mirror 酱更新包地址无效')
  return url.href
}

async function download(url: string, destination: string, size: number, digest: string, signal: AbortSignal) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]),
    headers: { 'User-Agent': releaseUserAgent }, redirect: 'follow' })
  if (!response.ok || !response.body) throw new Error(`下载失败（HTTP ${response.status}）`)
  const hash = createHash('sha256')
  let received = 0
  const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
    received += chunk.length
    if (received > size) return done(new Error('更新包大小超过发行版声明'))
    hash.update(chunk)
    done(null, chunk)
  } })
  await pipeline(Readable.fromWeb(response.body as WebReadableStream), meter, createWriteStream(destination, { flags: 'wx' }))
  if (received !== size) throw new Error('更新包大小与发行版声明不一致')
  if (hash.digest('hex') !== digest.toLowerCase()) throw new Error('更新包 SHA256 校验失败')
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

/**
 * 运行前更新。返回给用户看的结果文案；无需更新或网络不可用时沿用当前安装。
 * 只有已确认无法安全继续（安装失败且无法还原）才会抛出。
 */
export async function updateBeforeRun(options: UpdateOptions): Promise<string> {
  const { root, dataDir, channel, signal, log } = options
  const key = `${root.toLowerCase()}|${channel}`
  if (Date.now() - (lastChecked.get(key) ?? 0) < checkInterval) return '近期已检查过 BAAH 更新'
  let work: string | undefined
  try {
    const current = await installedVersion(root, dataDir)
    if (!current) return '无法识别当前 BAAH 版本，已跳过更新'
    const path = channel === 'stable' ? 'releases/latest' : 'releases?per_page=100'
    const chosen = pickRelease(await fetchJson(`https://api.github.com/repos/${repository}/${path}`, signal), channel)
    if (!chosen) throw new Error('未找到可识别的 BAAH 官方发行版')
    lastChecked.set(key, Date.now())
    if (compareVersions(chosen.version, current) <= 0) return `BAAH 当前版本 ${current.text} 无需更新`
    const tag = String(chosen.release.tag_name)
    const name = `${tag}_update.zip`
    const assets = (Array.isArray(chosen.release.assets) ? chosen.release.assets as Asset[] : []).filter(asset => asset?.name === name)
    if (assets.length !== 1) throw new Error('BAAH 发行版缺少唯一的官方更新包')
    const { size, digest } = assets[0]
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || size > maxPackageBytes
      || typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/iu.test(digest)) throw new Error('BAAH 官方更新包缺少大小或 SHA256')
    let url = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
    const cdk = options.cdk?.trim()
    if (cdk) {
      try { url = await mirrorUrl(cdk, channel, chosen.version, signal) }
      catch (error) {
        signal.throwIfAborted()
        log(`Mirror 酱不可用，改用 GitHub：${(error as Error).message}`)
      }
    }
    log(`发现 BAAH 新版本 ${chosen.version.text}（当前 ${current.text}），正在下载`)
    work = join(dataDir, 'baah-update', randomUUID())
    await mkdir(work, { recursive: true })
    const archive = join(work, name)
    await download(url, archive, size, digest.slice(7), signal)
    const extracted = join(work, 'extracted')
    const files = await verifyAndExtract(archive, extracted, signal)
    signal.throwIfAborted()
    await options.assertIdle()
    await install(root, extracted, files, join(work, 'backup'))
    await mkdir(dirname(recordFile(dataDir, root)), { recursive: true })
    await writeFile(recordFile(dataDir, root), JSON.stringify({ version: chosen.version.text, exeSha256: await fileDigest(join(root, 'BAAH.exe')) }), 'utf8')
    return `BAAH 已更新至 ${chosen.version.text}`
  } catch (error) {
    signal.throwIfAborted()
    const message = (error as Error).message
    if (message.includes('未能还原')) throw error
    log(`BAAH 自动更新未完成，沿用当前安装：${message}`)
    return '沿用当前 BAAH 安装'
  } finally {
    if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}
