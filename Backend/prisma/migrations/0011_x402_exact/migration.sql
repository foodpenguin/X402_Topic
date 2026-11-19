-- x402 標準 exact scheme 的代送（D23；2026-11-19）
-- RelayRequest 新增 kind = 'EXACT'：付款人簽 USDC 的 EIP-3009 TransferWithAuthorization，
-- Gateway 的代送者送出並付 gas，款項直接轉給 payTo（beneficiary 欄位），不經過 Vault；fee 恆為 0。
-- 只放寬檢查條件，不改既有資料。RelayBudget 以 (chainId, kind, day) 計數，exact 的每日預算用 kind = 'EXACT'。

ALTER TABLE "RelayRequest" DROP CONSTRAINT "RelayRequest_kind_valid";
ALTER TABLE "RelayRequest" ADD CONSTRAINT "RelayRequest_kind_valid" CHECK ("kind" IN ('DEPOSIT', 'BURN', 'WITHDRAW', 'EXACT'));
