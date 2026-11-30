/**
 * `unknown` 收窄工具，全仓库唯一一份。客户端与服务端共用是安全的：不依赖任何运行环境
 * （不读 `node:fs`、不碰 DOM），只是类型收窄，不会把宿主侧依赖拖进 client bundle。
 */

/**
 * 把 `unknown` 收成可索引记录；数组与非对象拒绝——数组也能取字符串键，但它不是记录，
 * 放行会让下游把列表当成对象处理。也不用 `as` 断言转型：断言不做运行时校验，输入是任意
 * JSON 时会把形状错误带到使用点才炸。
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** 读一个字符串字段；缺失、来源非记录或类型不符一律 `null`。 */
export function readString(source: Record<string, unknown> | null, key: string): string | null {
  if (source === null) return null
  const value = source[key]
  return typeof value === 'string' ? value : null
}

/**
 * 读一个函数字段；缺失、来源非记录或不是函数一律 `null`。
 * 参数取 `unknown`（既接受任意值，也接受已收窄的记录）；返回类型刻意是 `unknown[]` 而非
 * `never[]`——`never` 不接受任何实参，会让每个调用点都要先断言一次。
 */
export function readFunction(
  source: unknown,
  key: string,
): ((...args: unknown[]) => unknown) | null {
  const record = asRecord(source)
  if (record === null) return null
  const value = record[key]
  return typeof value === 'function' ? (value as (...args: unknown[]) => unknown) : null
}
