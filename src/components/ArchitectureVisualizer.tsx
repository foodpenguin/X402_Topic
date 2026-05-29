import React, { useState } from 'react';
import { Layers, ArrowRight, ShieldCheck, Cpu, Key, HelpCircle, Activity, Landmark } from 'lucide-react';

interface SystemNode {
  id: string;
  name: string;
  shortLabel: string;
  description: string;
  technologies: string[];
  cryptoMethod: string;
  role: string;
  status: '在線' | '活動中' | '已同步' | '待命';
  stepNum: number;
}

export const ArchitectureVisualizer: React.FC = () => {
  const [activeNode, setActiveNode] = useState<string>('prompter');

  const systemNodes: SystemNode[] = [
    {
      id: 'prompter',
      name: '1. AI 請求發起端 / 消費者客戶端',
      shortLabel: '消費者客戶端',
      description: '鏈下消費者（可為人工操作或自動化 API 代理人），在高頻毫秒級扣費循環內發送 AI 推理請求（例如呼叫 Gemini）。',
      technologies: ['React Web3 SDK', 'Ethers.js / Solana Web3', '本地 ECDSA 密鑰庫'],
      cryptoMethod: '基於遞增 Nonce 哈希的 secp256k1 簽署機制',
      role: '生成使用者提示詞，並為流式傳輸中接收到的每一個字元即時簽名、傳送微型序列。',
      status: '在線',
      stepNum: 1,
    },
    {
      id: 'x402-router',
      name: '2. x402 串流協議中繼網關',
      shortLabel: '協議路由器',
      description: '鏈下微支付通道仲裁網關。即時監控流量、校驗傳入字元的序列密鑰雜湊，維持雙向狀態通道與計費帳目一致。',
      technologies: ['ERC-7611 代幣規範', 'JSON-RPC 網關', '零延遲分流中繼'],
      cryptoMethod: '遞迴式遞增序列簽章校驗結構 (Recursive Signature Sequence)',
      role: '維護鏈下狀態虛擬帳本，確保發送端傳出的每一個字元都對應到一張合法支付簽單。',
      status: '活動中',
      stepNum: 2,
    },
    {
      id: 'collateral-vault',
      name: '3. 多鏈圈存擔保智能合約',
      shortLabel: '擔保金保險中心',
      description: '基於 ERC-7611 部署的鏈上資金存管保險箱。鎖定用戶初始充值的 USDC，在發生網路爭端或通道自然清結時直接核銷，提供供應商絕對付款保障。',
      technologies: ['Solidity 智能合約', 'Rust Anchor 程式碼', '多重簽名 Gnosis Safe'],
      cryptoMethod: 'ERC-20 鎖定與多簽共識密鑰機制',
      role: '以極致安全的鏈上債務擔保，為鏈下極速通訊流進行實時墊付信用擔保。',
      status: '已同步',
      stepNum: 3,
    },
    {
      id: 'rollup-bridger',
      name: '4. 零知識/樂觀 Rollup 累加器',
      shortLabel: '批次打包壓縮端',
      description: '將數萬筆本地狀態通道小額交易打包歸併。透過生成彙整證明，在最後結算時大幅節省 Gas 燃料燃燒。',
      technologies: ['ZK-Rollups (簡約累積證明)', 'Optimistic Batches', 'Merkle Tree 根結構'],
      cryptoMethod: '簡潔非互動式知識論證 (PLONK)',
      role: '建構 Merkle 承諾樹，將多個離線小額字元扣款合併，並將淨餘額變更一次性上鏈。',
      status: '活動中',
      stepNum: 4,
    },
    {
      id: 'settlement-engine',
      name: '5. 多鏈流動性結算與解鎖引擎',
      shortLabel: '跨鏈流動性結算',
      description: '利用去中心化流動性節點（例如 Base CCTP、Solana）執行最終資金清算，將累計應支付 USDC 發放至 AI 供應商的目標地址。',
      technologies: ['Chainlink CCIP', 'Circle CCTP', '互操作性智能合約'],
      cryptoMethod: '多方安全計算 (MPC) 跨鏈橋驗證',
      role: '在合約關閉或周期 Epoch 結束時，觸發即時流動性撥付給 AI 供應商。',
      status: '待命',
      stepNum: 5,
    },
  ];

  const currentSelection = systemNodes.find(n => n.id === activeNode) || systemNodes[0];

  return (
    <div className="retro-card p-5 space-y-5" id="architecture-visualizer">
      <div>
        <div className="flex items-center gap-2 mb-1">
          <div className="p-1 px-2.5 bg-[#FFD93D]/30 border-2 border-[#4F200D] text-[#4F200D] text-xs font-bold uppercase tracking-wider">
            SYSTEM ARCHITECTURE
          </div>
          <h2 className="font-display font-black text-base text-[#4F200D]">x402 協議運作模組與資金結算拓撲圖</h2>
        </div>
        <p className="text-xs text-[#4F200D]/75 font-sans">
          鏈下高頻 AI 提示詞微型付費如何打包清算並安全呈現在 Web3 網路上。點擊下方各節點以檢查即時診斷：
        </p>
      </div>

      {/* Interactive Node Flowchart Map */}
      <div className="p-4 bg-[#F6F1E9]/40 border-2 border-[#4F200D] rounded relative overflow-x-auto">
        <div className="flex items-center justify-between min-w-[700px] gap-2 pt-2">
          {systemNodes.map((node, index) => (
            <React.Fragment key={node.id}>
              {/* Node Button */}
              <button
                onClick={() => setActiveNode(node.id)}
                className={`relative p-3 border-2 text-center transition-all cursor-pointer w-32 flex flex-col items-center select-none ${
                  activeNode === node.id
                    ? 'bg-[#FFD93D] border-[#4F200D] shadow-[3px_3px_0px_0px_#4F200D] -translate-y-0.5'
                    : 'bg-white border-[#4F200D]/30 hover:border-[#4F200D] shadow-none'
                }`}
              >
                {/* Step circle badge */}
                <span className="absolute -top-3 left-3 bg-[#4F200D] text-white text-[9px] font-mono font-bold w-5 h-5 flex items-center justify-center rounded-full border-2 border-[#F6F1E9]">
                  {node.stepNum}
                </span>

                <div className="text-[10px] font-mono font-bold text-[#4F200D]/70 tracking-tight uppercase mt-1">
                  {node.shortLabel}
                </div>

                {/* Simulated Game Life Status Grid Dots */}
                <div className="flex gap-0.5 justify-center mt-1.5 mb-1.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${node.status === '活動中' || node.status === '在線' ? 'bg-[#FF9A00]' : 'bg-[#CCBEA5]'}`} />
                  <span className="w-1.5 h-1.5 rounded-full bg-[#FF9A00]" />
                  <span className={`w-1.5 h-1.5 rounded-full ${node.status === '活動中' ? 'bg-[#FF9A00] animate-pulse' : 'bg-[#CCBEA5]'}`} />
                </div>

                <div className="text-[11px] font-sans font-bold text-[#4F200D] leading-tight truncate w-full">
                  {node.name.split('. ').pop()}
                </div>
              </button>

              {/* Arrow Connector */}
              {index < systemNodes.length - 1 && (
                <div className="flex flex-col items-center text-[#4F200D]/30">
                  <ArrowRight className="w-4 h-4 stroke-[2.5] text-[#4F200D]/70" />
                  <span className="text-[8px] font-mono text-[#4F200D]/65 font-bold uppercase mt-0.5">ZKP</span>
                </div>
              )}
            </React.Fragment>
          ))}
        </div>
      </div>

      {/* Explanatory Details Box */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-2 border-[#4F200D] rounded overflow-hidden">
        {/* Detail Left Section */}
        <div className="bg-[#4F200D] text-[#F6F1E9] p-4 space-y-3 md:col-span-1 font-mono text-xs animate-fadeIn">
          <div className="flex justify-between items-center border-b border-gray-650 pb-2">
            <span className="text-gray-300 uppercase tracking-widest text-[9px] font-bold">Node Telemetry</span>
            <span className="bg-[#FF9A00] text-[#4F200D] font-bold font-sans px-1.5 py-0.5 rounded text-[9px] uppercase animate-pulse">
              ● {currentSelection.status}
            </span>
          </div>

          <div className="space-y-1">
            <span className="text-gray-300 uppercase tracking-wider text-[9px] font-sans font-bold">組件層定位:</span>
            <div className="text-sm font-bold font-display text-[#FFD93D]">{currentSelection.shortLabel}</div>
          </div>

          <div className="space-y-1">
            <span className="text-gray-300 uppercase tracking-wider text-[9px] font-sans font-bold">加密保護校驗:</span>
            <div className="text-[11px] flex items-center gap-1.5 leading-tight">
              <span className="text-gray-200 leading-normal font-sans text-[11px]">{currentSelection.cryptoMethod}</span>
            </div>
          </div>

          <div className="space-y-1">
            <span className="text-gray-350 uppercase tracking-wider text-[9px] font-sans font-bold">主流底層架構:</span>
            <div className="flex flex-wrap gap-1 mt-1">
              {currentSelection.technologies.map(tech => (
                <span key={tech} className="bg-white/10 text-[10px] text-gray-200 font-mono py-0.5 px-2 border border-white/20 rounded">
                  {tech}
                </span>
              ))}
            </div>
          </div>
        </div>

        {/* Detail Right Section */}
        <div className="bg-white p-4 md:col-span-2 space-y-3">
          <div>
            <h3 className="font-display font-black text-sm text-[#4F200D] flex items-center gap-2">
              <Cpu className="w-5 h-5 text-[#FF9A00]" />
              {currentSelection.name}
            </h3>
            <p className="text-xs text-[#4F200D]/80 mt-1 italic font-sans leading-relaxed">
              「{currentSelection.description}」
            </p>
          </div>

          <div className="border-t border-dashed border-[#4F200D]/20 pt-3">
            <div className="text-xs font-bold text-[#4F200D] uppercase font-sans tracking-wide mb-1 flex items-center gap-1">
              <Activity className="w-4 h-4 text-[#FF9A00]" />
              系統執行協議與職責範疇：
            </div>
            <p className="text-xs text-[#4F200D]/90 font-sans leading-relaxed">
              {currentSelection.role}
            </p>
          </div>

          {/* Interactive Flow Visualizer Mini Cards */}
          <div className="bg-[#F6F1E9]/40 border border-[#4F200D]/30 p-3 rounded grid grid-cols-2 gap-2 text-[10px] font-sans text-[#4F200D]">
            <div>
              <span className="text-[#4F200D]/60 font-bold">信任機制類型:</span>
              <p className="font-bold text-[#4F200D] leading-normal mt-0.5">多重簽章智能擔保託管</p>
            </div>
            <div>
              <span className="text-[#4F200D]/60 font-bold">高頻交易承載:</span>
              <p className="font-bold text-[#FF9A00] leading-normal mt-0.5">支援，鏈下秒級零 Gas 開銷</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
