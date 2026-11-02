// test/fixtures/node-errors.js
// 送出交易（eth_sendRawTransaction）時，節點回傳的錯誤訊息與 JSON-RPC 錯誤碼（第三輪審查 T-3；規格 v3 §17.3）。
//
// 每一筆都有出處，沒有自行編寫的字串：
//   - 原始碼：固定版本的檔案與行號。格式字串（%v、{x}）照抄原始碼，數字是填入的示例值。
//   - anvil 1.7.1：2026-10-29 在本機實際送交易得到的回應（--no-mining／evm_setAutomine false）。
// Base 的節點是 reth（mainnet.base.org、sepolia.base.org 的 web3_clientVersion：reth/v2.5.2-7134be3/x86_64-unknown-linux-gnu/base/v1.5.0），
// 所以 reth 的字串為主，geth 系（geth、op-geth、Arbitrum nitro）與 anvil 一併保留。
//
// class 是 sdk/common/txpool.js 的分類；test/unit/txpool.test.js 逐筆核對，整合測試 e14 以 RPC 代理注入其中幾筆。

"use strict";

const RETH = "reth v2.5.2 crates/rpc/rpc-eth-types/src/error/mod.rs";
const GETH = "go-ethereum v1.17.10";
const OPGETH = "op-geth v1.101702.3";
const NITRO = "nitro v3.12.2 execution/gethexec/sequencer.go";
const ANVIL = "anvil 1.7.1 實測（2026-10-29）";

const NODE_ERRORS = [
  // ── reth（Base 使用的節點）──────────────────
  { client: "reth", source: `${RETH}:1006 RpcPoolError::AlreadyKnown`, code: -32000, message: "already known", class: "known" },
  { client: "reth", source: `${RETH}:1018 RpcPoolError::ReplaceUnderpriced`, code: -32000, message: "replacement transaction underpriced", class: "replacement-underpriced" },
  { client: "reth", source: `${RETH}:1012 RpcPoolError::Underpriced（PoolErrorKind::FeeCapBelowMinimumProtocolFeeCap、InvalidPoolTransactionError::Underpriced）`, code: -32000, message: "transaction underpriced", class: "below-minimum" },
  { client: "reth", source: `${RETH}:782 RpcInvalidTransactionError::PriorityFeeBelowMinimum`, code: -32003, message: "transaction priority fee below minimum required priority fee 1000000", template: "transaction priority fee below minimum required priority fee {minimum_priority_fee}", class: "below-minimum" },
  { client: "reth", source: `${RETH}:1015 RpcPoolError::TxPoolOverflow（DiscardedOnInsert、SpammerExceededCapacity）`, code: -32003, message: "txpool is full", class: "below-minimum" },
  { client: "reth", source: `${RETH}:645 RpcInvalidTransactionError::NonceTooLow`, code: -32000, message: "nonce too low: next nonce 8, tx nonce 7", template: "nonce too low: next nonce {state}, tx nonce {tx}", class: "nonce-used" },
  { client: "reth", source: `${RETH}:667 RpcInvalidTransactionError::InsufficientFunds`, code: -32003, message: "insufficient funds for gas * price + value: have 1000 want 2100000000000000", template: "insufficient funds for gas * price + value: have {balance} want {cost}", class: "insufficient-funds" },
  { client: "reth", source: `${RETH}:1021 RpcPoolError::ExceedsGasLimit`, code: -32000, message: "exceeds block gas limit", class: "rejected" },
  { client: "reth", source: `${RETH}:1028 RpcPoolError::ExceedsFeeCap`, code: -32000, message: "tx fee (2000000000000000000 wei) exceeds the configured cap (1000000000000000000 wei)", template: "tx fee ({max_tx_fee_wei} wei) exceeds the configured cap ({tx_fee_cap_wei} wei)", class: "rejected" },

  // ── geth ─────────────────────────────────────
  { client: "geth", source: `${GETH} core/txpool/errors.go:26 ErrAlreadyKnown`, code: -32000, message: "already known", class: "known" },
  { client: "geth", source: `${GETH} core/txpool/errors.go:43 ErrReplaceUnderpriced（legacypool.go:767）`, code: -32000, message: "replacement transaction underpriced", class: "replacement-underpriced" },
  { client: "geth", source: `${GETH} core/txpool/errors.go:39 ErrUnderpriced（legacypool.go:706：交易池已滿且這筆最便宜）`, code: -32000, message: "transaction underpriced", class: "below-minimum" },
  { client: "geth", source: `${GETH} core/txpool/errors.go:47 ErrTxGasPriceTooLow（validation.go:161）`, code: -32000, message: "transaction gas price below minimum: gas tip cap 1, minimum needed 1000000", template: "%w: gas tip cap %v, minimum needed %v", class: "below-minimum" },
  { client: "geth", source: `${GETH} core/error.go:47 ErrNonceTooLow（txpool/validation.go:279）`, code: -32000, message: "nonce too low: next nonce 8, tx nonce 7", template: "%w: next nonce %v, tx nonce %v", class: "nonce-used" },
  { client: "geth", source: `${GETH} core/error.go:71 ErrInsufficientFunds（txpool/validation.go:294）`, code: -32000, message: "insufficient funds for gas * price + value: balance 1000, tx cost 2100000000000000, overshot 2099999999999000", template: "%w: balance %v, tx cost %v, overshot %v", class: "insufficient-funds" },
  { client: "geth", source: `${GETH} core/error.go:102 ErrFeeCapTooLow`, code: -32000, message: "max fee per gas less than block base fee", class: "below-minimum" },
  { client: "geth", source: `${GETH} core/txpool/errors.go:31 ErrOutOfCapacity`, code: -32000, message: "out of capacity", class: "retryable" },
  { client: "geth", source: `${GETH} core/txpool/errors.go:51 ErrAccountLimitExceeded`, code: -32000, message: "account limit exceeded", class: "retryable" },
  { client: "geth", source: `${GETH} core/txpool/errors.go:55 ErrGasLimit`, code: -32000, message: "exceeds block gas limit", class: "rejected" },
  { client: "geth", source: `${GETH} internal/ethapi/api.go:2217 checkTxFee`, code: -32000, message: "tx fee (2.00 ether) exceeds the configured cap (1.00 ether)", template: "tx fee (%.2f ether) exceeds the configured cap (%.2f ether)", class: "rejected" },

  // ── op-geth（OP Stack 的 geth）────────────────
  { client: "op-geth", source: `${OPGETH} core/txpool/errors.go:26 ErrAlreadyKnown`, code: -32000, message: "already known", class: "known" },
  { client: "op-geth", source: `${OPGETH} core/txpool/errors.go:38 ErrReplaceUnderpriced`, code: -32000, message: "replacement transaction underpriced", class: "replacement-underpriced" },
  { client: "op-geth", source: `${OPGETH} core/txpool/errors.go:34 ErrUnderpriced`, code: -32000, message: "transaction underpriced", class: "below-minimum" },
  { client: "op-geth", source: `${OPGETH} core/txpool/errors.go:42 ErrTxGasPriceTooLow（validation.go:182）`, code: -32000, message: "transaction gas price below minimum: gas tip cap 1, minimum needed 1000000", template: "%w: gas tip cap %v, minimum needed %v", class: "below-minimum" },
  { client: "op-geth", source: `${OPGETH} core/error.go:47 ErrNonceTooLow（txpool/validation.go:301）`, code: -32000, message: "nonce too low: next nonce 8, tx nonce 7", template: "%w: next nonce %v, tx nonce %v", class: "nonce-used" },
  { client: "op-geth", source: `${OPGETH} core/error.go:76 ErrInsufficientFunds（txpool/validation.go:320）`, code: -32000, message: "insufficient funds for gas * price + value: balance 1000, tx cost 2100000000000000, overshot 2099999999999000", template: "%w: balance %v, tx cost %v, overshot %v", class: "insufficient-funds" },

  // ── Arbitrum nitro（sequencer 沒有公開的交易池，送出時直接檢查）──
  { client: "nitro", source: `${NITRO}:940 ErrNoSequencer`, code: -32000, message: "sequencer temporarily not available", class: "retryable" },
  { client: "nitro", source: `${NITRO}:1169（core.ErrFeeCapTooLow）`, code: -32000, message: "max fee per gas less than block base fee: maxFeePerGas: 10000000 baseFee: 20000000", template: "%w: maxFeePerGas: %s baseFee: %s", class: "below-minimum" },

  // ── anvil（本機整合測試的節點；實測回應）──────
  { client: "anvil", source: `${ANVIL}：同一筆交易再送一次（crates/anvil/src/eth/error.rs:495）`, code: -32003, message: "transaction already imported", class: "known" },
  { client: "anvil", source: `${ANVIL}：同 nonce、maxFee 不高於池中交易（crates/anvil/src/eth/error.rs:492；pool/transactions.rs:279、687）`, code: -32003, message: "replacement transaction underpriced", class: "replacement-underpriced" },
  { client: "anvil", source: `${ANVIL}：nonce 已上鏈`, code: -32003, message: "nonce too low", class: "nonce-used" },
  { client: "anvil", source: `${ANVIL}：付 gas 的帳戶沒有 ETH`, code: -32003, message: "Insufficient funds for gas * price + value", class: "insufficient-funds" },
  { client: "anvil", source: `${ANVIL}：anvil_setNextBlockBaseFeePerGas 高於交易的 maxFee`, code: -32003, message: "max fee per gas less than block base fee", class: "below-minimum" },
  { client: "anvil", source: `${ANVIL}：evm_setBlockGasLimit 低於交易的 gasLimit`, code: -32000, message: "intrinsic gas too high -- tx.gas_limit > env.block.gas_limit", class: "rejected" },
];

/** 取一筆：find("reth", "below-minimum") */
function find(client, cls, pattern) {
  const e = NODE_ERRORS.find((x) => x.client === client && x.class === cls && (!pattern || pattern.test(x.message)));
  if (!e) throw new Error(`no ${client} fixture for ${cls}${pattern ? ` ${pattern}` : ""}`);
  return e;
}

module.exports = { NODE_ERRORS, find };
