// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title X402Types
 * @dev X402 協議共用 EIP-712 結構定義
 * @notice 這些結構在鏈下簽署（簽發 Macaroon / 回報用量時），
 *         在鏈上驗證（Dispute 爭議綁定 / v2 ExitManager 挑戰）。
 *
 *         Domain 以 Vault 地址為 verifyingContract（系統的資金信任錨），
 *         使 Vault、Dispute 與 ExitManager 能驗證同一份簽名。
 *         規格見 Backend/docs/Protocol_Spec_v3.md §4。
 *
 * EIP-712 Domain: { name: "X402", version: "1", chainId, verifyingContract: vault }
 */
library X402Types {
    // ==========================================
    // Structs
    // ==========================================

    /**
     * @dev 圈存授權 — 使用者在 /auth/macaroon 簽發憑證時簽署，Gateway 附署。
     *      證明「使用者確實授權了這筆圈存」，是爭議與 exit 挑戰的證據基礎。
     * @param user        圈存資金的使用者
     * @param provider    目標供應商
     * @param macaroonId  keccak256(uuid string)，沿用 PG UUID ↔ bytes32 映射規則
     * @param maxCap      授權圈存上限 (USDC 微單位)
     * @param chainId     資金所在鏈 ID（業務欄位，與 domain chainId 獨立）
     * @param expiresAt   Macaroon 到期時間 (Unix timestamp)
     * @param nonce       簽發序號（以 macaroonId 為天然冪等鍵，不占用出金 nonce 空間）
     */
    struct LockAuthorization {
        address user;
        address provider;
        bytes32 macaroonId;
        uint256 maxCap;
        uint256 chainId;
        uint256 expiresAt;
        uint256 nonce;
    }

    /**
     * @dev 用量回報 — 供應商回報結算 / 回傳客戶端回執時簽署。
     *      取代原本 keccak256(macaroonId + actualAmount) 裸簽，使其可作為鏈上爭議證據。
     */
    struct UsageReport {
        bytes32 macaroonId;
        uint256 actualAmount;
        uint256 reportedAt;
    }

    /**
     * @dev 結算附署 — Gateway 附署金鑰對「此憑證的最終結算金額」簽名。
     *      階段一（expiresAt + SETTLEMENT_GRACE 之前）的鏈上結算必須附此簽名，
     *      防止供應商以另一份較高金額的 UsageReport 搶先上鏈（規格 v3 §3、D14）。
     */
    struct SettlementAttestation {
        bytes32 macaroonId;
        uint256 actualAmount;
    }

    /**
     * @dev 鏈上逐筆結算項目（規格 v3 §5）。每筆都帶齊當事人簽名，任何人可代送。
     * @param auth                  使用者簽發時的圈存授權
     * @param userSig               使用者對 auth 的簽名
     * @param lockAttestation       Gateway 對 auth 同一 digest 的附署（資金已於鏈下保留）
     * @param report                供應商用量回報
     * @param providerSig           供應商對 report 的簽名
     * @param settlementAttestation Gateway 對 (macaroonId, actualAmount) 的附署；階段二可為空
     */
    struct SettlementItem {
        LockAuthorization auth;
        bytes userSig;
        bytes lockAttestation;
        UsageReport report;
        bytes providerSig;
        bytes settlementAttestation;
    }

    // ==========================================
    // TypeHashes
    // ==========================================

    bytes32 internal constant LOCK_AUTHORIZATION_TYPEHASH = keccak256(
        "LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)"
    );

    bytes32 internal constant USAGE_REPORT_TYPEHASH = keccak256(
        "UsageReport(bytes32 macaroonId,uint256 actualAmount,uint256 reportedAt)"
    );

    bytes32 internal constant SETTLEMENT_ATTESTATION_TYPEHASH = keccak256(
        "SettlementAttestation(bytes32 macaroonId,uint256 actualAmount)"
    );

    /// @dev 帳戶對一筆出金的同意（鏈下向 Gateway 申請出金時簽的就是這個型別；代送出金時 Vault 也驗證它）
    bytes32 internal constant WITHDRAW_REQUEST_TYPEHASH = keccak256(
        "WithdrawRequest(address account,uint256 amount,uint256 timestamp)"
    );

    bytes32 private constant EIP712_DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );

    // ==========================================
    // Hashing
    // ==========================================

    /// @dev 共用 domain separator（verifyingContract = Vault）
    function domainSeparator(address vault) internal view returns (bytes32) {
        return keccak256(abi.encode(
            EIP712_DOMAIN_TYPEHASH,
            keccak256("X402"),
            keccak256("1"),
            block.chainid,
            vault
        ));
    }

    function hashLockAuthorization(LockAuthorization calldata auth) internal pure returns (bytes32) {
        return keccak256(abi.encode(
            LOCK_AUTHORIZATION_TYPEHASH,
            auth.user,
            auth.provider,
            auth.macaroonId,
            auth.maxCap,
            auth.chainId,
            auth.expiresAt,
            auth.nonce
        ));
    }

    function hashUsageReport(UsageReport calldata report) internal pure returns (bytes32) {
        return keccak256(abi.encode(
            USAGE_REPORT_TYPEHASH,
            report.macaroonId,
            report.actualAmount,
            report.reportedAt
        ));
    }

    /// @dev LockAuthorization 的最終簽名 digest
    function lockAuthorizationDigest(LockAuthorization calldata auth, address vault)
        internal view returns (bytes32)
    {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(vault), hashLockAuthorization(auth)));
    }

    /// @dev UsageReport 的最終簽名 digest
    function usageReportDigest(UsageReport calldata report, address vault)
        internal view returns (bytes32)
    {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(vault), hashUsageReport(report)));
    }
    /// @dev WithdrawRequest 的最終簽名 digest
    function withdrawRequestDigest(address account, uint256 amount, uint256 timestamp, address vault)
        internal view returns (bytes32)
    {
        return keccak256(abi.encodePacked(
            "\x19\x01",
            domainSeparator(vault),
            keccak256(abi.encode(WITHDRAW_REQUEST_TYPEHASH, account, amount, timestamp))
        ));
    }

    /// @dev SettlementAttestation 的最終簽名 digest
    function settlementAttestationDigest(bytes32 macaroonId, uint256 actualAmount, address vault)
        internal view returns (bytes32)
    {
        return keccak256(abi.encodePacked(
            "\x19\x01",
            domainSeparator(vault),
            keccak256(abi.encode(SETTLEMENT_ATTESTATION_TYPEHASH, macaroonId, actualAmount))
        ));
    }
}
