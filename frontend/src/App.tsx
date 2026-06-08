import { useState } from 'react';
import { Wallet, StateChannel, LogMessage, Transaction, ChainType } from './types';
import { WalletConnector } from './components/WalletConnector';
import { PaymentSimulator } from './components/PaymentSimulator';
import { ArchitectureVisualizer } from './components/ArchitectureVisualizer';
import { ChannelMonitor } from './components/ChannelMonitor';
import { ConsoleLogger } from './components/ConsoleLogger';
import { 
  Sparkles, 
  Coins, 
  Info, 
  Layers, 
  RefreshCw, 
  Key, 
  ShieldCheck, 
  Heart, 
  Cpu, 
  Terminal, 
  Activity, 
  BookOpen, 
  UserCheck, 
  ArrowRight,
  ShieldAlert
} from 'lucide-react';

export default function App() {
  // Navigation Menu Tabs Selector (home, user, provider, docs)
  const [activeTab, setActiveTab] = useState<'home' | 'user' | 'provider' | 'docs'>('home');

  // Perspective Select for Users and Suppliers (供應商和用戶選單 - 連動原本功能模組)
  const [perspective, setPerspective] = useState<'user' | 'provider'>('user');
  
  // Technical spec and whitepaper tab active selector (文件與白皮書元素)
  const [activeDocTab, setActiveDocTab] = useState<'whitepaper' | 'technical'>('whitepaper');

  // Wallet Connection Simulation
  const [wallet, setWallet] = useState<Wallet>({
    connected: true, // 預設開啟連線以呈現流暢、高互動感的沙盒介面
    address: '0x7a2f402B6D411Ce2960627C1590F8e9381E1F402',
    balanceUsdc: 25.5000,
    balanceEth: 0.1245,
    selectedChain: 'arbitrum',
  });

  // State Channels Mock Database (狀態通道數據庫)
  const [channels, setChannels] = useState<StateChannel[]>([
    {
      id: '1',
      nodeName: 'Gemini 3.5 智慧助理文字串流 API (Text Stream)',
      modelType: 'text',
      status: 'active',
      collateral: 6.5000,
      totalPaid: 0.0000,
      openAt: '10:14:22 Z',
      rate: 0.0001,
      channelId: '98402',
      heartbeat: 'active',
      maxCapacity: 10.0,
    },
    {
      id: '2',
      nodeName: 'Imagen 4 高擬真大圖生成引擎 (Image Raw Canvas)',
      modelType: 'image',
      status: 'active',
      collateral: 20.0000,
      totalPaid: 0.4500,
      openAt: '10:18:05 Z',
      rate: 0.0035,
      channelId: '76112',
      heartbeat: 'idle',
      maxCapacity: 40.0,
    },
  ]);

  // Real-Time Diagnostic Ledger Logs (即時診斷虛擬帳本日誌)
  const [logs, setLogs] = useState<LogMessage[]>([
    {
      id: '1',
      timestamp: '10:14:02',
      text: 'x402 協議初始化：通道簽章中繼器與狀態通道處理器驗證完畢。',
      category: 'node',
      severity: 'info',
    },
    {
      id: '2',
      timestamp: '10:14:22',
      text: 'Registry 註冊合約廣播：State Channel #98402 完成 USDC 資金圈存與鏈上錨定。',
      category: 'contract',
      severity: 'success',
    },
    {
      id: '3',
      timestamp: '10:15:40',
      text: 'Arbitrum Rollup 同步：根狀態累積證明 Merkle 批次順利提交至 Arbitrum Sepolia。',
      category: 'chain',
      severity: 'success',
    },
    {
      id: '4',
      timestamp: '10:18:05',
      text: 'Imagen 4 伺服器認證完成：連線信道 stream-vault-76112 等級授權通過。',
      category: 'node',
      severity: 'info',
    },
  ]);

  // Historical Settled On-Chain Transactions (歷史鏈上交易結算記錄)
  const [transactions, setTransactions] = useState<Transaction[]>([
    {
      id: 'tx1',
      txHash: '0x882ae1c...29a',
      type: 'deposit',
      amount: 40.0,
      token: 'USDC',
      status: 'completed',
      timestamp: '10:12:00 Z',
      signature: '0xa9f8b41...x402',
      chain: 'arbitrum',
      sequence: 0,
    },
    {
      id: 'tx2',
      txHash: '0x42f8be9...7bb',
      type: 'settlement',
      amount: 0.2840,
      token: 'USDC',
      status: 'completed',
      timestamp: '10:14:00 Z',
      signature: '0x1de49fb...x402',
      chain: 'arbitrum',
      sequence: 142,
    }
  ]);

  // Helper callbacks (中文日誌廣播與狀態連線處理)
  const handleConnect = () => {
    setWallet({
      connected: true,
      address: '0x7a2f402B' + Math.floor(10000000 + Math.random() * 90000000) + 'E1F402',
      balanceUsdc: 25.5000,
      balanceEth: 0.1245,
      selectedChain: 'arbitrum',
    });
    addLog('Web3 錢包連線成功：已導入 EIP-4337 智能帳戶憑證。', 'contract', 'success');
  };

  const handleDisconnect = () => {
    setWallet(prev => ({ ...prev, connected: false }));
    addLog('錢包連線中斷：安全重置本地密鑰配對。', 'contract', 'warning');
  };

  const handleChangeChain = (chain: ChainType) => {
    setWallet(prev => ({
      ...prev,
      selectedChain: chain,
      balanceEth: chain === 'solana' ? 12.4200 : 0.0980
    }));
    addLog(`切換目標結算鏈路至：${chain.toUpperCase()}`, 'chain', 'info');
  };

  const handleAddFunds = (usdc: number, eth: number) => {
    setWallet(prev => ({
      ...prev,
      balanceUsdc: prev.balanceUsdc + usdc,
      balanceEth: prev.balanceEth + eth
    }));
    addLog(`領取測試代幣水龍頭成功：+${usdc} USDC 及 +${eth} Gas 通證已注入您的託管餘額。`, 'payment', 'success');
  };

  const addLog = (text: string, category: 'node' | 'contract' | 'chain' | 'payment', severity: 'info' | 'success' | 'warning' | 'error') => {
    const time = new Date().toLocaleTimeString();
    setLogs(prev => [
      {
        id: Math.random().toString(),
        timestamp: time,
        text,
        category,
        severity,
        trigger: 'system'
      },
      ...prev
    ]);
  };

  // Process live micro payment increments from text streamer
  const handlePaymentProcessed = (amountUsdc: number, signature: string, seq: number) => {
    // 1. Deduct collateral from the active Gemini state-channel (index 0)
    setChannels(prev => prev.map((chan, idx) => {
      if (idx === 0 && chan.status === 'active') {
        const nextCollateral = Math.max(0, chan.collateral - amountUsdc);
        return {
          ...chan,
          collateral: nextCollateral,
          totalPaid: chan.totalPaid + amountUsdc
        };
      }
      return chan;
    }));

    // 2. Also deduct from user's primary wallet USDC balance (to simulate total settlement pool)
    setWallet(prev => ({
      ...prev,
      balanceUsdc: Math.max(0, prev.balanceUsdc - amountUsdc)
    }));
  };

  const handleAddTransaction = (newTx: Transaction) => {
    setTransactions(prev => [newTx, ...prev]);
    // Close the Gemini channel mock during simulation finish
    setChannels(prev => prev.map((chan, idx) => {
      if (idx === 0) {
        return { ...chan, status: 'settled', collateral: 0 };
      }
      return chan;
    }));
  };

  const handleAddCollateral = (chanId: string, amount: number) => {
    // Deduct wallet USDCs
    setWallet(prev => ({ ...prev, balanceUsdc: prev.balanceUsdc - amount }));
    // Add to specific channel
    setChannels(prev => prev.map(c => {
      if (c.id === chanId) {
        return {
          ...c,
          collateral: c.collateral + amount,
          status: 'active' as const
        };
      }
      return c;
    }));
    addLog(`鏈上 Ledger 保險帳本充值成功：為通道注資 +${amount} USDC，狀態重啟。`, 'contract', 'success');
  };

  const handleForceClose = (chanId: string) => {
    setChannels(prev => prev.map(c => {
      if (c.id === chanId) {
        return { ...c, status: 'settled' as const, collateral: 0 };
      }
      return c;
    }));
    addLog(`執行強制結算：正彙整微支付序列證明，進行多鏈哈希特徵比對認證。`, 'chain', 'warning');
  };

  return (
    <div className="min-h-screen bg-[#F6F1E9] grid-bg flex flex-col selection:bg-[#FFD93D]/40 text-[#4F200D]">
      {/* Platform Header */}
      <header className="bg-white border-b-2 border-[#4F200D] py-4 px-6 md:px-12 sticky top-0 z-40 transition-colors shadow-sm" id="header">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          
          {/* Logo Title - Promotional Chinese layout */}
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded border-2 border-[#4F200D] bg-[#FFD93D] flex items-center justify-center shadow-[2px_2px_0px_0px_#4F200D]">
                <Coins className="w-4 h-4 text-[#4F200D] animate-bounce" />
              </div>
              <h1 className="font-display font-black text-xl md:text-2xl tracking-tight text-[#4F200D]">
                x402 <span className="text-[#FF9A00]">AI 微支付協議</span>
              </h1>
              <span className="bg-[#FFD93D]/30 border-2 border-[#4F200D] text-[#4F200D] text-[9px] font-mono font-black px-2 py-0.5 rounded-full">
                🚀 正式版本 v1.1.0
              </span>
            </div>
            <p className="text-xs md:text-sm font-sans font-bold text-[#4F200D]/85">
              結合 L402 離線授權與 Circle CCTP 跨鏈意圖的極速毫秒級智能結算架構
            </p>
          </div>

          {/* Quick wallet state tracker & perspective switch (供應商和用戶選單及錢包模組) */}
          <div className="flex items-center gap-3 w-full md:w-auto justify-between bg-white border-2 border-[#4F200D] p-2 rounded shadow-[2px_2px_0px_0px_#4F200D]">
            <div className="text-left font-mono">
              <span className="block text-[8px] text-[#4F200D]/70 font-bold uppercase tracking-wider">Web3 帳戶狀態</span>
              <span className="text-xs font-bold text-[#4F200D]">
                {wallet.connected ? `${wallet.address.slice(0, 6)}...${wallet.address.slice(-4)}` : '未連接'}
              </span>
            </div>
            <div className={`w-3 h-3 rounded-full border border-[#4F200D] ${wallet.connected ? 'bg-[#FF9A00]' : 'bg-red-500'}`} />
          </div>

        </div>
      </header>

      {/* Navigation Menu Tab Switcher & Launcher Design (選單連結按鈕設計 - 首頁、用戶、供應商、文件) */}
      <nav className="bg-[#FAF8F2] border-b-2 border-[#4F200D] py-3.5 px-6 md:px-12 sticky top-[72px] z-30 shadow-sm">
        <div className="max-w-7xl mx-auto flex flex-wrap gap-2.5 justify-center md:justify-start">
          <button
            onClick={() => {
              setActiveTab('home');
              addLog('導航切換：返回 x402 協議首頁宣傳中心。', 'node', 'info');
            }}
            className={`px-4 py-2 text-xs font-black border-2 transition-all cursor-pointer flex items-center gap-1.5 rounded ${
              activeTab === 'home'
                ? 'bg-[#FFD93D] border-[#4F200D] text-[#4F200D] shadow-[2px_2px_0px_0px_#4F200D] -translate-y-0.5'
                : 'bg-white border-[#4F200D]/30 text-[#4F200D]/60 hover:bg-[#F6F1E9]'
            }`}
          >
            🏠 協議首頁 (Home)
          </button>
          
          <button
            onClick={() => {
              setActiveTab('user');
              setPerspective('user');
              addLog('導航切換：進入用戶高頻 AI 扣款沙盒終端。', 'node', 'info');
            }}
            className={`px-4 py-2 text-xs font-black border-2 transition-all cursor-pointer flex items-center gap-1.5 rounded ${
              activeTab === 'user' ? 'bg-[#FF9A00] border-[#4F200D] text-white shadow-[2px_2px_0px_0px_#4F200D] -translate-y-0.5' : 'bg-white border-[#4F200D]/30 text-[#4F200D]/60 hover:bg-[#F6F1E9]'
            }`}
          >
            🙋‍♂️ 用戶體驗端 (User Sandbox)
          </button>

          <button
            onClick={() => {
              setActiveTab('provider');
              setPerspective('provider');
              addLog('導航切換：進入供應商智能通道與提現管理。', 'contract', 'info');
            }}
            className={`px-4 py-2 text-xs font-black border-2 transition-all cursor-pointer flex items-center gap-1.5 rounded ${
              activeTab === 'provider' ? 'bg-[#4F200D] text-white border-[#4F200D] shadow-[2px_2px_0px_0px_#4F200D] -translate-y-0.5' : 'bg-white border-[#4F200D]/30 text-[#4F200D]/60 hover:bg-[#F6F1E9]'
            }`}
          >
            🏢 供應商後台 (Provider Station)
          </button>

          <button
            onClick={() => {
              setActiveTab('docs');
              addLog('導航切換：讀取 L402 精規學術白皮書及合約 API。', 'chain', 'info');
            }}
            className={`px-4 py-2 text-xs font-black border-2 transition-all cursor-pointer flex items-center gap-1.5 rounded ${
              activeTab === 'docs' ? 'bg-[#28A0F0] text-white border-[#4F200D] shadow-[2px_2px_0px_0px_#4F200D] -translate-y-0.5' : 'bg-white border-[#4F200D]/30 text-[#4F200D]/60 hover:bg-[#F6F1E9]'
            }`}
          >
            📄 技術文件與白皮書 (Documents)
          </button>
        </div>
      </nav>

      {/* Main Container Dashboard */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-4 md:px-12 py-8 space-y-8" id="main-content">
        
        {/* ==================== VIEW 1: HOME (首頁 / 具有吸引性與宣傳效果，又不失專業) ==================== */}
        {activeTab === 'home' && (
          <div className="space-y-8 animate-fadeIn">
            {/* Promotional Hero Section with Saturated Grids */}
            <section className="bg-white border-2 border-[#4F200D] shadow-[4px_4px_0px_0px_#4F200D] p-8 relative overflow-hidden rounded-lg">
              <div className="absolute top-0 right-0 w-36 h-36 bg-[#FFD93D] rounded-bl-full border-b-2 border-l-2 border-[#4F200D] opacity-20 pointer-events-none" />
              
              <div className="space-y-4 max-w-4xl relative z-10">
                <div className="flex items-center gap-1.5 bg-[#FFD93D]/20 border border-[#4F200D]/40 text-[#4F200D] py-1 px-3 text-xs font-black rounded w-fit">
                  <Sparkles className="w-3.5 h-3.5 text-[#FF9A00] animate-spin" />
                  開源自主物聯網 & AI 代理微型結算通用網路 (ERC-7611)
                </div>
                
                <h2 className="font-display font-black text-2xl md:text-4xl text-[#4F200D] leading-tight">
                  突破 AI API 的支付阻礙：<br />
                  <span className="text-[#FF9A00]">Zero-Gas、離線簽署、毫秒極速</span> 智能結算協定
                </h2>

                <p className="text-sm font-semibold text-[#4F200D]/90 leading-relaxed max-w-3xl">
                  傳統 Web2 支付充斥信用卡巨額跨國手續費與高昂起付天花板，而現有 Web3 區塊鏈因單筆打包延遲（12s 以上）及高昂 Gas 費用，無法承載 AI 每秒百次的 Token 微支付通訊。
                  <strong>x402 協議基於 L402 標準規格部署</strong>，透過在鏈上智能合約存管 (Escrow Lock) USDC 做為預存擔保金，在離線端讓用戶高速進行 ECDSA 微型哈希證明簽署，做到
                  <span className="bg-[#FF9A00] text-white px-1 ml-1 font-bold rounded">延遲小於 5 毫秒 & 零氣費</span> 計算。通訊期滿後，再由後台批次打包歸併 (ZK Rollup) 結算回 Arbitrum 或 Solana 鏈路！
                </p>

                {/* Inline Stats Board - Professional Telemetry */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-3 border-t border-b border-dashed border-[#4F200D]/20 mt-6 text-center">
                  <div className="space-y-1 p-2 bg-[#F6F1E9]/40 rounded border border-[#4F200D]/10">
                    <span className="block text-[10px] text-[#4F200D]/65 font-bold uppercase">在線 API 認證節點</span>
                    <span className="text-xl font-black text-[#4F200D] flex items-center justify-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block animate-pulse" />
                      1,492 個
                    </span>
                  </div>
                  <div className="space-y-1 p-2 bg-[#F6F1E9]/40 rounded border border-[#4F200D]/10">
                    <span className="block text-[10px] text-[#4F200D]/65 font-bold uppercase">雙向通道鎖定TVL</span>
                    <span className="text-xl font-black text-[#FF9A00]">$2.48M USDC</span>
                  </div>
                  <div className="space-y-1 p-2 bg-[#F6F1E9]/40 rounded border border-[#4F200D]/10">
                    <span className="block text-[10px] text-[#4F200D]/65 font-bold uppercase">每筆字元清算手續費</span>
                    <span className="text-xl font-black text-emerald-800">$0.00000 Gas</span>
                  </div>
                  <div className="space-y-1 p-2 bg-[#F6F1E9]/40 rounded border border-[#4F200D]/10">
                    <span className="block text-[10px] text-[#4F200D]/65 font-bold uppercase">端對端通訊延遲</span>
                    <span className="text-xl font-black text-[#4F200D]">&lt; 4.5 毫秒</span>
                  </div>
                </div>
              </div>
            </section>

            {/* Quick Gateways with Buttons Switch Layout (在首頁建立選單連結按鈕設計，直覺易懂) */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6" id="home-gateways">
              {/* User Sandbox Card Launch */}
              <div className="bg-white border-2 border-[#4F200D] p-6 shadow-[3px_3px_0px_0px_#4F200D] flex flex-col justify-between space-y-4 rounded-md">
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-[#FF9A00]">
                    <div className="p-1 rounded bg-[#FF9A00]/10 border border-[#FF9A00]/25">
                      <UserCheck className="w-5 h-5" />
                    </div>
                    <h3 className="font-display font-black text-base text-[#4F200D]">
                      🙋‍♂️ 消費用戶體驗終端
                    </h3>
                  </div>
                  <p className="text-xs text-[#4F200D]/80 leading-relaxed">
                    在沙盒中模擬您的 Web3 錢包，領取免費測試代幣 (Faucet USDC)。輸入自定義提問或開啟預設電報，體驗毫秒級高頻簽署 L402 支票，感受氣費 100% 免除的無感極致串流阻礙！
                  </p>
                </div>
                
                <button
                  onClick={() => {
                    setActiveTab('user');
                    setPerspective('user');
                    addLog('系統跳轉：已從捷徑導航至用戶體驗面板。', 'node', 'info');
                  }}
                  className="retro-btn retro-btn-primary w-full py-2.5 text-xs font-bold flex items-center justify-center gap-1"
                >
                  進入用戶沙盒調用 ⚡ <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Provider Backoffice Card Launch */}
              <div className="bg-white border-2 border-[#4F200D] p-6 shadow-[3px_3px_0px_0px_#4F200D] flex flex-col justify-between space-y-4 rounded-md">
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-[#4F200D]">
                    <div className="p-1 rounded bg-[#4F200D]/10 border border-[#4F200D]/25">
                      <Cpu className="w-5 h-5" />
                    </div>
                    <h3 className="font-display font-black text-base text-[#4F200D]">
                      🏢 節點供應商監控台
                    </h3>
                  </div>
                  <p className="text-xs text-[#4F200D]/80 leading-relaxed">
                    模擬 AI API 端點服務運作。檢查已圈存的流動性保證金 (Escrow Live Hearts Meter)，觀看雙簽序列。如中途通訊異常，可發起單方鏈上強平退款仲裁，保證節點端絕對收益安全。
                  </p>
                </div>
                
                <button
                  onClick={() => {
                    setActiveTab('provider');
                    setPerspective('provider');
                    addLog('系統跳轉：已從捷徑導航至供應商管理台。', 'contract', 'info');
                  }}
                  className="retro-btn w-full py-2.5 text-xs text-white bg-[#4F200D] hover:bg-[#3D1809] font-bold flex items-center justify-center gap-1"
                >
                  進入供應商管理站 🛠️ <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Docs Hub Card Launch */}
              <div className="bg-white border-2 border-[#4F200D] p-6 shadow-[3px_3px_0px_0px_#4F200D] flex flex-col justify-between space-y-4 rounded-md">
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-[#28A0F0]">
                    <div className="p-1 rounded bg-[#28A0F0]/10 border border-[#28A0F0]/25">
                      <BookOpen className="w-5 h-5" />
                    </div>
                    <h3 className="font-display font-black text-base text-[#4F200D]">
                      📖 生態白皮書中心
                    </h3>
                  </div>
                  <p className="text-xs text-[#4F200D]/80 leading-relaxed">
                    精準專業的學術證明與合約架構表。探討 ERC-7611 細緻儲蓄存管規格、L402 HTTP 402 微支付標頭定義，以及 Solver 跨鏈意圖墊付網路等系統核心架構特徵。
                  </p>
                </div>
                
                <button
                  onClick={() => {
                    setActiveTab('docs');
                    addLog('系統跳轉：已從捷徑導航至學術與技術文件庫。', 'chain', 'info');
                  }}
                  className="retro-btn w-full py-2.5 text-xs text-white bg-[#28A0F0] hover:bg-[#1C80C5] font-bold flex items-center justify-center gap-1"
                >
                  查閱技術文件 📜 <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Core Operational Process Telemetry Section */}
            <div className="bg-white border-2 border-[#4F200D] p-6 shadow-[3px_3px_0px_0px_#4F200D] rounded-md space-y-4">
              <div className="flex items-center gap-2 mb-2">
                <div className="w-2.5 h-5 bg-[#FFD93D] border border-[#4F200D]" />
                <h3 className="font-display font-black text-base text-[#4F200D]">
                  x402 端對端高頻結算生命周期拓撲 (Topology)
                </h3>
              </div>
              <p className="text-xs text-[#4F200D]/80 leading-relaxed">
                本系統設計極力縮減複雜操作。消費者只需點擊幾次，便能將帳戶資產質押至托管，隨後在毫秒內與 AI 模型建立高速信道。您可以在下方直接點擊並分析拓撲圖中各個元件的主流堆疊與簽署技術：
              </p>
              <ArchitectureVisualizer />
            </div>
          </div>
        )}

        {/* ==================== VIEW 2: USER SANDBOX (用戶體驗終端 / 原沙盒加錢包) ==================== */}
        {activeTab === 'user' && (
          <div className="space-y-8 animate-fadeIn">
            {/* Quick Tips */}
            <div className="bg-[#FFD93D]/15 border-2 border-dashed border-[#4F200D]/20 p-4 rounded-md text-xs font-mono text-[#4F200D] flex items-start gap-2.5">
              <Info className="w-4 h-4 text-[#FF9A00] shrink-0 mt-0.5 animate-bounce" />
              <div>
                <strong>🙋‍♂️ 本地調用指引 (User Handbook):</strong>{' '}
                <p className="mt-1 text-[11px] font-sans leading-relaxed">
                  1. 觀察右側<strong>錢包託管中心</strong>，已為您預置了 <strong>25.50 USDC</strong> 做為初始資金。<br />
                  2. 點擊<strong>「領取水龍頭」</strong>注入更多測試代幣；您也可以切換結算網路（如 Solana 或 Arbitrum L2）。<br />
                  3. 隨後，在左側輸入您想調用的 AI 提示詞提問（或使用預置電報模板），設定單字費率，點擊<strong>「執行 AI 串流請求」</strong>即可看著字元極速跑出並同步透過離線簽名扣費用！
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8" id="dashboard-grid-user">
              {/* Left Column - Simulator Ground */}
              <section className="lg:col-span-8 space-y-8">
                <PaymentSimulator
                  wallet={wallet}
                  onPaymentProcessed={handlePaymentProcessed}
                  onAddTransaction={handleAddTransaction}
                  onLogMessage={addLog}
                />
              </section>

              {/* Right Column - Wallet Center */}
              <aside className="lg:col-span-4 space-y-8">
                <WalletConnector
                  wallet={wallet}
                  onConnect={handleConnect}
                  onDisconnect={handleDisconnect}
                  onChangeChain={handleChangeChain}
                  onAddFunds={handleAddFunds}
                />
                
                {/* Micro Telemetry Widget */}
                <div className="retro-card p-5 space-y-2.5">
                  <div className="flex items-center gap-1.5 pb-1 border-b border-[#4F200D]/15">
                    <Activity className="w-4 h-4 text-[#FF9A00]" />
                    <span className="text-xs font-black">高頻微簽章心電儀</span>
                  </div>
                  <div className="space-y-2 text-[10px] font-mono text-[#4F200D]/80">
                    <div className="flex justify-between">
                      <span>ECDSA 簽署速度:</span>
                      <span className="font-bold">48 Hz / 毫秒級遞歸</span>
                    </div>
                    <div className="flex justify-between">
                      <span>已認證 L402 憑證:</span>
                      <span className="text-emerald-700 font-bold">L402-macaroon_aes_gcm</span>
                    </div>
                    <div className="flex justify-between">
                      <span>最新簽章 Nonce:</span>
                      <span className="font-bold">nonce_10492</span>
                    </div>
                  </div>
                </div>
              </aside>
            </div>
          </div>
        )}

        {/* ==================== VIEW 3: PROVIDER BACKOFFICE (供應商後台 / 觀察合約監視器 + 日誌 + 帳本) ==================== */}
        {activeTab === 'provider' && (
          <div className="space-y-8 animate-fadeIn">
            {/* Quick Tips */}
            <div className="bg-[#4F200D]/5 border-2 border-dashed border-[#4F200D]/20 p-4 rounded-md text-xs font-mono text-[#4F200D] flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <strong>🏢 供應商運維手冊 (Provider Node Manual):</strong>{' '}
                <p className="mt-1 text-[11px] font-sans leading-relaxed">
                  1. AI 微支付最迷人之處在於<strong>「供應商資金安全性」</strong>。即使消費者中途斷網，合約內已圈存抵押的 Escrow 仍然保障了扣款發放。<br />
                  2. 觀察下方<strong>狀態通道監控儀</strong>，您可在用戶發送完通訊後，點擊<strong>「結算並關閉通道」</strong>來模擬向區塊鏈網路請求提款核銷，將盈利提取回錢包。<br />
                  3. 中間的<strong>生命期觀測儀日誌</strong>和下方<strong>鏈上結算帳本</strong>，將即時印製所有 L2 公鑰校驗與 CCTP 跨鏈意圖墊付歷程！
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8" id="dashboard-grid-provider">
              {/* Left Column - Channel Monitor & Logs */}
              <section className="lg:col-span-8 space-y-8">
                {/* 1. Channel Monitor */}
                <ChannelMonitor
                  wallet={wallet}
                  channels={channels}
                  onAddCollateral={handleAddCollateral}
                  onForceClose={handleForceClose}
                  onLogMessage={addLog}
                />

                {/* 2. Real-time Security sequence console logger */}
                <ConsoleLogger
                  logs={logs}
                  onClearLogs={() => setLogs([])}
                />
              </section>

              {/* Right Column - Status Deck & Settled transaction logs */}
              <aside className="lg:col-span-4 space-y-8">
                
                {/* Specialized Node Server Status Hardware Dashboard Widget */}
                <div className="retro-card p-5 space-y-4">
                  <div className="flex items-center gap-2 pb-2 border-b border-[#4F200D]/10">
                    <Cpu className="w-5 h-5 text-[#FF9A00]" />
                    <h4 className="font-display font-black text-xs">Gemini AI 節點運行狀態</h4>
                  </div>

                  <div className="space-y-3 text-xs font-mono">
                    <div className="flex justify-between items-center bg-[#F6F1E9]/55 p-2 border border-[#4F200D]/10 rounded">
                      <span className="text-[#4F200D]/70">伺服器地址 IPV6:</span>
                      <span className="font-bold">x402::fe80:node:98402</span>
                    </div>

                    <div className="flex justify-between items-center bg-[#F6F1E9]/55 p-2 border border-[#4F200D]/10 rounded">
                      <span className="text-[#4F200D]/70">認證公鑰 (secp256k1):</span>
                      <span className="font-bold truncate max-w-[120px]">0x037f19f2be1a9e...</span>
                    </div>

                    <div className="flex justify-between items-center bg-[#F6F1E9]/55 p-2 border border-[#4F200D]/10 rounded">
                      <span className="text-[#4F200D]/70">中介 SDK 版本:</span>
                      <span className="font-bold text-emerald-800">C802_v1.0-Release</span>
                    </div>

                    <div className="flex justify-between items-center bg-[#F6F1E9]/55 p-2 border border-[#4F200D]/10 rounded">
                      <span className="text-[#4F200D]/70">累計解析 Character:</span>
                      <span className="font-bold text-[#FF9A00]">492,084 Chars</span>
                    </div>
                  </div>
                </div>

                {/* 3. On-chain settled logs history */}
                <div className="retro-card p-5 space-y-3">
                  <h3 className="font-display font-bold text-sm text-[#4F200D] border-b border-gray-100 pb-2 uppercase tracking-wide flex items-center gap-1.5">
                    <span className="w-1.5 h-3 bg-[#FF9A00]" />
                    🔗 供應商清帳虛擬歷史帳本
                  </h3>
                  <div className="space-y-2 h-[220px] overflow-y-auto pr-1">
                    {transactions.length === 0 ? (
                      <div className="py-12 text-center text-[11px] font-mono text-gray-400">
                        當前無歷史核銷結算單。
                      </div>
                    ) : (
                      transactions.map(tx => (
                        <div
                          key={tx.id}
                          className="border border-[#4F200D]/20 bg-[#F6F1E9]/40 p-2.5 rounded text-[10px] font-mono space-y-1.5 shadow-[1px_1px_0px_0px_transparent]"
                        >
                          <div className="flex justify-between items-center text-[#4F200D]/70 font-bold">
                            <span>{tx.type === 'deposit' ? 'DEPOSIT 入金劃撥' : 'ROLLUP 清算完成'}</span>
                            <span className="text-gray-400 font-normal">{tx.timestamp}</span>
                          </div>
                          
                          <div className="flex justify-between items-center text-xs">
                            <span className="font-bold underline text-[#4F200D] break-all max-w-[120px] truncate" title={tx.txHash}>
                              {tx.txHash}
                            </span>
                            <span className="font-bold text-[#FF9A00]">
                              {tx.amount.toFixed(4)} {tx.token}
                            </span>
                          </div>
    
                          <div className="flex justify-between text-[9px] text-[#4F200D]/80 border-t border-dashed border-[#4F200D]/20 pt-1">
                            <span>結算鏈: {tx.chain.toUpperCase()}</span>
                            <span>終端憑證序號: msg_seq_{tx.sequence}</span>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>

              </aside>
            </div>
          </div>
        )}

        {/* ==================== VIEW 4: DOCUMENTS (技術文件 / 包含白皮書與技術手冊) ==================== */}
        {activeTab === 'docs' && (
          <div className="space-y-8 animate-fadeIn">
            {/* Quick spec introduction */}
            <div className="bg-[#28A0F0]/10 border-2 border-dashed border-[#28A0F0]/30 p-4 rounded-md text-xs font-mono text-[#4F200D] flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-[#28A0F0]" />
                <div>
                  <strong>📜 x402 / ERC-7611 微通訊保證金標準認證套件</strong>
                  <p className="text-[11px] font-sans text-gray-600 mt-0.5">點擊下方讀取相關白皮書（技術理論與代碼實體）</p>
                </div>
              </div>
              <span className="text-[10px] bg-[#4F200D] text-white px-2 py-0.5 font-bold rounded">IETF 標準草案 v1.02</span>
            </div>

            {/* Document element built with tabs */}
            <div className="retro-card p-6 space-y-6" id="documentation-hub">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between border-b-2 border-[#4F200D] pb-3 gap-2">
                <div className="flex items-center gap-2">
                  <div className="p-1 px-2.5 bg-[#FFD93D]/30 border-2 border-[#4F200D] text-[#4F200D] text-xs font-bold uppercase tracking-wider">
                    DOCS & SPECIFICATION
                  </div>
                  <h3 className="font-display font-black text-base text-[#4F200D]">
                    文件與技術手冊中心
                  </h3>
                </div>

                {/* Tab buttons inside Document hub */}
                <div className="flex gap-1.5 self-stretch sm:self-auto">
                  <button
                    onClick={() => {
                      setActiveDocTab('whitepaper');
                      addLog('加載文件導航：x402 學術白皮書草卷。', 'node', 'info');
                    }}
                    className={`flex-1 sm:flex-initial px-3 py-1 text-xs font-bold border-2 transition-all ${
                      activeDocTab === 'whitepaper'
                        ? 'bg-[#4F200D] text-white border-[#4F200D]'
                        : 'bg-white border-[#4F200D]/30 text-[#4F200D]/70 hover:bg-[#F6F1E9]'
                    }`}
                  >
                    📖 相關白皮書
                  </button>
                  <button
                    onClick={() => {
                      setActiveDocTab('technical');
                      addLog('加載文件導航：微支付協議與 C802 規範。', 'contract', 'info');
                    }}
                    className={`flex-1 sm:flex-initial px-3 py-1 text-xs font-bold border-2 transition-all ${
                      activeDocTab === 'technical'
                        ? 'bg-[#4F200D] text-white border-[#4F200D]'
                        : 'bg-white border-[#4F200D]/30 text-[#4F200D]/70 hover:bg-[#F6F1E9]'
                    }`}
                  >
                    🛠️ 技術文件與合約規範
                  </button>
                </div>
              </div>

              {/* Dynamic tab contents (豐富專業的系統設計與宣傳美學) */}
              {activeDocTab === 'whitepaper' ? (
                <div className="space-y-6 text-sm text-[#4F200D]/90 leading-relaxed font-sans">
                  
                  {/* Decorative Academic Quote */}
                  <div className="bg-[#FFD93D]/10 p-4 border-l-4 border-[#FF9A00] space-y-1.5 rounded-r">
                    <h4 className="font-black text-[#4F200D]">
                      🚀 核心設計背景：M2M (機器對機器) 自主微結算經濟
                    </h4>
                    <p className="text-[12px] leading-relaxed">
                      隨著全自動 AI 代理人 (Autonomous Agents) 在搜尋、客服、代碼生成領域崛起，高頻低額度 (Sub-Cent) 的 API 通訊開銷成為阻礙。傳統 Web2 事後結算信用卡需要繁重的身分 KYC，且不支援單筆小於一美分的支付；而現行常規 Layer 1 區塊鏈在承載高頻微交易時，會面臨不敷使用的網路擁堵與昂貴的 Gas 開銷損耗。
                    </p>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-2">
                    <div className="bg-white border-2 border-[#4F200D] p-4 shadow-[2px_2px_0px_0px_#4F200D] space-y-2">
                      <h5 className="font-black text-[#FF9A00] text-sm">① 鏈下授權與 L402 憑證機制</h5>
                      <p className="text-xs text-[#4F200D]/80 leading-relaxed">
                        使用者在本地建立連線後，平台 Gateway 在合約中凍結 USDC 做為支付押金 (Collateral)。平台發送去中心化 L402 Macaroon 憑證給用戶。用戶在後續請求中不必重複提交交易上鏈，直接攜帶本地簽名與 AI 端微型通信，延遲小於 5 毫秒，且零 Gas 費！
                      </p>
                    </div>

                    <div className="bg-white border-2 border-[#4F200D] p-4 shadow-[2px_2px_0px_0px_#4F200D] space-y-2">
                      <h5 className="font-black text-[#FF9A00] text-sm">② 跨鏈流動性與 Circle CCTP 意圖求解</h5>
                      <p className="text-xs text-[#4F200D]/80 leading-relaxed">
                        為解決多鏈代幣分散與結算延遲痛點，一鍵式跨鏈 Intent Solver (意圖求解器) 會自動墊付燃料金，隨後在 Arbitrum 銷毀代幣與目標 Solana 完成非同步 CCTP 贖回。免除多鏈調用繁雜的手動跨鏈等待。
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <h5 className="font-black text-sm text-[#4F200D] flex items-center gap-1">
                      <span className="w-1.5 h-3 bg-[#FF9A00] inline-block" />
                      ③ 安全仲裁防護機制 (ECDSA Slipped Preimages)
                    </h5>
                    <p className="text-xs text-gray-600 leading-relaxed">
                      若消費者中途故意拔網線、退出通道以規避計費，x402 節點端可隨時呈遞最新的離線累計金流雜湊簽名單去智能合約發起「單方強平結算」仲塞。在 1 小時安全期過後，合約會將 AI 實際生成的字元所對應的金流撥付給供應商，並將餘額退還用戶，雙方皆享有絕對保證。
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-6 text-xs font-mono text-[#4F200D] leading-relaxed">
                  
                  {/* Visual Header Code mock snippet */}
                  <div className="bg-[#4F200D] text-[#F6F1E9] p-4 rounded space-y-2 font-mono text-[11px] shadow-sm">
                    <div className="text-[#FFD93D] font-bold">// L402 HTTP 402 原生微支付調用請求頭部</div>
                    <div>GET /api/v1/gemini/stream HTTP/1.1</div>
                    <div>Host: api.gemini-node.x402.org</div>
                    <div className="text-emerald-300">Authorization: L402 macaroon="A04bEgP21mx...", preimage="signature_settlement_0x2a1"</div>
                    <div className="text-[#F6F1E9]/60">X-E2EE-ECDH-Ephemeral: 0x5a1f28b4d...</div>
                  </div>

                  <div className="space-y-4">
                    <h4 className="font-bold text-xs font-display flex items-center gap-1.5 text-[#4F200D] border-b border-[#4F200D]/10 pb-1.5">
                      <span className="w-1.5 h-3 bg-[#FF9A00] inline-block" />
                      核心智能合約與技術堆疊架構表 (C802 / x402 規範)
                    </h4>
                    <table className="w-full text-[11px] border-2 border-[#4F200D]">
                      <thead>
                        <tr className="bg-[#4F200D]/10 font-bold border-b-2 border-[#4F200D]">
                          <th className="p-2 text-left">組件模組</th>
                          <th className="p-2 text-left">技術/協議</th>
                          <th className="p-2 text-left">核心主要功能說明</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#4F200D]/20">
                        <tr>
                          <td className="p-2 font-bold">前端介面</td>
                          <td className="p-2 text-blue-900 font-bold">React 19 / Vite</td>
                          <td className="p-2">極速、點陣懷舊沙盒診斷與心跳生命儀面板</td>
                        </tr>
                        <tr>
                          <td className="p-2 font-bold">錢包與無感 Gas</td>
                          <td className="p-2 text-purple-900 font-bold">Privy & Biconomy</td>
                          <td className="p-2">EIP-2612 存管簽章 / ERC-4337 免 Gas 手續費託管</td>
                        </tr>
                        <tr>
                          <td className="p-2 font-bold">後端中繼</td>
                          <td className="p-2 text-emerald-900 font-bold">Node.js / Redis</td>
                          <td className="p-2">高速圈存 Available-Lock 與防雙花 (Double-spend) 校驗</td>
                        </tr>
                        <tr>
                          <td className="p-2 font-bold">跨鏈墊付路徑</td>
                          <td className="p-2 text-amber-900 font-bold">Solver BOT / CCTP</td>
                          <td className="p-2">在 10 秒內秒級回補跨鏈資金，實現免阻礙代理調用流</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            {/* Topology diagrams right within Documents View */}
            <div className="bg-white border-2 border-[#4F200D] p-5 shadow-[2px_2px_0px_0px_#4F200D] rounded-md space-y-3">
              <h4 className="font-display font-black text-xs text-[#4F200D]">
                🔍 圖解協議數據清算路徑：
              </h4>
              <ArchitectureVisualizer />
            </div>
          </div>
        )}

      </main>

      {/* Platform Footer */}
      <footer className="bg-white border-t-2 border-[#4F200D] py-6 px-12 text-center text-xs font-mono text-[#4F200D]/70 mt-auto">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row justify-between items-center gap-3">
          <span>x402 AI 微支付串流協議設計 (基於 ERC-7611 微通訊保證金標準)</span>
          <div className="flex gap-4">
            <span className="hover:text-[#FF9A00] cursor-pointer underline" onClick={() => { setActiveTab('docs'); setActiveDocTab('whitepaper'); addLog('載入學術白皮書章節', 'node', 'info'); }}>白皮書規格</span>
            <span className="hover:text-[#FF9A00] cursor-pointer underline" onClick={() => { setActiveTab('docs'); setActiveDocTab('technical'); addLog('載入合約技術部署手冊', 'contract', 'info'); }}>技術手冊</span>
            <span className="hover:text-[#FF9A00] cursor-pointer underline">開源 GitHub</span>
          </div>
        </div>
      </footer>
    </div>
  );
}

