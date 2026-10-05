-- Gasless 代送（規格 v3 §13）與經 SourceRouter 的跨鏈入金付款人。
-- RelayRequest 只追蹤代送流程，不是帳本；CrossChainDeposit.payer 為可空欄位，既有列不受影響。

-- CreateEnum
CREATE TYPE "RelayStatus" AS ENUM ('QUEUED', 'SENT', 'CONFIRMED', 'FAILED', 'EXPIRED', 'CANCELLED');

-- AlterTable
ALTER TABLE "CrossChainDeposit" ADD COLUMN "payer" VARCHAR(42);

-- CreateTable
CREATE TABLE "RelayRequest" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "account" VARCHAR(42) NOT NULL,
    "beneficiary" VARCHAR(42),
    "amount" BIGINT NOT NULL,
    "fee" BIGINT NOT NULL DEFAULT 0,
    "authNonce" TEXT NOT NULL,
    "validAfter" BIGINT NOT NULL DEFAULT 0,
    "validBefore" BIGINT NOT NULL,
    "params" JSONB NOT NULL,
    "withdrawalId" UUID,
    "fromBlock" BIGINT NOT NULL,
    "status" "RelayStatus" NOT NULL DEFAULT 'QUEUED',
    "external" BOOLEAN NOT NULL DEFAULT false,
    "relayer" VARCHAR(42),
    "txHash" TEXT,
    "blockNumber" BIGINT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastCheckedAt" TIMESTAMPTZ(3),
    "sentAt" TIMESTAMPTZ(3),
    "confirmedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RelayRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RelayRequest_withdrawalId_key" ON "RelayRequest"("withdrawalId");

-- CreateIndex
CREATE UNIQUE INDEX "RelayRequest_chainId_kind_account_authNonce_key" ON "RelayRequest"("chainId", "kind", "account", "authNonce");

-- CreateIndex
CREATE INDEX "RelayRequest_status_lastCheckedAt_idx" ON "RelayRequest"("status", "lastCheckedAt");

-- CreateIndex
CREATE INDEX "RelayRequest_account_createdAt_idx" ON "RelayRequest"("account", "createdAt");

-- CreateIndex
CREATE INDEX "RelayRequest_txHash_idx" ON "RelayRequest"("txHash");

-- CreateIndex
CREATE INDEX "CrossChainDeposit_payer_createdAt_idx" ON "CrossChainDeposit"("payer", "createdAt");

-- 金額與手續費的約束（與 0001_check_constraints 相同的原則：資料庫層也拒絕不合理的值）
ALTER TABLE "RelayRequest" ADD CONSTRAINT "RelayRequest_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "RelayRequest" ADD CONSTRAINT "RelayRequest_fee_range" CHECK ("fee" >= 0 AND "fee" < "amount");
ALTER TABLE "RelayRequest" ADD CONSTRAINT "RelayRequest_kind_valid" CHECK ("kind" IN ('DEPOSIT', 'BURN', 'WITHDRAW'));
