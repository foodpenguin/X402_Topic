// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";

import {Vault} from "../src/Vault.sol";
import {DepositRouter} from "../src/DepositRouter.sol";
import {SourceRouter} from "../src/SourceRouter.sol";
import {MockSwapRouter02, MockWETH, MockToken} from "../test/mocks/MockSwap.sol";

/**
 * @dev 入金周邊合約的部署腳本（規格 v3 §13、§14）。兩個合約都不可升級、沒有 owner，也不需要任何 Vault 角色；
 *      部署者在部署後對它們沒有任何權限。
 *
 * Uniswap 的位址：公開鏈必須以 SWAP_ROUTER 與 WETH 指定（兩者都省略則該部署只提供 Gasless，不提供 Zap）；
 * QUOTER（QuoterV2）選填，只寫入 manifest 供 Gateway 報價。
 * 本機鏈（31337、31338）省略時會部署固定匯率的模擬合約（1 WETH = 2,000 USDC；另有測試代幣 TKN，1 TKN = 2 USDC）。
 *
 * 注意（測試網實測）：
 *   - manifest 在 forge 的模擬階段就寫出，交易失敗時仍會留下；manifest 的 deployBlock 是 EVM 的 block.number，
 *     在 Arbitrum 上是近似的 L1 區塊號而不是 L2 區塊。公開測試網請一律經 Backend/scripts/testnet/deploy-routers.js 部署：
 *     它在廣播後以交易收據確認合約有程式碼、把 deployBlock 改成收據的區塊號，失敗時刪除 manifest。
 *   - forge 的本機模擬會低估建立合約的 gas（Ethereum Sepolia 實測約 7 倍；Arbitrum 另有 L1 資料費），
 *     deploy-routers.js 以節點的 eth_estimateGas 算出 --gas-estimate-multiplier（或以 --gas-multiplier 指定）。
 */
abstract contract RouterDeployBase is Script {
    struct Dex {
        address swapRouter;
        address weth;
        address quoter; // Uniswap QuoterV2（報價用；合約本身不使用）
        address testToken;
        bool mock;
    }

    function _isLocal() internal view returns (bool) {
        return block.chainid == 31337 || block.chainid == 31338;
    }

    /// @dev 必須在 broadcast 內呼叫
    function _resolveDex(address usdc) internal returns (Dex memory d) {
        d.swapRouter = vm.envOr("SWAP_ROUTER", address(0));
        d.weth = vm.envOr("WETH", address(0));
        d.quoter = vm.envOr("QUOTER", address(0));
        require((d.swapRouter == address(0)) == (d.weth == address(0)), "DeployRouters: set both SWAP_ROUTER and WETH or neither");
        if (d.swapRouter == address(0) && _isLocal()) {
            MockWETH weth = new MockWETH();
            MockToken tkn = new MockToken("Test Token", "TKN");
            MockSwapRouter02 router = new MockSwapRouter02();
            router.setRate(address(weth), usdc, 2000e6);
            router.setRate(address(tkn), usdc, 2e6);
            router.setRate(address(tkn), address(weth), 0.001e18);
            // 模擬的路由器兼作報價合約（quoteExactInput 的簽名與 QuoterV2 相同）
            d = Dex({swapRouter: address(router), weth: address(weth), quoter: address(router), testToken: address(tkn), mock: true});
        }
    }

    /// @dev 這些合約不可升級、沒有 owner：位址設錯只能重新部署，所以部署前先確認每個位址上真的有合約
    function _requireContract(address a, string memory what) internal view {
        require(a.code.length > 0, string.concat("DeployRouters: no contract at ", what));
    }

    function _checkDex(Dex memory d) internal view {
        if (d.swapRouter == address(0) || d.mock) return;
        _requireContract(d.swapRouter, "SWAP_ROUTER");
        _requireContract(d.weth, "WETH");
        if (d.quoter != address(0)) _requireContract(d.quoter, "QUOTER");
    }

    function _serializeDex(string memory key, Dex memory d) internal {
        vm.serializeAddress(key, "swapRouter", d.swapRouter);
        vm.serializeAddress(key, "weth", d.weth);
        vm.serializeAddress(key, "quoter", d.quoter);
        vm.serializeAddress(key, "testToken", d.testToken);
        vm.serializeBool(key, "mockDex", d.mock);
    }
}

/**
 * @title DeployDepositRouter
 * @dev 目標鏈（Vault 所在的鏈）：Gasless 入金與同鏈 Zap。
 *
 * 環境變數：
 *   VAULT        必填  既有的 Vault（USDC 位址由 Vault 讀出）
 *   SWAP_ROUTER  Uniswap v3 SwapRouter02
 *   WETH         該鏈的 WETH
 *
 * 產出 deployments/<chainId>.deposit-router.json。
 */
contract DeployDepositRouter is RouterDeployBase {
    function run() external returns (address) {
        address vault = vm.envAddress("VAULT");
        _requireContract(vault, "VAULT");
        address usdc = Vault(vault).getUSDCAddress();
        _requireContract(usdc, "USDC");
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        Dex memory d = _resolveDex(usdc);
        _checkDex(d);
        DepositRouter router = new DepositRouter(usdc, vault, d.swapRouter, d.weth);
        vm.stopBroadcast();

        require(address(router.vault()) == vault, "verify: vault");
        require(address(router.usdc()) == usdc, "verify: usdc");
        require(address(router.swapRouter()) == d.swapRouter && router.weth() == d.weth, "verify: dex");
        // 周邊合約不持有任何 Vault 角色
        Vault v = Vault(vault);
        require(v.getAuthorizedContract(v.ROLE_PAYMENT_GATEWAY()) == address(0), "verify: ROLE_PAYMENT_GATEWAY must stay unset");
        require(v.getAuthorizedContract(v.ROLE_CROSS_CHAIN()) == address(0), "verify: ROLE_CROSS_CHAIN must stay unset");

        string memory k = "depositRouter";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "depositRouter", address(router));
        vm.serializeAddress(k, "vault", vault);
        _serializeDex(k, d);
        string memory out = vm.serializeAddress(k, "usdc", usdc);
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".deposit-router.json");
        vm.writeJson(out, path);
        console.log("deposit router manifest written:", path);
        return address(router);
    }
}

/**
 * @title DeploySourceRouter
 * @dev 來源鏈：原子化 Zap（Uniswap → CCTP 燒毀）與 Gasless 的跨鏈入金。
 *
 * 環境變數：
 *   USDC                必填  來源鏈的 USDC
 *   TOKEN_MESSENGER     必填  來源鏈的 Circle TokenMessengerV2
 *   DESTINATION_DOMAIN  必填  目標鏈的 CCTP domain（例如 Base Sepolia = 6）
 *   DESTINATION_SOLVER  必填  目標鏈的 Solver 合約位址
 *   SWAP_ROUTER、WETH   同上
 *
 * 產出 deployments/<chainId>.source-router.json。
 */
contract DeploySourceRouter is RouterDeployBase {
    function run() external returns (address) {
        address usdc = vm.envAddress("USDC");
        address tokenMessenger = vm.envAddress("TOKEN_MESSENGER");
        uint32 domain = uint32(vm.envUint("DESTINATION_DOMAIN"));
        address solver = vm.envAddress("DESTINATION_SOLVER");
        uint256 deployBlock = block.number;
        _requireContract(usdc, "USDC");
        _requireContract(tokenMessenger, "TOKEN_MESSENGER");
        // 目標鏈的 Solver 在另一條鏈上，這裡無法檢查它的程式碼；由 scripts/testnet/deploy-routers.js 自跨鏈 manifest 讀取
        require(solver != address(0), "DeployRouters: DESTINATION_SOLVER is zero");

        vm.startBroadcast();
        Dex memory d = _resolveDex(usdc);
        _checkDex(d);
        SourceRouter router =
            new SourceRouter(usdc, tokenMessenger, domain, bytes32(uint256(uint160(solver))), d.swapRouter, d.weth);
        vm.stopBroadcast();

        require(address(router.usdc()) == usdc, "verify: usdc");
        require(address(router.tokenMessenger()) == tokenMessenger, "verify: tokenMessenger");
        require(router.destinationDomain() == domain, "verify: domain");
        require(router.destinationSolver() == bytes32(uint256(uint160(solver))), "verify: solver");

        string memory k = "sourceRouter";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "sourceRouter", address(router));
        vm.serializeAddress(k, "tokenMessenger", tokenMessenger);
        vm.serializeUint(k, "destinationDomain", domain);
        vm.serializeAddress(k, "destinationSolver", solver);
        _serializeDex(k, d);
        string memory out = vm.serializeAddress(k, "usdc", usdc);
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".source-router.json");
        vm.writeJson(out, path);
        console.log("source router manifest written:", path);
        return address(router);
    }
}
