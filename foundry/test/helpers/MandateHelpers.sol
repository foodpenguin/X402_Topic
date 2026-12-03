// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {TestSetup} from "./TestSetup.sol";
import {Vault} from "../../src/Vault.sol";
import {X402Types} from "../../src/lib/X402Types.sol";

/**
 * @dev 支出委託測試的共用輔助（AGENT_MANDATE_PLAN §4）。
 *      簽名 digest 一律在這裡獨立組出（不使用 X402Types 的委託函式），讓測試能發現合約與 library 一起寫錯的情況；
 *      跨語言的固定向量另在 X402TypesVector.t.sol。
 */
abstract contract MandateHelpers is TestSetup {
    address delegate1;
    uint256 delegate1Pk;

    // 合約事件（測試以 expectEmit 比對）
    event MandateRegistered(
        bytes32 indexed mandateHash,
        address indexed owner,
        address indexed delegate,
        uint256 maxPerLock,
        uint256 totalCap,
        uint64 validAfter,
        uint64 expiresAt,
        uint64 registerBy,
        bytes32 salt
    );
    event MandateRevoked(bytes32 indexed mandateHash, address indexed owner, uint64 revokedAt);
    event DelegatedSettlementApplied(
        bytes32 indexed macaroonId,
        bytes32 indexed mandateHash,
        address indexed owner,
        uint256 amount,
        uint256 spentAfter
    );
    event SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason);
    event SettlementItemApplied(
        bytes32 indexed macaroonId, address indexed user, address indexed provider, uint256 amount, uint256 fee
    );
    event MandateChallengeSkipped(
        address indexed account, uint256 indexed exitId, bytes32 indexed macaroonId, bytes32 mandateHash, uint8 why
    );

    // 原因碼
    uint8 constant R_USER_SIG = 5;
    uint8 constant R_INSUFFICIENT = 10;
    uint8 constant R_OWNER = 11;
    uint8 constant R_PER_LOCK = 12;
    uint8 constant R_NOT_YET = 13;
    uint8 constant R_REVOKED = 14;
    uint8 constant R_TOTAL = 15;
    uint8 constant R_TIME = 16;

    /// @dev 產生 delegate1 並讓 user1 入金（各測試在自己的 setUp 呼叫；GasBenchmark 不呼叫，以免改動既有量測的前置狀態）
    function _initMandateActors() internal {
        (delegate1, delegate1Pk) = makeAddrAndKey("delegate1");
        _deposit(user1, 1_000e6);
    }

    // ── 委託 ────────────────────────────────

    /// @dev 預設委託：現在生效、7 天後到期、1 小時內須登記
    function _mandate(address owner_, address delegate, uint256 maxPerLock, uint256 totalCap)
        internal
        view
        returns (X402Types.SpendingMandate memory m)
    {
        m = X402Types.SpendingMandate({
            owner: owner_,
            delegate: delegate,
            maxPerLock: maxPerLock,
            totalCap: totalCap,
            validAfter: uint64(block.timestamp),
            expiresAt: uint64(block.timestamp + 7 days),
            registerBy: uint64(block.timestamp + 1 hours),
            salt: bytes32("salt")
        });
    }

    function _mStructHash(X402Types.SpendingMandate memory m) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256(
                    "SpendingMandate(address owner,address delegate,uint256 maxPerLock,uint256 totalCap,uint64 validAfter,uint64 expiresAt,uint64 registerBy,bytes32 salt)"
                ),
                m.owner,
                m.delegate,
                m.maxPerLock,
                m.totalCap,
                m.validAfter,
                m.expiresAt,
                m.registerBy,
                m.salt
            )
        );
    }

    function _mHash(X402Types.SpendingMandate memory m) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", _x402DomainSeparator(), _mStructHash(m)));
    }

    function _acceptDigest(bytes32 h) internal view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                _x402DomainSeparator(),
                keccak256(abi.encode(keccak256("DelegateAcceptance(bytes32 mandateHash)"), h))
            )
        );
    }

    function _revokeDigest(X402Types.SpendingMandate memory m) internal view returns (bytes32) {
        bytes32 th = keccak256(
            "RevokeMandate(SpendingMandate mandate)SpendingMandate(address owner,address delegate,uint256 maxPerLock,uint256 totalCap,uint64 validAfter,uint64 expiresAt,uint64 registerBy,bytes32 salt)"
        );
        return keccak256(
            abi.encodePacked("\x19\x01", _x402DomainSeparator(), keccak256(abi.encode(th, _mStructHash(m))))
        );
    }

    function _sigs(uint256 ownerPk_, uint256 delegatePk, X402Types.SpendingMandate memory m)
        internal
        view
        returns (bytes memory oSig, bytes memory dSig)
    {
        bytes32 h = _mHash(m);
        oSig = _sign(ownerPk_, h);
        dSig = _sign(delegatePk, _acceptDigest(h));
    }

    /// @dev 由無特權的 relayer 登記
    function _registerMandate(uint256 ownerPk_, uint256 delegatePk, X402Types.SpendingMandate memory m)
        internal
        returns (bytes32 h)
    {
        h = _mHash(m);
        (bytes memory oSig, bytes memory dSig) = _sigs(ownerPk_, delegatePk, m);
        vm.prank(relayer);
        vault.registerMandate(m, oSig, dSig);
    }

    function _registerDefault(uint256 maxPerLock, uint256 totalCap)
        internal
        returns (X402Types.SpendingMandate memory m, bytes32 h)
    {
        m = _mandate(user1, delegate1, maxPerLock, totalCap);
        h = _registerMandate(user1Pk, delegate1Pk, m);
    }

    // ── 結算 ────────────────────────────────

    /// @dev 與 _makeItem 相同，但使用者簽名換成 lockSignerPk（委派金鑰）
    function _itemSignedBy(X402Types.LockAuthorization memory auth, uint256 actual, uint256 lockSignerPk)
        internal
        view
        returns (X402Types.SettlementItem memory item)
    {
        item = _makeItem(auth, actual);
        item.userSig = _signLockAuth(lockSignerPk, auth);
    }

    function _delegated(bytes32 id, uint256 maxCap, uint256 actual)
        internal
        view
        returns (X402Types.SettlementItem memory)
    {
        return _itemSignedBy(_makeLockAuth(id, maxCap), actual, delegate1Pk);
    }

    /// @dev 送出單筆；回傳被拒的原因碼，成功回 0
    function _reasonOf(X402Types.SettlementItem memory item) internal returns (uint8 reason) {
        vm.recordLogs();
        (uint256 applied,) = _post(item);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (applied == 1) return 0;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == SettlementItemRejected.selector) {
                return uint8(abi.decode(logs[i].data, (uint256)));
            }
        }
        revert("rejected without event");
    }

    // ── Exit ────────────────────────────────

    function _challengeBatch(X402Types.LockAuthorization[] memory auths, uint256[] memory signerPks) internal {
        bytes[] memory us = new bytes[](auths.length);
        bytes[] memory gs = new bytes[](auths.length);
        for (uint256 i; i < auths.length; ++i) {
            us[i] = _signLockAuth(signerPks[i], auths[i]);
            gs[i] = _signLockAuth(gatewayPk, auths[i]);
        }
        exitManager.challenge(user1, auths, us, gs);
    }

    function _challengeOneAuth(X402Types.LockAuthorization memory a, uint256 signerPk) internal {
        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](1);
        auths[0] = a;
        uint256[] memory pks = new uint256[](1);
        pks[0] = signerPk;
        _challengeBatch(auths, pks);
    }

    /// @dev 結算期限不早於本次 Exit 的 claimableAt 的憑證（挑戰才受理）
    function _liveAuth(bytes32 id, uint256 cap) internal view returns (X402Types.LockAuthorization memory a) {
        a = _makeLockAuth(id, cap);
        a.expiresAt = exitManager.getExit(user1).claimableAt;
    }

    function _release(bytes32 id) internal returns (uint256) {
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = id;
        return exitManager.releaseChallenges(user1, ids);
    }
}
