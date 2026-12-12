import type { Context } from 'cordis'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'
import type { Runner, Script } from '@auto-mas/plugin-sdk/server/execution'
import { field, store, text, ui } from '@auto-mas/plugin-sdk/server/features'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Component, Input } from '@auto-mas/plugin-sdk/server/ui'
import { assertWindowsProgramIdle, windowsOnly } from './native.ts'

export type NativeConfigurationSource = {
  root: string
  directory: string
  file?: string
  files?: string[]
  open?: false
  confirmOpen?: boolean
  command: string
  args?: string[]
  additionalPrograms?: string[]
  cwd?: string
  /** 一并备份与恢复的其他目录里的文件（目录须位于安装目录内），键名与主配置文件互不重复。 */
  extras?: { directory: string; file: string }[]
}

type Snapshot = { id: string; owner: string; date: string; count: number; secret: EncryptedCredential }
type Content = Record<string, string>
const collection = 'native-config-backups'
const maxFiles = 256
const maxBytes = 8 * 1024 * 1024
const retainedSnapshots = 30
const fileName = /^[^/\\:*?"<>|\u0000-\u001f]+\.json$/iu
const explicitFileName = /^[^/\\:*?"<>|\u0000-\u001f]+\.(?:json|yaml|yml)$/iu

function contained(root: string, candidate: string) {
  const rel = relative(root, candidate)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('原生配置目录必须位于已保存的安装目录内')
  return rel
}

async function configDirectory(source: Pick<NativeConfigurationSource, 'root' | 'directory'>, allowMissing = false) {
  const root = await realpath(source.root)
  const rel = contained(root, source.directory)
  let location = root
  for (const part of rel.split(sep)) {
    location = join(location, part)
    const info = await lstat(location).catch(error => {
      if (allowMissing && error.code === 'ENOENT') return undefined
      throw error
    })
    if (!info) return undefined
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('原生配置目录路径无效或含重定向')
  }
  return location
}

function validateName(name: string, targets?: readonly string[]) {
  if (!(targets ? explicitFileName : fileName).test(name) || name.length > 160 || name.startsWith('.')
    || name.startsWith(' ') || name !== name.trim() || (targets && !targets.includes(name))) throw new Error('原生配置备份的文件名无效')
}

function targetsFor(source: NativeConfigurationSource) { return source.files ?? (source.file ? [source.file] : undefined) }

/** 快照里允许出现的文件名：主配置目标加额外目录里的文件。 */
function allowedFor(source: NativeConfigurationSource) {
  const targets = targetsFor(source)
  return targets ? [...targets, ...source.extras?.map(extra => extra.file) ?? []] : undefined
}

async function readSource(source: NativeConfigurationSource, directory: string): Promise<Content> {
  const content = await readContent(directory, targetsFor(source))
  for (const extra of source.extras ?? []) {
    if (Object.hasOwn(content, extra.file)) throw new Error('原生配置备份的文件名重复')
    const location = await configDirectory({ root: source.root, directory: extra.directory }, true)
    if (location) Object.assign(content, await readContent(location, [extra.file]))
  }
  return content
}

async function directoryFor(source: NativeConfigurationSource, directory: string, name: string) {
  const extra = source.extras?.find(item => item.file === name)
  if (!extra) return directory
  const root = await realpath(source.root)
  contained(root, extra.directory)
  const existing = await configDirectory({ root: source.root, directory: extra.directory }, true)
  if (existing) return existing
  await mkdir(extra.directory, { recursive: true })
  return (await configDirectory({ root: source.root, directory: extra.directory }))!
}

async function configFiles(directory: string, targets?: readonly string[]) {
  const entries = await readdir(directory, { withFileTypes: true })
  return entries.filter(entry => targets ? targets.includes(entry.name) : fileName.test(entry.name))
}

async function readContent(directory: string, targets?: readonly string[]): Promise<Content> {
  for (const filename of targets ?? []) validateName(filename, targets)
  const files = await configFiles(directory, targets)
  if (files.length > maxFiles) throw new Error('原生配置文件数量超过可备份范围')
  const content: Content = Object.create(null)
  let total = 0
  for (const entry of files) {
    validateName(entry.name, targets)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('原生配置含非普通文件')
    const path = join(directory, entry.name)
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes - total) throw new Error('原生配置含链接或超过可备份大小')
    const handle = await open(path, 'r')
    try {
      const body = await handle.readFile()
      total += body.length
      if (total > maxBytes) throw new Error('原生配置超过可备份大小')
      content[entry.name] = body.toString('base64')
    } finally { await handle.close() }
  }
  return content
}

export async function readNativeConfigurationFile(source: Pick<NativeConfigurationSource, 'root' | 'directory'> & { file: string }) {
  const directory = await configDirectory(source)
  const content = directory && (await readContent(directory, [source.file]))[source.file]
  if (content === undefined) throw new Error('原生配置文件不存在')
  return Buffer.from(content, 'base64').toString('utf8')
}

function decode(snapshot: string, targets?: readonly string[]): Content {
  const parsed: unknown = JSON.parse(snapshot)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('原生配置备份格式无效')
  const entries = Object.entries(parsed)
  if (entries.length > maxFiles) throw new Error('原生配置备份文件数量无效')
  let total = 0
  for (const [name, value] of entries) {
    validateName(name, targets)
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 !== 0) throw new Error('原生配置备份内容无效')
    total += Buffer.byteLength(value, 'base64')
    if (total > maxBytes) throw new Error('原生配置备份大小无效')
  }
  return Object.fromEntries(entries)
}

async function replaceFile(directory: string, name: string, content: string) {
  const destination = join(directory, name)
  const temp = join(directory, `.masc-${randomUUID()}.tmp`)
  const current = await lstat(destination).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (current && (!current.isFile() || current.isSymbolicLink())) throw new Error('目标配置不是普通文件')
  await writeFile(temp, Buffer.from(content, 'base64'), { flag: 'wx', mode: current?.mode ?? 0o600 })
  try { await rename(temp, destination) }
  catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function replaceNativeConfigurationFile(source: Pick<NativeConfigurationSource, 'root' | 'directory'> & { file: string },
  expected: string, updated: string) {
  const directory = await configDirectory(source)
  const files = directory && await readContent(directory, [source.file])
  const current = files && files[source.file]
  if (!current || Buffer.from(current, 'base64').toString('utf8') !== expected) throw new Error('原生配置已变化，请刷新后再保存')
  if (Buffer.byteLength(updated) > maxBytes) throw new Error('文件超过原生配置大小限制')
  await replaceFile(directory, source.file, Buffer.from(updated, 'utf8').toString('base64'))
}

type Archiver = (config: Input, input: Input, reason: string) => Promise<{ created: boolean; date?: string }>
const archivers = new Map<string, Archiver>()

/** 运行前和编辑页进出时归档当前原生配置。内容与最近一份相同则跳过。 */
export function archiveNativeConfiguration(adapter: string, config: Input, input: Input, reason: string) {
  return archivers.get(adapter)?.(config, input, reason) ?? Promise.resolve({ created: false })
}

export function nativeConfigurationComponents(adapter: string, script: Script, options: { open?: false; confirmOpen?: string } = {}): Component[] {
  const fixed = { scriptId: script.id }
  return [
    { type: 'metrics', title: '检测原生配置', query: `${adapter}.native.info`, queryInput: fixed },
    ...(options.open === false ? [] : [{ type: 'form' as const, title: '原生配置', action: `${adapter}.native.open`, fixed,
      fields: options.confirmOpen ? [field('confirmed', options.confirmOpen, { kind: 'boolean' })] : [], submitLabel: '打开原生配置窗口', result: true }]),
    { type: 'form', title: '备份原生配置', action: `${adapter}.native.backup`, fixed, fields: [], submitLabel: '保存原生配置备份', result: true },
    { type: 'form', title: '恢复原生配置', action: `${adapter}.native.restore`, fixed, submitLabel: '恢复所选备份', result: true,
      fields: [field('backupId', '备份', { kind: 'select', required: true, source: `${adapter}.native.snapshots`, sourceBy: 'scriptId' }),
        field('confirmed', '确认覆盖所选备份中的同名配置文件', { kind: 'boolean' })] },
  ]
}

export function registerNativeConfiguration(ctx: Context, dataDir: string, adapter: string,
  resolve: (config: Input, input: Input) => Promise<NativeConfigurationSource>, edit?: (contents: string, input: Input, filename: string) => string,
  describe?: (files: Record<string, string>) => { label: string; value: string | number }[]) {
  const vault = new CredentialVault(dataDir, 'plugin')
  ctx.inject(['mas.ui', 'mas.scripts', 'mas.runner', 'mas.storage-core'], scope => {
    const scripts = scope.get('mas.scripts') as ScriptManager
    const runner = scope.get('mas.runner') as Runner
    const db = store(scope)
    const sourceFor = (input: Input) => {
      const script = scripts.get(text(input, 'scriptId', '托管 ID'))
      if (!script || script.adapter !== adapter) throw new Error('未找到对应专项托管')
      return resolve(script.adapterConfig as Input ?? {}, input)
    }
    async function ownerFor(source: NativeConfigurationSource) {
      const root = await realpath(source.root)
      const location = contained(root, source.directory)
      const key = JSON.stringify([adapter, root.toLowerCase(), location.toLowerCase(), targetsFor(source) ?? []])
      return createHash('sha256').update(key).digest('hex')
    }
    const canonical = (content: Content) => JSON.stringify(Object.keys(content).sort().map(name => [name, content[name]]))
    async function writeSnapshot(owner: string, content: Content, force = true) {
      const owned = db.list<Snapshot>(collection).filter(entry => entry.owner === owner).sort((a, b) => b.date.localeCompare(a.date))
      if (!force && owned[0]) {
        const latest = decode(await vault.reveal(`${collection}:${owned[0].id}`, owned[0].secret))
        if (canonical(latest) === canonical(content)) return { ...owned[0], created: false }
      }
      const id = randomUUID()
      const date = new Date().toISOString()
      const secret = await vault.seal(`${collection}:${id}`, JSON.stringify(content))
      const saved = db.put<Snapshot>(collection, { id, owner, date, count: Object.keys(content).length, secret })
      for (const stale of owned.slice(retainedSnapshots - 1)) db.remove(collection, stale.id)
      return { ...saved, created: true }
    }
    archivers.set(adapter, async (config, input) => {
      const source = await resolve(config, input)
      const directory = await configDirectory(source, true)
      if (!directory) return { created: false }
      const content = await readSource(source, directory)
      if (!Object.keys(content).length) return { created: false }
      const snapshot = await writeSnapshot(await ownerFor(source), content, false)
      return { created: snapshot.created, date: snapshot.date }
    })
    scope.effect(() => () => { archivers.delete(adapter) })
    async function ensureIdle(source: NativeConfigurationSource) {
      const reason = windowsOnly()
      if (reason) throw new Error(reason)
      for (const command of new Set([source.command, ...source.additionalPrograms ?? []])) {
        await assertWindowsProgramIdle(command, AbortSignal.timeout(10_000))
      }
    }
    async function useSource<T>(input: Input, action: (source: NativeConfigurationSource) => Promise<T>) {
      const source = await sourceFor(input)
      const release = runner.claimInstallation(source.root)
      try {
        await ensureIdle(source)
        return await action(source)
      } finally { release() }
    }
    ui(scope).scope(scope, undefined, { [`${adapter}.native.info`]: async input => {
      const source = await sourceFor(input)
      const directory = await configDirectory(source, true)
      const files = directory ? await configFiles(directory, targetsFor(source)) : []
      return [{ label: '配置目录', value: source.directory }, { label: '配置文件', value: files.length,
        detail: files.length ? files.slice(0, 8).map(entry => entry.name).join('、') : '等待在原生程序中首次保存配置' }]
    }, [`${adapter}.native.snapshots`]: async input => {
      const owner = await ownerFor(await sourceFor(input))
      return db.list<Snapshot>(collection).filter(entry => entry.owner === owner && entry.count > 0).sort((a, b) => b.date.localeCompare(a.date))
        .map(entry => ({ value: entry.id, label: `${entry.date.replace('T', ' ').replace(/\.\d+Z$/u, ' UTC')} · ${entry.count} 项` }))
    } }, {
      ...(describe ? { [`${adapter}.native.preview`]: async (input: Input) => {
        const source = await sourceFor(input)
        const owner = await ownerFor(source)
        const backup = db.get<Snapshot>(collection, text(input, 'backupId', '备份'))
        if (!backup || backup.owner !== owner || !backup.count) throw new Error('请选择属于当前原生配置的备份')
        const content = decode(await vault.reveal(`${collection}:${backup.id}`, backup.secret), allowedFor(source))
        const rows = [{ label: '备份时间', value: backup.date.replace('T', ' ').replace(/\.\d+Z$/u, ' UTC') as string | number },
          ...describe(Object.fromEntries(Object.entries(content).map(([name, body]) => [name, Buffer.from(body, 'base64').toString('utf8')])))]
        return Object.fromEntries(rows.map(row => [row.label, row.value]))
      } } : {}),
      [`${adapter}.native.open`]: async input => {
        const source = await sourceFor(input)
        if (source.open === false) throw new Error('此专项没有独立的原生配置窗口入口')
        if (source.confirmOpen && input.confirmed !== true) throw new Error('请确认允许按原生设置启动程序')
        const release = runner.claimInstallation(source.root)
        try {
          await ensureIdle(source)
          const directory = await configDirectory(source, true)
          if (directory) {
            const content = await readSource(source, directory)
            if (Object.keys(content).length) await writeSnapshot(await ownerFor(source), content, false)
          }
          const child = spawn(source.command, source.args ?? [], { cwd: source.cwd ?? source.root, shell: false,
            detached: true, stdio: 'ignore' })
          child.once('close', release)
          await new Promise<void>((accept, reject) => { child.once('spawn', accept); child.once('error', reject) })
          child.unref()
          return { message: '已在后端主机打开原生配置，关闭窗口后可恢复调度' }
        } catch (error) { release(); throw error }
      },
      ...(edit ? { [`${adapter}.native.edit`]: (input: Input) => useSource(input, async source => {
        if (!source.file) throw new Error('原生配置未指定单个编辑文件')
        if (input.confirmed !== true) throw new Error('请确认保存所选原生配置')
        const file = { ...source, file: source.file }
        const before = await readNativeConfigurationFile(file)
        const updated = edit(before, input, file.file)
        if (updated === before) return { message: '原生配置无变化' }
        const preserved = await writeSnapshot(await ownerFor(source), { [file.file]: Buffer.from(before, 'utf8').toString('base64') })
        await replaceNativeConfigurationFile(file, before, updated)
        return { message: '原生配置已保存', 操作前备份时间: preserved.date }
      }) } : {}),
      [`${adapter}.native.backup`]: input => useSource(input, async source => {
        const directory = await configDirectory(source)
        const content = await readSource(source, directory!)
        if (!Object.keys(content).length) throw new Error('未找到可备份的原生配置，请先通过原生窗口保存设置')
        const snapshot = await writeSnapshot(await ownerFor(source), content, false)
        if (!snapshot.created) return { message: '原生配置与最近一次备份相同，未重复保存', 备份时间: snapshot.date, 配置项: snapshot.count }
        return { 备份时间: snapshot.date, 配置项: snapshot.count }
      }),
      [`${adapter}.native.restore`]: input => useSource(input, async source => {
        if (input.confirmed !== true) throw new Error('请确认覆盖所选备份中的同名配置文件')
        const owner = await ownerFor(source)
        const backup = db.get<Snapshot>(collection, text(input, 'backupId', '备份'))
        if (!backup || backup.owner !== owner || !backup.count) throw new Error('该备份不属于当前原生配置目录')
        const directory = (await configDirectory(source))!
        const before = await readSource(source, directory)
        const snapshot = decode(await vault.reveal(`${collection}:${backup.id}`, backup.secret), allowedFor(source))
        const preserved = await writeSnapshot(owner, before)
        const published: string[] = []
        try {
          for (const [name, content] of Object.entries(snapshot)) {
            await replaceFile(await directoryFor(source, directory, name), name, content)
            published.push(name)
          }
        } catch (error) {
          const rolledBack = await Promise.allSettled(published.map(async name => {
            const location = await directoryFor(source, directory, name)
            return Object.hasOwn(before, name) ? replaceFile(location, name, before[name]) : unlink(join(location, name))
          }))
          if (rolledBack.some(result => result.status === 'rejected')) throw new Error(`恢复中断，部分配置未能回退。操作前备份时间为 ${preserved.date}`)
          throw new Error('恢复失败，已撤回本次写入', { cause: error })
        }
        return { 已恢复: published.length, 操作前备份时间: preserved.date }
      }),
    })
  })
}
