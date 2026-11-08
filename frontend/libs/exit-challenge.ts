import { t } from '@/libs/i18n'
/**
 * 以證據檔挑戰別人的 Exit（FE-REQ-02；規格 v3 §3「Exit 與結算」）。純函式，可直接以 node 測試。
 *
 * 為什麼需要：使用者發起 Exit 後，等「憑證有效期 + 挑戰期」就能不經 Gateway 領回餘額。若有供應商還沒結算的圈存，
 * 任何人可在挑戰期內出示「使用者簽名 + Gateway 圈存附署」的授權，讓合約在領取時保留這筆上限（maxCap），
 * 供應商之後仍能結算。正常情況由 Gateway 自動挑戰；Gateway 失聯時，供應商用自己保存的證據檔挑戰。
 *
 * 判定與 ExitManager.challenge／_validateChallenge 相同（合約才是最終判定，送出前仍逐筆模擬）：
 *   - 帳戶的 Exit 必須進行中（status = ACTIVE），且鏈上時間 < claimableAt
 *   - 已在鏈上結算者略過（債務已扣款）
 *   - 結算期限 expiresAt + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW 必須 ≥ claimableAt；
 *     較早者到領取時不是已結算就是已消滅，拿來挑戰只會多扣使用者，合約會拒絕整批
 *   - 同一張憑證在同一筆 Exit 只計一次；已挑戰過的不必再送
 *   - 上限為 0 的圈存不構成債務（合約接受但不保留金額），這裡不送
 */
import type { LockItem, SettlementEvidence } from './self-settle'

type Address = `0x${string}`

/** ExitManager.ExitStatus */
export const EXIT_STATUS_ACTIVE = 1

/** uint64 上限：expiresAt 超過的授權在 Vault 永遠無法結算，合約拒絕以它挑戰 */
const UINT64_MAX = BigInt('18446744073709551615')

export interface ExitInfo {
  exitId: bigint
  status: number
  claimableAt: bigint
  /** 申報額 */
  amount: bigint
}

export interface ChallengeTiming {
  /** 鏈上時間（秒，取自最新區塊） */
  now: bigint
  grace: bigint
  selfWindow: bigint
}

export type ChallengeState =
  /** 現在可以挑戰 */
  | 'challengeable'
  /** 已在這筆 Exit 被挑戰過 */
  | 'already'
  /** 付款人沒有進行中的 Exit */
  | 'no-exit'
  /** 挑戰期已結束（到了可領取時間） */
  | 'period-ended'
  /** 結算期限早於可領取時間：不需要也不能挑戰 */
  | 'resolves-first'
  | 'settled'
  /** 上限為 0：不構成債務 */
  | 'zero-cap'
  /** 證據屬於另一條鏈 */
  | 'wrong-chain'
  /** 授權或簽名的格式有誤 */
  | 'invalid'
  /** 讀不到鏈上狀態：不代表失敗，稍後重新檢查 */
  | 'unknown'

export interface ChallengeStatus {
  state: ChallengeState
  /** 這張憑證的結算期限（秒）；E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW */
  settleDeadline: bigint | null
}

/** 結算期限。expiresAt 超過 uint64 時回傳 null（合約視為永遠無法結算）。 */
export function settleDeadlineOf(lock: LockItem, timing: Pick<ChallengeTiming, 'grace' | 'selfWindow'>): bigint | null {
  if (lock.auth.expiresAt > UINT64_MAX) return null
  return lock.auth.expiresAt + timing.grace + timing.selfWindow
}

/**
 * 判定一張憑證能否挑戰付款人目前的 Exit。
 * exit 為 null、settled 或 challenged 為 null 代表讀不到，結果為 'unknown'。
 */
export function classifyChallenge(
  evidence: SettlementEvidence,
  chainId: number,
  timing: ChallengeTiming | null,
  exit: ExitInfo | null,
  settled: boolean | null,
  challenged: boolean | null,
): ChallengeStatus {
  const lock = evidence.lock
  const deadline = lock && timing ? settleDeadlineOf(lock, timing) : null
  const result = (state: ChallengeState): ChallengeStatus => ({ state, settleDeadline: deadline })
  if (!lock) return result('invalid')
  if (lock.auth.chainId !== BigInt(chainId)) return result('wrong-chain')
  if (lock.auth.maxCap === BigInt(0)) return result('zero-cap')
  if (settled === true) return result('settled')
  if (!timing || !exit) return result('unknown')
  if (exit.status !== EXIT_STATUS_ACTIVE) return result('no-exit')
  if (timing.now >= exit.claimableAt) return result('period-ended')
  if (deadline === null || deadline < exit.claimableAt) return result('resolves-first')
  if (settled === null || challenged === null) return result('unknown')
  if (challenged) return result('already')
  return result('challengeable')
}

export interface ChallengeGroup<T> {
  /** 付款人（被挑戰的帳戶） */
  account: Address
  items: T[]
  /** 這次挑戰會保留的上限總和 */
  total: bigint
}

/** 依付款人分組（一次 challenge 呼叫只能針對一個帳戶），同一張憑證只留一筆。期限早的排前面。 */
export function groupByAccount<T extends { lock: LockItem }>(items: readonly T[]): ChallengeGroup<T>[] {
  const groups = new Map<string, ChallengeGroup<T>>()
  const seen = new Set<string>()
  for (const item of items) {
    const id = item.lock.auth.macaroonId.toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    const key = item.lock.auth.user.toLowerCase()
    const group = groups.get(key) ?? { account: item.lock.auth.user, items: [], total: BigInt(0) }
    group.items.push(item)
    group.total += item.lock.auth.maxCap
    groups.set(key, group)
  }
  const byExpiry = (a: T, b: T) => (a.lock.auth.expiresAt < b.lock.auth.expiresAt ? -1 : a.lock.auth.expiresAt > b.lock.auth.expiresAt ? 1 : 0)
  return Array.from(groups.values()).map((g) => ({ ...g, items: [...g.items].sort(byExpiry) }))
}

/** 證據檔裡出現的付款人（不重複，保留第一次出現的寫法） */
export function accountsOf(evidences: readonly SettlementEvidence[]): Address[] {
  const out = new Map<string, Address>()
  for (const e of evidences) {
    const user = e.lock?.auth.user
    if (user && !out.has(user.toLowerCase())) out.set(user.toLowerCase(), user)
  }
  return Array.from(out.values())
}

/** challenge(account, auths, userSigs, gatewaySigs) 的參數 */
export function challengeArgs(account: Address, locks: readonly LockItem[]) {
  return [account, locks.map((l) => l.auth), locks.map((l) => l.userSig), locks.map((l) => l.lockAttestation)] as const
}

export function challengeStateText(state: ChallengeState): string {
  switch (state) {
    case 'challengeable':
      return t("可以挑戰")
    case 'already':
      return t("已挑戰")
    case 'no-exit':
      return t("付款人沒有進行中的 Exit")
    case 'period-ended':
      return t("挑戰期已結束")
    case 'resolves-first':
      return t("領取前就會結清，不需挑戰")
    case 'settled':
      return t("已在鏈上結算")
    case 'zero-cap':
      return t("上限為 0，不需挑戰")
    case 'wrong-chain':
      return t("屬於另一條鏈")
    case 'invalid':
      return t("授權或簽名格式有誤")
    case 'unknown':
      return t("讀不到鏈上狀態")
  }
}
