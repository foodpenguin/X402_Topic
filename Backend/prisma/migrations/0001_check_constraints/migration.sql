-- ============================================================================
-- X402 Database Constraints & Indexes
-- 版本: v1.2 (2026-06-04)
-- ============================================================================
-- 此檔案包含 Prisma 不原生支援的 DB 層約束，需在 prisma migrate 後手動執行。
-- 執行方式:
--   1. npx prisma migrate dev (產生基礎 migration)
--   2. 手動將此 SQL 加入最新的 migration 資料夾，或建立獨立 migration
--      npx prisma migrate dev --create-only --name add_check_constraints
--      將此 SQL 內容貼入產生的空 migration 檔案
--   3. npx prisma migrate deploy
-- ============================================================================

-- ============================================================================
-- A. 金額非負約束 (CHECK >= 0)
-- 確保所有 USDC 微單位金額不會為負數
-- ============================================================================

-- User
ALTER TABLE "User" ADD CONSTRAINT "chk_user_deposited_total"
  CHECK ("depositedTotal" >= 0);
ALTER TABLE "User" ADD CONSTRAINT "chk_user_withdrawn_total"
  CHECK ("withdrawnTotal" >= 0);
ALTER TABLE "User" ADD CONSTRAINT "chk_user_available_balance"
  CHECK ("availableBalance" >= 0);
ALTER TABLE "User" ADD CONSTRAINT "chk_user_locked_balance"
  CHECK ("lockedBalance" >= 0);

-- Provider
ALTER TABLE "Provider" ADD CONSTRAINT "chk_provider_stake_amount"
  CHECK ("stakeAmount" >= 0);
ALTER TABLE "Provider" ADD CONSTRAINT "chk_provider_total_earned"
  CHECK ("totalEarned" >= 0);
ALTER TABLE "Provider" ADD CONSTRAINT "chk_provider_pending_balance"
  CHECK ("pendingBalance" >= 0);

-- Solver
ALTER TABLE "Solver" ADD CONSTRAINT "chk_solver_total_liquidity"
  CHECK ("totalLiquidity" >= 0);
ALTER TABLE "Solver" ADD CONSTRAINT "chk_solver_available_liquidity"
  CHECK ("availableLiquidity" >= 0);
ALTER TABLE "Solver" ADD CONSTRAINT "chk_solver_pending_reimbursement"
  CHECK ("pendingReimbursement" >= 0);
ALTER TABLE "Solver" ADD CONSTRAINT "chk_solver_total_fulfilled"
  CHECK ("totalFulfilled" >= 0);
ALTER TABLE "Solver" ADD CONSTRAINT "chk_solver_total_spread_earned"
  CHECK ("totalSpreadEarned" >= 0);

-- OnChainTransaction
ALTER TABLE "OnChainTransaction" ADD CONSTRAINT "chk_tx_gross_amount"
  CHECK ("grossAmount" >= 0);
ALTER TABLE "OnChainTransaction" ADD CONSTRAINT "chk_tx_net_amount"
  CHECK ("netAmount" >= 0);
ALTER TABLE "OnChainTransaction" ADD CONSTRAINT "chk_tx_fee_amount"
  CHECK ("feeAmount" >= 0);

-- MacaroonTicket
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_max_cap"
  CHECK ("maxCapAmount" >= 0);
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_actual_amount"
  CHECK ("actualAmount" IS NULL OR "actualAmount" >= 0);
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_refunded_amount"
  CHECK ("refundedAmount" IS NULL OR "refundedAmount" >= 0);

-- TreasuryLedger
ALTER TABLE "TreasuryLedger" ADD CONSTRAINT "chk_treasury_amount"
  CHECK ("amount" >= 0);

-- SolverIntent
ALTER TABLE "SolverIntent" ADD CONSTRAINT "chk_intent_gross_amount"
  CHECK ("grossAmount" >= 0);
ALTER TABLE "SolverIntent" ADD CONSTRAINT "chk_intent_net_amount"
  CHECK ("netAmount" >= 0);
ALTER TABLE "SolverIntent" ADD CONSTRAINT "chk_intent_platform_fee"
  CHECK ("platformFee" >= 0);
ALTER TABLE "SolverIntent" ADD CONSTRAINT "chk_intent_solver_spread"
  CHECK ("solverSpread" >= 0);

-- ============================================================================
-- B. 業務不變式約束 (Business Invariant Checks)
-- ============================================================================

-- Dispute: refundAmount 不可超過 disputedAmount
ALTER TABLE "Dispute" ADD CONSTRAINT "chk_dispute_disputed_amount"
  CHECK ("disputedAmount" >= 0);
ALTER TABLE "Dispute" ADD CONSTRAINT "chk_dispute_refund_lte_disputed"
  CHECK ("refundAmount" IS NULL OR ("refundAmount" >= 0 AND "refundAmount" <= "disputedAmount"));
ALTER TABLE "Dispute" ADD CONSTRAINT "chk_dispute_slash_amount"
  CHECK ("slashAmount" IS NULL OR "slashAmount" >= 0);

-- ============================================================================
-- C. GIN 索引 (Array/JSONB 查詢加速)
-- Prisma 不支援 GIN 索引語法，需手動建立
-- ============================================================================

-- Provider.tags: 加速 WHERE tags @> ARRAY['llm'] 查詢
CREATE INDEX IF NOT EXISTS "idx_provider_tags_gin"
  ON "Provider" USING GIN ("tags");

-- Provider.supportedChains: 加速 WHERE supportedChains @> ARRAY[11155111] 查詢
CREATE INDEX IF NOT EXISTS "idx_provider_supported_chains_gin"
  ON "Provider" USING GIN ("supportedChains");
