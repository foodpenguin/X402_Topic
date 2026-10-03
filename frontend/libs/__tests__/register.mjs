// 測試用：註冊模組解析 hook，讓 node 能直接載入專案的 .ts 原始碼（見 ts-resolve-hooks.mjs）。
import { register } from 'node:module'

register('./ts-resolve-hooks.mjs', import.meta.url)
