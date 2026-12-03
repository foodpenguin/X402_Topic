// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

import {ISolver} from "./interface/ISolver.sol";
import {IVault} from "./interface/IVault.sol";
import {IMessageTransmitterV2} from "./interface/ICctpV2.sol";
import {CctpMessageV2} from "./lib/CctpMessageV2.sol";

/**
 * @title Solver
 * @dev 跨鏈入金（Circle CCTP V2）與白名單 Solver 墊付（規格 v3 §12）。介面說明見 ISolver。
 *
 * 安全性質：
 *   1. 對 Vault 沒有特權。入帳只經 Vault.depositFor／depositToTreasury，轉入的是真實 USDC，
 *      Vault 的償付不變式不受本合約影響（ROLE_CROSS_CHAIN 維持不授予）。
 *   2. 報銷不靠任何見證者：settle 在同一筆交易內呼叫 Circle 的 receiveMessage，
 *      只以「這筆交易實際收到的 USDC」補回 Solver 的流動性。
 *   3. 墊付與報銷以 intentId 對應。intentId 由已證明的訊息欄位重算；Solver 無法為自己捏造的墊付取得報銷。
 *   4. 受益人與金額只來自已證明的訊息；送出 settle 的人不能指定。
 *   5. 各項費用由合約依費率計算，Solver 不能自填。
 *   6. 全部 Solver 的流動性總和永遠不超過本合約持有的 USDC。
 *
 * 治理（owner）：白名單、來源 domain、費率（有上限）、UUPS 升級、取回帳外餘額。
 * 本合約的函式不讓 owner 動用 Solver 的流動性或改變已墊付項目的報銷對象，但 owner 的權限仍足以影響在途款項：
 *   - 停用來源 domain（setSourceDomain 設為 0）會讓該鏈所有在途訊息的 settle revert，直到重新啟用。
 *     因為 destinationCaller 是本合約，這段期間沒有其他人能完成接收：未墊付的入金與 Solver 的報銷都會停住。
 *   - 調整費率會影響之後才執行的墊付與直接入帳（上限各 3%）；使用者沒有「最低實收」的保護。
 *   - UUPS 升級可以改寫任何規則。測試網的 owner 是單一 EOA、沒有 timelock（D17），屬已揭露的信任假設。
 */
contract Solver is ISolver, UUPSUpgradeable, OwnableUpgradeable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;

    // ── Custom Errors ──────────────────────────
    error Solver__ZeroAddress();
    error Solver__ZeroAmount();
    error Solver__NotAuthorized(address solver);
    error Solver__AlreadyAuthorized(address solver);
    error Solver__InsufficientLiquidity(uint256 available, uint256 required);
    error Solver__InvalidFeeRate(uint256 bps);
    error Solver__UnsupportedSourceDomain(uint32 sourceDomain);
    error Solver__AmountTooSmall(uint256 amount, uint256 deductions);
    error Solver__AmountTooLarge(uint256 amount);
    error Solver__IntentAlreadyProcessed(bytes32 intentId);
    error Solver__WrongDestination(uint32 destinationDomain);
    error Solver__NotBurnMessage();
    error Solver__WrongMintRecipient(bytes32 mintRecipient);
    error Solver__ReceiveFailed();
    error Solver__UnexpectedMintAmount(uint256 minted, uint256 expected);
    error Solver__NoBeneficiary();

    // ── Constants ──────────────────────────────
    uint256 public constant MAX_PLATFORM_FEE_BPS = 300; // 3%
    uint256 public constant MAX_SOLVER_SPREAD_BPS = 300; // 3%
    uint256 private constant BPS_DENOMINATOR = 10_000;

    // ── Storage ────────────────────────────────
    // 注意: UUPS 升級時不得刪除或重排；新增變數一律附加於最後。
    IERC20 private _usdc;
    IVault private _vault;
    IMessageTransmitterV2 private _messageTransmitter;
    address private _tokenMessenger;          // 本鏈的 TokenMessengerV2（燒毀訊息的 recipient）
    uint32 private _localDomain;
    uint256 private _platformFeeBps;
    uint256 private _solverSpreadBps;
    uint256 private _totalLiquidity;          // 全部 Solver 的 liquidity 總和

    mapping(address => SolverInfo) private _solvers;
    EnumerableSet.AddressSet private _authorizedSolverSet;
    mapping(bytes32 => IntentRecord) private _intents;
    mapping(uint32 => bytes32) private _remoteTokenMessenger;   // 來源 domain → 該鏈的 TokenMessenger（0 = 未啟用）

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address usdc_,
        address vault_,
        address messageTransmitter_,
        address tokenMessenger_,
        uint256 platformFeeBps_,
        uint256 solverSpreadBps_,
        address owner_
    ) external initializer {
        if (
            usdc_ == address(0) || vault_ == address(0) || messageTransmitter_ == address(0)
                || tokenMessenger_ == address(0) || owner_ == address(0)
        ) revert Solver__ZeroAddress();

        __Ownable_init(owner_);

        _usdc = IERC20(usdc_);
        _vault = IVault(vault_);
        _messageTransmitter = IMessageTransmitterV2(messageTransmitter_);
        _tokenMessenger = tokenMessenger_;
        _localDomain = IMessageTransmitterV2(messageTransmitter_).localDomain();
        _setFees(platformFeeBps_, solverSpreadBps_);
    }

    // ── Admin ──────────────────────────────────

    function addSolver(address solver) external onlyOwner {
        if (solver == address(0)) revert Solver__ZeroAddress();
        if (_solvers[solver].isAuthorized) revert Solver__AlreadyAuthorized(solver);
        _solvers[solver].isAuthorized = true;
        _authorizedSolverSet.add(solver);
        emit SolverAdded(solver);
    }

    /// @dev 只停止新的墊付。已存入的流動性仍可提領，已墊付的項目照常報銷（CR-XC-01）。
    function removeSolver(address solver) external onlyOwner {
        if (!_solvers[solver].isAuthorized) revert Solver__NotAuthorized(solver);
        _solvers[solver].isAuthorized = false;
        _authorizedSolverSet.remove(solver);
        emit SolverRemoved(solver);
    }

    function setSourceDomain(uint32 sourceDomain, bytes32 remoteTokenMessenger) external onlyOwner {
        _remoteTokenMessenger[sourceDomain] = remoteTokenMessenger;
        emit SourceDomainUpdated(sourceDomain, remoteTokenMessenger);
    }

    function setFees(uint256 platformFeeBps_, uint256 solverSpreadBps_) external onlyOwner {
        _setFees(platformFeeBps_, solverSpreadBps_);
    }

    function sweepUnaccounted(address to) external onlyOwner nonReentrant returns (uint256 amount) {
        if (to == address(0)) revert Solver__ZeroAddress();
        amount = _unaccounted();
        if (amount == 0) revert Solver__ZeroAmount();
        _usdc.safeTransfer(to, amount);
        emit UnaccountedSwept(to, amount);
    }

    // ── Solver ─────────────────────────────────

    function depositLiquidity(uint256 amount) external nonReentrant {
        if (!_solvers[msg.sender].isAuthorized) revert Solver__NotAuthorized(msg.sender);
        if (amount == 0) revert Solver__ZeroAmount();

        _usdc.safeTransferFrom(msg.sender, address(this), amount);
        _solvers[msg.sender].liquidity += amount;
        _totalLiquidity += amount;

        emit LiquidityDeposited(msg.sender, amount);
    }

    function withdrawLiquidity(uint256 amount) external nonReentrant {
        if (amount == 0) revert Solver__ZeroAmount();
        SolverInfo storage info = _solvers[msg.sender];
        if (info.liquidity < amount) revert Solver__InsufficientLiquidity(info.liquidity, amount);

        info.liquidity -= amount;
        _totalLiquidity -= amount;
        _usdc.safeTransfer(msg.sender, amount);

        emit LiquidityWithdrawn(msg.sender, amount);
    }

    /// @notice 墊付：以呼叫者的流動性把使用者實收額存入 Vault
    /// @dev Solver 自行承擔「來源鏈沒有對應的燒毀」或「訊息始終未到」的風險；
    ///      欄位與之後到達的訊息不完全相符時，該筆墊付不會被報銷。
    function fulfillIntent(Intent calldata intent) external nonReentrant returns (bytes32 intentId) {
        SolverInfo storage info = _solvers[msg.sender];
        if (!info.isAuthorized) revert Solver__NotAuthorized(msg.sender);
        if (intent.beneficiary == address(0)) revert Solver__ZeroAddress();
        if (_remoteTokenMessenger[intent.sourceDomain] == bytes32(0)) {
            revert Solver__UnsupportedSourceDomain(intent.sourceDomain);
        }

        intentId = _intentId(
            intent.sourceDomain, intent.messageSender, intent.beneficiary, intent.amount, intent.maxFee, intent.salt
        );
        if (_intents[intentId].state != IntentState.NONE) revert Solver__IntentAlreadyProcessed(intentId);

        (uint256 userAmount, uint256 platformFee, uint256 solverSpread) = _quote(intent.amount, intent.maxFee);
        uint256 outlay = userAmount + platformFee;
        if (outlay > type(uint96).max) revert Solver__AmountTooLarge(intent.amount);
        if (info.liquidity < outlay) revert Solver__InsufficientLiquidity(info.liquidity, outlay);

        // effects
        info.liquidity -= outlay;
        info.pending += outlay;
        info.totalFronted += intent.amount;
        _totalLiquidity -= outlay;
        _intents[intentId] = IntentRecord({solver: msg.sender, outlay: uint96(outlay), state: IntentState.FRONTED});

        // interactions：真實 USDC 進 Vault
        _payIntoVault(intent.beneficiary, userAmount, platformFee);

        emit IntentFulfilled(
            intentId, msg.sender, intent.beneficiary, intent.sourceDomain, intent.amount, userAmount, platformFee, solverSpread
        );
    }

    // ── 任何人 ─────────────────────────────────

    function settle(bytes calldata message, bytes calldata attestation)
        external
        nonReentrant
        returns (bytes32 intentId)
    {
        CctpMessageV2.Burn memory b = CctpMessageV2.parseBurn(message);
        _validateBurn(b);

        (address beneficiary, bytes32 salt) = _beneficiaryOf(b);
        intentId = _intentId(b.sourceDomain, b.messageSender, beneficiary, b.amount, b.maxFee, salt);

        uint256 minted = _receive(message, attestation, b.amount - b.feeExecuted);

        IntentRecord storage rec = _intents[intentId];
        if (rec.state == IntentState.FRONTED) {
            _reimburse(intentId, rec, minted, b.nonce);
        } else {
            // 未墊付（或內容相同的另一筆入金）：直接入帳
            if (rec.state == IntentState.NONE) rec.state = IntentState.DIRECT;
            _depositDirect(intentId, beneficiary, b, minted);
        }
    }

    /// @dev 只接受「已啟用的來源鏈 TokenMessenger → 本鏈 TokenMessenger」的燒毀訊息，且鑄給本合約
    function _validateBurn(CctpMessageV2.Burn memory b) private view {
        if (b.destinationDomain != _localDomain) revert Solver__WrongDestination(b.destinationDomain);
        bytes32 remote = _remoteTokenMessenger[b.sourceDomain];
        if (remote == bytes32(0)) revert Solver__UnsupportedSourceDomain(b.sourceDomain);
        if (b.sender != remote || b.recipient != CctpMessageV2.toBytes32(_tokenMessenger)) revert Solver__NotBurnMessage();
        if (b.mintRecipient != CctpMessageV2.toBytes32(address(this))) revert Solver__WrongMintRecipient(b.mintRecipient);
    }

    /// @dev 由 Circle 的合約驗證證明、防重放並鑄幣；以這筆交易實際收到的金額為準。
    ///      實收必須等於本合約自訊息解析出的 amount − feeExecuted：兩者不符代表本合約對訊息版面的理解
    ///      與 Circle 的合約不一致（例如訊息格式改版），此時受益人與金額的解析同樣不可信，所以整筆 revert。
    ///      revert 不會讓款項消失：訊息仍未被接收，待合約升級後可再次 settle。
    function _receive(bytes calldata message, bytes calldata attestation, uint256 expected) private returns (uint256 minted) {
        uint256 balanceBefore = _usdc.balanceOf(address(this));
        if (!_messageTransmitter.receiveMessage(message, attestation)) revert Solver__ReceiveFailed();
        minted = _usdc.balanceOf(address(this)) - balanceBefore;
        if (minted == 0 || minted != expected) revert Solver__UnexpectedMintAmount(minted, expected);
    }

    /// @dev 報銷墊付的 Solver（不論是否仍在白名單）
    function _reimburse(bytes32 intentId, IntentRecord storage rec, uint256 minted, bytes32 cctpNonce) private {
        SolverInfo storage info = _solvers[rec.solver];
        info.pending -= rec.outlay;
        info.liquidity += minted;
        info.totalReimbursed += minted;
        _totalLiquidity += minted;
        rec.state = IntentState.SETTLED;
        emit IntentSettled(intentId, rec.solver, minted, cctpNonce);
    }

    function _depositDirect(bytes32 intentId, address beneficiary, CctpMessageV2.Burn memory b, uint256 minted) private {
        uint256 platformFee = (b.amount * _platformFeeBps) / BPS_DENOMINATOR;
        if (platformFee > minted) platformFee = minted;
        _payIntoVault(beneficiary, minted - platformFee, platformFee);
        emit DirectDeposited(intentId, beneficiary, b.sourceDomain, minted, minted - platformFee, platformFee, b.nonce);
    }

    // ── Views ──────────────────────────────────

    function computeIntentId(Intent calldata intent) external view returns (bytes32) {
        return _intentId(
            intent.sourceDomain, intent.messageSender, intent.beneficiary, intent.amount, intent.maxFee, intent.salt
        );
    }

    function quote(uint256 amount, uint256 maxFee)
        external
        view
        returns (uint256 userAmount, uint256 platformFee, uint256 solverSpread)
    {
        return _quote(amount, maxFee);
    }

    function getIntent(bytes32 intentId) external view returns (IntentRecord memory) {
        return _intents[intentId];
    }

    function getSolverInfo(address solver) external view returns (SolverInfo memory) {
        return _solvers[solver];
    }

    function isAuthorizedSolver(address solver) external view returns (bool) {
        return _solvers[solver].isAuthorized;
    }

    function getAuthorizedSolvers(uint256 offset, uint256 limit)
        external
        view
        returns (address[] memory solvers, uint256 total)
    {
        total = _authorizedSolverSet.length();
        if (offset >= total) return (new address[](0), total);
        uint256 end = limit > total - offset ? total : offset + limit; // 不溢位
        solvers = new address[](end - offset);
        for (uint256 i = offset; i < end; ++i) {
            solvers[i - offset] = _authorizedSolverSet.at(i);
        }
    }

    function getRemoteTokenMessenger(uint32 sourceDomain) external view returns (bytes32) {
        return _remoteTokenMessenger[sourceDomain];
    }

    function getFees() external view returns (uint256 platformFeeBps, uint256 solverSpreadBps) {
        return (_platformFeeBps, _solverSpreadBps);
    }

    function getTotalLiquidity() external view returns (uint256) {
        return _totalLiquidity;
    }

    function getUnaccounted() external view returns (uint256) {
        return _unaccounted();
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    function getMessageTransmitter() external view returns (address) {
        return address(_messageTransmitter);
    }

    function getTokenMessenger() external view returns (address) {
        return _tokenMessenger;
    }

    function getUSDC() external view returns (address) {
        return address(_usdc);
    }

    function localDomain() external view returns (uint32) {
        return _localDomain;
    }

    // ── Internal ───────────────────────────────

    function _setFees(uint256 platformFeeBps_, uint256 solverSpreadBps_) private {
        if (platformFeeBps_ > MAX_PLATFORM_FEE_BPS) revert Solver__InvalidFeeRate(platformFeeBps_);
        if (solverSpreadBps_ > MAX_SOLVER_SPREAD_BPS) revert Solver__InvalidFeeRate(solverSpreadBps_);
        _platformFeeBps = platformFeeBps_;
        _solverSpreadBps = solverSpreadBps_;
        emit FeesUpdated(platformFeeBps_, solverSpreadBps_);
    }

    /// @dev intentId 綁定本鏈與本合約，避免跨部署混用
    function _intentId(
        uint32 sourceDomain,
        bytes32 messageSender,
        address beneficiary,
        uint256 amount,
        uint256 maxFee,
        bytes32 salt
    ) private view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), sourceDomain, messageSender, beneficiary, amount, maxFee, salt));
    }

    /// @dev 墊付時使用者實收 = amount − maxFee − 平台費 − 價差。
    ///      CCTP 實際收取的費用不超過 maxFee，因此報銷額 ≥ 墊出額 + 價差。
    function _quote(uint256 amount, uint256 maxFee)
        private
        view
        returns (uint256 userAmount, uint256 platformFee, uint256 solverSpread)
    {
        platformFee = (amount * _platformFeeBps) / BPS_DENOMINATOR;
        solverSpread = (amount * _solverSpreadBps) / BPS_DENOMINATOR;
        uint256 deductions = maxFee + platformFee + solverSpread;
        if (amount <= deductions) revert Solver__AmountTooSmall(amount, deductions);
        userAmount = amount - deductions;
    }

    /// @dev hookData = abi.encode(address beneficiary, bytes32 salt)。
    ///      格式不符時以來源鏈的呼叫者為受益人（salt = 0），避免款項因 hookData 錯誤而無法入帳。
    function _beneficiaryOf(CctpMessageV2.Burn memory b) private pure returns (address beneficiary, bytes32 salt) {
        bytes memory hook = b.hookData;
        if (hook.length == 64) {
            bytes32 first;
            bytes32 second;
            assembly {
                first := mload(add(hook, 32))
                second := mload(add(hook, 64))
            }
            if (first != bytes32(0) && CctpMessageV2.isEvmAddress(first)) {
                return (CctpMessageV2.toAddress(first), second);
            }
        }
        if (b.messageSender == bytes32(0) || !CctpMessageV2.isEvmAddress(b.messageSender)) revert Solver__NoBeneficiary();
        return (CctpMessageV2.toAddress(b.messageSender), bytes32(0));
    }

    function _payIntoVault(address beneficiary, uint256 userAmount, uint256 platformFee) private {
        _usdc.forceApprove(address(_vault), userAmount + platformFee);
        if (userAmount != 0) _vault.depositFor(beneficiary, userAmount);
        if (platformFee != 0) _vault.depositToTreasury(platformFee);
    }

    function _unaccounted() private view returns (uint256) {
        uint256 balance = _usdc.balanceOf(address(this));
        return balance > _totalLiquidity ? balance - _totalLiquidity : 0;
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
