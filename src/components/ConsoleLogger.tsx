import React, { useState } from 'react';
import { Terminal, Database, Shield, Coins, Layers, Trash2 } from 'lucide-react';
import { LogMessage } from '../types';

interface ConsoleLoggerProps {
  logs: LogMessage[];
  onClearLogs: () => void;
}

export const ConsoleLogger: React.FC<ConsoleLoggerProps> = ({ logs, onClearLogs }) => {
  const [filter, setFilter] = useState<'all' | 'node' | 'contract' | 'chain' | 'payment'>('all');

  const filteredLogs = logs.filter(log => filter === 'all' || log.category === filter);

  const getCategoryIcon = (cat: string) => {
    switch (cat) {
      case 'node':
        return <Database className="w-3.5 h-3.5 text-[#FFD93D]" />;
      case 'contract':
        return <Shield className="w-3.5 h-3.5 text-[#FFD93D]" />;
      case 'payment':
        return <Coins className="w-3.5 h-3.5 text-[#FF9A00]" />;
      case 'chain':
        return <Layers className="w-3.5 h-3.5 text-[#FF9A00]" />;
      default:
        return <Terminal className="w-3.5 h-3.5 text-[#F6F1E9]/70" />;
    }
  };

  const getCategoryLabel = (cat: string) => {
    switch (cat) {
      case 'all': return '全部日誌';
      case 'node': return 'AI 節點';
      case 'contract': return '智能合約';
      case 'payment': return '串流微支付';
      case 'chain': return '公有鏈路';
      default: return cat;
    }
  };

  return (
    <div className="retro-card p-5 space-y-3" id="console-logger">
      {/* Logger Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2 border-b border-[#4F200D]/10">
        <div className="flex items-center gap-2">
          <div className="p-1 px-2 bg-[#4F200D] text-[#F6F1E9] text-xs font-mono rounded flex items-center gap-1.5 font-bold">
            <Terminal className="w-4 h-4 text-[#FFD93D] animate-pulse" />
            LEDGER_CONSOLE
          </div>
          <h2 className="font-display font-black text-sm text-[#4F200D]">加密狀態生命期觀測儀</h2>
        </div>

        {/* Clear and filter triggers */}
        <div className="flex gap-1.5 items-center">
          <button
            onClick={onClearLogs}
            className="retro-btn text-[10px] p-1 px-2 bg-rose-50 text-[#4F200D] border-[#4F200D] font-bold"
            title="清空所有診斷日誌"
          >
            <Trash2 className="w-3.5 h-3.5 text-rose-600 inline mr-1" />
            清空日誌
          </button>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex gap-1 overflow-x-auto pb-1 text-xs font-mono">
        {([
          { id: 'all', label: '🎛️ 全部電報' },
          { id: 'node', label: '🖥️ AI 節點端' },
          { id: 'contract', label: '📜 合約事件' },
          { id: 'payment', label: '🪙 金流扣算' },
          { id: 'chain', label: '🔗 區塊鏈批次' }
        ] as const).map(tab => (
          <button
            key={tab.id}
            onClick={() => setFilter(tab.id)}
            className={`px-2 py-1 border whitespace-nowrap text-[11px] font-bold font-sans ${
              filter === tab.id
                ? 'bg-[#4F200D] text-white border-[#4F200D]'
                : 'bg-white text-[#4F200D] border-[#4F200D]/20 hover:bg-[#F6F1E9]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Console Code View */}
      <div className="bg-[#4F200D] border-2 border-[#4F200D] rounded p-4 h-64 overflow-y-auto font-mono text-xs text-[#F6F1E9] space-y-1.5 relative">
        {filteredLogs.length === 0 ? (
          <div className="text-center py-20 text-gray-400 font-sans">
            --- 日誌串流暫無訊息 ---
            <p className="text-[10px] mt-1 text-gray-500/70 font-mono">請至上方執行 AI 沙盒串流測試，此處便會極速列印端對端通訊與合約圈存報告。</p>
          </div>
        ) : (
          filteredLogs.map(log => (
            <div key={log.id} className="flex gap-2 items-start py-0.5 border-b border-white/5 hover:bg-white/5 px-1 rounded">
              <span className="text-[#FFD93D] shrink-0 font-bold">
                [{log.timestamp}]
              </span>
              <span className="shrink-0 mt-0.5">
                {getCategoryIcon(log.category)}
              </span>
              <span className="leading-normal shrink-0 uppercase text-[9px] px-1 py-0.2 rounded font-bold bg-[#FFD93D]/10 text-[#FFD93D]">
                {log.category === 'node' ? '節點' : log.category === 'contract' ? '合約' : log.category === 'payment' ? '微結' : '鏈路'}
              </span>
              <span className="leading-normal flex-1 text-[#F6F1E9]/90 text-[11px] font-sans font-medium">
                {log.text}
              </span>
            </div>
          ))
        )}
      </div>

      {/* Quick Stats bar */}
      <div className="flex justify-between items-center text-[10px] font-mono text-[#4F200D]/80">
        <span>安全等級同步狀態: SECURE_DESYNC_PROTECTED</span>
        <span>緩存日誌共: {logs.length} 條</span>
      </div>
    </div>
  );
};
