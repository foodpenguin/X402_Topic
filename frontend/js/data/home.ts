export const homeStats = [
  { value: '$2.48M', label: '累積結算量', suffix: '' },
  { value: '12,400', label: '已完成訂單', suffix: '+' },
  { value: '0.00%', label: '平均手續費', suffix: '' },
  { value: '6', label: '支援鏈數', suffix: '' },
]

export const homeFeatures = [
  {
    icon: 'cpu' as const,
    title: 'x402 AI 微支付協議',
    desc: '基於 HTTP 402 狀態碼的原生 AI 代理支付協議，無需傳統帳戶即可完成機器對機器的微交易。',
    tags: ['HTTP 402', 'AI Agent', 'Autonomous'],
  },
  {
    icon: 'globe' as const,
    title: '跨鏈即時結算',
    desc: '透過跨鏈橋接與原子交換技術，在 Ethereum、Arbitrum、Base 等多鏈間實現毫秒級資金結算。',
    tags: ['Cross-Chain', 'Atomic Swap', 'Real-Time'],
  },
  {
    icon: 'shield' as const,
    title: '智能合約安全托管',
    desc: '資金由經過審計的智能合約托管，多簽機制與時間鎖保障供應商與用戶雙方資金安全。',
    tags: ['Smart Contract', 'Multi-Sig', 'Audited'],
  },
  {
    icon: 'git-branch' as const,
    title: 'AI 路由最佳化',
    desc: '大型語言模型驅動的智能路由引擎，即時分析鏈上流動性與手續費，自動選擇最優結算路徑。',
    tags: ['LLM-Powered', 'Routing', 'Gas Optimized'],
  },
  {
    icon: 'lock' as const,
    title: 'Privy 無摩擦登入',
    desc: '整合 Privy SDK，支援 Email、Social Login、MetaMask 等多種身份驗證，降低 Web3 進入門檻。',
    tags: ['Privy', 'Web3 Auth', 'EVM Compatible'],
  },
  {
    icon: 'bar-chart' as const,
    title: 'API 供應商生態',
    desc: '開放的服務供應商架構，AI 服務開發者可透過 API Key 註冊服務，接入龐大的微支付基礎設施。',
    tags: ['API Economy', 'Provider SDK', 'Revenue Share'],
  },
]

export const homeSteps = [
  {
    num: '01',
    title: '連接錢包 / 登入',
    desc: '透過 Privy 以 Email 或 Web3 錢包快速完成身份認證，無需繁雜 KYC 流程。',
  },
  {
    num: '02',
    title: '儲值 & 選擇服務',
    desc: '儲值 USDC 或原生代幣，瀏覽供應商服務列表，取得 API Key 開始使用 AI 服務。',
  },
  {
    num: '03',
    title: '即時微支付結算',
    desc: 'x402 協議在每次 AI API 呼叫時自動觸發鏈上微支付，結算紀錄永久可驗證。',
  },
]

export const homeChains = [
  { name: 'Ethereum', color: '#627EEA' },
  { name: 'Arbitrum', color: '#28A0F0' },
  { name: 'Base', color: '#0052FF' },
  { name: 'Optimism', color: '#FF0420' },
  { name: 'Polygon', color: '#8247E5' },
  { name: 'Avalanche', color: '#E84142' },
]

export const homeTickerItems = [
  '⚡ x402 Protocol', '✦ Cross-Chain', '⬡ AI Micropayment',
  '◎ Zero Fee', '⟳ Real-Time Settlement', '⊕ Privy Auth',
  '⚡ x402 Protocol', '✦ Cross-Chain', '⬡ AI Micropayment',
  '◎ Zero Fee', '⟳ Real-Time Settlement', '⊕ Privy Auth',
]
