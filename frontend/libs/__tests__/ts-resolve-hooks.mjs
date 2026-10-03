// 測試用的模組解析 hook（不引入任何測試框架或轉譯工具）。
//
// Node 以 --experimental-strip-types 直接執行 .ts，但不會替沒有副檔名的相對路徑補上 .ts，
// 也不認得 tsconfig 的 `@/` 別名。這裡只補這兩件事，其餘交回 Node 預設解析。
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const candidates = ['.ts', '.tsx', path.sep + 'index.ts']

export async function resolve(specifier, context, nextResolve) {
  let target = null
  if (specifier.startsWith('@/')) {
    target = path.join(projectRoot, specifier.slice(2))
  } else if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    context.parentURL?.startsWith('file:') &&
    path.extname(specifier) === ''
  ) {
    target = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier)
  }
  if (target !== null) {
    for (const suffix of candidates) {
      if (existsSync(target + suffix)) return nextResolve(pathToFileURL(target + suffix).href, context)
    }
  }
  return nextResolve(specifier, context)
}
