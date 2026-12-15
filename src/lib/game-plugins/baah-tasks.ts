import type { AdapterTaskEvent, RunResult } from '@auto-mas/plugin-sdk/server/run-lifecycle'

/**
 * BAAH 的任务节点由三类日志行刻画（依据 BAAH 2.4.x 实测日志与上游 push_log 规则）：
 *   执行任务<名> / Run task <名>             任务开始
 *   任务<名>执行结束                         任务正常结束
 *   任务<名>执行前条件不成立或超时，跳过此任务   任务被跳过
 * BAAH 没有单任务失败日志：异常会终止整个运行，由顶层输出「运行出错: <原因>」。
 */
const taskName = '[A-Za-z0-9_]+'
const started = new RegExp(`(?:执行任务|Run task )(${taskName})(?![A-Za-z0-9_])`, 'u')
const finished = new RegExp(`任务(${taskName})执行结束|Task (${taskName}) execution completed`, 'u')
const skipped = new RegExp(`任务(${taskName})执行前条件不成立或超时|The condition before the task (${taskName}) is not met or timed out`, 'u')
const failure = /(?:运行出错|Error occurred):\s*(.+)/u
const maxRows = 200
const rank = { completed: 1, skipped: 2, failed: 3 } as const
type Status = keyof typeof rank
const statusLabel: Record<Status, string> = { completed: '成功', skipped: '跳过', failed: '失败' }

export type BaahLine =
  | { kind: 'start' | 'end' | 'skip'; task: string }
  | { kind: 'error'; reason: string }

/** 失败原因里可能含任务名，所以整体失败规则排在最前。 */
export function parseBaahLine(line: string): BaahLine | undefined {
  const error = failure.exec(line)
  if (error) return { kind: 'error', reason: error[1].trim().slice(0, 400) }
  const skip = skipped.exec(line)
  if (skip) return { kind: 'skip', task: skip[1] ?? skip[2] }
  const end = finished.exec(line)
  if (end) return { kind: 'end', task: end[1] ?? end[2] }
  const start = started.exec(line)
  if (start) return { kind: 'start', task: start[1] }
}

export type TaskSink = {
  task?: (event: AdapterTaskEvent) => void
  result?: (result: RunResult) => void
}

/**
 * 逐行累计任务节点并上报时间线。任务嵌套执行（如 InCafe 会拉起子任务），
 * 开始与结束构成配对；运行终止时仍留在栈里的任务视为失败（与上游 push_log.baah_resolve 一致）。
 * 同一节点多次出现保留最高优先级状态（失败 > 跳过 > 成功），顺序按最后一次出现。
 */
export class BaahTaskTracker {
  private readonly running: string[] = []
  private readonly order: string[] = []
  private readonly states = new Map<string, Status>()
  private errorReason: string | undefined

  private readonly sink: TaskSink
  readonly enabled: boolean

  constructor(sink: TaskSink, enabled = true) {
    this.sink = sink
    this.enabled = enabled
  }

  private mark(task: string, status: Status) {
    const index = this.order.indexOf(task)
    if (index >= 0) this.order.splice(index, 1)
    this.order.push(task)
    const previous = this.states.get(task)
    if (!previous || rank[status] >= rank[previous]) this.states.set(task, status)
  }

  /** 与上游一致：从栈底找第一个同名任务移出。 */
  private leave(task: string) {
    const index = this.running.indexOf(task)
    if (index >= 0) this.running.splice(index, 1)
  }

  line(text: string) {
    if (!this.enabled) return
    const parsed = parseBaahLine(text)
    if (!parsed) return
    if (parsed.kind === 'error') {
      this.errorReason = parsed.reason
      return
    }
    const id = `baah:${parsed.task}`
    if (parsed.kind === 'start') {
      this.running.push(parsed.task)
      this.mark(parsed.task, 'completed')
      this.sink.task?.({ id, label: parsed.task, status: 'started' })
      return
    }
    this.leave(parsed.task)
    const status: Status = parsed.kind === 'end' ? 'completed' : 'skipped'
    this.mark(parsed.task, status)
    this.sink.task?.(parsed.kind === 'end'
      ? { id, label: parsed.task, status: 'completed' }
      : { id, label: parsed.task, status: 'skipped', message: '执行条件不成立或超时，已跳过' })
  }

  /** 结束时汇总。`error` 为运行抛出的错误信息，不会进入结果以外的位置。 */
  finish(outcome: 'success' | 'error' | 'cancelled', error?: string) {
    if (!this.enabled && outcome === 'success') {
      this.sink.result?.({ outcome: 'completed', summary: 'BAAH 运行完成' })
      return
    }
    // 运行终止时仍在栈里的任务没有结束标记，一律判失败；栈为空才把错误原因本身作为失败节点
    if (outcome !== 'success' && this.errorReason && !this.running.length) this.mark(this.errorReason.slice(0, 100), 'failed')
    for (const task of this.running) this.mark(task, 'failed')
    this.running.length = 0
    const counts = { completed: 0, skipped: 0, failed: 0 }
    for (const status of this.states.values()) counts[status]++
    const parts = [`成功 ${counts.completed}`, ...counts.skipped ? [`跳过 ${counts.skipped}`] : [], ...counts.failed ? [`失败 ${counts.failed}`] : []]
    const detail = this.order.length ? `任务节点：${parts.join('，')}` : ''
    const reason = (this.errorReason ?? error)?.slice(0, 300)
    const summary = outcome === 'success' ? detail ? `BAAH 运行完成。${detail}` : 'BAAH 运行完成'
      : outcome === 'cancelled' ? `BAAH 运行已取消${detail ? `。${detail}` : ''}`
        : `BAAH 运行失败${reason ? `：${reason}` : ''}${detail ? `。${detail}` : ''}`
    const rows = this.order.slice(0, maxRows).map(task => ({ label: task.slice(0, 100), value: statusLabel[this.states.get(task)!] }))
    this.sink.result?.({
      outcome: outcome === 'success' ? counts.failed ? 'incomplete' : 'completed' : outcome === 'cancelled' ? 'incomplete' : 'failed',
      summary: summary.slice(0, 1000),
      ...this.order.length ? { fields: { 成功任务: counts.completed, 跳过任务: counts.skipped, 失败任务: counts.failed } } : {},
      ...rows.length ? { sections: [{ title: 'BAAH 任务节点', rows }] } : {},
    })
  }
}
