-- ============================================================================
-- X402 v2.0 升級 — 純支付介面 + 免審核 + 免信任
-- 版本: v2.0 (2026-07-16)
-- ============================================================================
-- 前置: 001_check_constraints.sql 已套用
-- 執行方式:
--   npx prisma migrate dev --create-only --name v2_upgrade
--   將本檔內容貼入產生的 migration 檔案後 npx prisma migrate deploy
--
-- ⚠️ 資料遷移注意事項:
--   D 節的 DisputeReason enum 收窄會影響既有爭議資料，執行前務必備份。
-- ============================================================================


-- ============================================================================
-- A. SettlementBatch 金額約束與業務不變式
-- ============================================================================

ALTER TABLE "SettlementBatch" ADD CONSTRAINT "chk_batch_total_debits"
  CHECK ("totalDebits" >= 0);
ALTER TABLE "SettlementBatch" ADD CONSTRAINT "chk_batch_total_credits"
  CHECK ("totalCredits" >= 0);
ALTER TABLE "SettlementBatch" ADD CONSTRAINT "chk_batch_treasury_fee"
  CHECK ("treasuryFee" >= 0);

-- 核心不變式：與鏈上 Vault.postSettlementBatch 的檢查一致
--   Σdebits == Σcredits + treasuryFee
-- DB 層先擋一次，避免組出必然 revert 的批次而浪費 gas。
ALTER TABLE "SettlementBatch" ADD CONSTRAINT "chk_batch_amount_balanced"
  CHECK ("totalDebits" = "totalCredits" + "treasuryFee");

ALTER TABLE "SettlementBatch" ADD CONSTRAINT "chk_batch_counts_non_negative"
  CHECK ("macaroonCount" >= 0 AND "userCount" >= 0 AND "providerCount" >= 0);

-- POSTED 狀態必須有 txHash 與 postedAt（防止狀態機走到不一致）
ALTER TABLE "SettlementBatch" ADD CONSTRAINT "chk_batch_posted_has_tx"
  CHECK ("status" <> 'POSTED' OR ("txHash" IS NOT NULL AND "postedAt" IS NOT NULL));


-- ============================================================================
-- B. MacaroonTicket — v2.0 欄位約束
-- ============================================================================

ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_lock_nonce"
  CHECK ("lockNonce" IS NULL OR "lockNonce" >= 0);

-- 免信任證據完整性：三個簽名欄位必須同時存在或同時不存在。
-- 只有 userLockSignature 而無 gatewayAttestation 的憑證無法開啟鏈上爭議。
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_lock_evidence_complete"
  CHECK (
    ("userLockSignature" IS NULL AND "gatewayAttestation" IS NULL AND "lockNonce" IS NULL)
    OR
    ("userLockSignature" IS NOT NULL AND "gatewayAttestation" IS NOT NULL AND "lockNonce" IS NOT NULL)
  );

-- 結算入帳歸屬只允許已結算的憑證
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_batch_only_when_settled"
  CHECK ("settlementBatchId" IS NULL OR "status" IN ('SETTLED', 'DISPUTED'));

-- 實際金額不得超過圈存上限（與鏈下結算邏輯一致）
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_actual_lte_cap"
  CHECK ("actualAmount" IS NULL OR "actualAmount" <= "maxCapAmount");


-- ============================================================================
-- C. 部分索引 — Settlement Poster 組批查詢
-- ============================================================================
-- Poster 每小時執行:
--   SELECT ... WHERE status='SETTLED' AND "settlementBatchId" IS NULL
--   FOR UPDATE SKIP LOCKED LIMIT 500
-- 部分索引只涵蓋待入帳的列，體積遠小於全表索引且隨入帳自動收縮。
CREATE INDEX IF NOT EXISTS "idx_macaroon_awaiting_settlement"
  ON "MacaroonTicket" ("settledAt")
  WHERE "status" = 'SETTLED' AND "settlementBatchId" IS NULL;

-- 待上鏈批次查詢
CREATE INDEX IF NOT EXISTS "idx_batch_pending"
  ON "SettlementBatch" ("createdAt")
  WHERE "status" = 'PENDING';


-- ============================================================================
-- D. DisputeReason enum 收窄（v2.0）
-- ============================================================================
-- 純支付定位下協議看不到服務流量，只保留可用簽名回執客觀裁決的理由。
--
-- ⚠️ 破壞性變更，執行前請備份 "Dispute" 表。
-- PostgreSQL 無法直接刪除 enum 值，需重建型別。

-- D-1. 既有資料映射至新值
--   SERVICE_OFFLINE / SERVICE_TIMEOUT → SERVICE_NOT_DELIVERED（語意相容）
--   QUALITY_MISMATCH / DATA_BREACH / OTHER → 無對應的可裁決理由
--
-- 對於無對應者，本 migration 採「保留歷史、封存處理」策略：
--   已結案(RESOLVED/REJECTED/AUTO_RESOLVED) → 映射為 SERVICE_NOT_DELIVERED 並於
--     resolveReason 標註原始理由，保留審計軌跡
--   仍進行中 → 中止並要求人工處理（避免自動改寫進行中案件的裁決依據）

DO $$
DECLARE
  active_unmappable INT;
BEGIN
  SELECT COUNT(*) INTO active_unmappable
  FROM "Dispute"
  WHERE "reason"::text IN ('QUALITY_MISMATCH', 'DATA_BREACH', 'OTHER')
    AND "status"::text IN ('OPENED', 'EVIDENCE_PERIOD', 'ARBITRATION');

  IF active_unmappable > 0 THEN
    RAISE EXCEPTION
      '有 % 筆進行中爭議使用已移除的理由 (QUALITY_MISMATCH/DATA_BREACH/OTHER)，'
      '請先人工裁決或關閉後再執行本 migration。', active_unmappable;
  END IF;
END $$;

-- 標註歷史理由至 resolveReason，保留審計軌跡
UPDATE "Dispute"
SET "resolveReason" = COALESCE("resolveReason" || ' | ', '')
                      || '[v2.0 migration] 原始理由: ' || "reason"::text
WHERE "reason"::text IN
  ('SERVICE_OFFLINE', 'SERVICE_TIMEOUT', 'QUALITY_MISMATCH', 'DATA_BREACH', 'OTHER');

-- D-2. 重建 enum 型別
CREATE TYPE "DisputeReason_new" AS ENUM ('OVERCHARGE', 'SERVICE_NOT_DELIVERED');

ALTER TABLE "Dispute"
  ALTER COLUMN "reason" TYPE "DisputeReason_new"
  USING (
    CASE "reason"::text
      WHEN 'OVERCHARGE' THEN 'OVERCHARGE'
      ELSE 'SERVICE_NOT_DELIVERED'
    END
  )::"DisputeReason_new";

DROP TYPE "DisputeReason";
ALTER TYPE "DisputeReason_new" RENAME TO "DisputeReason";


-- ============================================================================
-- E. TxType enum 調整（移除 EXTERNAL_PAYMENT，新增 v2.0 類型）
-- ============================================================================
-- EXTERNAL_PAYMENT 移除原因（F6/F7）:
--   x402 exact scheme 要求付款方為持幣 EOA，Vault 為合約且 USDC 不支援 ERC-1271，
--   架構上不可能作為 exact 付款方；且舊合約實作扣款後從未轉出 USDC。

ALTER TYPE "TxType" ADD VALUE IF NOT EXISTS 'SETTLEMENT_POSTED';
ALTER TYPE "TxType" ADD VALUE IF NOT EXISTS 'GAS_DEDUCTED';

DO $$
DECLARE
  legacy_external INT;
BEGIN
  SELECT COUNT(*) INTO legacy_external
  FROM "OnChainTransaction" WHERE "type"::text = 'EXTERNAL_PAYMENT';

  IF legacy_external > 0 THEN
    RAISE WARNING
      '有 % 筆 EXTERNAL_PAYMENT 交易記錄。該功能已移除(F6)且舊實作扣款未轉出，'
      '請人工核對這些使用者是否需要退款補償後，再手動清理 enum 值。', legacy_external;
  END IF;
END $$;


-- ============================================================================
-- F. AuditAction / TreasuryTxType enum 擴充
-- ============================================================================

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'LOCK_AUTH_ISSUED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SETTLEMENT_BATCH_POSTED';

ALTER TYPE "TreasuryTxType" ADD VALUE IF NOT EXISTS 'SETTLEMENT_FEE';
ALTER TYPE "TreasuryTxType" ADD VALUE IF NOT EXISTS 'GAS_REIMBURSE';


-- ============================================================================
-- G. Provider — 免審核原則與資料層出協議
-- ============================================================================

-- 既有資料視為鏈上同步而來
UPDATE "Provider" SET "syncedFromChain" = true WHERE "syncedFromChain" IS NULL;

-- pubKey 改為選填：Registry 已允許空值，空字串正規化為 NULL
UPDATE "Provider" SET "pubKey" = NULL WHERE "pubKey" = '';

-- 免審核稽核索引：非鏈上同步的供應商屬異常，對帳 Job 需能快速掃出
CREATE INDEX IF NOT EXISTS "idx_provider_not_synced"
  ON "Provider" ("address")
  WHERE "syncedFromChain" = false;
