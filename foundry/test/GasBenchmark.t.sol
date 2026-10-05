// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {X402Types} from "../src/lib/X402Types.sol";

/**
 * @title GasBenchmarkTest
 * @dev 批次結算的 gas 量測（評估報告 EXP-3）。不是功能測試；輸出供 Backend/experiments/exp3-gas.js 解析。
 *
 * 每個測試函式量一個批次（各自從冷的儲存槽開始，等同一筆獨立的交易）。
 * 每一列：GASBENCH,<情境>,<批次大小>,<執行 gas>,<calldata 位元組數>,<非零位元組數>
 *   執行 gas     postSettlement 呼叫本身消耗的 gas（不含交易的固定成本 21,000 與 calldata 費用；由分析時依位元組數加上）
 *   same         整批都是同一對使用者／供應商（儲存槽在第一筆之後是暖的：最佳情況）
 *   distinct     每一筆都是不同的使用者與供應商（每筆都要讀寫冷的儲存槽，供應商餘額由 0 變為非 0：最差情況）
 * 實際的批次介於兩者之間。
 */
contract GasBenchmarkTest is TestSetup {
    function setUp() public override {
        super.setUp();
        _deposit(user1, 1_000e6);
    }

    function _itemFor(uint256 userPk, address user, uint256 providerPk, address provider, bytes32 id)
        internal
        view
        returns (X402Types.SettlementItem memory item)
    {
        X402Types.LockAuthorization memory auth = X402Types.LockAuthorization({
            user: user,
            provider: provider,
            macaroonId: id,
            maxCap: 1e6,
            chainId: block.chainid,
            expiresAt: block.timestamp + 3600,
            nonce: uint256(id)
        });
        X402Types.UsageReport memory report =
            X402Types.UsageReport({macaroonId: id, actualAmount: 1e6 - 1, reportedAt: block.timestamp});
        item.auth = auth;
        item.userSig = _signLockAuth(userPk, auth);
        item.lockAttestation = _signLockAuth(gatewayPk, auth);
        item.report = report;
        item.providerSig = _signUsageReport(providerPk, report);
        item.settlementAttestation = _signSettlementAttestation(gatewayPk, id, 1e6 - 1);
    }

    function _bench(string memory scenario, uint256 n, bool distinct) internal {
        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](n);
        for (uint256 i; i < n; ++i) {
            bytes32 id = keccak256(abi.encode(scenario, n, i));
            if (distinct) {
                (address u, uint256 uPk) = makeAddrAndKey(string.concat("bench-user-", vm.toString(n), "-", vm.toString(i)));
                (address p, uint256 pPk) = makeAddrAndKey(string.concat("bench-provider-", vm.toString(n), "-", vm.toString(i)));
                usdc.mint(u, 10e6);
                _deposit(u, 10e6);
                items[i] = _itemFor(uPk, u, pPk, p, id);
            } else {
                items[i] = _itemFor(user1Pk, user1, provider1Pk, provider1, id);
            }
        }
        bytes memory data = abi.encodeCall(vault.postSettlement, (items));
        uint256 nonzero;
        for (uint256 i; i < data.length; ++i) {
            if (data[i] != 0) ++nonzero;
        }
        // 準備資料時（distinct 情境的入金）碰過的儲存槽重設為冷的，量到的才等同一筆獨立交易
        vm.cool(address(vault));
        vm.cool(address(usdc));
        vm.prank(relayer);
        uint256 before = gasleft();
        (uint256 applied,) = vault.postSettlement(items);
        uint256 used = before - gasleft();
        assertEq(applied, n);
        emit log_string(
            string.concat(
                "GASBENCH,", scenario, ",", vm.toString(n), ",", vm.toString(used), ",", vm.toString(data.length), ",", vm.toString(nonzero)
            )
        );
    }

    // 每個批次大小各自一個測試函式：EVM 的冷／暖存取以交易為單位，同一個測試函式內後面的呼叫會沾到前面暖過的儲存槽
    function test_gas_same_001() public {
        _bench("same", 1, false);
    }

    function test_gas_same_002() public {
        _bench("same", 2, false);
    }

    function test_gas_same_005() public {
        _bench("same", 5, false);
    }

    function test_gas_same_010() public {
        _bench("same", 10, false);
    }

    function test_gas_same_020() public {
        _bench("same", 20, false);
    }

    function test_gas_same_050() public {
        _bench("same", 50, false);
    }

    function test_gas_same_100() public {
        _bench("same", 100, false);
    }

    function test_gas_distinct_001() public {
        _bench("distinct", 1, true);
    }

    function test_gas_distinct_002() public {
        _bench("distinct", 2, true);
    }

    function test_gas_distinct_005() public {
        _bench("distinct", 5, true);
    }

    function test_gas_distinct_010() public {
        _bench("distinct", 10, true);
    }

    function test_gas_distinct_020() public {
        _bench("distinct", 20, true);
    }

    function test_gas_distinct_050() public {
        _bench("distinct", 50, true);
    }

    function test_gas_distinct_100() public {
        _bench("distinct", 100, true);
    }
}
