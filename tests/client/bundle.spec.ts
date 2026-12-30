import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * client bundle 契约：手工复刻的 `lib/client.js` 能被宿主消费。
 *
 * 产物是 CJS，首行就是 `window.__ModuleLoader__.load(...)`；直接 `import` 它等于让单测依赖
 * 「必须先跑构建」这一外部状态（`vitest.config.ts` 没有 `globalSetup` 去跑构建）。所以改为读
 * 文本 + 执行包装器：差别只在加载方式，断言强度不降——id、factory、require 调用、`apply`/`inject`
 * 导出与样式 meta 申报都钉住。
 */

const BUNDLE_PATH = fileURLToPath(new URL('../../lib/client.js', import.meta.url))

/**
 * 模块 id 必须等于已发布的包名：宿主按 loader 条目的 `name` 查客户端 bundle，客户端再用同一
 * 字符串查模块表并执行工厂（`dsh-client-modules/lib/client.js` 的 `makeRequire` → `factories`）。
 * 两边不一致时工厂永不执行，插件在 GUI 里完全无痕。
 */
const BUNDLE_ID = '@dotdance/dsh-skill-scope'
/** 样式表在包内的路径键：宿主 `DocumentStyles` 按「所有者包名 + 包内路径」识别一份样式。 */
const STYLESHEET_PATH = 'src/client/styles.module.css'

/** 模块清单 `meta` 申报的样式描述符（宿主契约的最小结构面）。 */
interface StylesheetDescriptor {
  readonly text: (context: { asset(reference: string): string }) => string
}

/** `window.__ModuleLoader__.load` 收到的注册项。 */
interface ModuleSpec {
  readonly id: string
  readonly factory: (require: (id: string) => unknown) => unknown
  readonly meta?: () => { readonly stylesheets?: Readonly<Record<string, StylesheetDescriptor>> }
}

/** 读产物文本；产物不存在时给出可自助修复的报错。 */
function readBundle(): string {
  try {
    return readFileSync(BUNDLE_PATH, 'utf8')
  } catch {
    throw new Error(`未找到 client 产物：${BUNDLE_PATH}。请先运行 \`pnpm run build\`。`)
  }
}

/** 用受控的 `require` 执行 factory，收集它触发的模块请求；`registered` 是 `load` 收到的 spec。 */
function loadBundle(source: string): {
  registered: ModuleSpec[]
  requested: string[]
  exports: Array<Record<string, unknown>>
} {
  const registered: ModuleSpec[] = []
  const requested: string[] = []
  const load = (spec: ModuleSpec): void => {
    registered.push(spec)
  }
  // 最小 CommonJS 宿主：`window` 提供 ModuleLoader，`require` 记录请求并返回惰性替身
  // （这些包不在本仓库 node_modules 里，不真解析）。
  const require = (id: string): unknown => {
    requested.push(id)
    return new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'default') return () => null
          if (key === '__esModule') return true
          return () => null
        },
      },
    )
  }
  const factory = new Function('window', 'require', 'document', 'module', 'exports', source)
  const module = { exports: {} as unknown }
  factory({ __ModuleLoader__: { load } }, require, undefined, module, module.exports)

  /*
   * 必须真的执行一次 factory：`load({ id, factory })` 只是**登记**，模块的 `require(...)` 写在
   * factory 体里，只有宿主调用 `factory(require)` 才发生。只调 `load` 的话 `requested` 永远是空的。
   */
  const exports: Array<Record<string, unknown>> = []
  for (const spec of registered) exports.push(spec.factory(require) as Record<string, unknown>)
  return { registered, requested, exports }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('client bundle contract (design 8.2)', () => {
  it('registers itself through window.__ModuleLoader__.load with the exact id', () => {
    const { registered } = loadBundle(readBundle())

    expect(registered.map((r) => r.id)).toEqual([BUNDLE_ID])
  })

  it('starts with the pinned wrapper banner', () => {
    const head = readBundle().slice(0, 200)

    expect(head.startsWith('window.__ModuleLoader__.load({')).toBe(true)
    expect(head).toContain(`id: "${BUNDLE_ID}"`)
  })

  it('exposes apply and inject from the factory exports', () => {
    const exported = loadBundle(readBundle()).exports[0]
    expect(typeof exported?.['apply']).toBe('function')
    expect(Array.isArray(exported?.['inject'])).toBe(true)
  })

  it('requests the externals the plugin actually imports', () => {
    const { requested } = loadBundle(readBundle())

    expect(requested).toContain('@deepseek-ai/dsh-client-ui-primitives/client')
    expect(requested).toContain('react')
    expect(requested).toContain('react/jsx-runtime')
  })

  // external 的每一项都必须是本产物**真的 require 了**的东西，且不得是 baseline 种子模块
  // （后者由宿主 shell 提供）。本插件三项请求全在 baseline 内 → 清单必须为空。
  it('declares no client external beyond the platform baseline', () => {
    const manifest = require('../../package.json') as {
      dsh?: { client?: { external?: string[] } }
    }
    const external = manifest.dsh?.client?.external ?? []

    /*
     * baseline 种子表（`dsh-web-frontend` 产物内），版本相关。含动态立即装载的插件包
     * （`ui-slots`/`ui-primitives`/`ui-dockkit`）：它们不在静态种子表里，但对插件而言同样是
     * 「宿主提供、不写 external」。`ui-primitives` 写 `/client` 子路径，loader 的
     * `stripClientSuffix` 会把它归一成包 id。
     */
    const BASELINE = new Set([
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/client',
      '@deepseek-ai/cordis',
      'zod',
      '@tanstack/react-virtual',
      '@deepseek-ai/dsh-client-store',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-ui-primitives/client',
      '@deepseek-ai/dsh-client-ui-dockkit',
    ])

    for (const name of external) {
      expect(
        BASELINE.has(name),
        `dsh.client.external 不应声明 baseline 种子模块 ${name}（由宿主 shell 提供）`,
      ).toBe(false)
      expect(
        loadBundle(readBundle()).requested,
        `dsh.client.external 声明的 ${name} 必须在产物里真的有 require`,
      ).toContain(name)
    }
  })

  // 清空 `neverBundle` 后 rolldown 会解析到 `tsconfig.json` 的 `paths` 测试替身，把它的源码整个
  // 打进产物。这种缺陷构建、类型检查全部通过。这里钉两条：替身源码不得进产物；baseline 模块请求
  // 必须都以 require 形式留下。
  it('never leaks the test stub into the shipped bundle', () => {
    const source = readBundle()

    expect(source).not.toContain('tests/support/stubs')
    expect(source).not.toContain('测试替身')

    // 反向确认：该包必须以 require 形式交给运行期，而不是被内联。
    expect(loadBundle(source).requested).toContain('@deepseek-ai/dsh-client-ui-primitives/client')
  })

  it('declares the compiled CSS module through the module meta factory', () => {
    const source = readBundle()

    expect(source).not.toContain('data-plugin-css')

    const { registered } = loadBundle(source)
    const spec = registered[0]
    expect(spec?.meta).toBeTypeOf('function')

    const descriptor = spec?.meta?.().stylesheets?.[STYLESHEET_PATH]
    expect(descriptor).toBeDefined()
    const css = descriptor?.text({ asset: (reference) => reference }) ?? ''
    expect(css).toMatch(/_panel\s*\{/)
  })

  /*
   * `styles.X` 在 CSS 里没有 `.X` 时，CSS Modules 编成 `undefined`，元素渲染出来没有类名——视觉上
   * 表现为「样式没生效」，而构建、类型检查与既有断言全部通过。这里把用法名（编译后形如
   * `styles_module_default.<name>`）与进 CSS 的类名都抽出来做集合包含检查。
   */
  it('has a CSS class for every styles.* reference in the bundle', () => {
    const source = readBundle()

    // 用法：编译后所有 `styles.X` 都写成 `styles_module_default.X`。
    const used = new Set<string>()
    for (const match of source.matchAll(/styles_module_default\.([A-Za-z_$][\w$]*)/g)) {
      if (match[1] !== undefined) used.add(match[1])
    }
    /*
     * 类名：映射表的值形如 `"p4Fk8G_card"`，取 `_` 之后那一段。哈希来自 lightningcss 的 `[hash]`，
     * 取决于构建时的绝对路径（换 checkout 目录就变），可能含 `-` 或前导 `_`，所以不猜字符集：
     * 用非贪婪的 `.+?` 吃到最后一个 `_` 之前，再要求局部名以标识符字符开头。
     */
    const defined = new Set<string>()
    for (const match of source.matchAll(/"(.+?)_([A-Za-z_$][\w$]*)"/g)) {
      if (match[2] !== undefined) defined.add(match[2])
    }

    // 两个集合都非空，否则正则会静默失配、这条用例变成永远通过的假绿。
    expect(used.size).toBeGreaterThan(0)
    expect(defined.size).toBeGreaterThan(0)

    const missing = [...used].filter((name) => !defined.has(name)).sort()
    expect(missing).toEqual([])
  })
})
