import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recoverTypedDataAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { AgentServiceError } from '../agent-service.ts'
import { agentPolicyTypedData, normalizePolicy, policyHash } from '../agent-policy.ts'
import { ApiError } from '../api/errors.ts'
import { CREATE_STEPS, POLICY_STEPS, REVOKE_STEPS, createMandate, exportSignedRevoke, retireMandateKey, revokeMandate, revokeScriptCommand, stopMandate, submitPolicy } from '../mandate-flow.ts'
import { delegateAcceptanceTypedData, mandateHash, revokeMandateTypedData, spendingMandateTypedData } from '../mandate.ts'
import { FlowError } from '../onchain.ts'

// 流程以假的代理服務、假的 Gateway、假的錢包跑完整遍（單元測試；不是與真實服務的整合驗收）。
const CHAIN_ID = 84532
const VAULT = '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5'
const PROVIDER = '0x00000000000000000000000000000000000000C3'
const NOW = 1_800_000_000

const notFound = (code) => new ApiError({ kind: 'http', status: 404, code })

function stepRecorder() {
  const log = []
  const states = {}
  return {
    log,
    states,
    ctx: {
      step: async (key, fn) => {
        log.push(`start:${key}`)
        try {
          const out = await fn()
          states[key] = 'done'
          log.push(`done:${key}`)
          return out
        } catch (e) {
          states[key] = 'failed'
          log.push(`failed:${key}`)
          throw e
        }
      },
      mark: (key, state, detail) => {
        states[key] = state
        log.push(`mark:${key}:${state}${detail ? `:${detail}` : ''}`)
      },
      detail: () => {},
      tx: (key, hash) => log.push(`tx:${key}:${hash}`),
    },
  }
}

function makeWorld(over = {}) {
  const owner = privateKeyToAccount(generatePrivateKey())
  const signed = []
  const world = {
    owner,
    signed,
    calls: [],
    mandates: new Map(),
    policies: new Map(), // hash → [GatewayPolicy]
    relays: new Map(),
    retired: [],
    relayScript: ['QUEUED', 'SENT', 'CONFIRMED'],
    registerOnConfirm: true,
    revokeOnConfirm: true,
    prepareOverride: null,
    registerError: null,
  }
  Object.assign(world, over)

  const deps = {
    chainId: CHAIN_ID,
    vault: VAULT,
    owner: owner.address,
    sleep: async () => {},
    pollMs: 1,
    relayTimeoutMs: 50,
    syncTimeoutMs: 20,
    nowSec: async () => NOW,
    sign: async (td) => {
      signed.push(td.primaryType)
      return owner.signTypedData(td)
    },
    agent: {
      async prepareMandate(request) {
        world.calls.push('prepare')
        const delegate = privateKeyToAccount(generatePrivateKey())
        const fields = {
          owner: owner.address,
          delegate: delegate.address,
          maxPerLock: request.maxPerLock.toString(),
          totalCap: request.totalCap.toString(),
          validAfter: request.validAfter,
          expiresAt: request.expiresAt,
          registerBy: request.registerBy,
          salt: `0x${'ab'.repeat(32)}`,
          ...(world.prepareOverride?.mandate ?? {}),
        }
        const hash = mandateHash(CHAIN_ID, VAULT, fields)
        const delegateSignature = await delegate.signTypedData(delegateAcceptanceTypedData(CHAIN_ID, VAULT, hash))
        world.prepared = { mandate: fields, mandateHash: hash, delegateSignature, ...(world.prepareOverride?.top ?? {}) }
        return world.prepared
      },
      async retireMandate(hash) {
        world.calls.push(`retire:${hash}`)
        if (world.retireError) throw world.retireError
        world.retired.push(hash)
      },
    },
    gateway: {
      async registerMandate(body) {
        world.calls.push('register')
        if (world.registerError) throw world.registerError
        world.registerBody = body
        const hash = mandateHash(CHAIN_ID, VAULT, body.mandate)
        const id = '00000000-0000-4000-8000-000000000001'
        world.relays.set(id, { script: [...world.relayScript], kind: 'MANDATE_REGISTER', hash })
        return { mandateHash: hash, relayId: id, status: 'QUEUED', txHash: null, alreadyRegistered: false, alreadyRevoked: false, replay: false }
      },
      async revokeMandate(body) {
        world.calls.push('revoke')
        world.revokeBody = body
        const hash = mandateHash(CHAIN_ID, VAULT, body.mandate)
        const id = '00000000-0000-4000-8000-000000000002'
        world.relays.set(id, { script: [...world.relayScript], kind: 'MANDATE_REVOKE', hash })
        return { mandateHash: hash, relayId: id, status: 'QUEUED', txHash: null, alreadyRegistered: false, alreadyRevoked: false, replay: false }
      },
      async fetchRelay(id) {
        const r = world.relays.get(id)
        const status = r.script.length > 1 ? r.script.shift() : r.script[0]
        if (status === 'CONFIRMED') {
          if (r.kind === 'MANDATE_REGISTER' && world.registerOnConfirm) world.mandates.set(r.hash, { registered: true, revokedAt: null })
          if (r.kind === 'MANDATE_REVOKE' && world.revokeOnConfirm) world.mandates.set(r.hash, { registered: world.mandates.get(r.hash)?.registered ?? false, revokedAt: NOW + 5 })
        }
        return { id, kind: r.kind, status, txHash: status === 'CONFIRMED' ? `0x${'99'.repeat(32)}` : null, lastError: status === 'FAILED' ? 'reverted' : null }
      },
      async fetchMandate(hash) {
        world.calls.push('fetchMandate')
        const m = world.mandates.get(hash)
        if (!m) throw notFound(40406)
        return { mandateHash: hash, registered: m.registered, revokedAt: m.revokedAt }
      },
      async fetchPolicy(hash, version) {
        const list = world.policies.get(hash)
        if (!list || list.length === 0) throw notFound(40407)
        if (version !== undefined) {
          const found = list.find((p) => p.version === version)
          if (!found) throw notFound(40407)
          return found
        }
        return world.readBackOverride ?? list[list.length - 1]
      },
      async uploadPolicy(body) {
        world.calls.push('uploadPolicy')
        world.uploaded = body
        const p = normalizePolicy(body.policy)
        const list = world.policies.get(p.mandateHash) ?? []
        const expected = list.length + 1
        if (p.version !== expected) throw new ApiError({ kind: 'http', status: 409, code: 40914, expected })
        const hash = policyHash(p)
        list.push({ mandateHash: p.mandateHash, version: p.version, issuedAt: p.issuedAt, policyHash: hash, policy: p, signature: body.signature })
        world.policies.set(p.mandateHash, list)
        return { mandateHash: p.mandateHash, version: p.version, policyHash: hash }
      },
    },
  }
  return { world, deps }
}

const REQUEST = { maxPerLock: BigInt(1_000_000), totalCap: BigInt(5_000_000), validAfter: NOW, expiresAt: NOW + 7 * 86400, registerBy: NOW + 3600 }

// ── 建立 ────────────────────────────────────────────────────────────────────

test('建立：prepare → 核對 → 簽 SpendingMandate → 登記 → 代送確認 → 鏡像同步；各步驟分開標示', async () => {
  const { world, deps } = makeWorld()
  const rec = stepRecorder()
  const out = await createMandate(deps, rec.ctx, REQUEST)
  assert.equal(out.synced, true)
  assert.equal(out.mandateHash, world.prepared.mandateHash)
  assert.deepEqual(world.signed, ['SpendingMandate'], '只簽一次，而且是 SpendingMandate')
  assert.deepEqual(world.calls.filter((c) => !c.startsWith('fetch')), ['prepare', 'register'])
  // 送出的內容：兩份簽名；擁有者簽名還原回擁有者；欄位是十進位字串
  const body = world.registerBody
  assert.equal(body.delegateSignature, world.prepared.delegateSignature)
  assert.equal(await recoverTypedDataAddress({ ...spendingMandateTypedData(CHAIN_ID, VAULT, body.mandate), signature: body.ownerSignature }), world.owner.address)
  assert.equal(body.mandate.totalCap, '5000000')
  assert.equal(typeof body.mandate.validAfter, 'string')
  // 步驟順序與狀態：請求送出、交易確認、已同步是三個獨立步驟
  const order = rec.log.filter((l) => l.startsWith('done:') || l.startsWith('mark:')).map((l) => l.split(':').slice(0, 2).join(':'))
  assert.deepEqual(order, ['done:prepare', 'done:sign', 'done:send', 'done:confirm', 'mark:sync'])
  assert.deepEqual(Object.keys(rec.states).sort(), [...CREATE_STEPS].sort())
  assert.ok(rec.log.includes(`tx:confirm:0x${'99'.repeat(32)}`), '代送的交易雜湊記在確認步驟')
})

test('建立：代理服務擅自改動金額（或擁有者、雜湊、委派簽名）→ 不簽名、不送 Gateway', async () => {
  const cases = [
    { mandate: { totalCap: '9000000' } },
    { mandate: { owner: '0x0000000000000000000000000000000000000001' } },
    { top: { mandateHash: `0x${'11'.repeat(32)}` } },
    { top: { delegateSignature: `0x${'22'.repeat(65)}` } },
  ]
  for (const over of cases) {
    const { world, deps } = makeWorld({ prepareOverride: over })
    const rec = stepRecorder()
    await assert.rejects(() => createMandate(deps, rec.ctx, REQUEST), FlowError, JSON.stringify(over))
    assert.deepEqual(world.signed, [], '沒有簽名')
    assert.ok(!world.calls.includes('register'), '沒有送出登記')
    assert.equal(rec.states.prepare, 'failed')
  }
})

test('建立：代理服務的錯誤轉成可顯示的說明（too_many_prepared）', async () => {
  const { deps } = makeWorld()
  deps.agent.prepareMandate = async () => {
    throw new AgentServiceError('http', { status: 409, code: 'too_many_prepared' })
  }
  await assert.rejects(() => createMandate(deps, stepRecorder().ctx, REQUEST), (e) => e instanceof FlowError && e.message.length > 0 && !/too_many_prepared/.test(e.message))
})

test('建立：Gateway 拒絕登記（例如 40057）→ 失敗，錯誤原樣交給畫面；沒有等待確認', async () => {
  const { world, deps } = makeWorld({ registerError: new ApiError({ kind: 'http', status: 400, code: 40057, reason: 'register_by_too_soon' }) })
  const rec = stepRecorder()
  await assert.rejects(() => createMandate(deps, rec.ctx, REQUEST), (e) => e instanceof ApiError && e.code === 40057)
  assert.equal(rec.states.send, 'failed')
  assert.ok(!rec.log.includes('start:confirm'))
  assert.deepEqual(world.signed, ['SpendingMandate'])
})

test('建立：鏈上已登記（relayId 為 null）→ 略過等待確認，直接等鏡像', async () => {
  const { world, deps } = makeWorld()
  deps.gateway.registerMandate = async (body) => {
    const hash = mandateHash(CHAIN_ID, VAULT, body.mandate)
    world.mandates.set(hash, { registered: true, revokedAt: null })
    return { mandateHash: hash, relayId: null, status: 'CONFIRMED', txHash: null, alreadyRegistered: true, alreadyRevoked: false, replay: false }
  }
  const rec = stepRecorder()
  const out = await createMandate(deps, rec.ctx, REQUEST)
  assert.equal(out.synced, true)
  assert.equal(rec.states.confirm, 'skipped')
})

test('建立：代送失敗（FAILED）→ 拋出，說明含原因；不會當成已登記', async () => {
  const { deps } = makeWorld({ relayScript: ['QUEUED', 'FAILED'] })
  const rec = stepRecorder()
  await assert.rejects(() => createMandate(deps, rec.ctx, REQUEST), (e) => e instanceof FlowError && /reverted/.test(e.message))
  assert.equal(rec.states.confirm, 'failed')
  assert.equal(rec.states.sync, undefined)
})

test('建立：代送等不到確認（逾時）→ 拋出「不要重複送出」；交易確認後鏡像還沒同步 → 標為等待中，不是失敗', async () => {
  const stuck = makeWorld({ relayScript: ['QUEUED'] })
  await assert.rejects(() => createMandate(stuck.deps, stepRecorder().ctx, REQUEST), (e) => e instanceof FlowError)

  const slow = makeWorld({ registerOnConfirm: false })
  const rec = stepRecorder()
  const out = await createMandate(slow.deps, rec.ctx, REQUEST)
  assert.equal(out.synced, false)
  assert.equal(rec.states.confirm, 'done')
  assert.equal(rec.states.sync, 'pending')
})

// ── 政策 ────────────────────────────────────────────────────────────────────

const HASH = `0x${'22'.repeat(32)}`
const INPUT = {
  allowedProviders: [PROVIDER],
  maxIssuedPerHour: 20,
  maxIssuedPerProviderPerHour: 5,
  agent: { maxPricePerCall: '1000000', maxCallsPerDay: 100, threshold: { maxCapPerCredential: '5000000' } },
}

test('政策：第一份版本是 1（讀不到現行政策），簽 AgentPolicy 後上傳並讀回確認雜湊', async () => {
  const { world, deps } = makeWorld()
  const rec = stepRecorder()
  const out = await submitPolicy(deps, rec.ctx, { mandateHash: HASH, input: INPUT })
  assert.equal(out.version, 1)
  assert.equal(out.verified, true)
  assert.deepEqual(world.signed, ['AgentPolicy'])
  assert.equal(world.uploaded.policy.version, 1)
  assert.equal(world.uploaded.policy.owner, world.owner.address)
  assert.equal(out.policyHash, policyHash(world.uploaded.policy))
  // 簽名涵蓋的是正規化後的文件，還原回擁有者
  const td = agentPolicyTypedData(CHAIN_ID, VAULT, world.uploaded.policy)
  assert.equal(await recoverTypedDataAddress({ ...td, signature: world.uploaded.signature }), world.owner.address)
  assert.deepEqual(Object.keys(rec.states).sort(), [...POLICY_STEPS].sort())
})

test('政策：版本 = 現行版本 + 1', async () => {
  const { world, deps } = makeWorld()
  await submitPolicy(deps, stepRecorder().ctx, { mandateHash: HASH, input: INPUT })
  const second = await submitPolicy(deps, stepRecorder().ctx, { mandateHash: HASH, input: { ...INPUT, maxIssuedPerHour: 10 } })
  assert.equal(second.version, 2)
  assert.equal(world.uploaded.policy.version, 2)
})

test('政策：上傳時版本衝突（40914）→ 錯誤交給畫面（帶 expected）；沒有當成成功', async () => {
  const { world, deps } = makeWorld()
  await submitPolicy(deps, stepRecorder().ctx, { mandateHash: HASH, input: INPUT })
  const realFetch = deps.gateway.fetchPolicy
  // 讀到的版本落後（另一個分頁剛上傳了新版）
  deps.gateway.fetchPolicy = async (h, v) => {
    if (v === undefined && world.stale) throw notFound(40407)
    return realFetch(h, v)
  }
  world.stale = true
  const rec = stepRecorder()
  await assert.rejects(() => submitPolicy(deps, rec.ctx, { mandateHash: HASH, input: INPUT }), (e) => e instanceof ApiError && e.code === 40914 && e.expected === 2)
  assert.equal(rec.states.send, 'failed')
})

test('政策：讀回的雜湊與剛簽的不同 → 拋出，不當成生效', async () => {
  const { world, deps } = makeWorld()
  await submitPolicy(deps, stepRecorder().ctx, { mandateHash: HASH, input: INPUT })
  // 上傳之後讀回的是另一份雜湊
  const realUpload = deps.gateway.uploadPolicy
  deps.gateway.uploadPolicy = async (body) => {
    const out = await realUpload(body)
    world.readBackOverride = { mandateHash: HASH, version: 2, issuedAt: NOW, policyHash: `0x${'00'.repeat(32)}`, policy: {}, signature: null }
    return out
  }
  const rec = stepRecorder()
  await assert.rejects(() => submitPolicy(deps, rec.ctx, { mandateHash: HASH, input: INPUT }), FlowError)
  assert.equal(rec.states.verify, 'failed')
})

test('政策：內容不合法（供應商地址壞掉）→ 在簽名前拒絕', async () => {
  const { world, deps } = makeWorld()
  await assert.rejects(() => submitPolicy(deps, stepRecorder().ctx, { mandateHash: HASH, input: { ...INPUT, allowedProviders: ['0x1234'] } }), FlowError)
  assert.deepEqual(world.signed, [])
})

test('緊急停用：簽下一版（現行 + 1），允許清單清空，其餘設定沿用', async () => {
  const { world, deps } = makeWorld()
  await submitPolicy(deps, stepRecorder().ctx, { mandateHash: HASH, input: { ...INPUT, maxIssuedPerHour: 7, agent: { ...INPUT.agent, maxCallsPerDay: 33 } } })
  const out = await stopMandate(deps, stepRecorder().ctx, { mandateHash: HASH })
  assert.equal(out.version, 2)
  assert.deepEqual(world.uploaded.policy.allowedProviders, [])
  assert.equal(world.uploaded.policy.maxIssuedPerHour, 7)
  assert.equal(world.uploaded.policy.agent.maxCallsPerDay, 33)
  assert.deepEqual(world.signed, ['AgentPolicy', 'AgentPolicy'])
})

test('緊急停用：沒有現行政策 → 拒絕（本來就不會自主付款），沒有簽名', async () => {
  const { world, deps } = makeWorld()
  await assert.rejects(() => stopMandate(deps, stepRecorder().ctx, { mandateHash: HASH }), FlowError)
  assert.deepEqual(world.signed, [])
})

// ── 撤銷 ────────────────────────────────────────────────────────────────────

async function createdWorld(over) {
  const w = makeWorld(over)
  const created = await createMandate(w.deps, stepRecorder().ctx, REQUEST)
  w.world.signed.length = 0
  w.world.calls.length = 0
  return { ...w, created, fields: w.world.prepared.mandate }
}

test('撤銷：簽 RevokeMandate → 代送 → 確認 → 鏡像撤銷時間 → 銷毀委派金鑰（順序固定）', async () => {
  const { world, deps, created, fields } = await createdWorld()
  const rec = stepRecorder()
  const out = await revokeMandate(deps, rec.ctx, { mandate: fields, mandateHash: created.mandateHash })
  assert.deepEqual(out, { synced: true, retired: true })
  assert.deepEqual(world.signed, ['RevokeMandate'])
  assert.deepEqual(world.retired, [created.mandateHash])
  assert.ok(world.calls.indexOf('revoke') < world.calls.indexOf(`retire:${created.mandateHash}`), '先撤銷、再銷毀金鑰')
  assert.equal(await recoverTypedDataAddress({ ...revokeMandateTypedData(CHAIN_ID, VAULT, world.revokeBody.mandate), signature: world.revokeBody.ownerSignature }), world.owner.address)
  assert.deepEqual(Object.keys(rec.states).sort(), [...REVOKE_STEPS].sort())
})

test('撤銷：鏡像還沒同步 → 不銷毀金鑰（鏈上可能還沒撤銷成功），標為等待中', async () => {
  const { world, deps, created, fields } = await createdWorld({ revokeOnConfirm: false })
  const rec = stepRecorder()
  const out = await revokeMandate(deps, rec.ctx, { mandate: fields, mandateHash: created.mandateHash })
  assert.deepEqual(out, { synced: false, retired: false })
  assert.deepEqual(world.retired, [])
  assert.equal(rec.states.sync, 'pending')
})

test('撤銷：銷毀金鑰失敗（代理服務停機）→ 撤銷已在鏈上生效，錯誤交給畫面；之後可單獨再銷毀', async () => {
  const { world, deps, created, fields } = await createdWorld({ retireError: new AgentServiceError('network') })
  const rec = stepRecorder()
  await assert.rejects(() => revokeMandate(deps, rec.ctx, { mandate: fields, mandateHash: created.mandateHash }), FlowError)
  assert.equal(rec.states.sync, 'done')
  assert.equal(rec.states.retire, 'failed')
  world.retireError = null
  await retireMandateKey(deps, created.mandateHash)
  assert.deepEqual(world.retired, [created.mandateHash])
})

test('撤銷：欄位與編號對不上、擁有者不是目前的錢包 → 不簽名', async () => {
  const { world, deps, created, fields } = await createdWorld()
  await assert.rejects(() => revokeMandate(deps, stepRecorder().ctx, { mandate: { ...fields, totalCap: '9' }, mandateHash: created.mandateHash }), FlowError)
  await assert.rejects(() => revokeMandate({ ...deps, owner: '0x0000000000000000000000000000000000000001' }, stepRecorder().ctx, { mandate: fields, mandateHash: created.mandateHash }), FlowError)
  assert.deepEqual(world.signed, [])
})

test('撤銷：未登記的草稿也能撤銷（Gateway 的鏡像只有撤銷時間）', async () => {
  const w = makeWorld()
  const rec0 = stepRecorder()
  // 只 prepare，不登記
  const prepared = await w.deps.agent.prepareMandate(REQUEST)
  const out = await revokeMandate(w.deps, rec0.ctx, { mandate: prepared.mandate, mandateHash: prepared.mandateHash })
  assert.equal(out.retired, true)
  assert.deepEqual(w.world.signed, ['RevokeMandate'])
})

test('撤銷：擁有者自己送（ownTx）→ 不簽 RevokeMandate、不呼叫 Gateway 代送；交易確認後同樣等鏡像並銷毀金鑰', async () => {
  const { world, deps, created, fields } = await createdWorld()
  let sentWire = null
  const rec = stepRecorder()
  const out = await revokeMandate(deps, rec.ctx, {
    mandate: fields,
    mandateHash: created.mandateHash,
    ownTx: async (wire) => {
      sentWire = wire
      world.mandates.set(created.mandateHash, { registered: true, revokedAt: NOW + 9 })
      return { txHash: `0x${'77'.repeat(32)}` }
    },
  })
  assert.deepEqual(out, { synced: true, retired: true })
  assert.deepEqual(world.signed, [])
  assert.ok(!world.calls.includes('revoke'))
  assert.equal(sentWire.totalCap, '5000000')
  assert.ok(rec.log.includes(`tx:send:0x${'77'.repeat(32)}`))
})

test('匯出簽好的撤銷：檔案含委託欄位與簽名，簽名還原回擁有者；指令不含任何秘密', async () => {
  const { world, deps, created, fields } = await createdWorld()
  const ex = await exportSignedRevoke(deps, { mandate: fields, mandateHash: created.mandateHash })
  assert.equal(ex.version, 'settle402-revoke-mandate-v1')
  assert.equal(ex.mandateHash, created.mandateHash)
  assert.equal(ex.vault, VAULT)
  assert.equal(await recoverTypedDataAddress({ ...revokeMandateTypedData(CHAIN_ID, VAULT, ex.mandate), signature: ex.ownerSignature }), world.owner.address)
  // scripts/revoke-mandate.js 的 parseMandate 接受 { mandate: {...} } 形式
  assert.deepEqual(Object.keys(ex.mandate).sort(), ['delegate', 'expiresAt', 'maxPerLock', 'owner', 'registerBy', 'salt', 'totalCap', 'validAfter'])
  const cmd = revokeScriptCommand('revoke.json', ex)
  assert.match(cmd, /^RELAYER_KEY=<key> node scripts\/revoke-mandate\.js --rpc <rpc-url> --vault 0x/)
  assert.ok(cmd.includes(ex.ownerSignature))
  await assert.rejects(() => exportSignedRevoke(deps, { mandate: { ...fields, totalCap: '1' }, mandateHash: created.mandateHash }), FlowError)
})
