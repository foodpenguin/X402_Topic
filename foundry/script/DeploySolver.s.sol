// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {Solver} from "../src/Solver.sol";
import {Vault} from "../src/Vault.sol";
import {IMessageTransmitterV2} from "../src/interface/ICctpV2.sol";
import {MockUSDC} from "../test/helpers/MockUSDC.sol";
import {MockMessageTransmitterV2} from "../test/mocks/MockMessageTransmitterV2.sol";
import {MockTokenMessengerV2} from "../test/mocks/MockTokenMessengerV2.sol";

/**
 * @title DeploySolver
 * @dev 跨鏈入金模組的部署腳本（規格 v3 §12）。對著**既有**的 Vault 部署，不需要重新部署核心合約，
 *      也不授予任何 Vault 角色（ROLE_CROSS_CHAIN 維持未授予；腳本最後會讀回確認）。
 *
 * 環境變數：
 *   VAULT                  必填  既有的 Vault 位址（USDC 位址由 Vault 讀出）
 *   MESSAGE_TRANSMITTER    Circle MessageTransmitterV2（本鏈）。本機鏈（31337）可省略，會部署模擬合約
 *   TOKEN_MESSENGER        Circle TokenMessengerV2（本鏈）。同上
 *   SOURCE_DOMAIN          必填  啟用的 CCTP 來源 domain（例如 Ethereum Sepolia = 0）
 *   REMOTE_TOKEN_MESSENGER 必填  來源鏈的 TokenMessengerV2 位址
 *   PLATFORM_FEE_BPS       選填  預設 10（0.1%）
 *   SOLVER_SPREAD_BPS      選填  預設 20（0.2%）
 *   SOLVERS                選填  以逗號分隔的白名單 Solver 位址
 *   OWNER                  選填  治理 owner；預設為部署者
 *   只在本機鏈使用模擬合約時：
 *   LOCAL_DOMAIN           選填  預設 6
 *   CCTP_ATTESTER          必填  模擬的 Circle 證明簽署者位址
 *
 * 產出 deployments/<chainId>.crosschain.json。核心 manifest（<chainId>.json）不變。
 */
contract DeploySolver is Script {
    struct Cfg {
        address vault;
        address usdc;
        address messageTransmitter;
        address tokenMessenger;
        uint32 sourceDomain;
        address remoteTokenMessenger;
        uint256 platformFeeBps;
        uint256 solverSpreadBps;
        address owner;
        address[] solvers;
        bool mock;
    }

    function run() external returns (address solver) {
        Cfg memory c = _readCfg();
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        if (c.owner == address(0)) c.owner = deployer;

        if (c.messageTransmitter == address(0)) {
            require(block.chainid == 31337, "DeploySolver: CCTP addresses required on non-local chains");
            c.mock = true;
            MockMessageTransmitterV2 mt =
                new MockMessageTransmitterV2(uint32(vm.envOr("LOCAL_DOMAIN", uint256(6))), vm.envAddress("CCTP_ATTESTER"));
            MockTokenMessengerV2 tm = new MockTokenMessengerV2(c.usdc, address(mt), deployer);
            tm.setRemoteTokenMessenger(c.sourceDomain, bytes32(uint256(uint160(c.remoteTokenMessenger))));
            c.messageTransmitter = address(mt);
            c.tokenMessenger = address(tm);
        }

        address impl = address(new Solver());
        Solver s = Solver(
            address(
                new ERC1967Proxy(
                    impl,
                    abi.encodeCall(
                        Solver.initialize,
                        (c.usdc, c.vault, c.messageTransmitter, c.tokenMessenger, c.platformFeeBps, c.solverSpreadBps, deployer)
                    )
                )
            )
        );
        s.setSourceDomain(c.sourceDomain, bytes32(uint256(uint160(c.remoteTokenMessenger))));
        for (uint256 i; i < c.solvers.length; ++i) {
            s.addSolver(c.solvers[i]);
        }
        if (c.owner != deployer) s.transferOwnership(c.owner);
        vm.stopBroadcast();

        _verify(s, c);
        _writeManifest(s, impl, c, deployer, deployBlock);
        return address(s);
    }

    function _readCfg() private view returns (Cfg memory c) {
        c.vault = vm.envAddress("VAULT");
        c.usdc = Vault(c.vault).getUSDCAddress();
        c.messageTransmitter = vm.envOr("MESSAGE_TRANSMITTER", address(0));
        c.tokenMessenger = vm.envOr("TOKEN_MESSENGER", address(0));
        require(
            (c.messageTransmitter == address(0)) == (c.tokenMessenger == address(0)),
            "DeploySolver: set both CCTP addresses or neither"
        );
        c.sourceDomain = uint32(vm.envUint("SOURCE_DOMAIN"));
        c.remoteTokenMessenger = vm.envAddress("REMOTE_TOKEN_MESSENGER");
        c.platformFeeBps = vm.envOr("PLATFORM_FEE_BPS", uint256(10));
        c.solverSpreadBps = vm.envOr("SOLVER_SPREAD_BPS", uint256(20));
        c.owner = vm.envOr("OWNER", address(0));
        c.solvers = vm.envOr("SOLVERS", ",", new address[](0));
    }

    /// @dev 讀回驗證。任何不符即失敗。
    function _verify(Solver s, Cfg memory c) private view {
        require(s.getVault() == c.vault, "verify: vault");
        require(s.getUSDC() == c.usdc, "verify: usdc");
        require(s.getMessageTransmitter() == c.messageTransmitter, "verify: messageTransmitter");
        require(s.getTokenMessenger() == c.tokenMessenger, "verify: tokenMessenger");
        require(s.localDomain() == IMessageTransmitterV2(c.messageTransmitter).localDomain(), "verify: localDomain");
        require(s.localDomain() != c.sourceDomain, "verify: source domain must differ from the local domain");
        require(
            s.getRemoteTokenMessenger(c.sourceDomain) == bytes32(uint256(uint160(c.remoteTokenMessenger))),
            "verify: remote token messenger"
        );
        (uint256 fee, uint256 spread) = s.getFees();
        require(fee == c.platformFeeBps && spread == c.solverSpreadBps, "verify: fees");
        require(s.owner() == c.owner, "verify: owner");
        for (uint256 i; i < c.solvers.length; ++i) {
            require(s.isAuthorizedSolver(c.solvers[i]), "verify: solver whitelist");
        }
        // 跨鏈模組不持有任何 Vault 角色
        Vault v = Vault(c.vault);
        require(v.getAuthorizedContract(v.ROLE_CROSS_CHAIN()) == address(0), "verify: ROLE_CROSS_CHAIN must stay unset");
    }

    function _writeManifest(Solver s, address impl, Cfg memory c, address deployer, uint256 deployBlock) private {
        string memory k = "contracts";
        vm.serializeAddress(k, "solver", address(s));
        vm.serializeAddress(k, "solverImplementation", impl);
        vm.serializeAddress(k, "vault", c.vault);
        vm.serializeAddress(k, "usdc", c.usdc);
        vm.serializeAddress(k, "messageTransmitter", c.messageTransmitter);
        string memory contractsJson = vm.serializeAddress(k, "tokenMessenger", c.tokenMessenger);

        string memory src = "source";
        vm.serializeUint(src, "domain", c.sourceDomain);
        string memory sourceJson = vm.serializeAddress(src, "tokenMessenger", c.remoteTokenMessenger);

        string memory p = "params";
        vm.serializeUint(p, "platformFeeBps", c.platformFeeBps);
        vm.serializeUint(p, "solverSpreadBps", c.solverSpreadBps);
        vm.serializeUint(p, "maxPlatformFeeBps", s.MAX_PLATFORM_FEE_BPS());
        string memory paramsJson = vm.serializeUint(p, "maxSolverSpreadBps", s.MAX_SOLVER_SPREAD_BPS());

        string memory root = "crosschain";
        vm.serializeString(root, "protocolVersion", "v3");
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "deployBlock", deployBlock);
        vm.serializeAddress(root, "deployer", deployer);
        vm.serializeAddress(root, "owner", c.owner);
        vm.serializeUint(root, "localDomain", s.localDomain());
        vm.serializeBool(root, "mockCctp", c.mock);
        vm.serializeAddress(root, "solvers", c.solvers);
        vm.serializeString(root, "contracts", contractsJson);
        vm.serializeString(root, "source", sourceJson);
        string memory out = vm.serializeString(root, "params", paramsJson);

        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".crosschain.json");
        vm.writeJson(out, path);
        console.log("crosschain manifest written:", path);
    }
}

/**
 * @title DeployMockCctpSource
 * @dev 只供本機整合測試：在「來源鏈」的 anvil 上部署 MockUSDC 與模擬的 CCTP 合約。公開測試網使用 Circle 的合約。
 *
 * 環境變數：
 *   SOURCE_DOMAIN        選填  預設 0
 *   DESTINATION_DOMAIN   選填  預設 6
 *   CCTP_ATTESTER        必填  模擬的 Circle 證明簽署者位址
 *
 * 目標鏈的 TokenMessenger 位址在目標鏈部署後才知道；測試流程之後呼叫 setRemoteTokenMessenger 補上。
 * 產出 deployments/<chainId>.cctp-source.json。
 */
contract DeployMockCctpSource is Script {
    function run() external {
        require(block.chainid != 1 && block.chainid != 8453, "DeployMockCctpSource: test chains only");
        uint32 sourceDomain = uint32(vm.envOr("SOURCE_DOMAIN", uint256(0)));
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        MockUSDC usdc = new MockUSDC();
        MockMessageTransmitterV2 mt = new MockMessageTransmitterV2(sourceDomain, vm.envAddress("CCTP_ATTESTER"));
        MockTokenMessengerV2 tm = new MockTokenMessengerV2(address(usdc), address(mt), deployer);
        vm.stopBroadcast();

        string memory root = "cctpSource";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "deployBlock", deployBlock);
        vm.serializeUint(root, "domain", sourceDomain);
        vm.serializeAddress(root, "usdc", address(usdc));
        vm.serializeAddress(root, "messageTransmitter", address(mt));
        string memory out = vm.serializeAddress(root, "tokenMessenger", address(tm));
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".cctp-source.json");
        vm.writeJson(out, path);
        console.log("cctp source manifest written:", path);
    }
}
