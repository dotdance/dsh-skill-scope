import type { SkillDefinition, SkillLookupOptions, SkillRegistry, SkillSummary } from '@deepseek-ai/dsh-skill'
import {
  rememberProvider,
  SHADOW_PROVIDER_PREFIX,
  type SkillSnapshotSummary,
  type SkillsServiceLike,
} from '../inventory/skills.ts'
import { asRecord, readFunction } from '../shared/unknown.ts'
import { shadowInvocation } from './skills.ts'

/**
 * 远端 get 每次都会重新发现整个目录。只有确认来源在父层时，才可延迟到手动调用时读正文。
 * layers.peek 是宿主内部接口，缺失或结构变化时回退到完整 get，保留 Agent 自有定义。
 */
export function isInheritedSummary(registry: unknown, scope: unknown, summary: SkillSnapshotSummary): boolean {
  if (typeof summary['provider'] !== 'string' || typeof summary['description'] !== 'string'
    || typeof summary['source'] !== 'string' || !readFunction(registry, 'registerProvider')) return false
  try {
    const layers = asRecord(registry)?.['layers']
    const peek = readFunction(layers, 'peek')
    if (!peek) return false
    const layer = peek.call(layers, scope)
    if (layer === undefined) return true
    const runtime = asRecord(layer)?.['runtime']
    const providers = asRecord(layer)?.['providers']
    const get = readFunction(providers, 'get')
    return runtime instanceof Map && !runtime.has(summary['name']) && get !== null
      && get.call(providers, summary['provider']) === undefined
  } catch {
    return false
  }
}

type Catalog = { rows: Map<string, SkillSummary>; complete: boolean }
export type Registry = Pick<SkillRegistry, 'registerProvider' | 'get' | 'snapshot'>

type Entry = SkillSummary | SkillDefinition

interface Group {
  entries: Map<string, Entry>
  invalidate(): void
  dispose(): void
}

/**
 * 宿主按 scope + cwd 缓存本地目录。内部只检查模型权限，读取原件时则只跳过本 Agent 的
 * 遮蔽 provider。这两种视图不能污染正常目录，也不能命中正常目录的缓存。
 * 仅在单次读取的接收者上隔离缓存，scope 的身份编号仍由原注册表分配。
 */
function isolatedView<T extends object>(registry: T): T {
  const scopeId = readFunction(registry, 'scopeId')
  if (!(asRecord(registry)?.['collectCache'] instanceof Map) || !scopeId) return registry
  return Object.create(registry, {
    collectCache: { value: new Map() },
    scopeId: { value: scopeId.bind(registry) },
  }) as T
}

/** 定向补查共用一次宿主发现结果。仅绑定本批 get，复验和其他请求仍走原服务。 */
export async function lookupBatch<T extends SkillsServiceLike>(registry: T, lookup: object): Promise<T | null> {
  const collect = readFunction(registry, 'collect')
  const get = readFunction(registry, 'get')
  if (!collect || !get || !(asRecord(registry)?.['collectCache'] instanceof Map)) return registry
  const result = asRecord(await collect.call(registry, lookup))
  if (result?.['cacheable'] !== true || !(result['entries'] instanceof Map)) return null
  const reader = Object.create(registry, { collect: { value: async () => result } })
  return Object.create(registry, { get: { value: get.bind(reader) } }) as T
}

export class ShadowProviders {
  private readonly groups = new Map<string, Group>()
  private registering = false

  /** 宿主每次写入同步发送一次通知，嵌套的额外变更不能被一并吞掉。 */
  consumeRegistrationNotice(): boolean {
    const own = this.registering
    this.registering = false
    return own
  }

  private write<T>(operation: () => T): T {
    this.registering = true
    try {
      return operation()
    } finally {
      this.registering = false
    }
  }
  // 宿主拒绝失效通知时恢复原映射，让上层保留的句柄仍然能重试。
  private update(group: Group, name: string, next?: Entry): void {
    const previous = group.entries.get(name)
    if (next) group.entries.set(name, next)
    else group.entries.delete(name)
    try {
      this.write(group.invalidate)
    } catch (error) {
      if (previous) group.entries.set(name, previous)
      else group.entries.delete(name)
      throw error
    }
  }

  private readonly catalogs = new WeakMap<object, Promise<Catalog>>()
  private readonly modelReads = new WeakSet<object>()
  private readonly originalReads = new WeakSet<object>()

  /** 与外部查询隔离，避免内部扫描为了手动调用权限再次遍历所有来源。 */
  forRound<T extends SkillsServiceLike>(registry: T, lookup: object): T {
    const view = isolatedView(registry)
    if (view !== registry || asRecord(lookup)?.['host'] !== undefined) this.modelReads.add(lookup)
    return view
  }

  // 让宿主按它自己的作用域链解析同名项。不同安装副本的 scopeParents 并不共享。
  private originalOptions(options: SkillLookupOptions, scope: object) {
    const lookup = { ...options, scope }
    this.originalReads.add(lookup)
    return lookup
  }

  private async catalog(registry: Registry, scope: object, options: SkillLookupOptions): Promise<Catalog> {
    let pending = this.catalogs.get(options)
    if (!pending) {
      pending = isolatedView(registry).snapshot(this.originalOptions(options, scope))
        .then(({ skills, complete }) => ({ rows: new Map(skills.map(row => [row.name, row])), complete }))
        .catch(() => ({ rows: new Map<string, SkillSummary>(), complete: false }))
      this.catalogs.set(options, pending)
    }
    return pending
  }

  register(
    registry: Registry,
    scope: object,
    definition: Entry,
  ): () => void {
    const key = SHADOW_PROVIDER_PREFIX + definition.provider
    let group = this.groups.get(key)
    if (group === undefined) {
      const entries = new Map([[definition.name, definition]])
      let invalidate = (): void => {}
      const dispose = this.write(() => registry.registerProvider((control) => {
        invalidate = control.invalidate
        return {
          name: key,
          list: async (options) => {
            if (this.originalReads.has(options)) return []
            if (this.groups.keys().next().value === key) this.catalogs.delete(options)
            const items = [...entries.values()]
            // 同一目录也可能新增优先级更高的原件，外部读取必须重新解析权限。
            const upstream = !this.modelReads.has(options)
              ? await this.catalog(registry, scope, options) : undefined
            const candidates = items.map(definition => {
              const { content: _, ...original } = definition as SkillDefinition
              const summary = upstream ? upstream.rows.get(definition.name) : original
              // 原件缺失时仍保留占位，禁止自动与手动调用。优先于同层 runtime (250)。
              const invocation = shadowInvocation(summary ? summary.invocation : { userInvocable: false })
              if (summary) rememberProvider(invocation, summary.provider)
              return { ...(summary ?? original), invocation, provider: key, rank: -Number.MAX_VALUE, locator: definition.name }
            })
            return { candidates, complete: upstream?.complete ?? true }
          },
          get: async ({ name }, options) => {
            if (!entries.has(name)) return undefined
            const fresh = await isolatedView(registry).get(name, this.originalOptions(options, scope))
            if (!fresh) return undefined
            return { ...fresh, invocation: shadowInvocation(fresh.invocation) }
          },
        }
      }))
      group = { entries, dispose, invalidate }
      this.groups.set(key, group)
    } else {
      this.update(group, definition.name, definition)
    }
    return () => {
      if (group.entries.get(definition.name) !== definition) return
      if (group.entries.size === 1) {
        group.dispose()
        this.groups.delete(key)
      } else {
        this.update(group, definition.name)
      }
    }
  }
}
