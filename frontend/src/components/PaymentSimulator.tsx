import React, { useState, useEffect, useRef } from 'react';
import { Terminal, Play, Square, Settings, RefreshCw, Sparkles, Zap, Key } from 'lucide-react';
import { Wallet, Transaction } from '../types';

interface PaymentSimulatorProps {
  wallet: Wallet;
  onPaymentProcessed: (amountUsdc: number, signature: string, sequence: number) => void;
  onAddTransaction: (tx: Transaction) => void;
  onLogMessage: (text: string, category: 'node' | 'contract' | 'chain' | 'payment', severity: 'info' | 'success' | 'warning') => void;
}

const PRESET_ANSWERS = {
  erc7611: `【ERC-7611 規格與 x402 協議運作原理】
x402 協議將高頻鏈下通訊請求與鏈上強安全性完美橋接，藉由 Tokenized Streams（串流代金券 NFT）表徵安全的預扣款連線通道：
1. [通道開啟] 用戶的智能帳戶合約（EIP-4337）在合約中圈存 USDC 做為支付押金。
2. [極速串流] 鏈下 Gateway (AI 節點) 以每秒 80 個字元的速率流式傳輸 GPT/Gemini 輸出的 Token。
3. [防篡單簽] 用戶端本地瀏覽器秒級簽署 ECDSA 遞增哈希序列（每個字元耗費星點 0.0001 USDC），無需支付任何鏈上 Gas 費。
4. [批次清算] 待連線結束或達清單閾值時，由中介彙整一萬筆微交易，打包成單一 Optimistic 證明提交至 Arbitrum L2，省下 99% 的昂貴 Gas。`,

  crosschain: `【跨鏈意圖求解運作機制說明】
正在初始化跨鏈即時支付結算路徑：
- 初始合約存管鏈：Arbitrum L2 (預扣錨定池：0x9924...b991)
- 最終目標結算鏈：Solana Mainnet (流動性結算網關：SOL-x402-9A)
- 中間件橋接：在通道關閉後，中繼器將於 L1 自動提交零知識包含證明 (ZKP)。
- 結算延遲：鏈下極速授權小於 5 毫秒，多鏈批次結算採非同步延遲完成。
- 當前資金池閾值：單一通道達 $2.50 USDC 或 epochs 已達 24 小時。目前共收納並承載 942 筆高頻微支付帳單。`,

  autonomousAgent: `【自適應 AI 代理腳本運行日誌 v2.4.1】
正在檢查本地安全密鑰庫... [OK] 載入 ECDSA 離線密鑰: key_pri_x402_sepolia_0x9。
驗證 Gemini 3.5 智慧模型串流授權中。
狀態：已連接至鏈上合約 Gatekeeper 連線通道。
單價：每個字元 0.00015 USDC (約合每千字 $0.15 USDC，性價比極高)。
通道當前可用擔保額度：$12.50 USDC。
簽署最新遞增憑證 Hash: 0x9f8842e1deca6c0e5b7fb55c010d2871f9801db...
自動化扣費代理人已就緒，正實時監督微交易通道。`
};

export const PaymentSimulator: React.FC<PaymentSimulatorProps> = ({
  wallet,
  onPaymentProcessed,
  onAddTransaction,
  onLogMessage,
}) => {
  const [promptInput, setPromptInput] = useState('');
  const [selectedPreset, setSelectedPreset] = useState<'erc7611' | 'crosschain' | 'autonomousAgent'>('erc7611');
  const [isStreaming, setIsStreaming] = useState(false);
  const [textBuffer, setTextBuffer] = useState('');
  const [charsProcessed, setCharsProcessed] = useState(0);
  const [totalCost, setTotalCost] = useState(0);
  const [ratePerChar, setRatePerChar] = useState(0.0001); // 0.0001 USDC per char
  const [signSpeed, setSignSpeed] = useState(30); // ms per char (speed of character stream)

  // Web3 state signatures
  const [currentSig, setCurrentSig] = useState('0x00000000000000000000...0000');
  const [sequence, setSequence] = useState(0);

  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const streamTextRef = useRef('');

  // Stop streaming if wallet disconnected
  useEffect(() => {
    if (!wallet.connected && isStreaming) {
      stopStream();
      onLogMessage('串流終止：錢包已離線。', 'payment', 'warning');
    }
  }, [wallet.connected]);

  const generateMockSignature = () => {
    const chars = '0123456789abcdef';
    let r = '0x';
    for (let i = 0; i < 40; i++) {
      r += chars[Math.floor(Math.random() * 16)];
    }
    return r + '...x402';
  };

  const startStream = () => {
    if (!wallet.connected) {
      onLogMessage('錯誤：無法開啟串流通道，請先連接錢包。', 'payment', 'warning');
      return;
    }

    const fullText = promptInput || PRESET_ANSWERS[selectedPreset];
    streamTextRef.current = fullText;
    setIsStreaming(true);
    setTextBuffer('');
    setCharsProcessed(0);
    setTotalCost(0);
    setSequence(0);

    onLogMessage(`開啟 x402 支付串流：單字收費：${ratePerChar} USDC/字元。`, 'node', 'info');
    onLogMessage(`合約調用成功：已鎖定連線擔保金 ${wallet.balanceUsdc.toFixed(2)} USDC`, 'contract', 'success');

    // Interval to release characters and deduct micro payments
    let index = 0;
    let accumulatedUsdc = 0;
    let seq = 1;

    timerRef.current = setInterval(() => {
      if (index >= fullText.length) {
        clearInterval(timerRef.current!);
        setIsStreaming(false);

        // Finalized chain settlement
        onLogMessage(`微串流支付成功！共處理：${accumulatedUsdc.toFixed(5)} USDC`, 'payment', 'success');
        onLogMessage(`x402 協議：遞增序號 ${seq} 包裝完成。批次打包結算佇列已提交至 ${wallet.selectedChain.toUpperCase()}。`, 'chain', 'success');

        const txHash = '0x' + Array.from({ length: 16 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('') + '...settled';
        onAddTransaction({
          id: Math.random().toString(),
          txHash,
          type: 'settlement',
          amount: accumulatedUsdc,
          token: 'USDC',
          status: 'completed',
          timestamp: new Date().toLocaleTimeString(),
          signature: generateMockSignature(),
          chain: wallet.selectedChain,
          sequence: seq,
        });
        return;
      }

      const nextChar = fullText[index];
      setTextBuffer(prev => prev + nextChar);
      index++;
      setCharsProcessed(index);

      // Deduct micro-payment
      accumulatedUsdc += ratePerChar;
      setTotalCost(accumulatedUsdc);

      // Generate off-chain signature
      const signature = generateMockSignature();
      setCurrentSig(signature);
      setSequence(seq);

      onPaymentProcessed(ratePerChar, signature, seq);

      // Log highly specific crypto-ledger ticks every 20 chars to avoid visual spam
      if (index % 15 === 0) {
        onLogMessage(`雙簽簽署完成 Seq #${seq} | 驗證 Hash: ${signature.slice(0, 18)} | 累計金額: ${accumulatedUsdc.toFixed(5)} USDC`, 'payment', 'info');
      }

      seq++;
    }, signSpeed);
  };

  const stopStream = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
    }
    setIsStreaming(false);
    onLogMessage(`用戶手動暫停 x402 串流支付通道。已確認結算至序號 #${sequence}。`, 'payment', 'warning');
  };

  const handlePresetChange = (preset: 'erc7611' | 'crosschain' | 'autonomousAgent') => {
    setSelectedPreset(preset);
    setPromptInput('');
  };

  return (
    <div className="retro-card p-5 space-y-4 relative" id="payment-simulator">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="p-1 px-2.5 bg-[#FFD93D]/30 border-2 border-[#4F200D] text-[#4F200D] text-xs font-bold uppercase tracking-wider flex items-center gap-1">
            <Sparkles className="w-3.5 h-3.5 text-[#FF9A00] inline" />
            AI 沙盒控制台
          </div>
          <h2 className="font-display font-black text-base text-[#4F200D]">x402 即時串流付費仿真測試</h2>
        </div>

        {isStreaming && (
          <span className="flex h-3 w-3 relative">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#FF9A00] opacity-75"></span>
            <span className="relative inline-flex rounded-full h-3 w-3 bg-[#FF9A00]"></span>
          </span>
        )}
      </div>

      {/* Preset buttons */}
      <div className="flex gap-1.5 flex-wrap">
        <button
          onClick={() => handlePresetChange('erc7611')}
          disabled={isStreaming}
          className={`px-3 py-1 text-xs border-2 font-bold font-sans ${
            selectedPreset === 'erc7611' && !promptInput
              ? 'bg-[#4F200D] text-white border-[#4F200D] shadow-[1px_1px_0px_0px_#4F200D]'
              : 'border-[#4F200D]/30 hover:bg-slate-100 text-[#4F200D]/80'
          }`}
        >
          📄 ERC-7611 協議背景
        </button>
        <button
          onClick={() => handlePresetChange('crosschain')}
          disabled={isStreaming}
          className={`px-3 py-1 text-xs border-2 font-bold font-sans ${
            selectedPreset === 'crosschain' && !promptInput
              ? 'bg-[#4F200D] text-white border-[#4F200D] shadow-[1px_1px_0px_0px_#4F200D]'
              : 'border-[#4F200D]/30 hover:bg-slate-100 text-[#4F200D]/80'
          }`}
        >
          ⚡ 跨鏈意圖清算流程
        </button>
        <button
          onClick={() => handlePresetChange('autonomousAgent')}
          disabled={isStreaming}
          className={`px-3 py-1 text-xs border-2 font-bold font-sans ${
            selectedPreset === 'autonomousAgent' && !promptInput
              ? 'bg-[#4F200D] text-white border-[#4F200D] shadow-[1px_1px_0px_0px_#4F200D]'
              : 'border-[#4F200D]/30 hover:bg-slate-100 text-[#4F200D]/80'
          }`}
        >
          🤖 智慧代理人交易日誌
        </button>
      </div>

      {/* Custom prompt text area */}
      <div className="space-y-1">
        <label className="block text-xs font-mono text-[#4F200D]/80 font-bold">自定義測試文字 (亦可手動輸入任何內容並串流付費)：</label>
        <textarea
          value={promptInput}
          onChange={(e) => {
            setPromptInput(e.target.value);
          }}
          disabled={isStreaming}
          placeholder="例如：請為我生成一份關於去中心化 AI 離線支付研究與 Biconomy 整合的報告..."
          className="w-full text-xs font-mono p-3 bg-white border-2 border-[#4F200D] rounded focus:outline-none focus:ring-1 focus:ring-[#FF9A00] text-[#4F200D] resize-none h-16"
        />
      </div>

      {/* Dashboard stream parameters sliders */}
      <div className="grid grid-cols-2 gap-4 border-2 border-dashed border-[#4F200D]/30 p-3 rounded bg-[#F6F1E9]/30 text-xs font-mono text-[#4F200D]">
        <div className="space-y-2">
          <div className="flex justify-between font-bold text-[11px]">
            <span className="text-[#4F200D]/75">單字收費單價 (Rate):</span>
            <span className="text-[#FF9A00] font-black">{ratePerChar.toFixed(5)} USDC</span>
          </div>
          <input
            type="range"
            min="0.00005"
            max="0.001"
            step="0.00005"
            value={ratePerChar}
            disabled={isStreaming}
            onChange={(e) => setRatePerChar(parseFloat(e.target.value))}
            className="w-full accent-[#4F200D]"
          />
          <div className="flex justify-between text-[10px] text-[#4F200D]/60 font-sans">
            <span>低單價 ($0.05/K)</span>
            <span>高額度 ($1.00/K)</span>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex justify-between font-bold text-[11px]">
            <span className="text-[#4F200D]/75">模型串流速率 (Speed):</span>
            <span className="text-[#FF9A00] font-black">{Math.round(1000 / signSpeed)} 字元 / 秒</span>
          </div>
          <input
            type="range"
            min="10"
            max="120"
            step="10"
            value={130 - signSpeed}
            disabled={isStreaming}
            onChange={(e) => setSignSpeed(130 - parseInt(e.target.value))}
            className="w-full accent-[#4F200D]"
          />
          <div className="flex justify-between text-[10px] text-[#4F200D]/60 font-sans">
            <span>舒適緩慢 (~8 cps)</span>
            <span>極速連發 (~100 cps)</span>
          </div>
        </div>
      </div>

      {/* Core Display Terminal / Output Block */}
      <div className="border-2 border-[#4F200D] rounded overflow-hidden">
        {/* Terminal Header */}
        <div className="bg-[#4F200D] text-[#F6F1E9] px-3 py-2 flex items-center justify-between text-xs font-mono">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-[#FFD93D]" />
            <span>x402 AI 串流加密管道 | SECURE STATE CHANNEL L2</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="bg-[#FF9A00] w-2.5 h-2.5 rounded-full" />
            <span className="bg-[#FFD93D] w-2.5 h-2.5 rounded-full" />
            <span className="bg-[#F6F1E9] w-2.5 h-2.5 rounded-full border border-gray-400" />
          </div>
        </div>

        {/* Terminal Output */}
        <div className="bg-white p-4 h-56 overflow-y-auto font-mono text-xs border-b-2 border-[#4F200D] leading-relaxed relative whitespace-pre-wrap text-[#4F200D]">
          {!textBuffer && !isStreaming ? (
            <div className="text-gray-400 text-center py-12">
              <Key className="w-8 h-8 mx-auto stroke-[1.5] mb-2 text-[#4F200D]/50" />
              <p className="font-display font-bold text-sm text-[#4F200D]">鏈下即時狀態通道未開啟</p>
              <p className="text-[11px] max-w-sm mx-auto mt-1 font-sans">請點擊下方<strong>「執行 AI 串流請求」</strong>按鈕，沙盒會即時模擬模型字元輸出與高頻 ECDSA 金流扣款。</p>
            </div>
          ) : (
            <>
              {textBuffer}
              {isStreaming && <span className="inline-block w-2 h-4 bg-[#FF9A00] ml-0.5 animate-pulse" />}
            </>
          )}
        </div>

        {/* Live micro stats overlay bar inside the terminal */}
        <div className="bg-[#FAF8F2] p-3 grid grid-cols-4 gap-2 text-center text-[10px] font-mono divide-x divide-gray-200 text-[#4F200D]">
          <div>
            <div className="text-[#4F200D]/60 font-bold">累計處理字數</div>
            <div className="text-sm font-bold text-[#4F200D]">{charsProcessed}</div>
          </div>
          <div>
            <div className="text-[#4F200D]/60 font-bold">累計扣款 (USDC)</div>
            <div className="text-sm font-bold text-[#FF9A00] font-mono">
              ${totalCost.toFixed(5)} <span className="text-[8px]">USDC</span>
            </div>
          </div>
          <div>
            <div className="text-[#4F200D]/60 font-bold">微支付簽章序列</div>
            <div className="text-sm font-bold text-[#4F200D] flex items-center justify-center gap-0.5 font-mono">
              <Zap className="w-3 h-3 text-[#FFD93D] fill-current" />
              {sequence}
            </div>
          </div>
          <div>
            <div className="text-[#4F200D]/60 font-bold">打包節省 Gas</div>
            <div className="text-sm font-bold text-[#4F200D] font-mono">
              ${(sequence * 0.05).toFixed(2)} <span className="text-[8px]">USD</span>
            </div>
          </div>
        </div>
      </div>

      {/* Action triggers */}
      <div className="flex gap-2 justify-end">
        {isStreaming ? (
          <button
            onClick={stopStream}
            className="retro-btn px-5 py-2.5 bg-red-100 hover:bg-red-200 text-red-900 font-bold text-sm flex items-center gap-2 border-[#4F200D]"
          >
            <Square className="w-4 h-4 fill-current text-red-800" />
            暫停串流扣費
          </button>
        ) : (
          <button
            onClick={startStream}
            disabled={!wallet.connected}
            className={`retro-btn retro-btn-primary px-6 py-2.5 text-sm flex items-center gap-2 font-bold ${!wallet.connected ? 'opacity-50 cursor-not-allowed' : ''}`}
          >
            <Play className="w-4 h-4 fill-current text-[#4F200D]" />
            執行 AI 串流請求
          </button>
        )}
      </div>

      {/* Hologram Sign Footer */}
      <div className="bg-[#FFFDEE] border-2 border-dashed border-[#CCBEA5] p-2 text-[9px] font-mono rounded flex justify-between items-center text-[#4F200D]/70 gap-2">
        <span className="font-bold flex items-center gap-1 whitespace-nowrap">
          <Key className="w-3 h-3 text-[#FF9A00] inline" />
          最新秒級 ECDSA 狀態簽章:
        </span>
        <span className="truncate text-right text-[#4F200D]/80 font-bold">{currentSig}</span>
      </div>
    </div>
  );
};
