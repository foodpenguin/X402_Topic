import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EVIDENCE_EXPORT_VERSION,
  EVIDENCE_VERSION,
  EvidenceFormatError,
  EvidenceStoreUnavailableError,
  buildEvidenceRows,
  checkEvidence,
  createMemoryEvidenceStorage,
  evidenceEntryCount,
  exportAll,
  exportOne,
  exportStamp,
  lastAttemptKey,
  lastSyncKey,
  listOwnerEvidence,
  mergeEvidence,
  openEvidenceStorage,
  openIndexedDbEvidenceStorage,
  EVIDENCE_DB_NAME,
  syncEvidence,
} from '../agent-evidence-store.ts'
import { evidenceBundleHash, verifyEvidenceBundleHash } from '../agent-evidence-hash.ts'

// 證據的 JSON 格式見 Backend/agent-service/src/payments/service.js 的 credentialEvidence。
// 沒有 fake-indexeddb（不新增依賴），所以：同步與合併的邏輯用記憶體儲存測，IndexedDB 的轉接層用下面手寫的最小替身測。

const OWNER = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'
const ID_A = '8f14e45f-ceea-4e67-9a2b-1d2c3b4a5f60'
const ID_B = '11111111-2222-4333-8444-555555555555'
const ID_C = `0x${'cd'.repeat(32)}`

function evidence(id, { owner = OWNER, vouchers = 1, receipts = 1, events = 0, extra = {} } = {}) {
  return {
    version: EVIDENCE_VERSION,
    generatedAt: '2026-12-02T12:00:00.000Z',
    macaroonId: id,
    macaroonIdHash: `0x${'ab'.repeat(32)}`,
    owner,
    provider: '0x00000000000000000000000000000000000000aa',
    state: 'active',
    calls: vouchers,
    cumulative: String(vouchers * 1000),
    expiresAt: '2026-12-09T12:00:00.000Z',
    credential: { x402Version: 2 },
    sessionKeyGrant: { signature: '0x01' },
    vouchers: Array.from({ length: vouchers }, (_, i) => ({ n: i + 1 })),
    receipts: Array.from({ length: receipts }, (_, i) => ({ n: i + 1 })),
    invalidReceipts: [],
    events: Array.from({ length: events }, (_, i) => ({ event: `e${i}` })),
    ...extra,
  }
}

const cred = (id, extra = {}) => ({
  macaroonId: id,
  macaroonIdHash: null,
  provider: '0x00000000000000000000000000000000000000aa',
  state: 'active',
  reason: null,
  strict: false,
  pricePerCall: '1',
  maxLock: '10',
  spent: '0',
  calls: 0,
  expiresAtMs: Date.parse('2026-12-09T12:00:00.000Z'),
  requestId: null,
  keyDestroyedAtMs: null,
  deactivatedAtMs: null,
  ...extra,
})

/** 組一個同步環境：server 是 id → 證據（或例外）的表，可在測試中途改 */
function makeServer(initial) {
  const state = { evidence: new Map(Object.entries(initial)), list: Object.keys(initial), calls: [], inFlight: 0, maxInFlight: 0 }
  return {
    state,
    listCredentials: async () => state.list.map((id) => cred(id)),
    fetchEvidence: async (id) => {
      state.calls.push(id)
      state.inFlight++
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
      await new Promise((r) => setTimeout(r, 1))
      state.inFlight--
      const v = state.evidence.get(id)
      if (v instanceof Error) throw v
      return v
    },
  }
}

const clock = (start = 1_000) => {
  let n = start
  return () => n++
}

// ── 證據的檢查與比較 ────────────────────────────────────────────────────────

test('evidenceEntryCount：憑證、授權、Voucher、Receipt、無效 Receipt 與事件都算一筆', () => {
  assert.equal(evidenceEntryCount(evidence(ID_A, { vouchers: 2, receipts: 3, events: 1 })), 2 + 3 + 1 + 1 + 1)
  assert.equal(evidenceEntryCount({ credential: null, sessionKeyGrant: null, vouchers: [], receipts: [], invalidReceipts: [{}], events: [] }), 1)
  assert.equal(evidenceEntryCount({}), 0)
})

test('checkEvidence：版本（v1 或 v2）與編號都對才收；編號可以是 UUID 或雜湊，大小寫不拘', () => {
  const ev = evidence(ID_A)
  assert.equal(checkEvidence(ev, ID_A), ev)
  assert.equal(checkEvidence(ev, ID_A.toUpperCase()), ev)
  assert.equal(checkEvidence(ev, ev.macaroonIdHash), ev)
  for (const bad of [null, [], 'x', { ...ev, version: 'settle402-agent-evidence-v3' }, { ...ev, version: undefined }, evidence(ID_B)]) {
    assert.throws(() => checkEvidence(bad, ID_A), EvidenceFormatError)
  }
})

test('mergeEvidence：沒有就新增；條目變多才覆蓋（保留第一次存入時間）；一樣多或較少都保留舊的', () => {
  const v1 = evidence(ID_A, { vouchers: 1, receipts: 1 })
  const created = mergeEvidence(null, ID_A, v1, 100)
  assert.equal(created.outcome, 'created')
  assert.deepEqual({ ...created.next, evidence: undefined }, { macaroonId: ID_A, owner: OWNER, entries: 4, firstSyncedAtMs: 100, syncedAtMs: 100, evidence: undefined, integrity: 'unverified' })

  const v2 = evidence(ID_A, { vouchers: 2, receipts: 2 })
  const updated = mergeEvidence(created.next, ID_A, v2, 200)
  assert.equal(updated.outcome, 'updated')
  assert.equal(updated.next.firstSyncedAtMs, 100)
  assert.equal(updated.next.syncedAtMs, 200)
  assert.equal(updated.next.entries, 6)

  // 內容不同但條目數一樣：不覆蓋（只增不刪、條目變多才換）
  const same = mergeEvidence(updated.next, ID_A, evidence(ID_A, { vouchers: 2, receipts: 2, extra: { state: 'expired' } }), 300)
  assert.deepEqual({ next: same.next, outcome: same.outcome }, { next: null, outcome: 'unchanged' })
  // 較少：本機的條目一律保留，並標示 regressed（紀錄只多了衝突與旗標，內容與條目數不變）
  const less = mergeEvidence(updated.next, ID_A, v1, 300)
  assert.equal(less.outcome, 'regressed')
  assert.equal(less.next.entries, 6)
  assert.equal(less.next.syncedAtMs, 200, '沒有新條目，不當成有新的證據存入')
  assert.equal(less.next.evidence.vouchers.length, 2)
  assert.equal(less.next.mergedLocally, true)
})

// ── 逐筆合併（營運方少給、改了本機已有的條目）──────────────────────────────

const PROVIDER = '0x00000000000000000000000000000000000000aa'

/** 依 credentialEvidence 的實際格式：Voucher 在 seq，Receipt 的序號在 receipt.seq；bundleHash 是真的 JCS 雜湊 */
function bundle({ vouchers = [1], receipts = [1], events = [], invalid = [], receiptTag = '', extra = {}, signHash = true } = {}) {
  const b = {
    version: EVIDENCE_VERSION,
    generatedAt: '2026-12-02T12:00:00.000Z',
    note: 'n',
    chainId: 84532,
    macaroonId: ID_A,
    macaroonIdHash: `0x${'ab'.repeat(32)}`,
    owner: OWNER,
    provider: PROVIDER,
    state: 'active',
    maxCap: '1000000',
    price: '1000',
    expiresAt: '2026-12-09T12:00:00.000Z',
    calls: vouchers.length,
    cumulative: String(vouchers.length * 1000),
    credential: { x402Version: 2 },
    sessionKey: '0x00000000000000000000000000000000000000bb',
    sessionKeyGrant: { signature: '0x01' },
    vouchers: vouchers.map((seq) => ({ seq: String(seq), method: 'GET', path: '/x', at: 1, voucher: { seq: String(seq) } })),
    receipts: receipts.map((seq) => ({ receipt: { seq: String(seq), tag: receiptTag }, signature: '0xaa' })),
    invalidReceipts: invalid,
    events: events.map((e, i) => ({ event: e, reason: null, seq: null, at: 100 + i })),
    ...extra,
  }
  if (signHash) b.bundleHash = evidenceBundleHash(b)
  return b
}

const syncOne = (storage, ev, now) => syncEvidence({ owner: OWNER, storage, listCredentials: async () => [cred(ID_A)], fetchEvidence: async () => ev, now })

test('逐筆合併：營運方丟掉一張 Receipt、同時多給兩個事件時，本機保留那張 Receipt、記下衝突並回報（舊版會整份換成新的，Receipt 就遺失）', async () => {
  const storage = createMemoryEvidenceStorage()
  const first = bundle({ vouchers: [1, 2], receipts: [1, 2], events: ['retired'] })
  await syncOne(storage, first, () => 1_000)
  assert.equal((await storage.get(ID_A)).entries, 2 + 2 + 1 + 1 + 1)

  // 新版：多了兩個事件（條目數 7 > 6，舊版的「條目變多才覆蓋」會直接換掉），但 seq 2 的 Receipt 不見了
  const tampered = bundle({ vouchers: [1, 2], receipts: [1], events: ['retired', 'key_destroyed', 'expired'] })
  const r = await syncOne(storage, tampered, () => 2_000)
  assert.deepEqual(r.regressed, [ID_A])
  assert.deepEqual(r.conflicted, [])
  assert.equal(r.updated, 1, '新的事件確實併進來了')

  const rec = await storage.get(ID_A)
  assert.deepEqual(rec.evidence.receipts.map((x) => x.receipt.seq), ['1', '2'], '本機已有的 Receipt 保留')
  assert.deepEqual(rec.evidence.events.map((e) => e.event), ['retired', 'key_destroyed', 'expired'], '營運方新給的事件併入')
  assert.equal(rec.mergedLocally, true)
  assert.deepEqual(rec.conflicts.map((c) => [c.section, c.key, c.kind]), [['receipts', 'seq 2', 'missing']])
  assert.equal(rec.entries, 2 + 2 + 3 + 1 + 1)
  // 合併後的 bundleHash 是對合併結果重算的：自洽，且與營運方那一版不同
  assert.equal(verifyEvidenceBundleHash(rec.evidence), true)
  assert.notEqual(rec.evidence.bundleHash, tampered.bundleHash)

  // 再同步一次（營運方仍然沒有那張 Receipt）：仍回報，但不重複記衝突、不改寫
  const again = await syncOne(storage, tampered, () => 3_000)
  assert.deepEqual(again.regressed, [ID_A])
  assert.equal((await storage.get(ID_A)).conflicts.length, 1)
  assert.equal((await storage.get(ID_A)).syncedAtMs, 2_000)
})

test('逐筆合併：同一個序號的 Receipt 內容被換掉（條目數不變）時，舊版靜默當成 unchanged；現在保留本機的並回報 conflict', async () => {
  const storage = createMemoryEvidenceStorage()
  await syncOne(storage, bundle({ receiptTag: 'original' }), () => 1_000)
  const r = await syncOne(storage, bundle({ receiptTag: 'swapped' }), () => 2_000)
  assert.deepEqual(r.conflicted, [ID_A])
  assert.deepEqual(r.regressed, [])
  const rec = await storage.get(ID_A)
  assert.equal(rec.evidence.receipts[0].receipt.tag, 'original')
  assert.deepEqual(rec.conflicts.map((c) => [c.section, c.key, c.kind]), [['receipts', 'seq 1', 'differs']])
  assert.equal(rec.mergedLocally, true)
  assert.equal(verifyEvidenceBundleHash(rec.evidence), true)
})

test('逐筆合併：單一欄位（憑證、SessionKey 授權、擁有者）被改掉或拿掉時，保留本機的並記錄', () => {
  const base = mergeEvidence(null, ID_A, bundle(), 100).next
  const changed = bundle({ extra: { sessionKeyGrant: { signature: '0x02' }, credential: null, owner: OTHER } })
  const m = mergeEvidence(base, ID_A, changed, 200)
  assert.equal(m.outcome, 'conflict')
  assert.deepEqual(m.next.evidence.sessionKeyGrant, { signature: '0x01' })
  assert.deepEqual(m.next.evidence.credential, { x402Version: 2 })
  assert.equal(m.next.evidence.owner, OWNER)
  assert.equal(m.next.owner, OWNER, '擁有者不會被代理服務改掉（共用瀏覽器上依擁有者分開顯示）')
  assert.deepEqual(m.conflicts.map((c) => [c.key, c.kind]).sort(), [['credential', 'missing'], ['owner', 'differs'], ['sessionKeyGrant', 'differs']])
  // 地址大小寫不同不算衝突
  const sameOwner = mergeEvidence(base, ID_A, bundle({ extra: { owner: OWNER.toUpperCase().replace('0X', '0x') } }), 300)
  assert.equal(sameOwner.outcome, 'unchanged')
  assert.equal(sameOwner.next, null)
})

test('逐筆合併：營運方的版本包含本機所有條目（正常追加）時，結果與營運方的版本完全一致，沿用它的 bundleHash，沒有衝突旗標', async () => {
  const storage = createMemoryEvidenceStorage()
  await syncOne(storage, bundle({ vouchers: [1], receipts: [1] }), () => 1_000)
  const newer = bundle({ vouchers: [1, 2, 3], receipts: [1, 2], events: ['e'] })
  const r = await syncOne(storage, newer, () => 2_000)
  assert.deepEqual({ updated: r.updated, regressed: r.regressed, conflicted: r.conflicted, unverified: r.unverified }, { updated: 1, regressed: [], conflicted: [], unverified: [] })
  const rec = await storage.get(ID_A)
  assert.deepEqual(rec.evidence, newer)
  assert.equal(rec.integrity, 'verified')
  assert.equal(rec.mergedLocally, undefined)
  assert.equal(rec.conflicts, undefined)
  assert.equal(rec.syncedAtMs, 2_000)
  assert.equal(rec.firstSyncedAtMs, 1_000)
})

test('逐筆合併：Voucher 與 Receipt 依序號數字排序（不是字串）；本機獨有的條目補在正確的位置', () => {
  const base = mergeEvidence(null, ID_A, bundle({ vouchers: [2, 10], receipts: [2, 10] }), 100).next
  const m = mergeEvidence(base, ID_A, bundle({ vouchers: [2, 9], receipts: [2, 9] }), 200)
  assert.deepEqual(m.next.evidence.vouchers.map((v) => v.seq), ['2', '9', '10'])
  assert.deepEqual(m.next.evidence.receipts.map((v) => v.receipt.seq), ['2', '9', '10'])
})

test('證據包雜湊：回應的 bundleHash 不符（或沒有）時標記 unverified 並回報，但內容照樣合併保存，不丟任何東西', async () => {
  const storage = createMemoryEvidenceStorage()
  const wrongHash = { ...bundle(), bundleHash: `0x${'00'.repeat(32)}` }
  const r1 = await syncOne(storage, wrongHash, () => 1_000)
  assert.deepEqual(r1.unverified, [ID_A])
  assert.equal(r1.created, 1)
  assert.equal((await storage.get(ID_A)).integrity, 'unverified')
  assert.equal((await storage.get(ID_A)).evidence.vouchers.length, 1, '內容仍然存入')

  // 之後收到雜湊相符的版本：旗標更新為 verified
  const r2 = await syncOne(storage, bundle(), () => 2_000)
  assert.deepEqual(r2.unverified, [])
  assert.equal((await storage.get(ID_A)).integrity, 'verified')

  // 內容被改了、雜湊沒跟著改（傳輸損毀或竄改）
  const forged = bundle({ vouchers: [1, 2], receipts: [1, 2] })
  forged.receipts[1].signature = '0xbad'
  const r3 = await syncOne(storage, forged, () => 3_000)
  assert.deepEqual(r3.unverified, [ID_A])
  assert.equal((await storage.get(ID_A)).integrity, 'unverified')

  // 沒有 bundleHash 也算未驗證
  const noHash = bundle({ signHash: false })
  const r4 = await syncOne(createMemoryEvidenceStorage(), noHash, () => 4_000)
  assert.deepEqual(r4.unverified, [ID_A])
})

test('舊格式的紀錄（沒有 integrity、conflicts、mergedLocally）仍能讀取、合併與列出', async () => {
  const storage = createMemoryEvidenceStorage()
  const old = bundle({ vouchers: [1], receipts: [1] })
  // 舊版存的紀錄：只有這六個欄位
  await storage.upsert(ID_A, () => ({ macaroonId: ID_A, owner: OWNER, entries: evidenceEntryCount(old), firstSyncedAtMs: 10, syncedAtMs: 20, evidence: old }))
  const rows = buildEvidenceRows(null, await listOwnerEvidence(storage, OWNER))
  assert.deepEqual({ conflicts: rows[0].conflicts, integrity: rows[0].integrity, mergedLocally: rows[0].mergedLocally, stored: rows[0].stored }, { conflicts: 0, integrity: null, mergedLocally: false, stored: true })
  const r = await syncOne(storage, bundle({ vouchers: [1, 2], receipts: [1, 2] }), () => 30)
  assert.equal(r.updated, 1)
  const rec = await storage.get(ID_A)
  assert.equal(rec.firstSyncedAtMs, 10)
  assert.equal(rec.integrity, 'verified')
  assert.equal(rec.evidence.vouchers.length, 2)
  // 匯出：沒有狀況時不帶額外欄位
  const all = JSON.parse(exportAll([rec], OWNER, 40).text)
  assert.deepEqual(Object.keys(all.items[0]).sort(), ['evidence', 'firstSyncedAt', 'macaroonId', 'syncedAt'])
})

test('buildEvidenceRows 與匯出：有衝突、雜湊不符、本機合併過時帶出標示', async () => {
  const storage = createMemoryEvidenceStorage()
  await syncOne(storage, bundle({ receipts: [1, 2], vouchers: [1, 2] }), () => 1_000)
  await syncOne(storage, bundle({ receipts: [1], vouchers: [1, 2] }), () => 2_000)
  const records = await listOwnerEvidence(storage, OWNER)
  const [row] = buildEvidenceRows([cred(ID_A)], records)
  assert.deepEqual({ conflicts: row.conflicts, mergedLocally: row.mergedLocally, integrity: row.integrity }, { conflicts: 1, mergedLocally: true, integrity: 'verified' })
  const item = JSON.parse(exportAll(records, OWNER, 3_000).text).items[0]
  assert.equal(item.mergedLocally, true)
  assert.deepEqual(item.conflicts.map((c) => [c.section, c.key, c.kind]), [['receipts', 'seq 2', 'missing']])
  assert.equal(item.conflicts[0].at, new Date(2_000).toISOString())
})

// ── 同步 ────────────────────────────────────────────────────────────────────

test('同步：第一次新增、沒變動就不動、條目變多才覆蓋、變少保留舊的並回報；最後同步時間依擁有者記', async () => {
  const storage = createMemoryEvidenceStorage()
  const server = makeServer({ [ID_A]: evidence(ID_A), [ID_B]: evidence(ID_B) })
  const now = clock()
  const run = () => syncEvidence({ owner: OWNER, storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now })

  const r1 = await run()
  assert.deepEqual({ total: r1.total, created: r1.created, updated: r1.updated, unchanged: r1.unchanged, failed: r1.failed.length }, { total: 2, created: 2, updated: 0, unchanged: 0, failed: 0 })
  const stamp1 = await storage.getMeta(lastSyncKey(OWNER))
  assert.equal(stamp1, r1.finishedAtMs)
  assert.equal(await storage.getMeta(lastSyncKey(OTHER)), null)

  const r2 = await run()
  assert.deepEqual({ created: r2.created, updated: r2.updated, unchanged: r2.unchanged }, { created: 0, updated: 0, unchanged: 2 })
  assert.ok((await storage.getMeta(lastSyncKey(OWNER))) > stamp1, '每次完整同步都更新最後同步時間')

  // A 多了一筆 Voucher 與 Receipt：覆蓋；B 的條目變少：保留舊的
  server.state.evidence.set(ID_A, evidence(ID_A, { vouchers: 2, receipts: 2 }))
  server.state.evidence.set(ID_B, evidence(ID_B, { vouchers: 0, receipts: 0 }))
  const r3 = await run()
  assert.deepEqual({ created: r3.created, updated: r3.updated, unchanged: r3.unchanged, regressed: r3.regressed }, { created: 0, updated: 1, unchanged: 1, regressed: [ID_B] })
  const a = await storage.get(ID_A)
  const b = await storage.get(ID_B)
  assert.equal(a.entries, 6)
  assert.equal(a.evidence.vouchers.length, 2)
  assert.equal(b.entries, 4, '條目變少時保留較完整的舊版')
  assert.equal(b.evidence.vouchers.length, 1)
})

test('同步：單張失敗（網路、格式不對）不影響其他張；有失敗時不更新「最後同步時間」，只更新「最近嘗試」', async () => {
  const storage = createMemoryEvidenceStorage()
  const server = makeServer({ [ID_A]: evidence(ID_A), [ID_B]: new Error('network down'), [ID_C]: evidence(ID_A) /* 編號對不上 */ })
  const r = await syncEvidence({ owner: OWNER, storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock(5_000) })
  assert.equal(r.created, 1)
  assert.deepEqual(r.failed.map((f) => f.macaroonId).sort(), [ID_B, ID_C].sort())
  assert.ok(r.failed.find((f) => f.macaroonId === ID_C).error instanceof EvidenceFormatError)
  assert.equal(await storage.get(ID_B), null)
  assert.equal(await storage.get(ID_C), null, '編號對不上的證據不得存成這一張')
  assert.equal(await storage.getMeta(lastSyncKey(OWNER)), null)
  assert.equal(await storage.getMeta(lastAttemptKey(OWNER)), r.finishedAtMs)
})

test('同步：憑證清單抓不到就整個失敗，本機的證據與時間都不動', async () => {
  const storage = createMemoryEvidenceStorage()
  const server = makeServer({ [ID_A]: evidence(ID_A) })
  await syncEvidence({ owner: OWNER, storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock() })
  const before = await storage.getMeta(lastSyncKey(OWNER))
  await assert.rejects(
    syncEvidence({ owner: OWNER, storage, listCredentials: async () => { throw new Error('503') }, fetchEvidence: server.fetchEvidence, now: clock(9_000) }),
    /503/
  )
  assert.equal(await storage.getMeta(lastSyncKey(OWNER)), before)
  assert.equal((await storage.list()).length, 1)
})

test('只增不刪：憑證從代理服務的清單消失後，本機的證據仍在；儲存介面沒有刪除', async () => {
  const storage = createMemoryEvidenceStorage()
  const server = makeServer({ [ID_A]: evidence(ID_A), [ID_B]: evidence(ID_B) })
  await syncEvidence({ owner: OWNER, storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock() })
  server.state.list = [ID_B]
  server.state.evidence.delete(ID_A)
  await syncEvidence({ owner: OWNER, storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock(100) })
  assert.deepEqual((await listOwnerEvidence(storage, OWNER)).map((r) => r.macaroonId).sort(), [ID_A, ID_B].sort())
  for (const name of ['delete', 'remove', 'clear', 'deleteMeta']) assert.equal(name in storage, false, `${name} 不應存在`)
  // 清單上重複的編號只抓一次
  const dup = makeServer({ [ID_A]: evidence(ID_A) })
  await syncEvidence({ owner: OWNER, storage: createMemoryEvidenceStorage(), listCredentials: async () => [cred(ID_A), cred(ID_A)], fetchEvidence: dup.fetchEvidence, now: clock() })
  assert.deepEqual(dup.state.calls, [ID_A])
})

test('同步：同時抓取數有上限；取消後不再開始新的請求且不更新時間', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  const server = makeServer(Object.fromEntries(ids.map((id) => [id, evidence(id)])))
  const storage = createMemoryEvidenceStorage()
  const progress = []
  const r = await syncEvidence({ owner: OWNER, storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock(), concurrency: 3, onProgress: (d, t) => progress.push(`${d}/${t}`) })
  assert.equal(r.created, 10)
  assert.ok(server.state.maxInFlight >= 2 && server.state.maxInFlight <= 3, `maxInFlight=${server.state.maxInFlight}`)
  assert.equal(progress.at(-1), '10/10')

  const server2 = makeServer(Object.fromEntries(ids.map((id) => [id, evidence(id)])))
  const storage2 = createMemoryEvidenceStorage()
  let stop = false
  const r2 = await syncEvidence({
    owner: OWNER,
    storage: storage2,
    listCredentials: server2.listCredentials,
    fetchEvidence: async (id) => {
      stop = true
      return server2.fetchEvidence(id)
    },
    cancelled: () => stop,
    now: clock(),
    concurrency: 1,
  })
  assert.equal(r2.cancelled, true)
  assert.ok(server2.state.calls.length < ids.length)
  assert.equal(await storage2.getMeta(lastSyncKey(OWNER)), null)
})

test('兩個同步同時進行（兩個分頁）：用原子的 upsert 合併，較多條目的一版不會被較舊的蓋掉', async () => {
  const storage = createMemoryEvidenceStorage()
  const newer = evidence(ID_A, { vouchers: 3, receipts: 3 })
  const older = evidence(ID_A, { vouchers: 1, receipts: 1 })
  const write = (ev, at) => storage.upsert(ID_A, (existing) => mergeEvidence(existing, ID_A, ev, at).next)
  await Promise.all([write(newer, 10), write(older, 20)])
  assert.equal((await storage.get(ID_A)).entries, evidenceEntryCount(newer))
  await Promise.all([write(older, 30), write(newer, 40)])
  assert.equal((await storage.get(ID_A)).entries, evidenceEntryCount(newer))
})

test('listOwnerEvidence：共用的瀏覽器上只列出目前擁有者的證據，依存入時間新到舊', async () => {
  const storage = createMemoryEvidenceStorage()
  const put = (id, owner, at) => storage.upsert(id, (e) => mergeEvidence(e, id, evidence(id, { owner }), at).next)
  await put(ID_A, OWNER, 10)
  await put(ID_B, OTHER, 20)
  await put(ID_C, OWNER.toUpperCase().replace('0X', '0x'), 30)
  assert.deepEqual((await listOwnerEvidence(storage, OWNER)).map((r) => r.macaroonId), [ID_C, ID_A])
  assert.deepEqual((await listOwnerEvidence(storage, OTHER)).map((r) => r.macaroonId), [ID_B])
})

// ── 匯出 ────────────────────────────────────────────────────────────────────

test('匯出：單張就是原樣的證據 JSON；全部是一個含匯出時間與每張證據的檔案；不含雜湊', async () => {
  const storage = createMemoryEvidenceStorage()
  const server = makeServer({ [ID_A]: evidence(ID_A), [ID_C]: evidence(ID_C) })
  await syncEvidence({ owner: OWNER, storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock(1_764_676_245_000) })
  const records = await listOwnerEvidence(storage, OWNER)

  const one = exportOne(records.find((r) => r.macaroonId === ID_A))
  assert.equal(one.filename, `settle402-evidence-${ID_A}.json`)
  assert.deepEqual(JSON.parse(one.text), evidence(ID_A))

  const all = exportAll(records, OWNER, Date.UTC(2026, 11, 2, 15, 30, 45))
  assert.equal(all.filename, 'settle402-evidence-all-20261202-153045.json')
  const body = JSON.parse(all.text)
  assert.equal(body.version, EVIDENCE_EXPORT_VERSION)
  assert.equal(body.exportedAt, '2026-12-02T15:30:45.000Z')
  assert.equal(body.owner, OWNER)
  assert.equal(body.count, 2)
  assert.deepEqual(body.items.map((i) => i.macaroonId).sort(), [ID_A, ID_C].sort())
  assert.deepEqual(body.items.find((i) => i.macaroonId === ID_C).evidence, evidence(ID_C))
  assert.ok(!/hash|keccak|jcs/i.test(Object.keys(body).join(' ')), '這一版不計算證據包雜湊')
  assert.equal(exportStamp(Date.UTC(2027, 0, 5, 3, 4, 5)), '20270105-030405')
})

// ── 清單的列 ────────────────────────────────────────────────────────────────

test('buildEvidenceRows：清單上的依服務順序與最新狀態在前；只在本機的接在後面；標示已存本機與失敗', async () => {
  const storage = createMemoryEvidenceStorage()
  await storage.upsert(ID_A, (e) => mergeEvidence(e, ID_A, evidence(ID_A, { vouchers: 2, receipts: 2 }), 50).next)
  await storage.upsert(ID_C, (e) => mergeEvidence(e, ID_C, evidence(ID_C, { extra: { state: 'expired' } }), 60).next)
  const records = await listOwnerEvidence(storage, OWNER)
  const rows = buildEvidenceRows([cred(ID_B, { state: 'active', calls: 7 }), cred(ID_A, { state: 'key_destroyed', calls: 2, spent: '2000' })], records, new Set([ID_B]))
  assert.deepEqual(rows.map((r) => r.macaroonId), [ID_B, ID_A, ID_C])
  assert.deepEqual({ stored: rows[0].stored, failed: rows[0].failed, entries: rows[0].entries, state: rows[0].state, calls: rows[0].calls }, { stored: false, failed: true, entries: null, state: 'active', calls: 7 })
  assert.deepEqual({ stored: rows[1].stored, failed: rows[1].failed, entries: rows[1].entries, state: rows[1].state, spent: rows[1].spent }, { stored: true, failed: false, entries: 6, state: 'key_destroyed', spent: '2000' })
  assert.deepEqual({ stored: rows[2].stored, state: rows[2].state, spent: rows[2].spent, provider: rows[2].provider.slice(0, 4) }, { stored: true, state: 'expired', spent: '1000', provider: '0x00' })
  // 沒有登入（沒有清單）：只列本機的
  assert.deepEqual(buildEvidenceRows(null, records).map((r) => r.macaroonId).sort(), [ID_A, ID_C].sort())
})

// ── IndexedDB 轉接層（以手寫的最小替身測；沒有新增 fake-indexeddb 依賴） ────

/** 最小的 IDBFactory 替身：支援這個模組用到的部分（open、createObjectStore、transaction、get、getAll、put、abort） */
function fakeIndexedDb({ failOpen = false, failWrites = false } = {}) {
  const databases = new Map()
  const later = (fn) => setTimeout(fn, 0)
  function makeDb(data) {
    return {
      objectStoreNames: { contains: (name) => data.stores.has(name) },
      createObjectStore(name, options) {
        data.stores.set(name, { keyPath: options?.keyPath ?? null, rows: new Map() })
        return {}
      },
      close() {
        data.closes = (data.closes ?? 0) + 1
      },
      transaction(names, mode) {
        const tx = { mode, pending: 0, finished: false, error: null, oncomplete: null, onerror: null, onabort: null }
        const check = () =>
          later(() => {
            if (tx.finished || tx.pending > 0) return
            tx.finished = true
            tx.oncomplete?.()
          })
        const request = (run) => {
          const req = { result: undefined, error: null, onsuccess: null, onerror: null }
          tx.pending++
          later(() => {
            if (tx.finished) return
            try {
              req.result = run()
            } catch (e) {
              req.error = e
              tx.pending--
              tx.finished = true
              tx.error = e
              req.onerror?.()
              tx.onerror?.()
              tx.onabort?.()
              return
            }
            req.onsuccess?.()
            tx.pending--
            check()
          })
          return req
        }
        tx.abort = () => {
          if (tx.finished) return
          tx.finished = true
          tx.error = new Error('aborted')
          later(() => tx.onabort?.())
        }
        tx.objectStore = (name) => {
          const store = data.stores.get(Array.isArray(names) ? name : names)
          if (!store) throw new Error(`no store ${name}`)
          return {
            get: (key) => request(() => (store.rows.has(key) ? structuredClone(store.rows.get(key)) : undefined)),
            getAll: () => request(() => Array.from(store.rows.values()).map((v) => structuredClone(v))),
            put: (value, key) => {
              if (mode !== 'readwrite') throw new Error('read-only transaction')
              return request(() => {
                if (failWrites) throw new Error('QuotaExceededError')
                const k = store.keyPath ? value[store.keyPath] : key
                store.rows.set(k, structuredClone(value))
                return k
              })
            },
          }
        }
        return tx
      },
    }
  }
  return {
    databases,
    open(name) {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null }
      later(() => {
        if (failOpen) {
          req.error = new Error('SecurityError')
          req.onerror?.()
          return
        }
        let data = databases.get(name)
        const isNew = !data
        if (isNew) {
          data = { stores: new Map() }
          databases.set(name, data)
        }
        req.result = data.lastDb = makeDb(data)
        if (isNew) req.onupgradeneeded?.()
        req.onsuccess?.()
      })
      return req
    },
  }
}

test('IndexedDB 轉接層：存入的證據在重新開啟後仍在；upsert 保留較多條目的一版', async () => {
  const factory = fakeIndexedDb()
  const s1 = await openIndexedDbEvidenceStorage(factory)
  assert.equal(s1.kind, 'indexeddb')
  const server = makeServer({ [ID_A]: evidence(ID_A, { vouchers: 2, receipts: 2 }), [ID_B]: evidence(ID_B) })
  const r = await syncEvidence({ owner: OWNER, storage: s1, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock(1_000) })
  assert.equal(r.created, 2)

  // 關掉分頁再開：資料與最後同步時間都在
  const s2 = await openIndexedDbEvidenceStorage(factory)
  assert.deepEqual((await listOwnerEvidence(s2, OWNER)).map((x) => x.macaroonId).sort(), [ID_A, ID_B].sort())
  assert.equal(await s2.getMeta(lastSyncKey(OWNER)), r.finishedAtMs)
  assert.deepEqual((await s2.get(ID_A)).evidence, evidence(ID_A, { vouchers: 2, receipts: 2 }))
  assert.equal(await s2.get(ID_C), null)

  // 較舊（條目較少）的版本不會蓋掉
  server.state.evidence.set(ID_A, evidence(ID_A, { vouchers: 1, receipts: 1 }))
  const r2 = await syncEvidence({ owner: OWNER, storage: s2, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock(2_000) })
  assert.deepEqual(r2.regressed, [ID_A])
  assert.equal((await s2.get(ID_A)).entries, 6)
  // 較新的會覆蓋
  server.state.evidence.set(ID_A, evidence(ID_A, { vouchers: 4, receipts: 4 }))
  await syncEvidence({ owner: OWNER, storage: s2, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock(3_000) })
  assert.equal((await s2.get(ID_A)).entries, 10)
})

test('IndexedDB 連線：別的分頁要升級資料庫（versionchange）時自動關閉；close() 可重複呼叫，關閉後的操作明確拋 EvidenceStoreUnavailableError', async () => {
  const factory = fakeIndexedDb()
  const s = await openIndexedDbEvidenceStorage(factory)
  const data = factory.databases.get(EVIDENCE_DB_NAME)
  assert.equal(typeof data.lastDb.onversionchange, 'function', '必須處理 versionchange，否則會擋住別的分頁升級資料庫')
  data.lastDb.onversionchange()
  assert.equal(data.closes, 1)
  await assert.rejects(s.list(), EvidenceStoreUnavailableError)
  await assert.rejects(s.upsert(ID_A, () => null), EvidenceStoreUnavailableError)
  s.close()
  s.close()
  assert.equal(data.closes, 1, '重複關閉不會再呼叫底層')

  // 記憶體實作也有 close（不做事）
  createMemoryEvidenceStorage().close()
})

test('IndexedDB 連線：開啟被 blocked 放棄後才開成功的連線會被關掉，不留著擋住別的分頁', async () => {
  let closes = 0
  const db = {
    objectStoreNames: { contains: () => true },
    close() {
      closes++
    },
  }
  const factory = {
    open() {
      const req = { result: db, error: null }
      setTimeout(() => req.onblocked?.(), 0)
      setTimeout(() => req.onsuccess?.(), 5)
      return req
    },
  }
  await assert.rejects(openIndexedDbEvidenceStorage(factory), EvidenceStoreUnavailableError)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(closes, 1)
})

test('IndexedDB 不可用（沒有 indexedDB、開啟失敗、試寫失敗）：拋 EvidenceStoreUnavailableError；openEvidenceStorage 退回記憶體並說明原因', async () => {
  await assert.rejects(openIndexedDbEvidenceStorage(null), EvidenceStoreUnavailableError)
  await assert.rejects(openIndexedDbEvidenceStorage(fakeIndexedDb({ failOpen: true })), EvidenceStoreUnavailableError)
  await assert.rejects(openIndexedDbEvidenceStorage(fakeIndexedDb({ failWrites: true })), EvidenceStoreUnavailableError)

  for (const factory of [null, fakeIndexedDb({ failOpen: true }), fakeIndexedDb({ failWrites: true })]) {
    const opened = await openEvidenceStorage(factory)
    assert.equal(opened.persistent, false)
    assert.equal(opened.storage.kind, 'memory')
    assert.ok(opened.reason && opened.reason.length > 0)
    // 退回記憶體後，同步與匯出仍然能用
    const server = makeServer({ [ID_A]: evidence(ID_A) })
    const r = await syncEvidence({ owner: OWNER, storage: opened.storage, listCredentials: server.listCredentials, fetchEvidence: server.fetchEvidence, now: clock() })
    assert.equal(r.created, 1)
    const [record] = await listOwnerEvidence(opened.storage, OWNER)
    assert.equal(exportOne(record).filename, `settle402-evidence-${ID_A}.json`)
  }
  const good = await openEvidenceStorage(fakeIndexedDb())
  assert.deepEqual({ persistent: good.persistent, reason: good.reason, kind: good.storage.kind }, { persistent: true, reason: null, kind: 'indexeddb' })
  // Node 沒有 indexedDB：預設會退回記憶體，不拋例外
  const fallback = await openEvidenceStorage()
  assert.equal(fallback.persistent, false)
})
