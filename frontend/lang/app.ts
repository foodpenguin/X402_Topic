/**
 * 既有介面串接（TASK-FE-A1～A7）使用的文案。
 * 標籤調整的理由見 docs/INTEGRATION_PLAN.md §1.2～§1.4：原標籤對應的資料在協議中不存在。
 */

export const walletText = {
  connect: '連接錢包',
  connecting: '連線中…',
  wrongNetwork: '錯誤網路',
  copyAddress: '複製地址',
  copied: '已複製',
  copyFailed: '無法複製，請手動選取地址',
  disconnect: '中斷連線',
  disconnecting: '中斷中…',
  switchTo: (chain: string) => `切換至 ${chain}`,
  switching: '等待錢包確認切換…',
  switchRejected: '已取消切換網路，目前仍在錯誤網路。',
  switchUnsupported: (chainId: number) =>
    `前端未內建 chainId ${chainId} 的鏈參數，無法代為切換，請在錢包內手動切換。`,
  switchFailed: '切換網路失敗',
  walletOn: (chain: string) => `錢包目前網路：${chain}`,
  expectedNetwork: (chain: string) => `預期網路：${chain}`,
  chooseWallet: '使用的錢包',
  embeddedWallet: 'Email 嵌入式錢包',
  needsWallet: '已登入，但目前沒有已連線的錢包',
  connectAWallet: '連接錢包',
  unavailable: '登入功能未啟用',
  privyTimeout: '登入服務（Privy）初始化逾時，請確認 App ID、允許來源與網路連線後重新整理。',
  loginFailed: (code: string) => `登入未完成（${code}）`,
  contractWallet: '此錢包是合約錢包。本階段只支援 EOA，不支援 ERC-1271 合約簽名，後續簽名操作將無法使用。',
  eoaOnlyNote: '本階段只支援 EOA 錢包，不支援智慧合約錢包（ERC-1271）。',
  readOnlyNote: '登入只用來取得錢包地址；Gateway 不使用登入狀態，資料查詢為公開讀取。',
}

export const loginText = {
  walletButton: '連接 Web3 錢包',
  emailButton: 'Email 登入',
  pending: '登入視窗已開啟…',
  redirecting: '已登入，正在前往儀表板…',
}

export const envText = {
  configErrorTitle: '前端設定錯誤，已暫停顯示業務資料',
  loading: '正在向 Gateway 確認網路與部署資訊…',
  unavailableTitle: '無法取得 Gateway 的網路與部署資訊，已暫停顯示業務資料',
  chainMismatchTitle: '前端設定的網路與 Gateway 不一致，已暫停顯示業務資料',
  chainMismatchDetail: (expected: string, expectedId: number, actual: string, actualId: number) =>
    `前端預期 ${expected}（chainId ${expectedId}），Gateway 回報 ${actual}（chainId ${actualId}）。請修正 NEXT_PUBLIC_CHAIN_ID 或 Gateway 設定後重試。`,
  invalidMetaTitle: 'Gateway 回報的部署資訊不符預期，已暫停顯示業務資料',
  retry: '重試',
  retrying: '重試中…',
  requestId: (id: string) => `Request ID：${id}`,
  usingDefaultApi: (url: string) => `未設定 NEXT_PUBLIC_API_BASE_URL，使用開發預設值 ${url}。`,
}

export const dataText = {
  unknown: '暫時無法取得',
  placeholder: '—',
  connectPrompt: '請先連接錢包',
  staleSince: (time: string) => `更新失敗，顯示的是 ${time} 的資料，可能已過期`,
  loadFailed: '載入失敗',
  rateLimitedLoading: '請求過於頻繁，稍後自動重試',
}

export const userDashboardText = {
  available: '可用餘額',
  credentialTotal: '憑證總數',
  credentialActive: '進行中憑證',
  unitUsdc: 'USDC',
  unitCredential: '張',
  locked: (amount: string) => `圈存中 ${amount} USDC`,
  onChain: (amount: string) => `鏈上 ${amount} USDC`,
  onChainUnknown: '鏈上餘額暫時無法取得',
  allZero: '此地址目前在 Gateway 帳本中沒有餘額與憑證。',
  deficit: 'Gateway 回報此帳戶帳本有差額（deficit），數字可能不完整，請勿據此操作資金。',
  asOf: (block: string) => `餘額反映至已套用區塊 ${block}`,
}

export const providerListText = {
  stake: '質押',
  running: '運行中',
  inactive: '未接受新憑證',
  invalidEndpoint: '端點格式無效',
  empty: '目前尚無已註冊的供應商',
  truncated: (shown: number, total: number) => `依質押額顯示前 ${shown} 筆，共 ${total} 筆。`,
  statusNote: '「運行中」代表已質押註冊且可接受新憑證，不代表服務健康或經人工審核。',
}

export const providerDashboardText = {
  totalEarned: '累計收益（含待上鏈）',
  withdrawable: '鏈上可提領',
  onChainBalance: '鏈上餘額',
  credentialActive: '進行中憑證',
  unitUsdc: 'USDC',
  unitCredential: '張',
  pending: (amount: string) => `其中待上鏈 ${amount} USDC`,
  onChain: (amount: string) => `鏈上餘額 ${amount} USDC`,
  onChainUnknown: '鏈上餘額暫時無法取得',
  reserved: (amount: string) => `爭議保留 ${amount} USDC`,
  notRegistered: '此地址尚未註冊為供應商',
  notRegisteredDetail: '以下欄位沒有資料可顯示。供應商註冊需在鏈上質押，本階段前端不提供註冊操作。',
  registered: (stake: string) => `已註冊供應商 · 質押 ${stake} USDC`,
  notAccepting: '目前不接受新憑證',
  cooldown: (time: string) => `解質押冷卻中，至 ${time}`,
  cooldownEnded: (time: string) => `解質押冷卻期已於 ${time} 結束`,
}

export const syncText = {
  source: (chain: string, chainId: number, vault: string) => `資料來源：${chain}（chainId ${chainId}）· Vault ${vault}`,
  synced: '已同步',
  lagging: (blocks: string) => `同步中，落後 ${blocks} 個區塊；數值可能過期`,
  laggingUnknown: '同步中，落後區塊數未知；數值可能過期',
  degraded: '資料不完整',
  degradedGaps: (count: number, lowest: string | null) =>
    lowest ? `有 ${count} 段事件缺口（最低區塊 ${lowest}）` : `有 ${count} 段事件缺口`,
  unknown: '同步狀態未知',
  unknownRaw: (raw: string) => `同步狀態未知（Gateway 回報：${raw}）`,
  applied: (block: string) => `已套用區塊 ${block}`,
  appliedUnknown: '已套用區塊未知',
  safe: (block: string) => `safe 區塊 ${block}`,
  safeUnknown: 'safe 區塊未知',
  gatewayUpdated: (time: string) => `Indexer 回報時間 ${time}`,
  fetchedAt: (time: string) => `畫面取得時間 ${time}`,
  metaStale: (reason: string, time: string) => `無法更新同步狀態（${reason}），停留在 ${time}；以下資料可能已過期`,
  lastKnown: (status: string) => `最後已知狀態：${status}`,
}
