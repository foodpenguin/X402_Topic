// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockUSDC} from "./MockUSDC.sol";
import {Registry} from "../../src/Registry.sol";
import {Vault} from "../../src/Vault.sol";
import {MockMessageTransmitterV2} from "../mocks/MockMessageTransmitterV2.sol";
import {MockTokenMessengerV2} from "../mocks/MockTokenMessengerV2.sol";
import {PaymentGateway} from "../../src/PaymentGateway.sol";
import {Solver} from "../../src/Solver.sol";
import {Dispute} from "../../src/Dispute.sol";
import {ExitManager} from "../../src/ExitManager.sol";
import {X402Types} from "../../src/lib/X402Types.sol";

/**
 * @title TestSetup
 * @dev 共用測試 fixture — 使用 MockUSDC 部署所有合約，不需要 fork。
 *
 * 角色佈線與正式部署一致（規格 v3）：只授予 ROLE_DISPUTE 與 ROLE_EXIT。
 * Gas 代付為凍結模組，預設**不**授予角色；測試該模組時另行呼叫 _wireFrozenModules()。
 * 跨鏈（Solver）對 Vault 沒有任何角色；測試時以 _wireSolver() 啟用來源 domain 與白名單。
 * Circle CCTP V2 以 test/mocks 的模擬合約代替：本鏈 domain 6（Base Sepolia），來源 domain 0（Ethereum Sepolia）。
 */
abstract contract TestSetup is Test {
    // ── 測試帳號 ────────────────────────────────
    address owner;
    uint256 ownerPk;

    address gateway;       // 同時作為出金簽署者與附署者（測試簡化）
    uint256 gatewayPk;

    address user1;
    uint256 user1Pk;

    address provider1;
    uint256 provider1Pk;

    address solver1;
    uint256 solver1Pk;

    address paymaster;
    address relayer;                 // 結算代送者（無任何特權）

    address cctpAttester;            // 模擬的 Circle 證明簽署者
    uint256 cctpAttesterPk;
    address cctpFeeRecipient;

    // ── 合約實例 ────────────────────────────────
    MockUSDC usdc;
    Registry registry;
    Vault vault;
    MockMessageTransmitterV2 messageTransmitter;   // 本鏈（目標鏈）
    MockTokenMessengerV2 tokenMessenger;           // 本鏈（目標鏈）
    MockMessageTransmitterV2 srcMessageTransmitter; // 來源鏈（同一個 EVM 內模擬）
    MockTokenMessengerV2 srcTokenMessenger;         // 來源鏈
    PaymentGateway paymentGateway;
    Solver solverContract;
    Dispute dispute;
    ExitManager exitManager;

    uint256 constant MIN_STAKE = 100e6;
    uint256 constant CHALLENGE_PERIOD = 47 hours;
    uint256 constant EVIDENCE_PERIOD = 2 days;

    uint32 constant LOCAL_DOMAIN = 6;
    uint32 constant SOURCE_DOMAIN = 0;
    uint256 constant PLATFORM_FEE_BPS = 10;   // 0.1%
    uint256 constant SOLVER_SPREAD_BPS = 20;  // 0.2%

    function setUp() public virtual {
        (owner, ownerPk) = makeAddrAndKey("owner");
        (gateway, gatewayPk) = makeAddrAndKey("gateway");
        (user1, user1Pk) = makeAddrAndKey("user1");
        (provider1, provider1Pk) = makeAddrAndKey("provider1");
        (solver1, solver1Pk) = makeAddrAndKey("solver1");
        paymaster = makeAddr("paymaster");
        relayer = makeAddr("relayer");
        (cctpAttester, cctpAttesterPk) = makeAddrAndKey("cctpAttester");
        cctpFeeRecipient = makeAddr("cctpFeeRecipient");

        // 避免時間戳為 1 時 expiresAt 等運算落在不自然的邊界
        vm.warp(1_750_000_000);

        usdc = new MockUSDC();

        _deployAll();
        _wireContracts();
        _distributeUSDC();
    }

    function _deployAll() private {
        // 1. Registry
        Registry regImpl = new Registry();
        registry = Registry(address(new ERC1967Proxy(
            address(regImpl),
            abi.encodeCall(Registry.initialize, (address(usdc), MIN_STAKE, 5000, owner)) // maxSlash=50%
        )));

        // 2. Vault (withdrawSigner = attestationSigner = gateway)
        Vault vaultImpl = new Vault();
        vault = Vault(address(new ERC1967Proxy(
            address(vaultImpl),
            abi.encodeCall(Vault.initialize, (address(usdc), gateway, gateway, owner))
        )));

        // 3. 模擬的 Circle CCTP V2（目標鏈與來源鏈各一組，共用同一個 MockUSDC）
        messageTransmitter = new MockMessageTransmitterV2(LOCAL_DOMAIN, cctpAttester);
        tokenMessenger = new MockTokenMessengerV2(address(usdc), address(messageTransmitter), cctpFeeRecipient);
        srcMessageTransmitter = new MockMessageTransmitterV2(SOURCE_DOMAIN, cctpAttester);
        srcTokenMessenger = new MockTokenMessengerV2(address(usdc), address(srcMessageTransmitter), cctpFeeRecipient);
        tokenMessenger.setRemoteTokenMessenger(SOURCE_DOMAIN, bytes32(uint256(uint160(address(srcTokenMessenger)))));
        srcTokenMessenger.setRemoteTokenMessenger(LOCAL_DOMAIN, bytes32(uint256(uint160(address(tokenMessenger)))));

        // 4. PaymentGateway（凍結模組）
        PaymentGateway payImpl = new PaymentGateway();
        paymentGateway = PaymentGateway(address(new ERC1967Proxy(
            address(payImpl),
            abi.encodeCall(PaymentGateway.initialize, (address(vault), owner))
        )));

        // 5. Solver（跨鏈入金；對 Vault 沒有任何角色）
        Solver solverImpl = new Solver();
        solverContract = Solver(address(new ERC1967Proxy(
            address(solverImpl),
            abi.encodeCall(Solver.initialize, (
                address(usdc), address(vault), address(messageTransmitter), address(tokenMessenger),
                PLATFORM_FEE_BPS, SOLVER_SPREAD_BPS, owner
            ))
        )));

        // 6. Dispute
        Dispute disputeImpl = new Dispute();
        dispute = Dispute(address(new ERC1967Proxy(
            address(disputeImpl),
            abi.encodeCall(Dispute.initialize, (address(vault), address(registry), EVIDENCE_PERIOD, owner))
        )));

        // 7. ExitManager (challengePeriod = 47hr → EXIT_WINDOW = 48hr)
        ExitManager exitImpl = new ExitManager();
        exitManager = ExitManager(address(new ERC1967Proxy(
            address(exitImpl),
            abi.encodeCall(ExitManager.initialize, (address(vault), CHALLENGE_PERIOD, owner))
        )));
    }

    function _wireContracts() private {
        vm.startPrank(owner);
        vault.setAuthorizedContract(vault.ROLE_DISPUTE(), address(dispute));
        vault.setAuthorizedContract(vault.ROLE_EXIT(), address(exitManager));
        registry.setDisputeContract(address(dispute));
        registry.setVault(address(vault));
        vm.stopPrank();
    }

    /// @dev 僅供凍結模組（Gas 代付）的測試使用；正式部署不做這些授權（D10）
    function _wireFrozenModules() internal {
        vm.startPrank(owner);
        vault.setAuthorizedContract(vault.ROLE_PAYMENT_GATEWAY(), address(paymentGateway));
        paymentGateway.setPaymaster(paymaster);
        vm.stopPrank();
    }

    /// @dev 啟用來源 domain 並把 solver1 加入白名單（不涉及任何 Vault 角色）
    function _wireSolver() internal {
        vm.startPrank(owner);
        solverContract.setSourceDomain(SOURCE_DOMAIN, bytes32(uint256(uint160(address(srcTokenMessenger)))));
        solverContract.addSolver(solver1);
        vm.stopPrank();
    }

    function _distributeUSDC() private {
        usdc.mint(user1, 10_000e6);
        usdc.mint(provider1, 10_000e6);
        usdc.mint(solver1, 50_000e6);
        usdc.mint(owner, 1_000e6);
    }

    // ── Helpers: 帳戶操作 ───────────────────────

    function _deposit(address who, uint256 amount) internal {
        vm.startPrank(who);
        usdc.approve(address(vault), type(uint256).max); // 保留授權：爭議保證金由錢包轉入
        vault.deposit(amount);
        vm.stopPrank();
    }

    function _register(address who, uint256 stake) internal {
        vm.startPrank(who);
        usdc.approve(address(registry), stake);
        registry.registerProvider("https://provider.example", "", "", stake);
        vm.stopPrank();
    }

    // ── Helpers: 簽名 ───────────────────────────

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev 65-byte 簽名轉 EIP-2098 64-byte 形式
    function _compact(bytes memory sig65) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig65, 32))
            s := mload(add(sig65, 64))
            v := byte(0, mload(add(sig65, 96)))
        }
        return abi.encodePacked(r, bytes32(uint256(s) | (uint256(v - 27) << 255)));
    }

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
        return _sign(signerPk, keccak256(abi.encodePacked("\x19\x01", vault.DOMAIN_SEPARATOR(), structHash)));
    }

    function _x402DomainSeparator() internal view returns (bytes32) {
        return keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("X402"),
            keccak256("1"),
            block.chainid,
            address(vault)
        ));
    }

    /// @dev LockAuthorization digest（手動組裝，獨立驗證 X402Types 編碼）
    function _lockAuthDigest(X402Types.LockAuthorization memory auth) internal view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)"),
            auth.user, auth.provider, auth.macaroonId, auth.maxCap, auth.chainId, auth.expiresAt, auth.nonce
        ));
        return keccak256(abi.encodePacked("\x19\x01", _x402DomainSeparator(), structHash));
    }

    function _usageReportDigest(X402Types.UsageReport memory report) internal view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("UsageReport(bytes32 macaroonId,uint256 actualAmount,uint256 reportedAt)"),
            report.macaroonId, report.actualAmount, report.reportedAt
        ));
        return keccak256(abi.encodePacked("\x19\x01", _x402DomainSeparator(), structHash));
    }

    function _settlementAttestationDigest(bytes32 macaroonId, uint256 amount) internal view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("SettlementAttestation(bytes32 macaroonId,uint256 actualAmount)"),
            macaroonId, amount
        ));
        return keccak256(abi.encodePacked("\x19\x01", _x402DomainSeparator(), structHash));
    }

    function _signLockAuth(uint256 signerPk, X402Types.LockAuthorization memory auth)
        internal view returns (bytes memory)
    {
        return _sign(signerPk, _lockAuthDigest(auth));
    }

    function _signUsageReport(uint256 signerPk, X402Types.UsageReport memory report)
        internal view returns (bytes memory)
    {
        return _sign(signerPk, _usageReportDigest(report));
    }

    function _signSettlementAttestation(uint256 signerPk, bytes32 macaroonId, uint256 amount)
        internal view returns (bytes memory)
    {
        return _sign(signerPk, _settlementAttestationDigest(macaroonId, amount));
    }

    // ── Helpers: 圈存與結算 ─────────────────────

    /// @dev 標準測試用 LockAuthorization：user1 → provider1，1 小時後到期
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
            nonce: uint256(macaroonId)
        });
    }

    /// @dev 組出一筆完整簽名的結算項目（使用者、Gateway 圈存附署、供應商、Gateway 結算附署）
    function _makeItem(X402Types.LockAuthorization memory auth, uint256 actual)
        internal view returns (X402Types.SettlementItem memory item)
    {
        X402Types.UsageReport memory report = X402Types.UsageReport({
            macaroonId: auth.macaroonId,
            actualAmount: actual,
            reportedAt: block.timestamp
        });
        item.auth = auth;
        item.userSig = _signLockAuth(user1Pk, auth);
        item.lockAttestation = _signLockAuth(gatewayPk, auth);
        item.report = report;
        item.providerSig = _signUsageReport(provider1Pk, report);
        item.settlementAttestation = _signSettlementAttestation(gatewayPk, auth.macaroonId, actual);
    }

    function _one(X402Types.SettlementItem memory item)
        internal pure returns (X402Types.SettlementItem[] memory items)
    {
        items = new X402Types.SettlementItem[](1);
        items[0] = item;
    }

    /// @dev 由無特權的 relayer 送出單筆結算，回傳 (applied, skipped)
    function _post(X402Types.SettlementItem memory item) internal returns (uint256, uint256) {
        vm.prank(relayer);
        return vault.postSettlement(_one(item));
    }

    /// @dev 完整走一次「圈存 → 回報 → 上鏈」，斷言入帳成功
    function _settle(bytes32 macaroonId, uint256 maxCap, uint256 actual)
        internal returns (X402Types.LockAuthorization memory auth)
    {
        auth = _makeLockAuth(macaroonId, maxCap);
        (uint256 applied,) = _post(_makeItem(auth, actual));
        assertEq(applied, 1, "settlement should apply");
    }
}
