// prisma/seed.js
// X402 資料庫種子資料 — 用於開發與測試環境初始化
//
// 執行方式: npx prisma db seed 或 npm run db:seed
// 前提: 資料庫已經透過 prisma migrate dev 建立完成

const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();

// 測試用地址 (Sepolia Testnet)
const ADDRESSES = {
  user1: "0x1234567890abcdef1234567890abcdef12345678",
  user2: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
  provider1: "0x2222222222222222222222222222222222222222",
  provider2: "0x3333333333333333333333333333333333333333",
  solver1: "0x4444444444444444444444444444444444444444",
  usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
};

// USDC 微單位轉換 (1 USDC = 1000000)
const usdc = (amount) => BigInt(Math.round(amount * 1e6));

async function main() {
  console.log("🌱 開始播種...\n");

  // 1. 建立測試使用者
  const user1 = await prisma.user.upsert({
    where: { address: ADDRESSES.user1 },
    update: {},
    create: {
      address: ADDRESSES.user1,
      depositedTotal: usdc(1000),       // 歷史入金 1000 USDC
      withdrawnTotal: usdc(0),
      availableBalance: usdc(500),      // 可用 500 USDC
      lockedBalance: usdc(100),         // 圈存 100 USDC
      primaryChainId: 11155111,         // Sepolia
    },
  });
  console.log(`✅ User: ${user1.address}`);

  const user2 = await prisma.user.upsert({
    where: { address: ADDRESSES.user2 },
    update: {},
    create: {
      address: ADDRESSES.user2,
      depositedTotal: usdc(200),
      availableBalance: usdc(200),
      primaryChainId: 11155111,
    },
  });
  console.log(`✅ User: ${user2.address}`);

  // 2. 建立測試供應商
  const provider1 = await prisma.provider.upsert({
    where: { address: ADDRESSES.provider1 },
    update: {},
    create: {
      address: ADDRESSES.provider1,
      endpointUrl: "https://api.test-provider.com/v1",
      pubKey: "dGVzdC1wdWJsaWMta2V5LWJhc2U2NC1lbmNvZGVk",  // 測試用 Base64 公鑰
      stakeToken: ADDRESSES.usdc,
      stakeAmount: usdc(100),           // 質押 100 USDC
      chainId: 11155111,
      totalEarned: usdc(50),
      pendingBalance: usdc(10),
      tags: ["llm", "gpt-4", "chat"],
      supportedChains: [11155111, 1, 10],
      isActive: true,
    },
  });
  console.log(`✅ Provider: ${provider1.address}`);

  const provider2 = await prisma.provider.upsert({
    where: { address: ADDRESSES.provider2 },
    update: {},
    create: {
      address: ADDRESSES.provider2,
      endpointUrl: "https://api.image-gen.com/v1",
      pubKey: "YW5vdGhlci10ZXN0LXB1YmxpYy1rZXktYmFzZTY0",
      stakeToken: ADDRESSES.usdc,
      stakeAmount: usdc(50),
      chainId: 11155111,
      tags: ["image-gen", "stable-diffusion"],
      supportedChains: [11155111],
      isActive: true,
    },
  });
  console.log(`✅ Provider: ${provider2.address}`);

  // 3. 建立測試 Solver
  const solver1 = await prisma.solver.upsert({
    where: { address: ADDRESSES.solver1 },
    update: {},
    create: {
      address: ADDRESSES.solver1,
      alias: "Official Solver #1",
      isAuthorized: true,
      totalLiquidity: usdc(10000),
      availableLiquidity: usdc(8000),
      pendingReimbursement: usdc(2000),
    },
  });
  console.log(`✅ Solver: ${solver1.address}`);

  // 4. 建立測試 Macaroon 憑證
  const macaroon1 = await prisma.macaroonTicket.upsert({
    where: { macaroonId: "550e8400-e29b-41d4-a716-446655440000" },
    update: {},
    create: {
      macaroonId: "550e8400-e29b-41d4-a716-446655440000",
      identifier: "root-macaroon-identifier-01",
      userAddress: ADDRESSES.user1,
      providerAddress: ADDRESSES.provider1,
      maxCapAmount: usdc(50),           // 圈存 50 USDC
      status: "LOCKED",
      expiresAt: new Date(Date.now() + 600 * 1000),  // 10 分鐘後過期
      chainId: 11155111,
      serviceId: "chat-completion",
      description: "GPT-4 chat completion session",
      caveats: JSON.stringify([
        { type: "first-party", key: "provider", value: ADDRESSES.provider1 },
        { type: "first-party", key: "maxAmount", value: "50000000" },
      ]),
    },
  });
  console.log(`✅ Macaroon: ${macaroon1.macaroonId}`);

  // 5. 建立 Indexer Cursor
  const cursor1 = await prisma.indexerCursor.upsert({
    where: { id: "11155111:0x0000000000000000000000000000000000000000:Deposit" },
    update: {},
    create: {
      id: "11155111:0x0000000000000000000000000000000000000000:Deposit",
      chainId: 11155111,
      contractAddress: "0x0000000000000000000000000000000000000000",
      eventName: "Deposit",
      lastBlockNumber: BigInt(0),
      lastLogIndex: 0,
    },
  });
  console.log(`✅ IndexerCursor: ${cursor1.id}`);

  console.log("\n🎉 種子資料播種完成！");
  console.log(`   - 2 Users`);
  console.log(`   - 2 Providers`);
  console.log(`   - 1 Solver`);
  console.log(`   - 1 Macaroon`);
  console.log(`   - 1 IndexerCursor`);
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (e) => {
    console.error("❌ 種子資料播種失敗:", e);
    await prisma.$disconnect();
    process.exit(1);
  });
