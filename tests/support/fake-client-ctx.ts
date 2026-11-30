/**
 * 客户端 Context 替身（`src/client/index.tsx` 的 `apply` 收的那种）。不复用宿主侧 `fake-ctx.ts`：那边只有
 * `get/on/effect/inject/logger`，客户端要 `slots`/`layout`/`locale`，两套面无交集。只记录不渲染：
 * `inject` 立即回调（槽位可用即注册，与官方一致），`register` 记录并返回 disposer。
 */

/** 一次槽位注册的快照（形状来自官方 `BaseOptions` + `KindOptions`）。 */
export interface SlotRegistration {
  name: string
  id?: string
  key?: string
  order?: number
  label?: () => string
  [field: string]: unknown
}

/** 客户端 `apply` 真正用到的 Context 面（纯结构性，不 import 任何 DSH 包）。 */
export interface FakeClientContextOptions {
  /** 每次 `slots.register` 时回调，供断言收集。 */
  onSlotRegister?: (options: SlotRegistration) => void
  /** 每次 `layout.selectPanel(panelId)` 时回调。 */
  onSelectPanel?: (panelId: string) => void
  /** `locale.bind(ns)` 的替身：key 原样返回（断言的是 key 或中文词条）。 */
  translate?: (key: string) => string
}

/** 造最小客户端 Context 替身：满足 `ClientContextLike`，另带 `slotRegistrations`/`selectPanelCalls`/`effects` 便于断言。 */
export function makeFakeClientCtx(options: FakeClientContextOptions = {}) {
  const slotRegistrations: SlotRegistration[] = []
  const selectPanelCalls: string[] = []
  const effects: Array<() => unknown> = []
  const localeRegistrations: Array<{ ns: string; dicts: unknown }> = []
  const translate = options.translate ?? ((key: string) => key)

  const ctx = {
    slotRegistrations,
    selectPanelCalls,
    effects,
    localeRegistrations,
    slots: {
      register(registration: SlotRegistration): () => void {
        slotRegistrations.push(registration)
        options.onSlotRegister?.(registration)
        return () => {
          const index = slotRegistrations.indexOf(registration)
          if (index >= 0) slotRegistrations.splice(index, 1)
        }
      },
      inject(_name: string, callback: () => unknown): () => void {
        // 官方行为：槽位可用时立刻调用注册回调，并把它的 disposer 接过来。
        const disposer = callback()
        return typeof disposer === 'function' ? (disposer as () => void) : () => {}
      },
    },
    layout: {
      selectPanel(panelId: string): void {
        selectPanelCalls.push(panelId)
        options.onSelectPanel?.(panelId)
      },
    },
    locale: {
      register(ns: string, dicts: unknown): () => void {
        localeRegistrations.push({ ns, dicts })
        return () => {}
      },
      bind(_ns: string): (key: string) => string {
        return translate
      },
    },
    effect(callback: () => unknown, _label?: string): () => void {
      effects.push(callback)
      const disposer = callback()
      return typeof disposer === 'function' ? (disposer as () => void) : () => {}
    },
    /**
     * 可选服务只能走 `ctx.get(name)`：真实 cordis 服务是注入代理，读未在 `inject` 声明的属性会直接抛错
     * （实测 `cannot get property "sessionState" without inject`），不返回 `undefined`。替身只给 `get`、
     * 不给服务属性，也不实现 `sessionState`（DSH 里不存在），让改回属性读取的写法立刻失败。
     */
    get(_name: string): unknown {
      return undefined
    },
  }

  return ctx
}
