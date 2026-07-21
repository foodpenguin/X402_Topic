// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title X402Types
 * @dev X402 協議共用 EIP-712 結構定義
 * @notice 這些結構在鏈下簽署（簽發 Macaroon / 回報用量時），
 *         在鏈上驗證（Dispute 爭議綁定 / v2 ExitManager 挑戰）。
 *
 *         Domain 以 Vault 地址為 verifyingContract（系統的資金信任錨），
 *         使 Dispute 與未來的 ExitManager 能驗證同一份簽名。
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

    // ==========================================
    // TypeHashes
    // ==========================================

    bytes32 internal constant LOCK_AUTHORIZATION_TYPEHASH = keccak256(
        "LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)"
    );

    bytes32 internal constant USAGE_REPORT_TYPEHASH = keccak256(
        "UsageReport(bytes32 macaroonId,uint256 actualAmount,uint256 reportedAt)"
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
}
