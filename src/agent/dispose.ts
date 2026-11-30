/**
 * 一次性释放器：同一个 disposer 只真正调用一次。
 *
 * 要解决的事实（2026-11-29 第十四轮复审发现）：`agent/disposed` 会在**本轮落地途中**到达
 * ——`scoped.register(...)` / `restrict(...)` / `prompt.section(...)` 分别派发
 * `skills/change`、`tools/change`、`system-prompt/change`，宿主的监听器在同一个同步段里
 * 认出「这个 Agent 已经走了」并当场卸载，于是
 * `releaseState` 放掉**上一轮**的全部句柄并清空状态（不是说这几个方法自己发
 * `agent/disposed`）。
 * 落地调用返回后，晚到分支又会遍历「本轮结果」（其中包含上一轮的句柄，逐名维护下
 * `result.applied` 是承接旧 Map 的）再放一遍 ⇒ 同一个宿主 disposer 被调用两次。
 *
 * 为什么在调用侧收敛：当前两代宿主的 disposer 都自带一次性守卫（`ctx.effect` 返回的
 * 包装有 epoch 守卫，第二次调用直接返回 —— 宿主 cordis 4.2.0-alpha.2 与项目依赖 4.1.0
 * 同形），所以重复释放**目前**是 no-op。但那是宿主实现的细节，不是本插件能依赖的契约：
 * `dsh-system-prompt` 的段落 undo 是 `registrations.splice(registrations.indexOf(registration), 1)`
 * （`dsh-system-prompt/lib/index.js:492`），第二次调用 `indexOf` 得 `-1`，会删掉同层
 * 最后一项。我们自己数一次，代价是一张 WeakSet。
 *
 * 键是函数对象本身：同一 disposer 换一层包装就会变成新键，所以调用方必须直接把宿主
 * 返回的那个函数传进来。插件层面五个调用点都这样：`hooks.ts` 的 `releaseOne`、`mcp.ts`
 * 的 `releasePrevious`、`prompt.ts` 的三处（半注册回滚 / 组闭包 / `releasePrevious`）。
 *
 * `skills.ts` 里 `applySkillShadow` 的逐名 `release(name)` **有意不走这里**：它承诺
 * 「释放失败就留在 `applied` 里下一轮重试」，而本模块是先登记后调用 ⇒ 第二次进来会被
 * 去重跳过，失败被记成成功。那条路径自己用 `applied` 记账。
 */
const releasedDisposers = new WeakSet<() => void>()

/**
 * 释放 `dispose`；同一函数第二次进来直接返回。
 *
 * **先登记、后调用**：`dispose()` 抛错时这个句柄已被记账，后续再进也不会重试。这是
 * 有意的——重复释放本来就该是 no-op，而「这次没放掉」由调用方自己记账重试
 * （`skills.ts` 的 `release(name)` 就把失败的名字留在 `applied` 里，下一轮再放）。
 */
export function releaseOnce(dispose: () => void): void {
  if (releasedDisposers.has(dispose)) return
  releasedDisposers.add(dispose)
  dispose()
}
