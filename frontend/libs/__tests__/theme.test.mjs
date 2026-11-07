import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { THEME_BOOT_SCRIPT } from '../theme.ts'

test('深色模式的開機腳本只套用記住的選擇，其他情況交給系統設定', () => {
  const run = (localStorage) => {
    const attrs = new Map()
    const documentElement = { setAttribute: (name, value) => attrs.set(name, value) }
    vm.runInNewContext(THEME_BOOT_SCRIPT, { localStorage, document: { documentElement } })
    return attrs
  }
  assert.equal(run({ getItem: () => 'dark' }).get('data-theme'), 'dark')
  assert.equal(run({ getItem: () => 'light' }).get('data-theme'), 'light')
  // 沒有選過或值不認得時不設定屬性，由 prefers-color-scheme 決定
  assert.equal(run({ getItem: () => null }).size, 0)
  assert.equal(run({ getItem: () => 'sepia' }).size, 0)
  // 讀不到 localStorage（例如被封鎖）時不能讓頁面出錯
  const blocked = run({
    getItem: () => {
      throw new Error('blocked')
    },
  })
  assert.equal(blocked.size, 0)
})
