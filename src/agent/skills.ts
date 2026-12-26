import { z } from 'zod'
import type { SkillLookup, SkillSnapshotSummary, SkillsServiceLike } from '../inventory/skills.ts'

const invocationSchema = z.record(z.string(), z.unknown())

/** 把完整定义复制进 Agent 作用域所需的 skill 查询面。 */
export interface ShadowSkillsFace extends SkillsServiceLike {
  get(name: string, options: Partial<SkillLookup>): Promise<Record<string, unknown> | undefined>
}

/** 在宿主 Agent 自己选定的作用域里注册 runtime skill。 */
export interface ScopedSkillsFace {
  register(skill: Record<string, unknown>, agent?: unknown): () => void
}

export interface ShadowVerification {
  /** 已有封条未变时，重试取得的完整快照也能验证隐藏效果。 */
  visibleOnRetry?: readonly string[]
  verifyPrevious?: boolean
  deferVerification?: (verify: () => Promise<void>) => void
  onVerify?: (snapshot: ReturnType<SkillsServiceLike['snapshot']>) => void
}

export interface ApplySkillShadowInput {
  skills: ShadowSkillsFace
  scoped: ScopedSkillsFace
  /** 本轮 `lookupOf` 的结果：三层 skill 查找共用同一份口径（scope/cwd/host/hostIsOnlyMachine/signal）。 */
  lookup: SkillLookup
  agent: unknown
  /** 策略要求关闭的名字（稳定侧）。**只有它决定释放**。 */
  denied: readonly string[]
  /** 本轮清单里出现的名字（易变侧）。只用于「现在能不能注册」，不影响释放。 */
  present: readonly string[]
  /** 已生效的封条：名字 → 该名字自己的释放函数。 */
  applied: ReadonlyMap<string, () => void>
  serial: <T>(operation: () => Promise<T>) => Promise<T>
  logger: { warn(message: string): void }
  /** 落地后回读复验（只警告，不回滚）。 */
  verifyStillVisible?: boolean
  verification?: ShadowVerification
  summaries?: ReadonlyMap<string, SkillSnapshotSummary>
  /** 异步读取定义后，原查找位置可能已经失效。 */
  canRegister?: () => boolean
}

export interface ApplySkillShadowResult {
  /** 本轮结束时的封条集合（调用方据此覆盖状态）。 */
  applied: Map<string, () => void>
  registered: string[]
  released: string[]
}

type ShadowDefinition = { name: string; definition: Record<string, unknown> }

export interface ShadowInvocation extends Record<string, unknown> {
  modelInvocable: false
  userInvocable: boolean
}

/** 旧注册表和当前注册表共用重试语义。只有成功释放才可从记录中移除。 */
export function releaseShadow(
  applied: Map<string, () => void>, name: string, logger: ApplySkillShadowInput['logger'],
): boolean {
  const dispose = applied.get(name)
  if (!dispose) return false
  try {
    // releaseOnce 在调用前去重，抛错后不能重试，因此此处直接调用。
    dispose()
    return applied.delete(name)
  } catch (error) {
    logger.warn(`dsh-skill-scope: 释放 skill「${name}」的遮蔽失败，下轮重试：${String(error)}`)
    return false
  }
}

/**
 * 逐名维护 model-hidden 副本（封条）。
 *
 * 1. **释放的唯一理由是策略解除**：名字离开 `denied` 才撕封条。
 * 2. **清单变短不减封条**：`present` 只判断「现在能不能注册」，变短不能让已有封条失效。
 * 3. **不按「快照里没有」释放**：封条本身就会在 agent 层提供同名 skill，宿主 `snapshot()`
 *    按名字去重、最近层胜出，留下的正是封条行，判据永不成立。后果：原件被删而策略仍禁用时封条
 *    一直留着。仅支持 register 的旧服务仍可手动调用副本，provider 路径则禁用手动调用。
 *
 * 代价不对称是支点：多贴一张≈0，少贴一张等于该 skill 重新可被模型自动调用，拿不准时必须继续贴着。
 */
export async function applySkillShadow(input: ApplySkillShadowInput): Promise<ApplySkillShadowResult> {
  return await input.serial(async () => {
    const scope = input.lookup.scope
    const denied = new Set(input.denied)
    const present = new Set(input.present)
    const applied = new Map(input.applied)
    const reportVisible = (visible: readonly string[]): void => {
      const exposed = visible.filter(name => applied.has(name))
      if (exposed.length > 0) {
        input.logger.warn(
          `dsh-skill-scope: 以下 skill 遮蔽未生效（疑似被同层先到先得顶掉，已保留其余 ${applied.size - exposed.length} 项）：${exposed.join(', ')}`,
        )
      }
    }
    // 上一次写入欠下的复验必须先核对旧封条，本轮可能还会增删其他名字。
    const previous = input.verification?.verifyPrevious ? input.verification.visibleOnRetry : undefined
    if (previous) reportVisible(previous)
    const registered: string[] = []
    const released: string[] = []

    // ── 1. 策略解除：唯一确定的释放理由。
    for (const name of [...applied.keys()]) {
      if (!denied.has(name) && releaseShadow(applied, name, input.logger)) released.push(name)
    }

    // ── 2. 补注册：策略要求 + 清单里有 + 还没遮蔽。
    // **两段式，不能写回逐名交错。** 宿主的 `register()` 每落一条 runtime skill 都会
    // `invalidateCache()`：`revision += 1` 并 `collectCache.clear()`，而 `collect()` 的缓存键含
    // `revision`，于是「取一条 → 立刻注册一条」让下一次 `get()` 必然 miss、重扫所有 skill 根。
    // N 个封条 = N 次全盘扫描，这段压在宿主 `announce()` 会 await 的 `agent/created` 里，拖住新建会话。
    const pending: ShadowDefinition[] = []
    for (const name of input.denied) {
      if (applied.has(name) || !present.has(name)) continue
      let definition: Record<string, unknown> | undefined
      try {
        // 查找参数整份来自 `lookupOf`：空 cwd 已被省略，不会解析成进程当前目录。
        definition = input.summaries?.get(name) ?? await input.skills.get(name, input.lookup)
      } catch (error) {
        input.logger.warn(`dsh-skill-scope: 读取 skill「${name}」的定义失败，本轮跳过它：${String(error)}`)
        continue
      }
      if (definition === undefined) {
        // 清单说它存在、注册表却给不出定义：留待下一轮，**不动其他封条**。
        input.logger.warn(`dsh-skill-scope: 无法遮蔽 skill「${name}」：注册表中找不到它的定义`)
        continue
      }
      pending.push({ name, definition })
    }
    if (pending.length > 0 && input.canRegister?.() === false) return { applied, registered, released }
    for (const item of pending) {
      try {
        applied.set(item.name, registerShadow(input.scoped, item, scope))
        registered.push(item.name)
      } catch (error) {
        input.logger.warn(
          `dsh-skill-scope: 注册 skill「${item.name}」的遮蔽失败，已保留其余 ${applied.size} 项：${String(error)}`,
        )
      }
    }

    if (input.verifyStillVisible === true && applied.size > 0) {
      const unchanged = registered.length === 0 && released.length === 0
      const verify = async (): Promise<void> => {
        try {
          // 只要写过宿主，就必须另取注册后的新快照，不能复用写入前的清单。
          let visible = unchanged ? input.verification?.visibleOnRetry : undefined
          if (visible === undefined) {
            const snapshot = input.skills.snapshot(input.lookup)
            input.verification?.onVerify?.(snapshot)
            const result = await snapshot
            if (result.complete !== true) {
              input.logger.warn('dsh-skill-scope: skill shadow 复验失败：清单不完整，保留已有遮蔽')
              return
            }
            visible = result.skills
              .filter((row) => row.invocation?.['modelInvocable'] !== false)
              .map((row) => row.name)
          }
          reportVisible(visible)
        } catch (error) {
          input.logger.warn(`dsh-skill-scope: skill shadow 复验失败：${String(error)}`)
        }
      }
      if (!unchanged || !previous) {
        const defer = input.verification?.deferVerification
        if (defer && (!unchanged || !input.verification?.visibleOnRetry)) defer(verify)
        else await verify()
      }
    }

    return { applied, registered, released }
  })
}

/** 忠实复制原定义，只改 `invocation`：模型不可调用，用户仍可 `/name` 点名。 */
function registerShadow(scoped: ScopedSkillsFace, item: ShadowDefinition, scope: unknown): () => void {
  return scoped.register({ ...item.definition, invocation: shadowInvocation(item.definition['invocation']) }, scope)
}

export function shadowInvocation(raw: unknown): ShadowInvocation {
  const parsed = invocationSchema.safeParse(raw)
  const invocation = parsed.success ? parsed.data : {}
  return { ...invocation, modelInvocable: false, userInvocable: invocation['userInvocable'] !== false }
}
