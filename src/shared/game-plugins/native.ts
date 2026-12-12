import { open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { execFile, spawn } from 'node:child_process'
import type { Adapter, Script } from '@auto-mas/plugin-sdk/server/execution'
import { runProcess } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Field, Input } from '@auto-mas/plugin-sdk/server/ui'

type LogFiles = {
  directory: string
  filenames: RegExp
}

type NativeLogs = LogFiles & {
  success: RegExp
  failure?: RegExp
  terminal?: RegExp
  successClearsFailure?: boolean
  /** 日志报告完成后强制结束进程。数字为宽限毫秒数，true 等于 1500。 */
  closeOnCompletion?: boolean | number
}

type NativeLaunch = {
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  logs?: NativeLogs
}

type LaunchBuilder = (config: Input, account: Input) => NativeLaunch | Promise<NativeLaunch>

export const executableField = (label: string): Field => ({ key: 'command', label, kind: 'hostpath', required: true })
export const directoryField = (key: string, label: string): Field => ({ key, label, kind: 'hostpath', directory: true, required: true })
export const windowsOnly = () => process.platform === 'win32' ? undefined : '此执行器需要 Windows 桌面会话'

export function optionalText(input: Input, key: string): string {
  const value = input[key]
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || /[\u0000-\u001f]/u.test(value)) throw new Error(`${key} 必须是单行文本`)
  return value.trim()
}

export function requiredText(input: Input, key: string, label: string): string {
  const value = optionalText(input, key)
  if (!value) throw new Error(`请填写${label}`)
  return value
}

export function configName(value: string, label: string): string {
  if (!value || value.startsWith('-') || value.endsWith('.') || /[/\\:*?"<>|]/u.test(value)) {
    throw new Error(`${label}必须是配置名称`)
  }
  return value
}

export async function existingPath(path: string, label: string, directory = false): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`${label}必须是绝对路径`)
  const resolved = await realpath(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error(`${label}不存在`)
    throw error
  })
  const info = await stat(resolved)
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error(`${label}类型有误`)
  return resolved
}

export async function prepareExecutable(input: Input, label: string, names: string[]): Promise<{ command: string; installRoot: string }> {
  const command = await existingPath(requiredText(input, 'command', label), label)
  if (!names.includes(basename(command).toLowerCase())) throw new Error(`请选择 ${names.join(' 或 ')} 文件`)
  return { command, installRoot: dirname(command) }
}

export async function assertWindowsProgramIdle(command: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const pidList = await new Promise<string>((resolve, reject) => execFile('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', [
      '$ErrorActionPreference = "Stop"',
      '$name = [System.IO.Path]::GetFileNameWithoutExtension($env:MAS_NATIVE_PROGRAM)',
      'Get-Process | Where-Object { $_.ProcessName -eq $name -and (!$_.Path -or $_.Path -eq $env:MAS_NATIVE_PROGRAM) } | Select-Object -ExpandProperty Id',
    ].join('\n'),
  ], { env: { ...process.env, MAS_NATIVE_PROGRAM: command }, windowsHide: true, signal, timeout: 8000 }, (error, stdout) => {
    if (error) reject(new Error(`无法检查 ${basename(command)} 是否已打开`, { cause: error }))
    else resolve(stdout)
  }))
  if (pidList.trim()) throw new Error(`请先关闭正在运行的 ${basename(command)}`)
}

export async function openNativeEditor(command: string, cwd: string, close?: () => void) {
  const unavailable = windowsOnly()
  if (unavailable) throw new Error(unavailable)
  await assertWindowsProgramIdle(command, AbortSignal.timeout(10_000))
  const process = spawn(command, [], { cwd, detached: true, stdio: 'ignore', shell: false })
  if (close) process.once('close', close)
  await new Promise<void>((resolve, reject) => {
    process.once('spawn', resolve)
    process.once('error', reject)
  })
  process.unref()
}

type LogCursor = { id: string; offset: number; decoder: StringDecoder; partial: string }

async function followLogs(spec: LogFiles, consume: (line: string) => void) {
  const cursors = new Map<string, LogCursor>()

  async function scan(baseline: boolean) {
    const entries = await readdir(spec.directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !spec.filenames.test(entry.name)) continue
      const handle = await open(join(spec.directory, entry.name), 'r').catch(error => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (!handle) continue
      try {
        const { dev, ino, size } = await handle.stat()
        const id = `${dev}:${ino}`
        const previous = cursors.get(entry.name)
        const cursor = previous?.id === id && previous.offset <= size ? previous : {
          id, offset: baseline ? size : 0, decoder: new StringDecoder('utf8'), partial: '',
        }
        cursors.set(entry.name, cursor)
        const buffer = Buffer.allocUnsafe(64 * 1024)
        while (cursor.offset < size) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - cursor.offset), cursor.offset)
          if (!bytesRead) break
          cursor.offset += bytesRead
          const lines = (cursor.partial + cursor.decoder.write(buffer.subarray(0, bytesRead))).split('\n')
          cursor.partial = (lines.pop() ?? '').slice(-16000)
          for (const line of lines) consume(line.replace(/\r$/u, ''))
        }
      } finally {
        await handle.close()
      }
    }
  }

  await scan(true)
  return async (final = false) => {
    await scan(false)
    if (final) for (const cursor of cursors.values()) {
      const remainder = cursor.partial + cursor.decoder.end()
      if (remainder) consume(remainder.replace(/\r$/u, ''))
    }
  }
}

export type NativeObservation = {
  consume(line: string, source: 'process' | 'file'): void
  readonly complete: boolean
  finish(processError?: unknown): void
}

export async function runObservedProcess(script: Script, options: RunOptions, files: LogFiles, observation: NativeObservation, closeOnCompletion: boolean | number = false) {
  const closeDelay = closeOnCompletion === true ? 1500 : closeOnCompletion || 0
  let completedAt: number | undefined
  const completion = new AbortController()
  const signal = closeDelay ? AbortSignal.any([options.signal, completion.signal]) : options.signal
  const consume = (line: string, source: 'process' | 'file') => {
    options.log(line)
    observation.consume(line, source)
    if (observation.complete) completedAt ??= Date.now()
  }
  const scan = await followLogs(files, line => consume(line, 'file'))
  let pending: Promise<void> | undefined
  let logError: unknown
  const interval = setInterval(() => {
    if (pending || logError) return
    pending = scan().then(() => {
      if (closeDelay && completedAt !== undefined && Date.now() - completedAt >= closeDelay) {
        completion.abort(new Error('上游任务已结束'))
      }
    }).catch(error => { logError = error }).finally(() => { pending = undefined })
  }, 500)
  let processError: unknown
  try {
    await runProcess(script, { ...options, signal, log: line => consume(line, 'process') })
  } catch (error) {
    processError = error
  } finally {
    clearInterval(interval)
    await pending
  }
  options.signal.throwIfAborted()
  if (logError) throw logError
  await scan(true)
  observation.finish(processError === completion.signal.reason ? undefined : processError)
}

/** `onLine` 只收到上游日志文件里的行，不含进程输出，避免同一行被重复计数。 */
export function nativeAdapter(builder: LaunchBuilder, onLine?: (line: string) => void): Adapter {
  return async (script, options) => {
    options.signal.throwIfAborted()
    const launch = await builder(script.adapterConfig as Input ?? {}, script.accountConfig as Input ?? {})
    const { logs, ...command } = launch
    const processScript = { ...script, ...command, env: { ...script.env, ...command.env } }
    if (!logs) return runProcess(processScript, options)

    let success = false
    let terminal = !logs.terminal
    let failure: string | undefined
    return runObservedProcess(processScript, options, logs, {
      consume(line, source) {
        if (source !== 'file') return
        onLine?.(line)
        if (logs.success.test(line)) {
          success = true
          if (logs.successClearsFailure) failure = undefined
        }
        terminal ||= Boolean(logs.terminal?.test(line))
        if (logs.failure?.test(line)) failure = line.slice(0, 400)
      },
      get complete() { return success && terminal },
      finish(processError) {
        if (failure) throw new Error(failure)
        if (processError) throw processError
        if (!success || !terminal) throw new Error('上游日志未报告完成，请查看上游配置与本次运行日志')
      },
    }, logs.closeOnCompletion)
  }
}
