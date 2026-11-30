import type { SkillsServiceLike } from '../inventory/skills.ts'

/** 把完整定义复制进 Agent 作用域所需的 skill 查询面。 */
export interface ShadowSkillsFace extends SkillsServiceLike {
  get(name: string, options: { scope: unknown; cwd?: string }): Promise<Record<string, unknown> | undefined>
}

/** 在宿主 Agent 自己选定的作用域里注册 runtime skill。 */
export interface ScopedSkillsFace {
  register(skill: Record<string, unknown>, agent?: unknown): () => void
}

export interface ApplySkillShadowInput {
  skills: ShadowSkillsFace
  scoped: ScopedSkillsFace
  cwd: string | null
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
  /** 宿主 Agent 身份：所有作用域敏感的调用都靠它定位到层。 */
  scopeOf?: unknown
}

export interface ApplySkillShadowResult {
  /** 本轮结束时的封条集合（调用方据此覆盖状态）。 */
  applied: Map<string, () => void>
  registered: string[]
  released: string[]
}

type ShadowDefinition = { name: string; definition: Record<string, unknown> }

/**
 * 逐名维护 model-hidden 副本（封条）。
 *
 * 1. **释放的唯一理由是策略解除**：名字离开 `denied` 才撕封条。
 * 2. **清单变短不减封条**：`present` 只判断「现在能不能注册」，变短不能让已有封条失效。
 * 3. **不按「快照里没有」释放**：封条本身就是 agent 层的一条 runtime skill，宿主 `snapshot()`
 *    按名字去重、最近层胜出，留下的正是封条行，判据永不成立。后果：原件被删而策略仍禁用时封条
 *    一直留着，用户仍可 `/name` 点名调用那份副本，改策略即释放。
 *
 * 代价不对称是支点：多贴一张≈0，少贴一张等于该 skill 重新可被模型自动调用，拿不准时必须继续贴着。
 */
export async function applySkillShadow(input: ApplySkillShadowInput): Promise<ApplySkillShadowResult> {
  return await input.serial(async () => {
    const scope = input.scopeOf ?? input.agent
    const denied = new Set(input.denied)
    const present = new Set(input.present)
    const applied = new Map(input.applied)
    const registered: string[] = []
    const released: string[] = []

    const release = (name: string): void => {
      const dispose = applied.get(name)
      if (dispose === undefined) return
      try {
        // 这里**不**走 `releaseOnce`：那条路先登记后调用，抛错后下次会被去重跳过，于是「这次没
        // 放掉」被记成放掉了，留在 `applied` 里重试的语义就作废。逐名释放自己记账。
        dispose()
      } catch (error) {
        // 释放失败 = 封条还在：既不从 `applied` 删（删了会重复注册、被宿主静默吞掉），也不记成已释放。
        input.logger.warn(`dsh-skill-scope: 释放 skill「${name}」的遮蔽失败，下轮重试：${String(error)}`)
        return
      }
      applied.delete(name)
      released.push(name)
    }

    // ── 1. 策略解除：唯一确定的释放理由。
    for (const name of [...applied.keys()]) {
      if (!denied.has(name)) release(name)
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
        // 空 cwd 时省略字段：空串会被解析成进程当前目录。
        definition = await input.skills.get(name, { scope, ...(input.cwd === null ? {} : { cwd: input.cwd }) })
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
      try {
        const snapshot = await input.skills.snapshot({ scope, ...(input.cwd === null ? {} : { cwd: input.cwd }) })
        const hidden = new Set(applied.keys())
        const exposed = snapshot.skills
          .filter((row) => hidden.has(row.name) && row.invocation?.['modelInvocable'] !== false)
          .map((row) => row.name)
        if (exposed.length > 0) {
          input.logger.warn(
            `dsh-skill-scope: 以下 skill 遮蔽未生效（疑似被同层先到先得顶掉，已保留其余 ${applied.size - exposed.length} 项）：${exposed.join(', ')}`,
          )
        }
      } catch (error) {
        input.logger.warn(`dsh-skill-scope: skill shadow 复验失败：${String(error)}`)
      }
    }

    return { applied, registered, released }
  })
}

/** 忠实复制原定义，只改 `invocation`：模型不可调用，用户仍可 `/name` 点名。 */
function registerShadow(scoped: ScopedSkillsFace, item: ShadowDefinition, scope: unknown): () => void {
  const invocation = readInvocation(item.definition)
  return scoped.register(
    {
      ...item.definition,
      invocation: {
        ...invocation,
        modelInvocable: false,
        userInvocable: invocation?.['userInvocable'] !== false,
      },
    },
    scope,
  )
}

function readInvocation(definition: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = definition['invocation']
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  return raw as Record<string, unknown>
}
