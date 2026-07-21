// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockUSDC} from "./MockUSDC.sol";
import {Registry} from "../../src/Registry.sol";
import {Vault} from "../../src/Vault.sol";
import {CrossChainSettlement} from "../../src/CrossChainSettlement.sol";
import {PaymentGateway} from "../../src/PaymentGateway.sol";
import {Solver} from "../../src/Solver.sol";
import {Dispute} from "../../src/Dispute.sol";
import {ExitManager} from "../../src/ExitManager.sol";
import {X402Types} from "../../src/lib/X402Types.sol";

/**
 * @title TestSetup
 * @dev 共用測試 fixture — 使用 MockUSDC 部署所有合約，不需要 fork
 */
abstract contract TestSetup is Test {
    // ── 測試帳號 ────────────────────────────────
    address owner;
    uint256 ownerPk;

    address gateway;
    uint256 gatewayPk;

    address user1;
    uint256 user1Pk;

    address provider1;
    uint256 provider1Pk;

    address solver1;
    uint256 solver1Pk;

    address paymaster;
    address settlementPoster;        // 結算入帳角色（實際部署 = Gateway 的結算服務）
    address reimbursementReporter;   // CCTP 報銷見證者（實際部署 = Indexer / Solver Bot）

    // ── 合約實例 ────────────────────────────────
    MockUSDC usdc;
    Registry registry;
    Vault vault;
    CrossChainSettlement crossChain;
    PaymentGateway paymentGateway;
    Solver solverContract;
    Dispute dispute;
    ExitManager exitManager;

    function setUp() public virtual {
        // 生成測試金鑰對（EIP-712 簽名需要）
        (owner, ownerPk) = makeAddrAndKey("owner");
        (gateway, gatewayPk) = makeAddrAndKey("gateway");
        (user1, user1Pk) = makeAddrAndKey("user1");
        (provider1, provider1Pk) = makeAddrAndKey("provider1");
        (solver1, solver1Pk) = makeAddrAndKey("solver1");
        paymaster = makeAddr("paymaster");
        settlementPoster = makeAddr("settlementPoster");
        reimbursementReporter = makeAddr("reimbursementReporter");

        // 部署 Mock USDC
        usdc = new MockUSDC();

        // 部署所有合約（透過 UUPS proxy）
        _deployAll();

        // 設定合約間的依賴
        _wireContracts();

        // 為測試帳號 mint USDC
        _distributeUSDC();
    }

    function _deployAll() private {
        // 1. Registry
        Registry regImpl = new Registry();
        bytes memory regData = abi.encodeCall(
            Registry.initialize,
            (address(usdc), 100e6, 5000, owner) // minStake=100, maxSlash=50%
        );
        registry = Registry(address(new ERC1967Proxy(address(regImpl), regData)));

        // 2. Vault (withdrawSigner = gateway)
        Vault vaultImpl = new Vault();
        bytes memory vaultData = abi.encodeCall(
            Vault.initialize,
            (address(usdc), gateway, owner)
        );
        vault = Vault(address(new ERC1967Proxy(address(vaultImpl), vaultData)));

        // 3. CrossChainSettlement (solverContract 暫時設為 address(0), 稍後設定)
        CrossChainSettlement xsetImpl = new CrossChainSettlement();
        bytes memory xsetData = abi.encodeCall(
            CrossChainSettlement.initialize,
            (address(vault), address(0), owner)
        );
        crossChain = CrossChainSettlement(address(new ERC1967Proxy(address(xsetImpl), xsetData)));

        // 4. PaymentGateway (v2.0: 僅 ERC-4337 Gas 代付結算)
        PaymentGateway payImpl = new PaymentGateway();
        bytes memory payData = abi.encodeCall(
            PaymentGateway.initialize,
            (address(vault), owner)
        );
        paymentGateway = PaymentGateway(address(new ERC1967Proxy(address(payImpl), payData)));

        // 5. Solver
        Solver solverImpl = new Solver();
        bytes memory solverData = abi.encodeCall(
            Solver.initialize,
            (address(usdc), address(crossChain), 50, owner) // feeRate = 0.5%
        );
        solverContract = Solver(address(new ERC1967Proxy(address(solverImpl), solverData)));

        // 6. Dispute (evidencePeriod = 2 days)
        Dispute disputeImpl = new Dispute();
        bytes memory disputeData = abi.encodeCall(
            Dispute.initialize,
            (address(vault), address(registry), 2 days, owner)
        );
        dispute = Dispute(address(new ERC1967Proxy(address(disputeImpl), disputeData)));

        // 7. ExitManager (免信任逃生梯, challengePeriod = 47hr → EXIT_WINDOW = 48hr)
        ExitManager exitImpl = new ExitManager();
        bytes memory exitData = abi.encodeCall(
            ExitManager.initialize,
            (address(vault), address(dispute), gateway, 47 hours, owner)
        );
        exitManager = ExitManager(address(new ERC1967Proxy(address(exitImpl), exitData)));
    }

    function _wireContracts() private {
        vm.startPrank(owner);

        // Vault 授權合約
        vault.setAuthorizedContract(vault.ROLE_CROSS_CHAIN(), address(crossChain));
        vault.setAuthorizedContract(vault.ROLE_PAYMENT_GATEWAY(), address(paymentGateway));
        vault.setAuthorizedContract(vault.ROLE_DISPUTE(), address(dispute));
        vault.setAuthorizedContract(vault.ROLE_SETTLEMENT(), settlementPoster);
        vault.setAuthorizedContract(vault.ROLE_EXIT(), address(exitManager));

        // Dispute 設定 Gateway 附署簽名者
        dispute.setGatewayAttestationSigner(gateway);

        // CrossChainSettlement 設定 Solver 合約
        crossChain.setSolverContract(address(solverContract));

        // Registry 設定 Dispute 合約
        registry.setDisputeContract(address(dispute));

        // Solver 加入白名單 + 設定 CCTP 報銷見證者 (F9)
        solverContract.addSolver(solver1);
        solverContract.setReimbursementReporter(reimbursementReporter);

        // PaymentGateway 設定 paymaster
        paymentGateway.setPaymaster(paymaster);

        vm.stopPrank();
    }

    function _distributeUSDC() private {
        usdc.mint(user1, 10_000e6);
        usdc.mint(provider1, 10_000e6);
        usdc.mint(solver1, 50_000e6);
        usdc.mint(owner, 1_000e6);
    }

    // ── Helper: 產生 EIP-712 WithdrawProof 簽名 ──
    function _signWithdrawProof(
        uint256 signerPk,
        address account,
        uint256 amount,
        uint256 deadline,
        uint256 nonce
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)"),
            account, amount, address(usdc), deadline, nonce
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    // ── Helper: 產生 EIP-712 BatchSettlementProof 簽名 ──
    function _signBatchProof(
        uint256 signerPk,
        address provider,
        uint256 totalAmount,
        bytes32 macaroonIdsHash,
        uint256 deadline,
        uint256 nonce
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("BatchSettlementProof(address provider,uint256 totalAmount,address token,bytes32 macaroonIdsHash,uint256 deadline,uint256 nonce)"),
            provider, totalAmount, address(usdc), macaroonIdsHash, deadline, nonce
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    // ── Helper: LockAuthorization digest（手動組裝，獨立驗證 X402Types 編碼）──
    function _lockAuthDigest(X402Types.LockAuthorization memory auth) internal view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)"),
            auth.user, auth.provider, auth.macaroonId, auth.maxCap, auth.chainId, auth.expiresAt, auth.nonce
        ));
        bytes32 domainSep = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("X402"),
            keccak256("1"),
            block.chainid,
            address(vault)
        ));
        return keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
    }

    // ── Helper: 簽署 LockAuthorization ──
    function _signLockAuth(uint256 signerPk, X402Types.LockAuthorization memory auth)
        internal view returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, _lockAuthDigest(auth));
        return abi.encodePacked(r, s, v);
    }

    // ── Helper: 建立標準測試用 LockAuthorization ──
    function _makeLockAuth(bytes32 macaroonId, uint256 maxCap)
        internal view returns (X402Types.LockAuthorization memory)
    {
        return X402Types.LockAuthorization({
            user: user1,
            provider: provider1,
            macaroonId: macaroonId,
            maxCap: maxCap,
            chainId: block.chainid,
            expiresAt: block.timestamp + 3600,
            nonce: uint256(macaroonId)  // 測試用：以 macaroonId 派生
        });
    }

}
