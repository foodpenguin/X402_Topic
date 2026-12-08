/**
 * 供應商在目錄與其他畫面的顯示規則。純函式。
 *
 * 商家資料是供應商自己寫的不可信文字：只當成純文字顯示（React 預設轉義即可，不用 innerHTML），
 * 官網網址要先通過 safeWebsite 才做成連結。沒有商家資料時以端點主機名（或短位址）當標題，並標示「資料未填」。
 */
import { hostnameFromEndpoint, shortAddress } from '@/libs/format'
import type { MerchantProfile } from '@/libs/api/types'

export interface ProviderLike {
  address: string
  endpointUrl: string
  profile: Pick<MerchantProfile, 'name'> | null
}

/** 標題：有商家資料用商家名稱；否則端點主機名，再不行用短位址 */
export function providerTitle(provider: ProviderLike): string {
  if (provider.profile) return provider.profile.name
  return hostnameFromEndpoint(provider.endpointUrl) ?? shortAddress(provider.address) ?? provider.address
}

/** 說明文字太長時才需要「展開」：換行多或字數多（粗略判斷，真正的收合由 CSS line-clamp 處理） */
export function needsClamp(text: string, lines = 6, chars = 60 * lines): boolean {
  return text.length > chars || text.split('\n').length > lines
}
