// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {X402Types} from "../src/lib/X402Types.sol";

/**
 * @title X402TypesVectorTest
 * @dev 產生跨語言測試向量 — 供 Backend/src/core/eip712.js 比對
 *
 * 為何需要: Gateway 以 JS 產生的 EIP-712 digest 必須與鏈上驗證**位元級一致**。
 * 若不一致，簽發的附署將無法通過 Dispute/ExitManager 的驗證 ——
 * 而且是**靜默失效**：簽發正常、結算正常，直到使用者要開爭議或 exit 時才爆炸。
 *
 * 執行: forge test --match-contract X402TypesVector -vv
 * 比對: node Backend/test/eip712-vector.test.js
 */
contract X402TypesVectorTest is Test {
    // 固定測試向量（與 JS 端硬編碼相同）
    address constant VAULT = address(uint160(0xA1));
    address constant USER = address(uint160(0xB2));
    address constant PROVIDER = address(uint160(0xC3));
    uint256 constant CHAIN_ID = 11155111;

    function setUp() public {
        vm.chainId(CHAIN_ID);
    }

    function test_vector_domainSeparator() public view {
        bytes32 ds = X402Types.domainSeparator(VAULT);
        console.log("DOMAIN_SEPARATOR:");
        console.logBytes32(ds);
    }

    function test_vector_lockAuthorizationDigest() public view {
        X402Types.LockAuthorization memory auth = X402Types.LockAuthorization({
            user: USER,
            provider: PROVIDER,
            macaroonId: keccak256(bytes("550e8400-e29b-41d4-a716-446655440000")),
            maxCap: 500000,
            chainId: CHAIN_ID,
            expiresAt: 1716120000,
            nonce: 42
        });

        console.log("MACAROON_ID_BYTES32:");
        console.logBytes32(auth.macaroonId);
        console.log("LOCK_AUTH_DIGEST:");
        console.logBytes32(_lockDigest(auth));
    }

    function test_vector_usageReportDigest() public view {
        X402Types.UsageReport memory report = X402Types.UsageReport({
            macaroonId: keccak256(bytes("550e8400-e29b-41d4-a716-446655440000")),
            actualAmount: 450000,
            reportedAt: 1716120000
        });

        console.log("USAGE_REPORT_DIGEST:");
        console.logBytes32(_reportDigest(report));
    }

    /// @dev 確認 typehash 常數本身未被意外更動
    function test_vector_typeHashes() public pure {
        assertEq(
            X402Types.LOCK_AUTHORIZATION_TYPEHASH,
            keccak256(
                "LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)"
            )
        );
        assertEq(
            X402Types.USAGE_REPORT_TYPEHASH,
            keccak256("UsageReport(bytes32 macaroonId,uint256 actualAmount,uint256 reportedAt)")
        );
    }

    // calldata 轉換 helper（library 函式收 calldata）
    function _lockDigest(X402Types.LockAuthorization memory a) private view returns (bytes32) {
        return this.lockDigestExternal(a, VAULT);
    }

    function _reportDigest(X402Types.UsageReport memory r) private view returns (bytes32) {
        return this.reportDigestExternal(r, VAULT);
    }

    function lockDigestExternal(X402Types.LockAuthorization calldata a, address vault)
        external view returns (bytes32)
    {
        return X402Types.lockAuthorizationDigest(a, vault);
    }

    function reportDigestExternal(X402Types.UsageReport calldata r, address vault)
        external view returns (bytes32)
    {
        return X402Types.usageReportDigest(r, vault);
    }
}
