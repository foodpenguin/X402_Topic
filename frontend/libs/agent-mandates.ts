/**
 * 代理服務（Backend/agent-service）的支出委託 API 型別（AGENT_MANDATE_PLAN_2026-12 第 6、7 節）。
 * 只有型別；解析函式與客戶端方法在 libs/agent-service.ts（它們需要 AgentServiceError）。
 *
 *   POST /console/mandates/prepare        產生新的委派金鑰、簽 DelegateAcceptance，回傳候選委託（主控台核對後才請錢包簽名）
 *   GET  /console/mandates                這個擁有者的委託（最新的在前，最多 50 筆）
 *   POST /console/mandates/:hash/retire   永久銷毀委派金鑰（不會在鏈上撤銷）
 *   POST /console/clients/:id/autonomous  每個連線客戶端的自主付款開關
 */
import type { MandateFields } from '@/libs/mandate'

/** PREPARED：尚未在 Gateway 登記；ACTIVE：代理服務看到 Gateway 已登記；RETIRED：金鑰已銷毀 */
export type ServiceMandateStatus = 'PREPARED' | 'ACTIVE' | 'RETIRED'

/** 代理服務自己標記的結束原因；未知的字串保留，畫面不依賴它 */
export type RetiredReason = 'owner_retired' | 'revoked' | 'expired' | 'not_registered' | (string & {})

export interface ServiceMandate {
  mandateHash: string
  delegateAddress: string
  mandate: MandateFields
  status: ServiceMandateStatus
  retiredReason: RetiredReason | null
  /** 這份委託的委派會話今天（UTC）的付款次數 */
  todayCalls: number
  createdAtMs: number
  activatedAtMs: number | null
  retiredAtMs: number | null
}

/** `POST /console/mandates/prepare` 的回應：只是候選，不可直接簽 */
export interface PreparedMandate {
  mandate: MandateFields
  mandateHash: string
  delegateSignature: string
}

/** 送出 prepare 的內容（金額是最小單位，時間是 Unix 秒）；擁有者一律由登入的工作階段決定，不從這裡帶 */
export interface PrepareMandateRequest {
  maxPerLock: bigint
  totalCap: bigint
  validAfter: number
  expiresAt: number
  registerBy: number
}
