/**
 * 代理證據包的 RFC 8785（JCS）序列化與雜湊（Backend/docs/Protocol_Spec_v3.md §15「證據包」；
 * AGENT_APPROVAL_PLAN_2026-12 第 6.5 節、AC-8）。純函式，不含 React 與網路請求。
 *
 *   bundleHash = keccak256( UTF-8( JCS( 證據包 ) ) )
 *
 * 這和爭議頁的 `evidenceHashOf`（libs/protocol.ts）是兩件事：
 *   - evidenceHashOf：把使用者寫的一段文字做 NFC 正規化、去頭尾空白後取 keccak256，雜湊放上鏈，原文由當事人保存。
 *   - 本檔的 bundleHash：代理服務（或本機同步的副本）的一整份結構化 JSON 的雜湊，用來證明匯出檔與服務回應是同一份內容；
 *     不做 NFC、不去空白（字串逐位元組保留），也不上鏈。
 * 爭議時可以把整份證據包的 JCS 文字當作證據原文，再以 evidenceHashOf 取得上鏈用的雜湊；兩者互不取代。
 *
 * 實作與代理服務（Backend/agent-service/src/payments/evidenceBundle.js）一致，兩端都與
 * Backend/test/fixtures/agent-evidence-vectors.json 比對（本檔的測試是 libs/__tests__/agent-evidence-hash.test.mjs）。
 *
 * 規則（只處理 JSON 資料模型）：
 *   - 物件的成員依鍵名排序（UTF-16 code unit 順序，即 JS 預設的字串排序），不含空白；
 *   - 字串的跳脫與 JSON.stringify 相同（孤立的 surrogate 輸出成小寫 \udXXX）；
 *   - 數字依 ECMAScript Number::toString（-0 輸出 0；NaN、Infinity 拒絕）；
 *   - 金額一律是十進位字串，不用 JSON 數字；bigint 先轉成十進位字串再輸出；
 *   - undefined 的物件成員略過，陣列中的 undefined 輸出 null（同 JSON.stringify）；
 *   - Date、Map、Set、函式、symbol 與類別實例拒絕，避免兩端靜默地序列化成不同的位元組。
 */
import { keccak256, stringToBytes, type Hex } from 'viem'

export const AGENT_EVIDENCE_VERSION = 'settle402-agent-evidence-v1'
/** 委託模式（委派金鑰簽發的憑證）的證據包；規格 §15.2。擁有者本人簽的憑證與舊憑證維持 v1 */
export const AGENT_EVIDENCE_VERSION_V2 = 'settle402-agent-evidence-v2'

/**
 * 參與雜湊的欄位（允許清單）。回應裡的其他欄位（generatedAt、note、state、calls、cumulative、keyDestroyedAt、
 * requestId、strict、bundleHash）不屬於證據包，不參與雜湊。順序與規格 §15 相同。
 */
export const AGENT_EVIDENCE_FIELDS = [
  'version',
  'chainId',
  'macaroonId',
  'macaroonIdHash',
  'owner',
  'provider',
  'maxCap',
  'price',
  'expiresAt',
  'credential',
  'sessionKey',
  'sessionKeyGrant',
  'vouchers',
  'receipts',
  'invalidReceipts',
  'events',
] as const

/**
 * v2 的欄位：v1 的十六個欄位，另加 `mandate`（SpendingMandate 的欄位、ownerSignature、delegateSignature、registerTxHash、registerBlock）
 * 與 `signer`（委派金鑰的地址）。序列化與雜湊規則與 v1 相同（JCS 加 keccak256；金額一律是十進位字串）。
 */
export const AGENT_EVIDENCE_FIELDS_V2 = [...AGENT_EVIDENCE_FIELDS, 'mandate', 'signer'] as const

/** 這份證據包依哪一版的欄位清單雜湊；版本不是 v2 的一律照 v1（v1 的證據包多出的欄位不參與雜湊） */
export function evidenceFieldsFor(response: Record<string, unknown>): readonly string[] {
  return response.version === AGENT_EVIDENCE_VERSION_V2 ? AGENT_EVIDENCE_FIELDS_V2 : AGENT_EVIDENCE_FIELDS
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** RFC 8785 序列化，回傳字串（要取位元組請用 jcsBytes）。 */
export function jcs(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'string':
      return JSON.stringify(value)
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('JCS 不接受 NaN 或 Infinity')
      return JSON.stringify(value) // ES6 Number::toString；-0 → "0"
    case 'bigint':
      return JSON.stringify(value.toString())
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : jcs(v))).join(',')}]`
      if (!isPlainObject(value)) throw new TypeError('JCS 只接受 JSON 資料（純物件、陣列、字串、數字、布林、null、bigint）')
      const obj = value as Record<string, unknown>
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort() // 預設排序即 UTF-16 code unit 順序
      return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(obj[k])}`).join(',')}}`
    }
    default:
      throw new TypeError(`JCS 不接受 ${typeof value}`)
  }
}

/** JCS 的 UTF-8 位元組 */
export function jcsBytes(value: unknown): Uint8Array {
  return stringToBytes(jcs(value))
}

/** keccak256(JCS 的 UTF-8 位元組)：0x 開頭、32 位元組的小寫十六進位 */
export function jcsHash(value: unknown): Hex {
  return keccak256(jcsBytes(value))
}

/** 從完整回應取出參與雜湊的欄位；缺的欄位不補（欄位不存在與值是 null 是不同的證據包） */
export function pickEvidenceBundle(response: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of evidenceFieldsFor(response)) {
    if (Object.prototype.hasOwnProperty.call(response, k) && response[k] !== undefined) out[k] = response[k]
  }
  return out
}

/** 證據包的 JCS 文字（只含 AGENT_EVIDENCE_FIELDS 的欄位） */
export function evidenceBundleCanonical(response: Record<string, unknown>): string {
  return jcs(pickEvidenceBundle(response))
}

/** 證據包的雜湊：代理服務回應的 `bundleHash` 應與它相同 */
export function evidenceBundleHash(response: Record<string, unknown>): Hex {
  return keccak256(stringToBytes(evidenceBundleCanonical(response)))
}

/** 回應帶的 bundleHash 是否等於依規格重算的值（大小寫不分） */
export function verifyEvidenceBundleHash(response: Record<string, unknown>): boolean {
  const claimed = response.bundleHash
  return typeof claimed === 'string' && claimed.toLowerCase() === evidenceBundleHash(response)
}
