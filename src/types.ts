export type ChainType = 'ethereum' | 'arbitrum' | 'solana' | 'optimism' | 'polygon';

export interface Wallet {
  connected: boolean;
  address: string;
  balanceUsdc: number;
  balanceEth: number;
  selectedChain: ChainType;
}

export interface Transaction {
  id: string;
  txHash: string;
  type: 'deposit' | 'payment_stream' | 'settlement' | 'close_channel';
  amount: number;
  token: string;
  status: 'pending' | 'completed' | 'failed';
  timestamp: string;
  signature: string;
  chain: string;
  sequence: number;
}

export interface StateChannel {
  id: string;
  nodeName: string;
  modelType: string;
  status: 'active' | 'disputed' | 'settled';
  collateral: number;
  totalPaid: number;
  openAt: string;
  rate: number;
  channelId: string;
  heartbeat: 'active' | 'idle' | 'closed';
  maxCapacity: number;
}

export interface LogMessage {
  id: string;
  timestamp: string;
  text: string;
  category: 'node' | 'contract' | 'chain' | 'payment';
  severity: 'info' | 'success' | 'warning' | 'error';
}

export interface ArchitectureNode {
  id: string;
  title: string;
  subTitle: string;
  description: string;
  details: string[];
  status: 'online' | 'offline' | 'settled';
  role: 'protocol' | 'settlement' | 'agent';
}
