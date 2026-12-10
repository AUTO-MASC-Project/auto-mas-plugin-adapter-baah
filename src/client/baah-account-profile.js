async function request(kind, id, input, signal) {
  const response = await fetch(`/api/ui/v1/${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, input }),
    signal,
  })
  const result = await response.json()
  if (!response.ok || result.error) {
    if (response.status === 401 && !signal.aborted) window.dispatchEvent(new Event('cordis-auth-required'))
    throw new Error(result.error || 'BAAH 配置操作失败')
  }
  return result.data
}

export function mount(element, initialContext) {
  const select = document.createElement('select')
  select.setAttribute('aria-label', 'BAAH 配置')
  const generate = document.createElement('button')
  generate.type = 'button'
  generate.className = 'el-button'
  generate.textContent = '生成推荐配置'
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.className = 'el-button'
  reload.textContent = '刷新配置列表'
  const status = document.createElement('div')
  status.setAttribute('role', 'status')
  select.style.cssText = 'width: 100%; min-height: 32px; margin-bottom: 8px; color: var(--el-text-color-primary); background: var(--el-bg-color); border: 1px solid var(--el-border-color); border-radius: var(--el-border-radius-base);'
  status.style.marginTop = '6px'
  element.append(select, generate, reload, status)

  let context = initialContext
  let options = []
  let busy = false
  let pending

  function render() {
    const current = context.modelValue?.replace(/\.json$/iu, '') ?? ''
    const visible = [{ value: '', label: '沿用托管默认配置' }, ...options]
    if (current && !visible.some(option => option.value === current)) visible.push({ value: current, label: current })
    select.replaceChildren(...visible.map(option => new Option(option.label, option.value)))
    select.value = current
    select.disabled = busy || !context.scriptId
    generate.disabled = select.disabled
    reload.disabled = select.disabled
  }

  async function run(create) {
    if (!context.scriptId) return
    pending?.abort()
    const controller = new AbortController()
    pending = controller
    busy = true
    status.textContent = create ? '正在生成推荐配置…' : '正在读取配置列表…'
    render()
    const input = { scriptId: context.scriptId }
    let created
    try {
      if (create) {
        const { name } = await request('actions', 'baah.recommended.for-account', input, controller.signal)
        if (controller.signal.aborted) return
        created = name
        if (!options.some(option => option.value === name)) options.push({ label: name, value: name })
      }
      const profiles = await request('query', 'baah.account.profiles', input, controller.signal)
      if (controller.signal.aborted) return
      options = profiles
      status.textContent = created ? `已生成「${created}」。请在 BAAH 中核对区服与设备，再显式选择并保存。` : ''
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = created ? `已生成「${created}」，刷新列表失败：${error.message}` : error.message
    } finally {
      if (pending === controller && !controller.signal.aborted) {
        pending = undefined
        busy = false
        render()
      }
    }
  }

  select.onchange = () => context.onChange(select.value)
  generate.onclick = () => void run(true)
  reload.onclick = () => void run(false)
  render()
  void run(false)
  return {
    update(next) {
      const changed = context.scriptId !== next.scriptId
      context = next
      if (changed) {
        pending?.abort()
        options = []
        busy = false
        status.textContent = ''
        void run(false)
      }
      render()
    },
    dispose() { pending?.abort(); element.replaceChildren() },
  }
}
