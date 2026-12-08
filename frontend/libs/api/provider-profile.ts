/**
 * 供應商商家資料的端點：
 *   POST /providers/{address}/profile   提交供應商以 EIP-712 簽名的商家資料（規格 §6.5）
 *   GET  /providers/{address}/profile   讀現行商家資料（沒有資料時 `profile` 為 null，不是 404）
 * 讀取端點只查 Gateway 保存的商家資料，不依賴 Indexer 鏡像：供應商剛註冊、鏡像還沒同步時也查得到；
 * 供應商清單與其他欄位（質押、狀態）仍用 GET /providers 與 GET /providers/{address}（endpoints.ts）。
 *
 * 簽名一律由供應商的錢包產生，這裡只負責傳送，不持有任何金鑰，也不修改內容（簽名涵蓋的是送出的原字串）。
 * 不重試：失敗由呼叫端決定（libs/provider-profile-submit.ts 保留已簽好的資料並讓使用者重新送出）。
 *
 * 錯誤（ApiError）：
 *   400  40001 invalid_profile（`path`、`reason`）、40013 簽名無效、40060 issuedAt 太晚
 *   404  40402 這個位址不是本鏈已註冊的供應商
 *   409  40914 版本不對（`expected` 為應送的版本）
 *   429  限流；503 讀不到鏈上 Registry
 */
import { apiGet, apiPost, type ApiGetOptions } from './client'
import { ApiError } from './errors'
import type { ProviderProfileBody } from '../provider-profile'
import { isAddress, parseMerchantProfile, parseProviderMerchantProfile } from './validate'
import type { MerchantProfile, ProviderMerchantProfile } from './types'
import { t } from '@/libs/i18n'

type FetchOptions = Omit<ApiGetOptions, 'query' | 'jsonBody'>

/**
 * 讀 Gateway 現行的商家資料。回應格式不符時拋 invalid_response，不當成「沒有資料」：
 * 簽名版本以這裡的結果為準，把有資料誤判成沒有會簽出必定被拒絕的版本。
 */
export async function fetchProviderMerchantProfile(address: string, options: FetchOptions = {}): Promise<ProviderMerchantProfile> {
  if (!isAddress(address)) throw new ApiError({ kind: 'config', message: t("地址格式錯誤，請求未送出") })
  const { body, requestId } = await apiGet(`/providers/${address}/profile`, options)
  return parseProviderMerchantProfile(body, requestId)
}

/**
 * 提交商家資料。回傳 Gateway 保存的現行資料；回應格式不符時回傳 null（資料已被接受，不當成失敗，
 * 否則使用者重送會得到「版本已使用」）。
 */
export async function postProviderProfile(address: string, body: ProviderProfileBody, options: FetchOptions = {}): Promise<MerchantProfile | null> {
  if (!isAddress(address)) throw new ApiError({ kind: 'config', message: t("地址格式錯誤，請求未送出") })
  const { body: res } = await postBody(address, body, options)
  if (res !== null && typeof res === 'object' && !Array.isArray(res)) return parseMerchantProfile((res as Record<string, unknown>).profile)
  return null
}

async function postBody(address: string, body: ProviderProfileBody, options: FetchOptions) {
  try {
    return await apiPost(`/providers/${address}/profile`, body, options)
  } catch (error) {
    // 2xx 但內容不是 JSON：伺服器已接受，與「格式不符」同樣當成成功
    if (error instanceof ApiError && error.kind === 'invalid_response' && error.status !== null && error.status >= 200 && error.status < 300) {
      return { body: null, requestId: error.requestId }
    }
    throw error
  }
}
