import { releaseOnce } from './dispose.ts'

/**
 * 封条（seal）：一次**作用域内注册**的句柄——「这一轮装上了什么」加上「怎么撤掉它」。
 *
 * 本插件有三个通道都产生这种句柄（`scoped.register` 的 shadow、`tools.restrict` 的掩码、
 * `systemPrompt.section` 的覆盖），它们的交接规则是同一套，见 {@link swap}。
 *
 * `key` 是本轮的**安装指纹**（MCP 通道是 `hidden|deny=…`，prompt 通道是隐藏 server 名列表）。
 * 契约：`key` 恒等于调用方传进来的 key，本模块只回传、不重算——重算会让「这一轮装的是不是
 * 同一个东西」变成两份事实。
 */
export interface Seal {
  owner?: object
  key: string
  /**
   * 本轮真正装上的东西的宿主 disposer；`null` 表示这一轮**没有要装的东西**
   * （例如隐藏集为空、不需要覆盖段落）。
   *
   * 这种情况仍要留下 `key`：调用方靠它判断「这一轮和上一轮是不是同一个状态」。
   * 只把句柄置空会把「已知的空状态」退化成「尚未装配」，于是每轮都判定有变化、
   * 每轮重装——实测会自激成死循环（`changed` 恒为真，本轮次调用叠加到堆内存耗尽）。
   */
  release: (() => void) | null
}

/**
 * 安装一个封条，返回宿主给的 disposer；返回 `null` 表示「这一轮没有要装的东西」。
 *
 * 判据因通道而异（MCP 看 `deny` 长度、prompt 看 server 数量），所以留在各通道里；
 * 「没有要装的东西时仍交回带 key 的句柄」这一步由 {@link swap} 统一处理。
 *
 * 装到一半需要自回滚的通道（prompt 一次覆盖多个 server）在这里自己撤干净再抛错。
 */
export type InstallSeal = () => (() => void) | null

/**
 * 换一个封条，返回新一轮的句柄。句柄总是非空——见 {@link Seal.release} 为什么不能是 `null`。
 *
 * 四个步骤的顺序是**承重**的，这里是它们唯一的实现处：
 *
 * 1. **同 key 复用**：直接返回旧句柄、不重装。重装会追加一层新的注册层，而旧层的 disposer
 *    已经不在手里，释放会不完整（`tools.restrict` 与 `prompt.section` 都是叠加语义）。
 * 2. **`install` 返回 `null`**：这一轮没有要装的东西 ⇒ 释放旧句柄、返回 `release: null` 的新句柄。
 * 3. **先装新的、再释放旧的**：反过来时新的安装一旦失败，旧的已经撤掉——被隐藏的能力立刻
 *    重新可见，而调用方仍指着已释放的句柄，下一轮 key 相同会复用它，此后永不生效。
 * 4. **装失败不动旧句柄**：`install` 抛错时原样向外抛，旧句柄继续有效（保守优先）。
 */
export function swap(input: {
  /** 上一轮的句柄；`null` 表示尚未装配或已释放。 */
  previous: Seal | null
  /** 本轮的安装指纹。 */
  key: string
  owner?: object
  canCommit?: () => boolean
  install: InstallSeal
  /** 旧句柄释放失败的上报口。省略时静默吞掉。 */
  onReleaseError?: (error: unknown) => void
}): Seal {
  if (input.previous !== null && input.previous.key === input.key && input.previous.owner === input.owner) return input.previous
  const release = input.install()
  const next = { key: input.key, release, ...(input.owner && { owner: input.owner }) }
  // install 可同步触发宿主切回旧表。旧表仍有效时只撤回这次安装。
  try {
    if (input.canCommit?.() === false) throw new Error('注册表已切换，取消本次交接')
  } catch (error) {
    releasePrevious({ previous: next, onReleaseError: input.onReleaseError })
    throw error
  }
  releasePrevious(input)
  return next
}

/**
 * 释放旧句柄，**失败只上报、不抛**：`release()` 会同步 emit `tools/change` /
 * `system-prompt/change`，监听器抛错时异常会从 `release()` 冒出来，裸调用会让调用方停在
 * 「新层已挂、旧层已撤但仍指着死句柄」的状态。
 */
function releasePrevious(input: { previous: Seal | null; onReleaseError?: (error: unknown) => void }): void {
  if (input.previous === null || input.previous.release === null) return
  try {
    // 走一次性释放：`agent/disposed` 可能在本轮落地途中已经放过同一个句柄。
    releaseOnce(input.previous.release)
  } catch (error) {
    input.onReleaseError?.(error)
  }
}
