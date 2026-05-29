import React, { useState } from 'react';
import { Wallet as WalletIcon, Coins, ArrowRightLeft, ShieldCheck } from 'lucide-react';
import { Wallet, ChainType } from '../types';

interface WalletConnectorProps {
  wallet: Wallet;
  onConnect: () => void;
  onDisconnect: () => void;
  onChangeChain: (chain: ChainType) => void;
  onAddFunds: (amountUsdc: number, amountEth: number) => void;
}

export const WalletConnector: React.FC<WalletConnectorProps> = ({
  wallet,
  onConnect,
  onDisconnect,
  onChangeChain,
  onAddFunds,
}) => {
  const [showChainSelector, setShowChainSelector] = useState(false);

  const chains: { id: ChainType; name: string; color: string; desc: string; speed: string; fee: string }[] = [
    { id: 'ethereum', name: '以太坊 Ethereum L1', color: 'bg-[#627EEA]/10 text-[#627EEA] border-[#627EEA]/20', desc: 'L1 安全結算根網路', speed: '12 秒 區塊確認', fee: '$2.50 Gas 手續費' },
    { id: 'arbitrum', name: 'Arbitrum One L2', color: 'bg-[#28A0F0]/10 text-[#28A0F0] border-[#28A0F0]/20', desc: '狀態通道原生 Rollup 鏈', speed: '0.5 秒 區塊確認', fee: '$0.05 Gas 手續費' },
    { id: 'solana', name: 'Solana Pay 鏈', color: 'bg-[#14F195]/10 text-[#001] border-[#14F195]/20', desc: '極速平行流結算引擎', speed: '400毫秒 區塊確認', fee: '<$0.001 Gas 手續費' },
    { id: 'optimism', name: 'Optimism L2', color: 'bg-[#FF0420]/10 text-[#FF0420] border-[#FF0420]/20', desc: '安全 EVM 微支付清算網路', speed: '1 秒 區塊確認', fee: '$0.04 Gas 手續費' },
  ];

  const currentChainInfo = chains.find(c => c.id === wallet.selectedChain) || chains[1];

  const formatAddress = (addr: string) => {
    if (addr.length < 10) return addr;
    return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
  };

  return (
    <div className="retro-card p-5 relative overflow-hidden" id="wallet-connector">
      {/* Subtle pixel art guide bar with warm orange/yellow/brown hues */}
      <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-[#FF9A00] via-[#FFD93D] to-[#4F200D]" />

      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <div className="p-2 bg-[#F6F1E9] border-2 border-[#4F200D] rounded">
            <WalletIcon className="w-5 h-5 text-[#4F200D]" />
          </div>
          <div>
            <h3 className="font-display font-medium text-sm text-[#4F200D]">Web3 錢包託管中心</h3>
            <p className="text-xs text-[#4F200D]/65 font-mono">x402 協議專用客戶端</p>
          </div>
        </div>

        {wallet.connected ? (
          <button
            onClick={onDisconnect}
            className="retro-btn text-xs px-3 py-1 bg-[#FFF0F0] hover:bg-[#FFE0E0] text-red-700 font-bold border-[#4F200D]"
            id="btn-disconnect"
          >
            中斷連線
          </button>
        ) : (
          <button
            onClick={onConnect}
            className="retro-btn retro-btn-primary text-xs px-4 py-1.5 font-bold"
            id="btn-connect"
          >
            ⚡ 連接錢包
          </button>
        )}
      </div>

      {wallet.connected ? (
        <div className="space-y-4">
          {/* Connected Details Frame */}
          <div className="bg-[#F6F1E9]/40 border-2 border-[#4F200D] p-3 rounded space-y-2">
            <div className="flex justify-between items-center text-xs font-mono">
              <span className="text-[#4F200D]/70 font-sans font-bold">智能虛擬帳戶:</span>
              <span className="font-bold flex items-center gap-1 text-[#4F200D]">
                <ShieldCheck className="w-3.5 h-3.5 text-[#FF9A00] inline" />
                {formatAddress(wallet.address)}
              </span>
            </div>

            <div className="flex justify-between items-center text-xs font-mono">
              <span className="text-[#4F200D]/70 font-sans font-bold">當前清算網路:</span>
              <button
                onClick={() => setShowChainSelector(!showChainSelector)}
                className="font-bold text-[#4F200D] underline hover:text-[#FF9A00] flex items-center gap-1"
                title="點擊切換結算鏈"
              >
                {currentChainInfo.name} ▾
              </button>
            </div>
          </div>

          {/* Chain Selector Panel */}
          {showChainSelector && (
            <div className="border-2 border-dashed border-[#4F200D] p-2 bg-white rounded space-y-2 animate-fadeIn">
              <p className="text-[10px] font-bold font-mono text-[#4F200D]/70 uppercase px-1">選擇最終清算通道合約層 (Settlement Layer)</p>
              <div className="grid grid-cols-2 gap-1.5">
                {chains.map((chain) => (
                  <button
                    key={chain.id}
                    onClick={() => {
                      onChangeChain(chain.id);
                      setShowChainSelector(false);
                    }}
                    className={`p-2 text-left text-xs border-2 transition-all ${
                      wallet.selectedChain === chain.id
                        ? 'border-[#4F200D] bg-[#FFD93D]/20 font-bold'
                        : 'border-[#F6F1E9] hover:border-[#4F200D] bg-white text-[#4F200D]'
                    }`}
                  >
                    <div className="font-display font-medium text-[#4F200D]">{chain.name}</div>
                    <div className="text-[9px] font-mono text-[#4F200D]/70 tracking-tight">{chain.desc}</div>
                    <div className="flex justify-between mt-1 text-[8px] font-mono text-[#4F200D]/50 border-t border-dashed border-gray-100 pt-0.5">
                      <span>{chain.speed}</span>
                      <span>{chain.fee}</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Balances Section */}
          <div className="grid grid-cols-2 gap-3" id="wallet-balances">
            <div className="border-2 border-[#4F200D] bg-[#FFD93D]/10 p-3 rounded text-[#4F200D]">
              <div className="flex items-center gap-1.5 mb-1 text-[#4F200D]/80">
                <Coins className="w-4 h-4 text-[#FF9A00]" />
                <span className="text-[10px] font-bold tracking-wider">USDC 支付額度</span>
              </div>
              <div className="font-mono text-lg font-bold">
                {wallet.balanceUsdc.toFixed(4)} <span className="text-xs">USDC</span>
              </div>
              <div className="text-[9px] text-[#4F200D]/75 font-sans mt-1">
                預備圈存 AI 通道抵押
              </div>
            </div>

            <div className="border-2 border-[#4F200D] bg-[#F6F1E9]/80 p-3 rounded text-[#4F200D]">
              <div className="flex items-center gap-1.5 mb-1 text-[#4F200D]/80">
                <ArrowRightLeft className="w-4 h-4 text-[#FF9A00]" />
                <span className="text-[10px] font-bold tracking-wider">Gas燃料代幣</span>
              </div>
              <div className="font-mono text-lg font-bold">
                {wallet.balanceEth.toFixed(4)} <span className="text-xs">{wallet.selectedChain === 'solana' ? 'SOL' : 'ETH'}</span>
              </div>
              <div className="text-[9px] text-[#4F200D]/75 font-sans mt-1">
                多鏈批次結算手續費
              </div>
            </div>
          </div>

          {/* Quick Faucet Actions */}
          <div className="flex items-center justify-between text-xs pt-1">
            <span className="text-[#4F200D]/70">需要測試資產？</span>
            <div className="flex gap-2">
              <button
                onClick={() => onAddFunds(10, 0.05)}
                className="retro-btn text-[10px] px-2 py-0.5 bg-[#FFD93D]/10 text-[#4F200D] border-[#4F200D] hover:bg-[#FFD93D]/30 font-bold"
                title="領取免費模擬代幣"
              >
                🪙 領取水龍頭 Faucet
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="py-6 text-center text-sm text-[#4F200D]/70 bg-[#F6F1E9]/30 border-2 border-dashed border-[#4F200D]/20 rounded space-y-3 p-3">
          <p className="text-xs font-sans">錢包未連接。請連接託管錢包以開啟毫秒級的 x402 離線簽章高頻串流扣費測試。</p>
          <button
            onClick={onConnect}
            className="retro-btn retro-btn-primary px-4 py-2 font-bold text-xs"
          >
            ⚡ 連接一鍵測試帳戶
          </button>
        </div>
      )}
    </div>
  );
};
