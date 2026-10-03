-- ============================================================================
-- 0002_v3_ledger — v2 → v3 結構遷移（規格 v3；TASK-OPS-01／BE-02／BE-05／BE-18／IX-02）
--
-- 性質：只做「擴充」——新增表、欄位、enum 值；不刪除任何既有表或欄位。
-- v2 的餘額欄位（User.availableBalance、Provider.pendingBalance 等）保留為歷史資料，v3 程式不再讀寫。
-- 資料回填（macaroonIdHash、簽名正規化、開帳分錄、DISPUTED 還原、出金 nonce）
-- 需要 keccak256 與鏈上讀取，由 scripts/migrate-v3.js 執行，不在本 SQL 內。
-- ============================================================================

-- CreateEnum
CREATE TYPE "OnChainSettleStatus" AS ENUM ('NONE', 'QUEUED', 'SENDING', 'POSTED', 'VOID');

-- CreateEnum
CREATE TYPE "LedgerBucket" AS ENUM ('AVAILABLE', 'LOCKED', 'SPENT_UNPOSTED', 'WITHDRAW_PENDING', 'EARNED_UNPOSTED', 'BOND_HELD');

-- CreateEnum
CREATE TYPE "SettlementTxStatus" AS ENUM ('PENDING', 'SENDING', 'MINED', 'DROPPED');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('PENDING', 'USED', 'RECLAIMED', 'NEEDS_REVIEW');

-- CreateEnum
CREATE TYPE "ProcessedEventStatus" AS ENUM ('APPLIED', 'DEAD', 'REVERTED');

-- CreateEnum
CREATE TYPE "ExitRequestStatus" AS ENUM ('ACTIVE', 'FINALIZED', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "TxType" ADD VALUE 'EXIT';
ALTER TYPE "TxType" ADD VALUE 'SETTLEMENT_ITEM';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "MacaroonStatus" ADD VALUE 'PREPARED';
ALTER TYPE "MacaroonStatus" ADD VALUE 'CANCELLED';
ALTER TYPE "MacaroonStatus" ADD VALUE 'VOID';

-- AlterEnum
ALTER TYPE "DisputeStatus" ADD VALUE 'TIMED_OUT';

-- AlterTable
ALTER TABLE "MacaroonTicket" ADD COLUMN     "conflict" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "feeAmount" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "lastRejectReason" INTEGER,
ADD COLUMN     "macaroonIdHash" VARCHAR(66),
ADD COLUMN     "onChainAmount" BIGINT,
ADD COLUMN     "onChainFee" BIGINT,
ADD COLUMN     "onChainPostedAt" TIMESTAMPTZ(3),
ADD COLUMN     "onChainStatus" "OnChainSettleStatus" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "onChainTxHash" TEXT,
ADD COLUMN     "reportedAt" BIGINT,
ADD COLUMN     "settleDeadline" TIMESTAMPTZ(3),
ADD COLUMN     "settleSource" TEXT,
ADD COLUMN     "settlementAttestation" TEXT,
ADD COLUMN     "usageReportSignature" TEXT;

-- AlterTable
-- 保留歷史稽核資料：就地轉型，不丟棄欄位（Prisma 預設產生 DROP + ADD，會遺失資料）
ALTER TABLE "AuditLog" ALTER COLUMN "action" TYPE TEXT USING "action"::text;

-- AlterTable
ALTER TABLE "Dispute" ADD COLUMN     "bondAmount" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "closedTxHash" TEXT,
ADD COLUMN     "openedTxHash" TEXT,
ADD COLUMN     "paidFromBalance" BIGINT,
ADD COLUMN     "paidFromStake" BIGINT,
ADD COLUMN     "unpaid" BIGINT;

-- AlterTable
ALTER TABLE "OutboxEvent" ADD COLUMN     "lockedBy" TEXT,
ADD COLUMN     "lockedUntil" TIMESTAMPTZ(3);

-- DropEnum
DROP TYPE "AuditAction";

-- CreateTable
CREATE TABLE "Account" (
    "address" VARCHAR(42) NOT NULL,
    "available" BIGINT NOT NULL DEFAULT 0,
    "locked" BIGINT NOT NULL DEFAULT 0,
    "spentUnposted" BIGINT NOT NULL DEFAULT 0,
    "withdrawPending" BIGINT NOT NULL DEFAULT 0,
    "earnedUnposted" BIGINT NOT NULL DEFAULT 0,
    "bondHeld" BIGINT NOT NULL DEFAULT 0,
    "disputeReserved" BIGINT NOT NULL DEFAULT 0,
    "totalEarned" BIGINT NOT NULL DEFAULT 0,
    "withdrawNonce" INTEGER NOT NULL DEFAULT 0,
    "version" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("address")
);

-- CreateTable
CREATE TABLE "LedgerOp" (
    "opKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refType" TEXT,
    "refId" TEXT,
    "revertOf" TEXT,
    "earned" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerOp_pkey" PRIMARY KEY ("opKey")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" BIGSERIAL NOT NULL,
    "opKey" TEXT NOT NULL,
    "address" VARCHAR(42) NOT NULL,
    "bucket" "LedgerBucket" NOT NULL,
    "delta" BIGINT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsageReportEvidence" (
    "id" UUID NOT NULL,
    "macaroonId" TEXT NOT NULL,
    "macaroonIdHash" VARCHAR(66) NOT NULL,
    "providerAddress" VARCHAR(42) NOT NULL,
    "actualAmount" BIGINT NOT NULL,
    "reportedAt" BIGINT NOT NULL,
    "signature" TEXT NOT NULL,
    "accepted" BOOLEAN NOT NULL,
    "rejectReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UsageReportEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementTx" (
    "id" UUID NOT NULL,
    "chainId" INTEGER NOT NULL,
    "status" "SettlementTxStatus" NOT NULL DEFAULT 'PENDING',
    "fromAddress" VARCHAR(42) NOT NULL,
    "txNonce" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "rawTx" TEXT NOT NULL,
    "itemCount" INTEGER NOT NULL,
    "appliedCount" INTEGER,
    "skippedCount" INTEGER,
    "blockNumber" BIGINT,
    "error" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "minedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SettlementTx_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementTxItem" (
    "settlementTxId" UUID NOT NULL,
    "macaroonId" TEXT NOT NULL,

    CONSTRAINT "SettlementTxItem_pkey" PRIMARY KEY ("settlementTxId","macaroonId")
);

-- CreateTable
CREATE TABLE "Withdrawal" (
    "id" UUID NOT NULL,
    "chainId" INTEGER NOT NULL,
    "account" VARCHAR(42) NOT NULL,
    "role" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "nonce" INTEGER NOT NULL,
    "deadline" TIMESTAMPTZ(3) NOT NULL,
    "signature" TEXT NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'PENDING',
    "txHash" TEXT,
    "usedAt" TIMESTAMPTZ(3),
    "reclaimedAt" TIMESTAMPTZ(3),
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Withdrawal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessedEvent" (
    "id" BIGSERIAL NOT NULL,
    "chainId" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "logIndex" INTEGER NOT NULL,
    "blockNumber" BIGINT NOT NULL,
    "blockHash" TEXT NOT NULL,
    "contract" VARCHAR(42) NOT NULL,
    "eventName" TEXT NOT NULL,
    "status" "ProcessedEventStatus" NOT NULL,
    "args" JSONB NOT NULL,
    "topics" JSONB,
    "data" TEXT,
    "accounts" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProcessedEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IndexedBlock" (
    "chainId" INTEGER NOT NULL,
    "number" BIGINT NOT NULL,
    "hash" TEXT NOT NULL,
    "parentHash" TEXT NOT NULL,
    "timestamp" BIGINT NOT NULL,

    CONSTRAINT "IndexedBlock_pkey" PRIMARY KEY ("chainId","number")
);

-- CreateTable
CREATE TABLE "IndexerState" (
    "id" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "startBlock" BIGINT NOT NULL,
    "scannedBlock" BIGINT NOT NULL,
    "headBlock" BIGINT,
    "safeBlock" BIGINT,
    "finality" TEXT NOT NULL DEFAULT 'safe',
    "lastError" TEXT,
    "reorgCount" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "IndexerState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExitRequest" (
    "id" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "exitId" BIGINT NOT NULL,
    "account" VARCHAR(42) NOT NULL,
    "amount" BIGINT NOT NULL,
    "claimable" BIGINT NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL,
    "claimableAt" TIMESTAMPTZ(3) NOT NULL,
    "status" "ExitRequestStatus" NOT NULL DEFAULT 'ACTIVE',
    "payout" BIGINT,
    "lastCheckedAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExitRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GovernanceEvent" (
    "id" BIGSERIAL NOT NULL,
    "chainId" INTEGER NOT NULL,
    "contract" VARCHAR(42) NOT NULL,
    "eventName" TEXT NOT NULL,
    "args" JSONB NOT NULL,
    "txHash" TEXT NOT NULL,
    "logIndex" INTEGER NOT NULL,
    "blockNumber" BIGINT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GovernanceEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LedgerOp_refType_refId_idx" ON "LedgerOp"("refType", "refId");

-- CreateIndex
CREATE INDEX "LedgerOp_createdAt_idx" ON "LedgerOp"("createdAt");

-- CreateIndex
CREATE INDEX "LedgerEntry_address_bucket_idx" ON "LedgerEntry"("address", "bucket");

-- CreateIndex
CREATE INDEX "LedgerEntry_opKey_idx" ON "LedgerEntry"("opKey");

-- CreateIndex
CREATE INDEX "UsageReportEvidence_macaroonId_idx" ON "UsageReportEvidence"("macaroonId");

-- CreateIndex
CREATE INDEX "UsageReportEvidence_providerAddress_createdAt_idx" ON "UsageReportEvidence"("providerAddress", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "UsageReportEvidence_macaroonIdHash_signature_key" ON "UsageReportEvidence"("macaroonIdHash", "signature");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementTx_txHash_key" ON "SettlementTx"("txHash");

-- CreateIndex
CREATE INDEX "SettlementTx_status_createdAt_idx" ON "SettlementTx"("status", "createdAt");

-- CreateIndex
CREATE INDEX "SettlementTx_chainId_fromAddress_txNonce_idx" ON "SettlementTx"("chainId", "fromAddress", "txNonce");
-- 同一送出者、同一 nonce 同時只能有一筆在途交易（多行程互斥）。
-- 已結案（MINED／DROPPED）的不佔用：重組把舊交易移除後，同一 nonce 可以合法地再使用。
-- Prisma 不管理部分索引，schema 中以一般索引表示。
CREATE UNIQUE INDEX "SettlementTx_inflight_nonce_key" ON "SettlementTx"("chainId", "fromAddress", "txNonce")
  WHERE "status" IN ('PENDING', 'SENDING');

-- CreateIndex
CREATE INDEX "SettlementTxItem_macaroonId_idx" ON "SettlementTxItem"("macaroonId");

-- CreateIndex
CREATE UNIQUE INDEX "Withdrawal_requestDigest_key" ON "Withdrawal"("requestDigest");

-- CreateIndex
CREATE INDEX "Withdrawal_status_deadline_idx" ON "Withdrawal"("status", "deadline");

-- CreateIndex
CREATE INDEX "Withdrawal_account_createdAt_idx" ON "Withdrawal"("account", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Withdrawal_chainId_account_nonce_key" ON "Withdrawal"("chainId", "account", "nonce");

-- CreateIndex
CREATE INDEX "ProcessedEvent_chainId_blockNumber_idx" ON "ProcessedEvent"("chainId", "blockNumber");

-- CreateIndex
CREATE INDEX "ProcessedEvent_status_idx" ON "ProcessedEvent"("status");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessedEvent_chainId_blockHash_logIndex_key" ON "ProcessedEvent"("chainId", "blockHash", "logIndex");

-- CreateIndex
CREATE INDEX "ProcessedEvent_chainId_txHash_idx" ON "ProcessedEvent"("chainId", "txHash");

-- CreateIndex
CREATE INDEX "ExitRequest_account_status_idx" ON "ExitRequest"("account", "status");

-- CreateIndex
CREATE INDEX "ExitRequest_status_claimableAt_idx" ON "ExitRequest"("status", "claimableAt");

-- CreateIndex
CREATE INDEX "GovernanceEvent_eventName_createdAt_idx" ON "GovernanceEvent"("eventName", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "GovernanceEvent_chainId_txHash_logIndex_key" ON "GovernanceEvent"("chainId", "txHash", "logIndex");

-- CreateIndex
CREATE UNIQUE INDEX "MacaroonTicket_macaroonIdHash_key" ON "MacaroonTicket"("macaroonIdHash");

-- CreateIndex
CREATE INDEX "MacaroonTicket_onChainStatus_settledAt_idx" ON "MacaroonTicket"("onChainStatus", "settledAt");

-- CreateIndex
CREATE INDEX "MacaroonTicket_status_settleDeadline_idx" ON "MacaroonTicket"("status", "settleDeadline");

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_onChainDisputeId_key" ON "Dispute"("onChainDisputeId");

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_opKey_fkey" FOREIGN KEY ("opKey") REFERENCES "LedgerOp"("opKey") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UsageReportEvidence" ADD CONSTRAINT "UsageReportEvidence_macaroonId_fkey" FOREIGN KEY ("macaroonId") REFERENCES "MacaroonTicket"("macaroonId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementTxItem" ADD CONSTRAINT "SettlementTxItem_settlementTxId_fkey" FOREIGN KEY ("settlementTxId") REFERENCES "SettlementTx"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementTxItem" ADD CONSTRAINT "SettlementTxItem_macaroonId_fkey" FOREIGN KEY ("macaroonId") REFERENCES "MacaroonTicket"("macaroonId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================================
-- v3 金額與一致性約束
-- ============================================================================
-- Account：available 允許為負（deficit，不得截斷掩蓋差異）；其餘各桶不得為負。
ALTER TABLE "Account" ADD CONSTRAINT "chk_account_locked" CHECK ("locked" >= 0);
ALTER TABLE "Account" ADD CONSTRAINT "chk_account_spent_unposted" CHECK ("spentUnposted" >= 0);
ALTER TABLE "Account" ADD CONSTRAINT "chk_account_withdraw_pending" CHECK ("withdrawPending" >= 0);
ALTER TABLE "Account" ADD CONSTRAINT "chk_account_earned_unposted" CHECK ("earnedUnposted" >= 0);
ALTER TABLE "Account" ADD CONSTRAINT "chk_account_bond_held" CHECK ("bondHeld" >= 0);
ALTER TABLE "Account" ADD CONSTRAINT "chk_account_dispute_reserved" CHECK ("disputeReserved" >= 0);
ALTER TABLE "Withdrawal" ADD CONSTRAINT "chk_withdrawal_amount" CHECK ("amount" > 0);
ALTER TABLE "UsageReportEvidence" ADD CONSTRAINT "chk_usage_report_amount" CHECK ("actualAmount" >= 0);
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_fee_amount" CHECK ("feeAmount" >= 0);
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "chk_macaroon_actual_lte_cap"
  CHECK ("actualAmount" IS NULL OR "actualAmount" <= "maxCapAmount");
-- 一筆分錄不得為 0（無意義的分錄代表程式錯誤）
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "chk_ledger_entry_delta" CHECK ("delta" <> 0);
