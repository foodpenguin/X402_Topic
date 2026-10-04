-- 跨鏈入金（規格 v3 §12）：CCTP 燒毀的流程追蹤、來源鏈掃描進度、Solver 合約事件鏡像。
-- 只新增資料表；不更動既有資料表與帳本。舊版的 "Solver"／"SolverIntent" 保留為歷史資料。

-- CreateEnum
CREATE TYPE "CrossChainStatus" AS ENUM ('DETECTED', 'FRONTED', 'COMPLETED', 'REORGED', 'UNSUPPORTED');

-- CreateTable
CREATE TABLE "CrossChainDeposit" (
    "id" UUID NOT NULL,
    "sourceChainId" INTEGER NOT NULL,
    "sourceDomain" INTEGER NOT NULL,
    "sourceTxHash" TEXT NOT NULL,
    "sourceLogIndex" INTEGER NOT NULL,
    "sourceBlockNumber" BIGINT NOT NULL,
    "sourceBlockHash" TEXT NOT NULL,
    "sourceTimestamp" TIMESTAMPTZ(3),
    "depositor" VARCHAR(42) NOT NULL,
    "beneficiary" VARCHAR(42) NOT NULL,
    "salt" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "maxFee" BIGINT NOT NULL,
    "minFinalityThreshold" INTEGER NOT NULL,
    "destinationCaller" TEXT NOT NULL,
    "intentId" TEXT NOT NULL,
    "eligible" BOOLEAN NOT NULL,
    "ineligibleReason" TEXT,
    "status" "CrossChainStatus" NOT NULL DEFAULT 'DETECTED',
    "frontSolver" VARCHAR(42),
    "frontTxHash" TEXT,
    "frontBlockNumber" BIGINT,
    "frontedAt" TIMESTAMPTZ(3),
    "frontSkipReason" TEXT,
    "userAmount" BIGINT,
    "platformFee" BIGINT,
    "solverSpread" BIGINT,
    "cctpNonce" TEXT,
    "message" TEXT,
    "attestation" TEXT,
    "feeExecuted" BIGINT,
    "attestedAt" TIMESTAMPTZ(3),
    "outcome" TEXT,
    "settleTxHash" TEXT,
    "settleBlockNumber" BIGINT,
    "settledAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastCheckedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CrossChainDeposit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrossChainCursor" (
    "id" TEXT NOT NULL,
    "sourceChainId" INTEGER NOT NULL,
    "startBlock" BIGINT NOT NULL,
    "scannedBlock" BIGINT NOT NULL,
    "headBlock" BIGINT,
    "lastError" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CrossChainCursor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SolverEvent" (
    "id" BIGSERIAL NOT NULL,
    "chainId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "intentId" TEXT,
    "solver" VARCHAR(42),
    "beneficiary" VARCHAR(42),
    "amount" BIGINT,
    "userAmount" BIGINT,
    "platformFee" BIGINT,
    "solverSpread" BIGINT,
    "cctpNonce" TEXT,
    "txHash" TEXT NOT NULL,
    "logIndex" INTEGER NOT NULL,
    "blockNumber" BIGINT NOT NULL,
    "blockTimestamp" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SolverEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CrossChainDeposit_sourceChainId_sourceTxHash_sourceLogIndex_key" ON "CrossChainDeposit"("sourceChainId", "sourceTxHash", "sourceLogIndex");

-- CreateIndex
CREATE INDEX "CrossChainDeposit_beneficiary_createdAt_idx" ON "CrossChainDeposit"("beneficiary", "createdAt");

-- CreateIndex
CREATE INDEX "CrossChainDeposit_depositor_createdAt_idx" ON "CrossChainDeposit"("depositor", "createdAt");

-- CreateIndex
CREATE INDEX "CrossChainDeposit_intentId_idx" ON "CrossChainDeposit"("intentId");

-- CreateIndex
CREATE INDEX "CrossChainDeposit_status_createdAt_idx" ON "CrossChainDeposit"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SolverEvent_chainId_txHash_logIndex_key" ON "SolverEvent"("chainId", "txHash", "logIndex");

-- CreateIndex
CREATE INDEX "SolverEvent_intentId_idx" ON "SolverEvent"("intentId");

-- CreateIndex
CREATE INDEX "SolverEvent_solver_kind_idx" ON "SolverEvent"("solver", "kind");

-- 金額不為負
ALTER TABLE "CrossChainDeposit" ADD CONSTRAINT "CrossChainDeposit_amount_nonneg" CHECK ("amount" >= 0 AND "maxFee" >= 0);
