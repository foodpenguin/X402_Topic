-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "TxStatus" AS ENUM ('PENDING', 'CONFIRMING', 'SUCCESS', 'REVERTED', 'FAILED');

-- CreateEnum
CREATE TYPE "TxType" AS ENUM ('DEPOSIT', 'SOLVER_FUNDED', 'PROVIDER_WITHDRAW', 'USER_WITHDRAW', 'SETTLEMENT_POSTED', 'GAS_DEDUCTED');

-- CreateEnum
CREATE TYPE "MacaroonStatus" AS ENUM ('LOCKED', 'SETTLED', 'EXPIRED', 'DISPUTED');

-- CreateEnum
CREATE TYPE "TreasuryTxType" AS ENUM ('FEE_INCOME', 'SETTLEMENT_FEE', 'GAS_REIMBURSE', 'WITHDRAWAL', 'SLASH_INCOME');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPENED', 'EVIDENCE_PERIOD', 'ARBITRATION', 'RESOLVED', 'REJECTED', 'AUTO_RESOLVED');

-- CreateEnum
CREATE TYPE "DisputeReason" AS ENUM ('OVERCHARGE', 'SERVICE_NOT_DELIVERED');

-- CreateEnum
CREATE TYPE "DisputeResolution" AS ENUM ('FULL_REFUND', 'PARTIAL_REFUND', 'NO_REFUND', 'REFUND_AND_SLASH');

-- CreateEnum
CREATE TYPE "IntentStatus" AS ENUM ('PENDING', 'FULFILLED', 'REIMBURSED', 'FAILED');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('MACAROON_ISSUED', 'LOCK_AUTH_ISSUED', 'MACAROON_SETTLED', 'MACAROON_EXPIRED', 'USER_WITHDRAW_REQUESTED', 'USER_WITHDRAW_SIGNED', 'PROVIDER_WITHDRAW_REQUESTED', 'PROVIDER_WITHDRAW_SIGNED', 'SETTLEMENT_BATCH_POSTED', 'SOLVER_DEPOSIT', 'SOLVER_REIMBURSED', 'TREASURY_WITHDRAWAL', 'PROVIDER_SLASHED', 'BALANCE_SYNC', 'DISPUTE_OPENED', 'DISPUTE_EVIDENCE_SUBMITTED', 'DISPUTE_RESOLVED', 'DISPUTE_AUTO_RESOLVED', 'GAS_DEDUCTED');

-- CreateEnum
CREATE TYPE "SettlementBatchStatus" AS ENUM ('PENDING', 'POSTED', 'FAILED');

-- CreateTable
CREATE TABLE "User" (
    "address" VARCHAR(42) NOT NULL,
    "depositedTotal" BIGINT NOT NULL DEFAULT 0,
    "withdrawnTotal" BIGINT NOT NULL DEFAULT 0,
    "nonce" INTEGER NOT NULL DEFAULT 0,
    "availableBalance" BIGINT NOT NULL DEFAULT 0,
    "lockedBalance" BIGINT NOT NULL DEFAULT 0,
    "primaryChainId" INTEGER,
    "lastActiveAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("address")
);

-- CreateTable
CREATE TABLE "Provider" (
    "address" VARCHAR(42) NOT NULL,
    "endpointUrl" TEXT NOT NULL,
    "pubKey" TEXT,
    "openapiURI" TEXT,
    "syncedFromChain" BOOLEAN NOT NULL DEFAULT true,
    "stakeToken" VARCHAR(42),
    "stakeAmount" BIGINT NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "chainId" INTEGER NOT NULL,
    "totalEarned" BIGINT NOT NULL DEFAULT 0,
    "pendingBalance" BIGINT NOT NULL DEFAULT 0,
    "withdrawNonce" INTEGER NOT NULL DEFAULT 0,
    "registeredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cooldownEnd" TIMESTAMPTZ(3),
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "supportedChains" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Provider_pkey" PRIMARY KEY ("address")
);

-- CreateTable
CREATE TABLE "Solver" (
    "address" VARCHAR(42) NOT NULL,
    "alias" TEXT,
    "isAuthorized" BOOLEAN NOT NULL DEFAULT true,
    "totalLiquidity" BIGINT NOT NULL DEFAULT 0,
    "availableLiquidity" BIGINT NOT NULL DEFAULT 0,
    "pendingReimbursement" BIGINT NOT NULL DEFAULT 0,
    "totalFulfilled" BIGINT NOT NULL DEFAULT 0,
    "totalSpreadEarned" BIGINT NOT NULL DEFAULT 0,
    "withdrawNonce" INTEGER NOT NULL DEFAULT 0,
    "addedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Solver_pkey" PRIMARY KEY ("address")
);

-- CreateTable
CREATE TABLE "OnChainTransaction" (
    "id" UUID NOT NULL,
    "txHash" TEXT,
    "chainId" INTEGER NOT NULL,
    "type" "TxType" NOT NULL,
    "status" "TxStatus" NOT NULL DEFAULT 'PENDING',
    "userAddress" VARCHAR(42),
    "providerAddress" VARCHAR(42),
    "solverAddress" VARCHAR(42),
    "intentId" TEXT,
    "grossAmount" BIGINT NOT NULL DEFAULT 0,
    "netAmount" BIGINT NOT NULL DEFAULT 0,
    "feeAmount" BIGINT NOT NULL DEFAULT 0,
    "blockNumber" BIGINT,
    "logIndex" INTEGER,
    "confirmations" INTEGER NOT NULL DEFAULT 0,
    "requiredConfirms" INTEGER NOT NULL DEFAULT 12,
    "reorgedFromId" TEXT,
    "tokenAddress" VARCHAR(42),
    "solverIntentId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OnChainTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MacaroonTicket" (
    "macaroonId" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "userAddress" VARCHAR(42) NOT NULL,
    "providerAddress" VARCHAR(42) NOT NULL,
    "maxCapAmount" BIGINT NOT NULL,
    "actualAmount" BIGINT,
    "refundedAmount" BIGINT,
    "status" "MacaroonStatus" NOT NULL DEFAULT 'LOCKED',
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "caveats" JSONB NOT NULL DEFAULT '[]',
    "rootKeyId" TEXT,
    "chainId" INTEGER NOT NULL,
    "serviceId" TEXT,
    "description" TEXT,
    "settledAt" TIMESTAMPTZ(3),
    "callbackUrl" TEXT,
    "gatewaySignature" TEXT,
    "userLockSignature" TEXT,
    "gatewayAttestation" TEXT,
    "lockNonce" BIGINT,
    "settlementBatchId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MacaroonTicket_pkey" PRIMARY KEY ("macaroonId")
);

-- CreateTable
CREATE TABLE "SettlementBatch" (
    "id" UUID NOT NULL,
    "batchRoot" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "status" "SettlementBatchStatus" NOT NULL DEFAULT 'PENDING',
    "txHash" TEXT,
    "totalDebits" BIGINT NOT NULL,
    "totalCredits" BIGINT NOT NULL,
    "treasuryFee" BIGINT NOT NULL DEFAULT 0,
    "macaroonCount" INTEGER NOT NULL DEFAULT 0,
    "userCount" INTEGER NOT NULL DEFAULT 0,
    "providerCount" INTEGER NOT NULL DEFAULT 0,
    "postedAt" TIMESTAMPTZ(3),
    "failureReason" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SettlementBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TreasuryLedger" (
    "id" UUID NOT NULL,
    "type" "TreasuryTxType" NOT NULL,
    "amount" BIGINT NOT NULL,
    "fromTxId" UUID,
    "disputeId" UUID,
    "note" TEXT,
    "chainId" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TreasuryLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IndexerCursor" (
    "id" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "contractAddress" VARCHAR(42) NOT NULL,
    "eventName" TEXT NOT NULL,
    "lastBlockNumber" BIGINT NOT NULL DEFAULT 0,
    "lastLogIndex" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "IndexerCursor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" UUID NOT NULL,
    "action" "AuditAction" NOT NULL,
    "actorAddress" VARCHAR(42),
    "actorRole" TEXT,
    "targetId" TEXT,
    "targetType" TEXT,
    "details" JSONB,
    "ipAddress" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Dispute" (
    "id" UUID NOT NULL,
    "macaroonId" TEXT NOT NULL,
    "userAddress" VARCHAR(42) NOT NULL,
    "providerAddress" VARCHAR(42) NOT NULL,
    "reason" "DisputeReason" NOT NULL,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPENED',
    "resolution" "DisputeResolution",
    "disputedAmount" BIGINT NOT NULL,
    "refundAmount" BIGINT,
    "slashAmount" BIGINT,
    "evidenceDeadline" TIMESTAMPTZ(3) NOT NULL,
    "resolvedAt" TIMESTAMPTZ(3),
    "resolveReason" TEXT,
    "arbitratorAddress" VARCHAR(42),
    "onChainDisputeId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Dispute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DisputeEvidence" (
    "id" UUID NOT NULL,
    "disputeId" UUID NOT NULL,
    "submitterAddress" VARCHAR(42) NOT NULL,
    "submitterRole" TEXT NOT NULL,
    "evidenceHash" TEXT NOT NULL,
    "description" TEXT,
    "evidenceURI" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DisputeEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SolverIntent" (
    "id" UUID NOT NULL,
    "intentId" TEXT NOT NULL,
    "solverAddress" VARCHAR(42) NOT NULL,
    "userAddress" VARCHAR(42) NOT NULL,
    "sourceDomain" INTEGER NOT NULL,
    "destinationDomain" INTEGER NOT NULL,
    "sourceChainId" INTEGER NOT NULL,
    "destinationChainId" INTEGER NOT NULL,
    "cctpNonce" BIGINT NOT NULL,
    "cctpMessageHash" TEXT,
    "grossAmount" BIGINT NOT NULL,
    "netAmount" BIGINT NOT NULL,
    "platformFee" BIGINT NOT NULL,
    "solverSpread" BIGINT NOT NULL DEFAULT 0,
    "status" "IntentStatus" NOT NULL DEFAULT 'PENDING',
    "sourceBlockNumber" BIGINT,
    "sourceBlockTimestamp" TIMESTAMPTZ(3),
    "fulfilledAt" TIMESTAMPTZ(3),
    "fulfilledTxHash" TEXT,
    "reimbursedAt" TIMESTAMPTZ(3),
    "reimbursedTxHash" TEXT,
    "failureReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SolverIntent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" UUID NOT NULL,
    "aggregateType" TEXT NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "processed" BOOLEAN NOT NULL DEFAULT false,
    "processedAt" TIMESTAMPTZ(3),
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BalanceSnapshot" (
    "id" UUID NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityAddress" VARCHAR(42) NOT NULL,
    "redisAvailable" BIGINT NOT NULL,
    "redisLocked" BIGINT,
    "redisPending" BIGINT,
    "pgAvailable" BIGINT NOT NULL,
    "pgLocked" BIGINT,
    "pgPending" BIGINT,
    "isConsistent" BOOLEAN NOT NULL,
    "discrepancy" BIGINT,
    "autoRepaired" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BalanceSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Provider_isActive_idx" ON "Provider"("isActive");

-- CreateIndex
CREATE INDEX "Provider_chainId_idx" ON "Provider"("chainId");

-- CreateIndex
CREATE UNIQUE INDEX "OnChainTransaction_intentId_key" ON "OnChainTransaction"("intentId");

-- CreateIndex
CREATE UNIQUE INDEX "OnChainTransaction_solverIntentId_key" ON "OnChainTransaction"("solverIntentId");

-- CreateIndex
CREATE INDEX "OnChainTransaction_userAddress_status_idx" ON "OnChainTransaction"("userAddress", "status");

-- CreateIndex
CREATE INDEX "OnChainTransaction_providerAddress_status_idx" ON "OnChainTransaction"("providerAddress", "status");

-- CreateIndex
CREATE INDEX "OnChainTransaction_solverAddress_status_idx" ON "OnChainTransaction"("solverAddress", "status");

-- CreateIndex
CREATE INDEX "OnChainTransaction_txHash_idx" ON "OnChainTransaction"("txHash");

-- CreateIndex
CREATE INDEX "OnChainTransaction_intentId_idx" ON "OnChainTransaction"("intentId");

-- CreateIndex
CREATE INDEX "OnChainTransaction_chainId_blockNumber_idx" ON "OnChainTransaction"("chainId", "blockNumber");

-- CreateIndex
CREATE INDEX "OnChainTransaction_status_type_idx" ON "OnChainTransaction"("status", "type");

-- CreateIndex
CREATE INDEX "OnChainTransaction_userAddress_createdAt_idx" ON "OnChainTransaction"("userAddress", "createdAt");

-- CreateIndex
CREATE INDEX "OnChainTransaction_providerAddress_createdAt_idx" ON "OnChainTransaction"("providerAddress", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OnChainTransaction_chainId_txHash_logIndex_key" ON "OnChainTransaction"("chainId", "txHash", "logIndex");

-- CreateIndex
CREATE INDEX "MacaroonTicket_userAddress_status_idx" ON "MacaroonTicket"("userAddress", "status");

-- CreateIndex
CREATE INDEX "MacaroonTicket_providerAddress_status_idx" ON "MacaroonTicket"("providerAddress", "status");

-- CreateIndex
CREATE INDEX "MacaroonTicket_expiresAt_idx" ON "MacaroonTicket"("expiresAt");

-- CreateIndex
CREATE INDEX "MacaroonTicket_chainId_idx" ON "MacaroonTicket"("chainId");

-- CreateIndex
CREATE INDEX "MacaroonTicket_status_expiresAt_idx" ON "MacaroonTicket"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "MacaroonTicket_userAddress_createdAt_idx" ON "MacaroonTicket"("userAddress", "createdAt");

-- CreateIndex
CREATE INDEX "MacaroonTicket_providerAddress_createdAt_idx" ON "MacaroonTicket"("providerAddress", "createdAt");

-- CreateIndex
CREATE INDEX "MacaroonTicket_status_settlementBatchId_idx" ON "MacaroonTicket"("status", "settlementBatchId");

-- CreateIndex
CREATE INDEX "MacaroonTicket_settlementBatchId_idx" ON "MacaroonTicket"("settlementBatchId");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementBatch_batchRoot_key" ON "SettlementBatch"("batchRoot");

-- CreateIndex
CREATE INDEX "SettlementBatch_status_createdAt_idx" ON "SettlementBatch"("status", "createdAt");

-- CreateIndex
CREATE INDEX "SettlementBatch_chainId_status_idx" ON "SettlementBatch"("chainId", "status");

-- CreateIndex
CREATE INDEX "SettlementBatch_txHash_idx" ON "SettlementBatch"("txHash");

-- CreateIndex
CREATE INDEX "TreasuryLedger_type_idx" ON "TreasuryLedger"("type");

-- CreateIndex
CREATE INDEX "TreasuryLedger_chainId_idx" ON "TreasuryLedger"("chainId");

-- CreateIndex
CREATE INDEX "TreasuryLedger_createdAt_idx" ON "TreasuryLedger"("createdAt");

-- CreateIndex
CREATE INDEX "IndexerCursor_chainId_idx" ON "IndexerCursor"("chainId");

-- CreateIndex
CREATE UNIQUE INDEX "IndexerCursor_chainId_contractAddress_eventName_key" ON "IndexerCursor"("chainId", "contractAddress", "eventName");

-- CreateIndex
CREATE INDEX "AuditLog_actorAddress_action_idx" ON "AuditLog"("actorAddress", "action");

-- CreateIndex
CREATE INDEX "AuditLog_targetId_idx" ON "AuditLog"("targetId");

-- CreateIndex
CREATE INDEX "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_actorAddress_createdAt_idx" ON "AuditLog"("actorAddress", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_macaroonId_key" ON "Dispute"("macaroonId");

-- CreateIndex
CREATE INDEX "Dispute_userAddress_status_idx" ON "Dispute"("userAddress", "status");

-- CreateIndex
CREATE INDEX "Dispute_providerAddress_status_idx" ON "Dispute"("providerAddress", "status");

-- CreateIndex
CREATE INDEX "Dispute_status_idx" ON "Dispute"("status");

-- CreateIndex
CREATE INDEX "Dispute_evidenceDeadline_idx" ON "Dispute"("evidenceDeadline");

-- CreateIndex
CREATE INDEX "Dispute_createdAt_idx" ON "Dispute"("createdAt");

-- CreateIndex
CREATE INDEX "DisputeEvidence_disputeId_idx" ON "DisputeEvidence"("disputeId");

-- CreateIndex
CREATE INDEX "DisputeEvidence_submitterAddress_idx" ON "DisputeEvidence"("submitterAddress");

-- CreateIndex
CREATE UNIQUE INDEX "SolverIntent_intentId_key" ON "SolverIntent"("intentId");

-- CreateIndex
CREATE INDEX "SolverIntent_solverAddress_status_idx" ON "SolverIntent"("solverAddress", "status");

-- CreateIndex
CREATE INDEX "SolverIntent_userAddress_idx" ON "SolverIntent"("userAddress");

-- CreateIndex
CREATE INDEX "SolverIntent_status_idx" ON "SolverIntent"("status");

-- CreateIndex
CREATE INDEX "SolverIntent_intentId_idx" ON "SolverIntent"("intentId");

-- CreateIndex
CREATE INDEX "SolverIntent_sourceDomain_cctpNonce_idx" ON "SolverIntent"("sourceDomain", "cctpNonce");

-- CreateIndex
CREATE INDEX "SolverIntent_sourceChainId_idx" ON "SolverIntent"("sourceChainId");

-- CreateIndex
CREATE INDEX "OutboxEvent_processed_createdAt_idx" ON "OutboxEvent"("processed", "createdAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_aggregateType_aggregateId_idx" ON "OutboxEvent"("aggregateType", "aggregateId");

-- CreateIndex
CREATE INDEX "BalanceSnapshot_entityType_entityAddress_idx" ON "BalanceSnapshot"("entityType", "entityAddress");

-- CreateIndex
CREATE INDEX "BalanceSnapshot_isConsistent_createdAt_idx" ON "BalanceSnapshot"("isConsistent", "createdAt");

-- AddForeignKey
ALTER TABLE "OnChainTransaction" ADD CONSTRAINT "OnChainTransaction_userAddress_fkey" FOREIGN KEY ("userAddress") REFERENCES "User"("address") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnChainTransaction" ADD CONSTRAINT "OnChainTransaction_providerAddress_fkey" FOREIGN KEY ("providerAddress") REFERENCES "Provider"("address") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnChainTransaction" ADD CONSTRAINT "OnChainTransaction_solverAddress_fkey" FOREIGN KEY ("solverAddress") REFERENCES "Solver"("address") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnChainTransaction" ADD CONSTRAINT "OnChainTransaction_solverIntentId_fkey" FOREIGN KEY ("solverIntentId") REFERENCES "SolverIntent"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "MacaroonTicket_userAddress_fkey" FOREIGN KEY ("userAddress") REFERENCES "User"("address") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "MacaroonTicket_providerAddress_fkey" FOREIGN KEY ("providerAddress") REFERENCES "Provider"("address") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MacaroonTicket" ADD CONSTRAINT "MacaroonTicket_settlementBatchId_fkey" FOREIGN KEY ("settlementBatchId") REFERENCES "SettlementBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_macaroonId_fkey" FOREIGN KEY ("macaroonId") REFERENCES "MacaroonTicket"("macaroonId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeEvidence" ADD CONSTRAINT "DisputeEvidence_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SolverIntent" ADD CONSTRAINT "SolverIntent_solverAddress_fkey" FOREIGN KEY ("solverAddress") REFERENCES "Solver"("address") ON DELETE RESTRICT ON UPDATE CASCADE;
