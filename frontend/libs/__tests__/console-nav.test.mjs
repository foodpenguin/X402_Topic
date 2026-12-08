import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PROVIDER_HOME, PROVIDER_REGISTER, USER_HOME, resolveConsoleHome, startHref, visibleNavGroups } from '../console-nav.ts'

const account = { group: '帳戶', items: [{ href: '/dashboard' }, { href: '/approvals' }] }
const funds = { group: '資金', items: [{ href: '/deposit' }] }
const provider = { group: '供應商', items: [{ href: '/provider-dashboard' }, { href: '/provider-dashboard/evidence' }, { href: '/provider-dashboard/integration' }, { href: '/provider-dashboard/settings' }] }
const become = { href: '/provider-dashboard/settings', label: '成為供應商' }
const groups = [account, funds, provider]

test('主控台首頁：沒有身分或錢包沒連線時顯示選身分頁', () => {
  for (const lookup of ['loading', 'provider', 'none', 'unknown']) {
    assert.deepEqual(resolveConsoleHome({ role: null, connected: true, provider: lookup }), { kind: 'choose' })
    assert.deepEqual(resolveConsoleHome({ role: 'user', connected: false, provider: lookup }), { kind: 'choose' })
    assert.deepEqual(resolveConsoleHome({ role: 'provider', connected: false, provider: lookup }), { kind: 'choose' })
  }
})

test('主控台首頁：使用者身分直接到總覽，不需要供應商判斷', () => {
  for (const lookup of ['loading', 'provider', 'none', 'unknown']) {
    assert.deepEqual(resolveConsoleHome({ role: 'user', connected: true, provider: lookup }), { kind: 'go', href: USER_HOME })
  }
})

test('主控台首頁：供應商身分依判斷結果到收益總覽或註冊頁，判斷中先等待，失敗時不猜', () => {
  assert.deepEqual(resolveConsoleHome({ role: 'provider', connected: true, provider: 'provider' }), { kind: 'go', href: PROVIDER_HOME })
  assert.deepEqual(resolveConsoleHome({ role: 'provider', connected: true, provider: 'none' }), { kind: 'go', href: PROVIDER_REGISTER })
  assert.deepEqual(resolveConsoleHome({ role: 'provider', connected: true, provider: 'loading' }), { kind: 'pending' })
  assert.deepEqual(resolveConsoleHome({ role: 'provider', connected: true, provider: 'unknown' }), { kind: 'choose' })
  assert.equal(PROVIDER_HOME, '/provider-dashboard')
  assert.equal(PROVIDER_REGISTER, '/provider-dashboard/settings')
  assert.equal(USER_HOME, '/dashboard')
})

test('入口頁的開始按鈕：供應商只有確定未註冊時才到註冊頁', () => {
  assert.equal(startHref('user', 'none'), '/dashboard')
  assert.equal(startHref('provider', 'provider'), '/provider-dashboard')
  assert.equal(startHref('provider', 'none'), '/provider-dashboard/settings')
  assert.equal(startHref('provider', 'loading'), '/provider-dashboard')
  assert.equal(startHref('provider', 'unknown'), '/provider-dashboard')
})

test('側欄：是供應商 → 完整的供應商群組，維持在最後', () => {
  assert.deepEqual(visibleNavGroups(groups, become, 'provider', 'user'), [account, funds, provider])
  assert.deepEqual(visibleNavGroups(groups, become, 'provider', null), [account, funds, provider])
})

test('側欄：不是供應商 → 供應商群組只剩「成為供應商」一項', () => {
  const shown = visibleNavGroups(groups, become, 'none', 'user')
  assert.equal(shown.length, 3)
  assert.equal(shown[2].group, '供應商')
  assert.deepEqual(shown[2].items, [become])
  // 不改動原本的群組
  assert.equal(provider.items.length, 4)
})

test('側欄：還不知道或查詢失敗時不顯示供應商群組（避免閃動）', () => {
  assert.deepEqual(visibleNavGroups(groups, become, 'loading', 'provider'), [account, funds])
  assert.deepEqual(visibleNavGroups(groups, become, 'unknown', 'user'), [account, funds])
})

test('側欄：入口選了供應商身分時，供應商群組排在最前面', () => {
  assert.deepEqual(visibleNavGroups(groups, become, 'provider', 'provider'), [provider, account, funds])
  const none = visibleNavGroups(groups, become, 'none', 'provider')
  assert.equal(none[0].group, '供應商')
  assert.deepEqual(none[0].items, [become])
  assert.deepEqual(visibleNavGroups(groups, become, 'loading', 'provider'), [account, funds])
})
