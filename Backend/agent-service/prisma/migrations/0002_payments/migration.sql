-- CreateTable
CREATE TABLE "OwnerDataKey" (
    "ownerAddress" TEXT NOT NULL,
    "wrapped" BYTEA NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerDataKey_pkey" PRIMARY KEY ("ownerAddress")
);

-- CreateTable
CREATE TABLE "PendingRequest" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "ownerAddress" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "providerAddress" TEXT,
    "payTo" TEXT,
    "endpointUrl" TEXT NOT NULL,
    "endpointHost" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "pricePerCall" BIGINT NOT NULL,
    "suggestedCap" BIGINT NOT NULL,
    "strict" BOOLEAN NOT NULL DEFAULT true,
    "reason" TEXT,
    "requestHash" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "lockedBy" TEXT,
    "lockExpiresAt" TIMESTAMPTZ(3),
    "macaroonId" TEXT,
    "macaroonIdHash" TEXT,
    "previousMacaroonIds" TEXT[],
    "sessionKeyAddress" TEXT,
    "sessionKeyCipher" BYTEA,
    "exactJson" JSONB,
    "requestCipher" BYTEA,
    "resultCipher" BYTEA,
    "resultMeta" JSONB,
    "resultExpiresAt" TIMESTAMPTZ(3),
    "failureCode" TEXT,
    "failureReason" TEXT,
    "executingAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "PendingRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentSession" (
    "macaroonId" TEXT NOT NULL,
    "uuid" TEXT,
    "ownerAddress" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "providerAddress" TEXT NOT NULL,
    "requestId" TEXT,
    "strict" BOOLEAN NOT NULL DEFAULT false,
    "maxCap" BIGINT NOT NULL,
    "price" BIGINT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "cumulative" BIGINT NOT NULL DEFAULT 0,
    "broken" TEXT,
    "blobCipher" BYTEA,
    "deactivatedAt" TIMESTAMPTZ(3),
    "deactivatedReason" TEXT,
    "keyDestroyedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentSession_pkey" PRIMARY KEY ("macaroonId")
);

-- CreateTable
CREATE TABLE "AgentSessionCurrent" (
    "familyId" TEXT NOT NULL,
    "providerAddress" TEXT NOT NULL,
    "macaroonId" TEXT NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentSessionCurrent_pkey" PRIMARY KEY ("familyId","providerAddress")
);

-- CreateTable
CREATE TABLE "AgentSessionInFlight" (
    "macaroonId" TEXT NOT NULL,
    "seq" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentSessionInFlight_pkey" PRIMARY KEY ("macaroonId")
);

-- CreateTable
CREATE TABLE "AgentEvidence" (
    "id" BIGSERIAL NOT NULL,
    "macaroonId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "at" BIGINT NOT NULL,
    "body" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PushSubscription" (
    "id" TEXT NOT NULL,
    "ownerAddress" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSuccessAt" TIMESTAMPTZ(3),
    "failureCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PendingRequest_macaroonId_key" ON "PendingRequest"("macaroonId");

-- CreateIndex
CREATE INDEX "PendingRequest_ownerAddress_status_idx" ON "PendingRequest"("ownerAddress", "status");

-- CreateIndex
CREATE INDEX "PendingRequest_familyId_status_idx" ON "PendingRequest"("familyId", "status");

-- CreateIndex
CREATE INDEX "PendingRequest_familyId_createdAt_idx" ON "PendingRequest"("familyId", "createdAt");

-- CreateIndex
CREATE INDEX "PendingRequest_ownerAddress_createdAt_idx" ON "PendingRequest"("ownerAddress", "createdAt");

-- CreateIndex
CREATE INDEX "PendingRequest_status_expiresAt_idx" ON "PendingRequest"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "PendingRequest_completedAt_idx" ON "PendingRequest"("completedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AgentSession_uuid_key" ON "AgentSession"("uuid");

-- CreateIndex
CREATE INDEX "AgentSession_familyId_providerAddress_idx" ON "AgentSession"("familyId", "providerAddress");

-- CreateIndex
CREATE INDEX "AgentSession_ownerAddress_createdAt_idx" ON "AgentSession"("ownerAddress", "createdAt");

-- CreateIndex
CREATE INDEX "AgentSession_familyId_idx" ON "AgentSession"("familyId");

-- CreateIndex
CREATE INDEX "AgentSession_keyDestroyedAt_expiresAt_idx" ON "AgentSession"("keyDestroyedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "AgentSessionCurrent_macaroonId_idx" ON "AgentSessionCurrent"("macaroonId");

-- CreateIndex
CREATE INDEX "AgentEvidence_macaroonId_id_idx" ON "AgentEvidence"("macaroonId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint");

-- CreateIndex
CREATE INDEX "PushSubscription_ownerAddress_idx" ON "PushSubscription"("ownerAddress");

