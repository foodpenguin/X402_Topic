import { t } from '@/libs/i18n'
/**
 * 直接向 Circle 的證明服務取得 CCTP 訊息與證明（規格 v3 §12 的退路）。
 *
 * 平常由 Gateway 的轉送者查詢並送出 Solver.settle。Gateway 沒有在運作時，使用者可以自己做這兩件事：
 * 這裡負責第一件（取得公開的訊息與證明），送出交易由入金頁以使用者的錢包完成。
 * 證明的真偽由目標鏈上 Circle 的合約驗證；這裡拿到錯的資料只會讓交易失敗，不會讓款項去到別處。
 */

export interface CircleProof {
  message: `0x${string}`
  attestation: `0x${string}`
}

const HEX_RE = /^0x[0-9a-fA-F]+$/

/** 訊息內容中 mintRecipient 的位置：標頭 148 bytes ＋ 訊息內容第 36～68 bytes。 */
function mintRecipientOf(message: string): string | null {
  const start = 2 + (148 + 36) * 2
  const end = start + 64
  if (message.length < end) return null
  return `0x${message.slice(start, end).toLowerCase()}`
}

/**
 * @returns 已完成的證明；Circle 尚未收錄或尚未完成時為 null。服務不可用時拋出。
 */
export async function fetchCircleProof(args: {
  attestationApi: string
  sourceDomain: number
  txHash: string
  /** 目標鏈 Solver 合約的 bytes32 形式；只取鑄給它的訊息。 */
  mintRecipient: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}): Promise<CircleProof | null> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(args.txHash)) throw new Error(t("交易雜湊格式錯誤"))
  const base = args.attestationApi.replace(/\/+$/, '')
  const fetchImpl = args.fetchImpl ?? globalThis.fetch
  const response = await fetchImpl(`${base}/v2/messages/${args.sourceDomain}?transactionHash=${args.txHash}`, {
    headers: { Accept: 'application/json' },
    signal: args.signal,
    cache: 'no-store',
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(t("Circle 證明服務回應 HTTP {0}", response.status))
  const body: unknown = await response.json()
  const messages = (body as { messages?: unknown })?.messages
  if (!Array.isArray(messages)) throw new Error(t("Circle 證明服務回應格式不符預期"))
  for (const item of messages) {
    const rec = item as { message?: unknown; attestation?: unknown; status?: unknown }
    if (rec.status !== 'complete') continue
    if (typeof rec.message !== 'string' || !HEX_RE.test(rec.message)) continue
    if (typeof rec.attestation !== 'string' || !HEX_RE.test(rec.attestation)) continue
    if (mintRecipientOf(rec.message) !== args.mintRecipient.toLowerCase()) continue
    return { message: rec.message as `0x${string}`, attestation: rec.attestation as `0x${string}` }
  }
  return null
}
