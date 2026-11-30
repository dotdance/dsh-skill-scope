import type { Context } from '@deepseek-ai/cordis'

/** 一次监听器注册的记录。 */
export interface RegisteredListener {
  event: string
  listener: (...args: unknown[]) => unknown
}

/** 测试用的最小 Context 替身（宿主侧）。 */
export interface FakeContext {
  /** 可被 `get(name)` 取到的服务表。默认空表，因此没有 `connection`。 */
  services: Record<string, unknown>
  listeners: Map<string, RegisteredListener[]>
  effects: Array<() => unknown>
  /** `inject` 回调返回的 disposer：cordis 在服务 churn / 卸载时会调它们。 */
  injectDisposers: Array<() => unknown>
  /** 已登记但依赖不齐、尚未执行的 inject 回调（真实 cordis 会等依赖在册）。 */
  pendingInjects: Array<{ names: readonly string[]; run: () => void }>
  /** 所有 inject 登记（含已执行的），`churn()` 靠它重跑。 */
  injectRegistrations: Array<{ names: readonly string[]; run: () => void }>
  /** 回调抛错：真实 cordis 走 `logger.error` + fiber state 3，替身记这里（不混进 `warnings`）。 */
  errors: string[]
  warnings: string[]
  get(serviceName: string): unknown
  on(event: string, listener: (...args: never[]) => unknown): () => void
  effect(callback: () => unknown): () => void
  inject(names: readonly string[], callback: () => void | (() => unknown)): void
  /** 模拟宿主在装配之后才提供某个服务：依赖齐了的回调被执行。 */
  provide(serviceName: string, value: unknown): void
  /** 模拟服务 churn：先调已收集的 disposer，再重跑声明了这些服务的 inject 回调。 */
  churn(names: readonly string[]): void
  logger: { warn(message: string): void; info(message: string): void; error(message: string): void }
}

/** 触发某事件的所有监听器，返回它们的返回值。 */
export function emit(ctx: FakeContext, event: string, ...args: unknown[]): unknown[] {
  return (ctx.listeners.get(event) ?? []).map((entry) => entry.listener(...args))
}

/** 替身的行为开关。 */
export interface FakeContextOptions {
  /**
   * 模仿 cordis 的微任务延迟（真 `inject` 回调不排在同步栈上）。默认同步跑，因为多数单测只要接线结果；
   * 凡「装配返回后立刻调 disposer」的用例必须打开它，否则测不出「交出去的是快照而不是转发函数」。
   * 本替身不模仿的四条（不穷举）：① 依赖不在册永不执行，重提供时重跑并先调上次回调返回的 disposer；
   * ② 卸载早于微任务时 cordis 用 epoch 取消执行，替身照跑 ⇒ 泄漏不可观测；
   * ③ 真 `inject` 是 `plugin({inject, apply})` 的糖，回调收 `(ctx, config)` 并返回 Fiber，替身是 `callback()` 无实参；
   * ④ 回调抛错时 cordis 走 `logger.error` 并把 fiber 置失败，替身记进 `errors` ⇒ 异常等级不可观测。
   */
  deferInject?: boolean
}

/** 造只含 `inject` 所列服务的最小 Context 替身；返回类型带 `Context` 以便直接传给 `apply`。 */
export function makeFakeCtx(
  services: Record<string, unknown> = {},
  options: FakeContextOptions = {},
): Context & FakeContext {
  const listeners = new Map<string, RegisteredListener[]>()
  const effects: Array<() => unknown> = []
  const injectDisposers: Array<() => unknown> = []
  const pendingInjects: Array<{ names: readonly string[]; run: () => void }> = []
  const injectRegistrations: Array<{ names: readonly string[]; run: () => void }> = []
  const errors: string[] = []
  const warnings: string[] = []
  const ctx: FakeContext = {
    services,
    listeners,
    effects,
    injectDisposers,
    pendingInjects,
    injectRegistrations,
    errors,
    warnings,
    get: (serviceName) => services[serviceName],
    on: (event, listener) => {
      const entry: RegisteredListener = { event, listener: listener as (...args: unknown[]) => unknown }
      listeners.set(event, [...(listeners.get(event) ?? []), entry])
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter((item) => item !== entry))
      }
    },
    effect: (callback) => {
      effects.push(callback)
      const disposer = callback()
      return typeof disposer === 'function' ? (disposer as () => void) : () => {}
    },
    /*
     * `inject` 的三条真实契约，替身照做：① 依赖不齐不执行——否则服务名拼错（`'connetion'`）在生产上等于
     * 4 条路由静默缺失（面板是宿主 404 body），单测却永远绿；② 返回的 disposer 由宿主收下，churn 时先调再重跑；
     * ③ 回调抛错不是 warn（cordis 走 `logger.error` 且不重试），混进 `warnings` 会把「装配半死」当成软告警。
     */
    inject: (names, callback) => {
      const run = (): void => {
        let disposer: unknown
        try {
          disposer = callback()
        } catch (error) {
          // 不冒成 uncaught：否则一个用例的失败会污染同文件其它用例。
          errors.push(String(error))
          return
        }
        if (typeof disposer === 'function') injectDisposers.push(disposer as () => unknown)
      }
      injectRegistrations.push({ names, run })
      if (names.some((serviceName) => services[serviceName] === undefined)) {
        pendingInjects.push({ names, run })
        return
      }
      if (options.deferInject !== true) {
        run()
        return
      }
      queueMicrotask(run)
    },
    provide: (serviceName, value) => {
      services[serviceName] = value
      for (const entry of [...pendingInjects]) {
        if (entry.names.some((name) => services[name] === undefined)) continue
        pendingInjects.splice(pendingInjects.indexOf(entry), 1)
        entry.run()
      }
    },
    churn: (names) => {
      for (const dispose of injectDisposers.splice(0)) {
        try {
          dispose()
        } catch (error) {
          errors.push(String(error))
        }
      }
  // 真实 cordis 是先 `_unload` 释放、再由 `_reload` 重新执行；这里同步重跑全部声明了这些服务的回调（含已跑过的）。
      for (const entry of injectRegistrations) {
        if (!entry.names.every((name) => names.includes(name))) continue
        for (const pending of [...pendingInjects]) {
          if (pending.run === entry.run) pendingInjects.splice(pendingInjects.indexOf(pending), 1)
        }
        entry.run()
      }
    },
    logger: {
      warn: (message) => {
        warnings.push(message)
      },
      info: () => {},
      error: (message) => {
        errors.push(message)
      },
    },
  }
  // `FakeContext` 只是测试用到的子集，`Context` 的其余成员没实现，这个转换只发生在这里；
  // 返回类型本身就是 `Context & FakeContext`，调用方再写 `as unknown as …` 属恒等转换。
  return ctx as unknown as Context & FakeContext
}
