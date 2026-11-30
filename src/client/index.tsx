import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { GlobalPanel } from './GlobalPanel.tsx'
import { en, NS, withParams, zh } from './locales.ts'
import { CloverIcon } from './parts.tsx'
import type { Translate, UseSessionLike } from './types.ts'
import { WorkspaceChip, WorkspaceModal } from './WorkspaceModal.tsx'

/**
 * 客户端入口：注册词条与四个槽位——`sidebar.panellist` + `main`（全局面板）、
 * `conversation.input.right`（工作区 chip）、`shell.overlay`（工作区弹层）。
 * `sidebar.panellist` 的 id 必须与 `main` 的 key 相同：sidebar 用这个 id 找面板并解析标签，
 * `layout.selectPanel` 对未注册的 key 直接抛错。chip 与弹层无条件注册，空白判断在渲染期。
 * 用 `slots.inject` 而非 `slots.register`：把注册生命周期绑到槽位可用性上，卸载时自动回收。
 * 不 import 任何 `@deepseek-ai/dsh-client-*`（宿主 shell 提供），改为声明的 `ClientContextLike`
 * 最小结构面：编译期不依赖宿主包，单测可用纯对象替身。
 */

/** 槽位注册选项的最小结构面。 */
export interface SlotRegisterOptions {
  name: string
  /** list 槽位的条目 id。 */
  id?: string
  /** keyed 槽位的 key（`main` 是 keyed）。 */
  key?: string
  order?: number
  label?: () => string
  locale?: string
  store?: unknown
  inject?: () => Record<string, unknown>
}

/** `slots` 注册面。`register` 返回幂等 disposer；`inject` 把注册绑到槽位可用性上。 */
export interface SlotsFace {
  register(options: SlotRegisterOptions, component: (props: never) => ReactNode): () => void
  inject(name: string, callback: () => unknown): () => void
}

/** `layout` 面。`selectPanel` 只在目标 key 已注册后调用（未注册的 key 会抛错）。 */
export interface LayoutFace {
  selectPanel(panelId: string | null): void
}

/** `locale` 面。`bind` 给出取值器。 */
export interface LocaleFace {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(namespace: string): Translate
}

/**
 * 本插件需要的最小客户端 Context 面（导出供测试造替身）。会话状态不从这里读：会话作用域
 * 槽位的绑定由宿主在渲染期注入组件 props（`sessionId` / `useSession`）。
 */
export interface ClientContextLike {
  slots: SlotsFace
  layout: LayoutFace
  locale: LocaleFace
  effect(callback: () => unknown, label?: string): () => void
  /** cordis 的可选服务读取入口。必须走 `get` 不能读属性：服务是注入代理，读未在 `inject`
   * 声明的服务属性会直接抛错（`cannot get property "sessionState" without inject`），
   * 故 `ctx.x === undefined` 式防御写不到；`get` 缺服务时返回 `undefined`。 */
  get(name: string): unknown
}

/** 插件要求宿主提供的 cordis 服务名；与 `package.json` 的 `dsh.client.inject`（包名图）不同。 */
export const inject = ['slots', 'layout', 'locale'] as const

/** 槽位 id 常量。侧栏与 main 共用同一个 id。 */
export const PANEL_ID = 'skill-scope'
export const WORKSPACE_CHIP_ID = 'skill-scope-workspace'
export const WORKSPACE_MODAL_ID = 'skill-scope-workspace-modal'

/** 装配客户端插件。locale 必须先注册再 `bind`，否则首帧取不到词条会闪一段 key 文本。 */
export function apply(ctx: ClientContextLike): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${NS}: dictionaries`)
  const bind = ctx.locale.bind(NS)
  const t: Translate = (key, params) => withParams(bind(key), params)

  // --- 全局面板：侧栏可达 + main 面板 ---
  // `sidebar.panellist` 的 id 必须与 `main` 的 key 一致：sidebar 用这个 id 找面板并解析标签。
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 30,
        label: () => t('panel.label'),
      },
      /* 侧栏按钮本体由 sidebar 服务渲染，这里的组件就是它的图标位。槽位传入 `{ size, active }`：
       * 展开态 16、折叠态 18，图标必须跟随，否则折叠成轨道时会偏小。 */
      ((props: { size?: number }) => <CloverIcon size={props.size} />) as unknown as (
        props: never,
      ) => ReactNode,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: PANEL_ID,
      },
      // 面板本体不需要会话绑定：全局视图与工程无关。
      (() => <GlobalPanel t={t} />) as unknown as (props: never) => ReactNode,
    ),
  )

  // --- 工作区 chip + 弹层 ---
  //
  // 注册无条件、空白判断在渲染期：会话绑定（`props.sessionId` / `props.useSession`）只在渲染期
  // 到达。`shell.overlay` 是 root scope 常驻浮动层、拿不到 `props.sessionId`，故弹层的会话 id
  // 在点击 chip 时写入下面的可变引用。

  // 开合状态放闭包里，用订阅通知已注册的槽位重渲染（槽位只注册一次）。
  let open = false
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of listeners) listener()
  }
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const readOpen = (): boolean => open

  /** 最近一次被点击的会话 id；不能在 chip 渲染时写入，否则多个会话会互相覆盖。 */
  let sessionId: string | undefined

  ctx.slots.inject('conversation.input.right', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.right',
        id: WORKSPACE_CHIP_ID,
        order: 30,
      },
      ((props: { sessionId?: string; useSession?: UseSessionLike; useSyncExternalStore?: never }) => {
        return (
          <WorkspaceChip
            hasSession={typeof props.sessionId === 'string' && props.sessionId !== ''}
            t={t}
            {...(props.useSession === undefined ? {} : { useSession: props.useSession })}
            onOpen={() => {
              sessionId = props.sessionId
              open = true
              notify()
            }}
          />
        )
      }) as unknown as (props: never) => ReactNode,
    ),
  )

  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: WORKSPACE_MODAL_ID,
        order: 50,
      },
      (() => {
        const isOpen = useSyncExternalStore(subscribe, readOpen, readOpen)
        if (!isOpen) return null
        return (
          <WorkspaceModal
            sessionId={sessionId ?? ''}
            t={t}
            onClose={() => {
              open = false
              notify()
            }}
          />
        )
      }) as unknown as (props: never) => ReactNode,
    ),
  )
}
