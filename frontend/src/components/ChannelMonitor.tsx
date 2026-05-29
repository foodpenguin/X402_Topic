import React from 'react';
import { Activity, ShieldAlert, Heart, Plus, Sparkles, AlertCircle, RefreshCw } from 'lucide-react';
import { StateChannel, Wallet } from '../types';

interface ChannelMonitorProps {
  wallet: Wallet;
  channels: StateChannel[];
  onAddCollateral: (channelId: string, amount: number) => void;
  onForceClose: (channelId: string) => void;
  onLogMessage: (text: string, category: 'node' | 'contract' | 'chain' | 'payment', severity: 'info' | 'success' | 'warning' | 'error') => void;
}

export const ChannelMonitor: React.FC<ChannelMonitorProps> = ({
  wallet,
  channels,
  onAddCollateral,
  onForceClose,
  onLogMessage,
}) => {
  // Render beautiful heart indicators based on collateral levels (from 1 to 5 hearts)
  const renderHeartMeter = (collateral: number, maxCapacity: number) => {
    const ratio = collateral / maxCapacity;
    const filledHearts = Math.ceil(ratio * 5); // 0 to 5 hearts representing "escrow life"
    
    return (
      <div className="flex gap-1 items-center" title={`通道保證金額度剩餘安全比例: ${(ratio * 100).toFixed(0)}%`}>
        {Array.from({ length: 5 }).map((_, idx) => (
          <span
            key={idx}
            className={`text-sm transition-all duration-300 ${
              idx < filledHearts
                ? 'text-[#FF9A00] scale-100 animate-pulse'
                : 'text-[#4F200D]/20 scale-95'
            }`}
          >
            ♥
          </span>
        ))}
      </div>
    );
  };

  const handleDeposit = (chan: StateChannel) => {
    if (!wallet.connected) {
      onLogMessage('無法增加保證金：請先連接錢包。', 'payment', 'warning');
      return;
    }
    const depositAmount = 5.0;
    if (wallet.balanceUsdc < depositAmount) {
      onLogMessage(`您皮夾的餘額不足，無法存入 ${depositAmount} USDC。`, 'payment', 'error');
      return;
    }
    onAddCollateral(chan.id, depositAmount);
    onLogMessage(`成功為狀態通道 #${chan.channelId} 增存保證金 ${depositAmount} USDC`, 'contract', 'success');
  };

  const handleClose = (chan: StateChannel) => {
    onForceClose(chan.id);
    onLogMessage(`啟動合約鏈上爭端清算序列：狀態通道 #${chan.channelId}。正遞交最新用戶簽章密鑰...`, 'chain', 'warning');
    onLogMessage(`微串流扣減累計付款總額 (${chan.totalPaid.toFixed(4)} USDC) 清結完畢。資金池將進入 1 小時安全鎖。`, 'contract', 'success');
  };

  return (
    <div className="retro-card p-5 space-y-4" id="channel-monitor">
      <div className="flex justify-between items-center">
        <div className="flex items-center gap-2">
          <div className="p-1 px-2.5 bg-[#FFD93D]/30 border-2 border-[#4F200D] text-[#4F200D] text-xs font-bold uppercase tracking-wider flex items-center gap-1">
            <Heart className="w-3.5 h-3.5 text-[#FF9A00] fill-current" />
            狀態通道監控儀
          </div>
          <h2 className="font-display font-black text-sm text-[#4F200D]">x402 合約金流通道狀態</h2>
        </div>
        <span className="text-xs font-mono font-bold text-[#4F200D]/70">
          活動節點: {channels.filter(c => c.status === 'active').length} 個
        </span>
      </div>

      <p className="text-xs text-[#4F200D]/80 font-sans leading-relaxed">
        <strong>狀態通道 (State Channels)</strong> 是由雙方多重簽署的合約鎖定池，圈存 USDC 代金。用戶每次請求流式資料時只要簽名離線授權單，就不需要耗時等公鏈打包，實現 <strong>$0.00 毫秒級交易</strong>。
      </p>

      {/* Channels Grid / Table */}
      <div className="space-y-3">
        {channels.length === 0 ? (
          <div className="py-8 text-center text-xs text-[#4F200D]/70 bg-[#F6F1E9]/30 border-2 border-dashed border-[#4F200D]/25 rounded">
            當前無任何活動中的支付通道。請點擊上方執行串流請求以開啟。
          </div>
        ) : (
          channels.map((chan) => (
            <div
              key={chan.id}
              className={`border-2 p-3.5 rounded-md flex flex-col md:flex-row justify-between items-start md:items-center gap-3 transition-colors ${
                chan.status === 'active'
                  ? 'border-[#4F200D] bg-white shadow-sm'
                  : 'border-[#4F200D]/15 bg-[#F6F1E9]/30 opacity-75'
              }`}
            >
              {/* Left Column: Channel Details */}
              <div className="space-y-1.5 w-full md:w-auto">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-sans font-bold text-xs text-[#4F200D]">
                    {chan.nodeName}
                  </span>
                  <span className="text-[10px] bg-[#FFD93D]/25 font-mono text-[#4F200D] px-1.5 py-0.5 rounded uppercase tracking-wider font-bold">
                    ID #{chan.channelId}
                  </span>
                  {chan.status === 'active' ? (
                    <span className="bg-emerald-50 text-emerald-800 text-[9px] font-mono font-bold px-1.5 py-0.2 select-none uppercase tracking-tight flex items-center gap-1 border border-emerald-200">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 animate-pulse" />
                      安全串流付費中
                    </span>
                  ) : (
                    <span className="bg-amber-50 text-[#FF9A00] text-[9px] font-display font-bold px-1.5 py-0.2 select-none uppercase border border-dashed border-[#FF9A00]/30 rounded">
                      已清算結算
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs font-mono text-gray-500">
                  <div className="flex items-center gap-1">
                    <span className="text-[#4F200D]/70 font-sans">收費單價:</span>
                    <span className="font-bold text-[#4F200D]">{chan.rate.toFixed(5)} USDC/c</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="text-[#4F200D]/70 font-sans">累計已扣:</span>
                    <span className="font-bold text-[#FF9A00]">{chan.totalPaid.toFixed(4)} USDC</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="text-[#4F200D]/70 font-sans">通道存管餘額:</span>
                    <span className="font-bold text-[#4F200D]">{chan.collateral.toFixed(2)} USDC</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[#4F200D]/70 font-sans">通道安全生命值:</span>
                    {renderHeartMeter(chan.collateral, chan.maxCapacity)}
                  </div>
                </div>
              </div>

              {/* Right Column: Active Actions */}
              {chan.status === 'active' ? (
                <div className="flex gap-2 w-full md:w-auto justify-end">
                  <button
                    onClick={() => handleDeposit(chan)}
                    disabled={!wallet.connected}
                    className="retro-btn text-xs px-2.5 py-1 text-[#4F200D] bg-[#FFD93D]/20 border-[#4F200D] font-bold flex items-center gap-1 hover:bg-[#FFD93D]/40"
                    title="注資 $5.00 USDC 以延長生命值"
                  >
                    <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
                    注資 $5 USDC
                  </button>

                  <button
                    onClick={() => handleClose(chan)}
                    className="retro-btn text-xs px-2.5 py-1 text-red-900 bg-[#FFF0F0] border-red-250 hover:bg-[#FFE0E0] font-bold"
                    title="立即在鏈上執行結算並關閉通道"
                  >
                    結算並關閉通道
                  </button>
                </div>
              ) : (
                <div className="text-[11px] font-mono text-[#4F200D]/70 w-full md:w-auto text-right flex items-center gap-1.5 bg-[#F6F1E9]/45 border border-dashed border-[#4F200D]/25 p-2 rounded">
                  <AlertCircle className="w-3.5 h-3.5 text-[#FF9A00]" />
                  清結證明已成功於 {wallet.selectedChain.toUpperCase()} 鏈上錨定打包。
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Technical Footnote */}
      <div className="bg-[#FFD93D]/10 border border-dashed border-[#4F200D]/20 p-3 text-[10px] font-mono text-[#4F200D]/75 rounded">
        <strong>💡 x402 爭端仲裁機制 (ERC-7611)：</strong> 如果用戶在中途重置連線或惡意不付費，API 節點可以隨時遞交最新的一筆雜湊簽名單去申請「強制提現結算」。安全生命值（心跳儀）代表圈存款還能支應多少字元的調用，若歸零則通道會自動休眠。
      </div>
    </div>
  );
};
