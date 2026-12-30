import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import { defineConfig, type UserConfig } from 'tsdown'

/**
 * 两个构建目标：
 * - **hostTarget**：`src/index.ts` → `lib/index.js`（ESM，node）。
 * - **clientTarget**：`src/client/index.tsx` → `lib/client.js`（CJS，browser，`__ModuleLoader__` 包装）。
 *
 * client 包装、外部化与 CSS 申报的契约见 `docs/design.md` §8.2。
 *
 * `Object.defineProperty(exports, Symbol.toStringTag, ...)` 由 rolldown 自己为 CJS 输出加上，
 * **不要**手写：重复写一次会让它在产物里出现两遍。
 */

const PLUGIN_ID = '@dotdance/dsh-skill-scope'

const PLUGIN_ROOT = fileURLToPath(new URL('.', import.meta.url))

const CLIENT_NEVER_BUNDLE = [
  '@deepseek-ai/dsh-client-ui-primitives/client',
] as const

/** 一份 CSS Module 的编译结果：压缩后的样式文本与类名映射。 */
interface CompiledCssModule {
  css: string
  classes: Record<string, string>
}

/** 按文件缓存编译结果，保证 meta 申报的样式文本与虚拟模块导出的类名来自同一次编译。 */
const compiledCssModules = new Map<string, CompiledCssModule>()

/** 编译一个 CSS Module 文件。 */
function compileCssModule(filePath: string): CompiledCssModule {
  const cached = compiledCssModules.get(filePath)
  if (cached !== undefined) return cached
  const code = readFileSync(filePath)
  const result = transform({
    filename: filePath,
    code,
    cssModules: { pattern: '[hash]_[local]' },
    minify: true,
  })
  // `transform()` 的返回类型把 `exports` 声明成 `void | CSSModuleExports`：lightningcss 的
  // .d.ts 是为「只有开了 cssModules 才有 exports」这层语义留的余地，却没有用重载表达它。
  // 我们**确实**开了 `cssModules`，所以运行期必然是对象。这里显式收窄并抛错，
  // 而不是用类型断言把它按下去——这样类型系统还能守住 `entry.name` 这一层。
  const moduleExports = result.exports
  if (moduleExports === undefined) {
    throw new Error(`lightningcss 没有为 ${filePath} 生成 CSS Module exports`)
  }
  // 每个值是 `{ name, composes, isReferenced }`；只取 `name`。
  const classes: Record<string, string> = {}
  for (const [local, entry] of Object.entries(moduleExports)) {
    classes[local] = entry.name
  }
  const compiled = { css: result.code.toString(), classes }
  compiledCssModules.set(filePath, compiled)
  return compiled
}

/** 收集 `src/client` 下全部 CSS Module 的包内路径与编译后样式文本。 */
function clientStylesheets(): Array<{ path: string; css: string }> {
  const dir = join(PLUGIN_ROOT, 'src/client')
  const stylesheets: Array<{ path: string; css: string }> = []
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.module.css')) continue
    const filePath = join(entry.parentPath, entry.name)
    const path = relative(PLUGIN_ROOT, filePath).split(sep).join('/')
    stylesheets.push({ path, css: compileCssModule(filePath).css })
  }
  return stylesheets.sort((a, b) => a.path.localeCompare(b.path))
}

function stylesheetMetaSource(): string {
  const entries = clientStylesheets().map(({ path, css }) =>
    `${JSON.stringify(path)}:{text:()=>${JSON.stringify(css)}}`)
  return `meta:()=>({stylesheets:{${entries.join(',')}}})`
}

/**
 * CSS Module → 虚拟模块插件。
 *
 * **为什么自己写而不是用 `@tsdown/css`**：那个包不在本仓库的依赖白名单里。
 * 这里只做读文件、`lightningcss.transform` 和导出类名映射；样式文本的申报契约见
 * `docs/design.md` §8.2。
 *
 * **虚拟 id 必须以 `.css` 之外的字符结尾。** tsdown 在没有装 `@tsdown/css` 时会挂一个
 * `tsdown:css-guard` 插件，它的 transform 过滤器是 `/\.(?:css|less|sass|scss|styl|stylus)$/`，
 * 命中就**无条件抛错**（`build-KEepWO_k.mjs:639-650`）。这个过滤器只看**模块 id**，不看内容，
 * 所以哪怕我们的 `load` 已经返回了 JS，只要 id 还以 `.module.css` 结尾，构建就会失败。
 * 解决办法是给虚拟 id 的末尾补一个 `?dsh-css-module` 查询串，让过滤器失配。
 */
function cssModulesPlugin(): {
  name: string
  resolveId(source: string, importer: string | undefined): string | null
  load(id: string): string | null
} {
  /** 虚拟 id 前缀；用它区分「我们的虚拟模块」与真实文件。 */
  const VIRTUAL_PREFIX = '\0dsh-css-module:'

  /** 虚拟 id 的后缀查询串，用途见上：让 tsdown 的 css-guard 过滤器失配。 */
  const VIRTUAL_SUFFIX = '?dsh-css-module'

  return {
    name: 'dsh-skill-scope:css-modules',
    resolveId(source, importer) {
      // 任何 `*.module.css` 都接（组件目前只 import `./styles.module.css`，
      // 但把条件放宽到后缀可以避免以后加文件时忘记改这里）。
      if (!source.endsWith('.module.css')) return null
      if (!source.startsWith('.') || importer === undefined) {
        return `${VIRTUAL_PREFIX}${source}${VIRTUAL_SUFFIX}`
      }
      const base = importer.split('/').slice(0, -1).join('/')
      return `${VIRTUAL_PREFIX}${base}/${source.slice(2)}${VIRTUAL_SUFFIX}`
    },
    load(id) {
      if (!id.startsWith(VIRTUAL_PREFIX)) return null
      const rawPath = id.slice(VIRTUAL_PREFIX.length)
      const filePath = rawPath.endsWith(VIRTUAL_SUFFIX)
        ? rawPath.slice(0, -VIRTUAL_SUFFIX.length)
        : rawPath
      const { classes } = compileCssModule(filePath)
      return `export default ${JSON.stringify(classes)};\n`
    },
  }
}

/**
 * Host 目标。**保持 Phase A/B 的原样**（entry/outDir/format/platform 一字未改），
 * 只把它从默认导出挪进数组——两个目标必须一起返回，否则 `pnpm run build` 只会出一个产物。
 */
const hostTarget: UserConfig = {
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
}

/**
 * Client 目标。
 *
 * `entry` 用 `{ client: 'src/client/index.tsx' }`（对象形式）而不是数组：
 * `outputOptions.entryFileNames` 固定成 `client.js`，而 `package.json` 的
 * `exports["./client"] = "./lib/client.js"` 必须**逐字**命中它。
 *
 * `fixedExtension: false` 是必须的：默认行为会给 CJS 产物加 `.cjs` 后缀，
 * 那样产物会变成 `lib/client.cjs`，与 `exports` 和 `dsh.client` 的期望都不符。
 */
const clientTarget: UserConfig = {
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2024',
  dts: false,
  clean: false,
  sourcemap: true,
  fixedExtension: false,
  // 必须用 CLIENT_NEVER_BUNDLE（构建期指令），不要拿 package.json 的 external 来推。
  deps: { neverBundle: [...CLIENT_NEVER_BUNDLE] },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: "${PLUGIN_ID}", factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: `return module.exports; }, ${stylesheetMetaSource()} });`,
  },
  plugins: [cssModulesPlugin()],
}

export default defineConfig([hostTarget, clientTarget])
