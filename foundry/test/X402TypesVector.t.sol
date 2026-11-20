// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {X402Types} from "../src/lib/X402Types.sol";
import {Vault} from "../src/Vault.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {MockUSDC} from "./helpers/MockUSDC.sol";

/**
 * @title X402TypesVectorTest
 * @dev 跨語言 EIP-712 測試向量 — 與 Backend/test/unit/eip712-vector.test.js 使用**同一組固定輸入與期望值**
 *
 * Gateway 以 JS 產生的 digest 必須與鏈上驗證位元級一致；否則簽發與鏈下結算看似正常，
 * 直到上鏈結算、爭議或 Exit 時簽名才驗不過。
 *
 * 兩邊都以下列常數斷言：任何一邊的型別、欄位順序或 domain 改動，都會讓其中一邊的測試失敗。
 * 修改簽名格式時，必須同步更新 X402Types.sol、Backend/src/core/eip712.js、本檔與 JS 向量測試的期望值。
 *
 * WithdrawRequest（domain A）在後端驗證出金申請，也由 Vault 驗證代送出金的同意（userWithdrawFor／providerWithdrawFor），
 * 因此同樣以固定向量鎖定。
 *
 * WithdrawProof 使用 Vault 自己的 EIP712 domain（domain B，X402Vault），WITHDRAW_TYPEHASH 是 Vault 的 private 常數。
 * 因此除了以公式鎖定固定 digest，另把真正的 Vault（proxy）與 MockUSDC 部署在向量使用的固定位址，
 * 以出金簽署金鑰對該固定 digest 簽名並實際執行 userWithdraw：Vault 接受即代表它的驗證與此 digest 一致。
 * 真實部署上的出金另由整合測試（Backend/test/integration/e01、e05）涵蓋。
 */
contract X402TypesVectorTest is Test {
    address constant VAULT = address(uint160(0xA1));
    address constant USER = address(uint160(0xB2));
    address constant PROVIDER = address(uint160(0xC3));
    uint256 constant CHAIN_ID = 11155111;
    bytes32 constant MACAROON_ID = keccak256(bytes("550e8400-e29b-41d4-a716-446655440000"));
    address constant TOKEN = address(uint160(0xD4)); // WithdrawProof 的 token（USDC）

    // ── 期望值（與 JS 端相同）──
    bytes32 constant EXPECTED_DOMAIN_SEPARATOR = 0x2a310cfb64a3c810d74159eaab748f178a5c174b2b7db3675d18f29958d4c369;
    bytes32 constant EXPECTED_MACAROON_ID = 0x2f779c94a35dceba72fe536ce28c5fea7566753044cdf9da29f6402ea964b7f9;
    bytes32 constant EXPECTED_LOCK_AUTH_DIGEST = 0x1505ffec8b3f6238400135cbcc23280c0b4a67c2e1c6f4bf6449fa058d5e6e94;
    bytes32 constant EXPECTED_USAGE_REPORT_DIGEST = 0x70c97f797ec4f8e26c3dc9be9e5401e8c2bc25e072a9977264b24f9161809e1b;
    bytes32 constant EXPECTED_SETTLEMENT_ATTESTATION_DIGEST =
        0xa056e157a1c94f86d6ae2ad2ef0fb9e02e76200267989c1656a95ec355b48603;
    bytes32 constant EXPECTED_WITHDRAW_REQUEST_DIGEST =
        0x822a6e2a24a59b13a9ca92efb7f8fdee15fc545b2f5f046ebde74f89aa561ea8;
    // domain B（X402Vault）：WithdrawProof{account: USER, amount: 1234567, token: TOKEN, deadline: 1716120000, nonce: 7}
    bytes32 constant EXPECTED_VAULT_DOMAIN_SEPARATOR = 0x9671abeb2869f4decc6267392ab06bf88fcf7649d49e1d07b34476442e791a55;
    bytes32 constant EXPECTED_WITHDRAW_PROOF_DIGEST = 0xbf3898ec156de6d4b41293024610a1dc8c98df755f721ae6325a583a16b9ae07;

    function setUp() public {
        vm.chainId(CHAIN_ID);
    }

    function test_vector_macaroonId() public pure {
        assertEq(MACAROON_ID, EXPECTED_MACAROON_ID);
    }

    function test_vector_domainSeparator() public view {
        assertEq(X402Types.domainSeparator(VAULT), EXPECTED_DOMAIN_SEPARATOR);
    }

    function test_vector_lockAuthorizationDigest() public view {
        X402Types.LockAuthorization memory auth = X402Types.LockAuthorization({
            user: USER,
            provider: PROVIDER,
            macaroonId: MACAROON_ID,
            maxCap: 500000,
            chainId: CHAIN_ID,
            expiresAt: 1716120000,
            nonce: 42
        });
        assertEq(this.lockDigestExternal(auth, VAULT), EXPECTED_LOCK_AUTH_DIGEST);
    }

    function test_vector_usageReportDigest() public view {
        X402Types.UsageReport memory report =
            X402Types.UsageReport({macaroonId: MACAROON_ID, actualAmount: 450000, reportedAt: 1716120000});
        assertEq(this.reportDigestExternal(report, VAULT), EXPECTED_USAGE_REPORT_DIGEST);
    }

    function test_vector_settlementAttestationDigest() public view {
        assertEq(
            X402Types.settlementAttestationDigest(MACAROON_ID, 450000, VAULT), EXPECTED_SETTLEMENT_ATTESTATION_DIGEST
        );
    }

    function test_vector_withdrawRequestDigest() public view {
        assertEq(X402Types.withdrawRequestDigest(USER, 1234567, 1716120000, VAULT), EXPECTED_WITHDRAW_REQUEST_DIGEST);
    }

    function test_vector_withdrawProofDigest() public view {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("X402Vault"),
                keccak256("1"),
                block.chainid,
                VAULT
            )
        );
        assertEq(domainSeparator, EXPECTED_VAULT_DOMAIN_SEPARATOR);
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)"),
                USER,
                uint256(1234567),
                TOKEN,
                uint256(1716120000),
                uint256(7)
            )
        );
        assertEq(keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash)), EXPECTED_WITHDRAW_PROOF_DIGEST);
    }

    /// @dev 真正的 Vault 部署在 VAULT、USDC 在 TOKEN：Vault 的 domain 與出金驗證都對得上固定向量
    function test_vector_withdrawProof_acceptedByVault() public {
        uint256 withdrawSignerPk = 0xA11CE;
        address withdrawSigner = vm.addr(withdrawSignerPk);

        // 把執行期程式碼放到固定位址（不經 vm.getCode，不需要讀 out/ 的權限）。
        // MockUSDC 的 mint／approve／transfer 只用到 storage 中的餘額與授權，放到新位址後照常運作。
        vm.etch(TOKEN, address(new MockUSDC()).code);
        // ERC1967Proxy 的執行期程式碼不含 immutable：借一個暫時的 proxy 取得程式碼，放到 VAULT 後
        // 寫入 implementation slot，再經 VAULT 初始化（VAULT 的 storage 是全新的）
        Vault impl = new Vault();
        bytes memory init = abi.encodeCall(Vault.initialize, (TOKEN, withdrawSigner, withdrawSigner, address(this)));
        vm.etch(VAULT, address(new ERC1967Proxy(address(impl), init)).code);
        vm.store(VAULT, ERC1967Utils.IMPLEMENTATION_SLOT, bytes32(uint256(uint160(address(impl)))));
        Vault vault = Vault(VAULT);
        vault.initialize(TOKEN, withdrawSigner, withdrawSigner, address(this));
        assertEq(vault.DOMAIN_SEPARATOR(), EXPECTED_VAULT_DOMAIN_SEPARATOR);

        MockUSDC(TOKEN).mint(USER, 1234567);
        vm.startPrank(USER);
        MockUSDC(TOKEN).approve(VAULT, 1234567);
        vault.deposit(1234567);

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(withdrawSignerPk, EXPECTED_WITHDRAW_PROOF_DIGEST);
        vault.userWithdraw(1234567, 1716120000, 7, abi.encodePacked(r, s, v));
        vm.stopPrank();

        assertEq(MockUSDC(TOKEN).balanceOf(USER), 1234567);
        assertTrue(vault.isNonceUsed(USER, 7));
    }

    /// @dev typehash 常數本身未被意外更動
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
        assertEq(
            X402Types.SETTLEMENT_ATTESTATION_TYPEHASH,
            keccak256("SettlementAttestation(bytes32 macaroonId,uint256 actualAmount)")
        );
        assertEq(
            X402Types.WITHDRAW_REQUEST_TYPEHASH,
            keccak256("WithdrawRequest(address account,uint256 amount,uint256 timestamp)")
        );
    }

    // library 函式收 calldata：經外部呼叫轉換
    function lockDigestExternal(X402Types.LockAuthorization calldata a, address vault)
        external
        view
        returns (bytes32)
    {
        return X402Types.lockAuthorizationDigest(a, vault);
    }

    function reportDigestExternal(X402Types.UsageReport calldata r, address vault) external view returns (bytes32) {
        return X402Types.usageReportDigest(r, vault);
    }
}
