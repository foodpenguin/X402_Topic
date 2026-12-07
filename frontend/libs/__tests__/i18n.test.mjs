import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { encodeErrorResult, BaseError, ContractFunctionRevertedError } from 'viem'
import { EN } from '../../lang/en.ts'
import { LANG_BOOT_SCRIPT, setCurrentLang, t, tc, tn } from '../i18n.ts'
import { ApiError, buildHttpError, describeApiError } from '../api/errors.ts'
import { FlowError, flowErrorMessage } from '../onchain.ts'
import { relativeTime } from '../credentials.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const CJK = /[㐀-鿿]/
const noHeaders = { get: () => null }

after(() => setCurrentLang('zh-TW'))

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name !== '__tests__') sourceFiles(full, out)
    } else if (/\.tsx?$/.test(name) && !full.endsWith(path.join('lang', 'en.ts'))) out.push(full)
  }
  return out
}

/** 程式裡所有 t('…')、tc('context', '…')、tn('…') 的字面鍵 */
function translationKeys() {
  const keys = []
  for (const file of ['app', 'index_html', 'js', 'lang', 'libs'].flatMap((d) => sourceFiles(path.join(root, d)))) {
    const kind = file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind)
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['t', 'tc', 'tn'].includes(node.expression.text)) {
        const isContext = node.expression.text === 'tc'
        const arg = node.arguments[isContext ? 1 : 0]
        if (arg && ts.isStringLiteralLike(arg)) {
          const context = isContext && ts.isStringLiteralLike(node.arguments[0]) ? node.arguments[0].text : null
          const at = `${path.relative(root, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`
          keys.push({ key: arg.text, context, at })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return keys
}

const placeholders = (text) => (text.match(/\{\d+\}/g) ?? []).sort().join(',')

test('t：繁中原文、英文翻譯與參數代入', () => {
  setCurrentLang('zh-TW')
  assert.equal(t('共 {0} 筆', 3), '共 3 筆')
  setCurrentLang('en')
  assert.equal(t('共 {0} 筆', 3), '3 in total')
  assert.equal(t('沒有翻譯的句子 {0}', 'x'), '沒有翻譯的句子 x')
  assert.equal(t('第 {0} / {1} 頁 · 共 {2} 筆', 2, 5, 48), 'Page 2 of 5 · 48 in total')
})

test('tc：同一句中文依位置使用不同英文，查不到時退回一般翻譯', () => {
  setCurrentLang('en')
  assert.equal(t('鏈上退出'), 'On-chain exit')
  assert.equal(tc('inline', '鏈上退出'), 'on-chain exit')
  assert.equal(tc('nav', '供應商'), 'Provider')
  setCurrentLang('zh-TW')
  assert.equal(tc('inline', '鏈上退出'), '鏈上退出')
})

test('tn：夾在句子裡的元件依英文語序放置', () => {
  const link = createElement('a', { href: '/exit' }, 'X')
  setCurrentLang('zh-TW')
  assert.equal(renderToStaticMarkup(createElement('p', null, tn('Gateway 無法使用時，可改用{0}。', link))), '<p>Gateway 無法使用時，可改用<a href="/exit">X</a>。</p>')
  setCurrentLang('en')
  assert.equal(
    renderToStaticMarkup(createElement('p', null, tn('還不確定？先{0}任何地址的資料。', link))),
    '<p>Not sure yet? Look at any address in <a href="/exit">X</a> first.</p>'
  )
})

test('每個 t()／tc()／tn() 的鍵都有英文，且參數一致', () => {
  const keys = translationKeys()
  assert.ok(keys.length > 1000, `只找到 ${keys.length} 個鍵`)
  const missing = keys.filter(({ key, context }) => EN[key] === undefined && (context === null || EN[`${context}|${key}`] === undefined))
  assert.deepEqual(missing.map((k) => `${k.at} ${k.key}`), [])
  const mismatched = keys.filter(({ key, context }) => {
    const en = (context !== null ? EN[`${context}|${key}`] : undefined) ?? EN[key]
    return placeholders(en) !== placeholders(key)
  })
  assert.deepEqual(mismatched.map((k) => `${k.at} ${k.key}`), [])
})

test('英文字典沒有殘留中文或全形標點', () => {
  const bad = Object.entries(EN).filter(([, value]) => CJK.test(value) || /[：，。（）＋；、「」！？]/.test(value))
  assert.deepEqual(bad, [])
})

test('Gateway 錯誤：每個錯誤碼與狀態在英文介面都有英文訊息', () => {
  setCurrentLang('en')
  const source = readFileSync(path.join(root, 'libs/api/errors.ts'), 'utf8')
  const codes = [...source.matchAll(/^\s+(\d{5}): t\(/gm)].map((m) => Number(m[1]))
  assert.ok(codes.length >= 30)
  for (const code of codes) {
    const status = Math.floor(code / 100)
    const message = describeApiError(buildHttpError(status, { code, message: '原始訊息' }, noHeaders))
    assert.ok(message && !CJK.test(message), `${code}: ${message}`)
  }
  for (const status of [400, 404, 418, 429, 500, 503]) {
    const message = describeApiError(buildHttpError(status, {}, noHeaders))
    assert.ok(!CJK.test(message), `HTTP ${status}: ${message}`)
  }
  for (const kind of ['network', 'timeout', 'aborted', 'invalid_response', 'config']) {
    const message = describeApiError(new ApiError({ kind }))
    assert.ok(!CJK.test(message), `${kind}: ${message}`)
  }
  const limited = describeApiError(buildHttpError(429, {}, { get: (name) => (name.toLowerCase() === 'retry-after' ? '12' : null) }))
  assert.equal(limited, 'Too many requests; retrying automatically in 12 s')
})

test('錢包與合約錯誤：取消簽名、合約自訂錯誤在英文介面都有英文訊息', () => {
  setCurrentLang('en')
  assert.equal(flowErrorMessage({ code: 4001, message: 'User rejected the request.' }), 'You cancelled this in your wallet; no transaction was sent.')
  assert.equal(flowErrorMessage(new FlowError(t('請先連接錢包。'))), 'Connect a wallet first.')
  const source = readFileSync(path.join(root, 'libs/onchain.ts'), 'utf8')
  const names = [...source.matchAll(/^\s+(\w+__\w+): t\(/gm)].map((m) => m[1])
  assert.ok(names.length >= 15)
  for (const name of names) {
    const abi = [{ type: 'error', name, inputs: [] }]
    const revert = new ContractFunctionRevertedError({ abi, data: encodeErrorResult({ abi, errorName: name }), functionName: 'f' })
    const message = flowErrorMessage(new BaseError('reverted', { cause: revert }))
    assert.match(message, /^The contract rejected this transaction: /, name)
    assert.ok(!CJK.test(message), `${name}: ${message}`)
  }
  const limited = buildHttpError(429, {}, { get: (name) => (name.toLowerCase() === 'retry-after' ? '30' : null) })
  assert.equal(flowErrorMessage(limited), 'Too many requests; try again in 30 s')
  assert.equal(flowErrorMessage(buildHttpError(429, {}, noHeaders)), 'Too many requests; try again shortly')
  assert.equal(flowErrorMessage(new Error('x')), 'x')
  assert.equal(flowErrorMessage(null), 'An unexpected error occurred')
})

test('載入腳本：記住英文時先隱藏頁面並有逾時保護，繁中與無法讀取儲存空間時不隱藏', () => {
  const run = (localStorage) => {
    const attrs = new Set()
    const timers = []
    const documentElement = { setAttribute: (name) => attrs.add(name), removeAttribute: (name) => attrs.delete(name) }
    vm.runInNewContext(LANG_BOOT_SCRIPT, { localStorage, document: { documentElement }, setTimeout: (fn, ms) => timers.push({ fn, ms }) })
    return { attrs, timers }
  }
  const english = run({ getItem: () => 'en' })
  assert.deepEqual([...english.attrs], ['data-lang-pending'])
  assert.equal(english.timers[0].ms, 2500)
  english.timers[0].fn()
  assert.equal(english.attrs.size, 0)
  assert.equal(run({ getItem: () => 'zh-TW' }).attrs.size, 0)
  assert.equal(run({ getItem: () => null }).attrs.size, 0)
  const blocked = run({
    getItem: () => {
      throw new Error('blocked')
    },
  })
  assert.equal(blocked.attrs.size, 0)
})

test('相對時間依介面語言格式化', () => {
  setCurrentLang('en')
  assert.equal(relativeTime(1_000 - 7_200, 1_000), '2 hours ago')
  assert.equal(relativeTime(1_000 + 180, 1_000), 'in 3 minutes')
  setCurrentLang('zh-TW')
  assert.equal(relativeTime(1_000 - 7_200, 1_000), '2 小時前')
})
