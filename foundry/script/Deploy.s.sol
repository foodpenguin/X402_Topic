// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

import {Registry} from "../src/Registry.sol";
import {Vault} from "../src/Vault.sol";
import {Dispute} from "../src/Dispute.sol";
import {ExitManager} from "../src/ExitManager.sol";
import {MockUSDC} from "../test/helpers/MockUSDC.sol";

/**
 * @title Deploy
 * @dev X402 v3 部署腳本（TASK-SC-09）
 *
 * 只部署本階段啟用的四個合約：Registry、Vault、Dispute、ExitManager。
 * Gas 代付（PaymentGateway）為凍結模組，**不部署、不授予角色**（D10）。
 * 跨鏈入金（Solver）由 script/DeploySolver.s.sol 另行部署，不需要任何 Vault 角色；ROLE_CROSS_CHAIN 維持未授予。
 * Vault 只接受 USDC（D9）。
 *
 * 環境變數：
 *   WITHDRAW_SIGNER     必填  Gateway 出金簽署者地址
 *   ATTESTATION_SIGNER  必填  Gateway 附署者地址（必須與 WITHDRAW_SIGNER 不同）
 *   OWNER               選填  治理 owner；預設為部署者
 *   USDC_ADDRESS        本機鏈（31337）可省略，會部署 MockUSDC；其他鏈必填
 *   MIN_STAKE           選填  預設 100 USDC
 *   MAX_SLASH_BPS       選填  預設 5000
 *   EVIDENCE_PERIOD     選填  預設 2 天
 *   CHALLENGE_PERIOD    選填  預設 12 小時（須 > 結算總期限 4 小時）
 *   SETTLEMENT_FEE_BPS  選填  預設 0
 *   預設值與協議規格 v3 §2 一致，只在本機（31337）與測試網（84532、11155111）使用；
 *   其他 chainId（例如主網）上 OWNER 與上面每個參數都必須明確設定，否則部署失敗（FIX_PLAN CP-9）。
 *   ABI_VERSION         選填  後端 ABI 檔（Backend/src/chain/abis.generated.json）的 keccak256；寫入 manifest 供核對
 *
 * 執行（本機 anvil）：
 *   forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --private-key <測試私鑰>
 *
 * 產出 deployments/<chainId>.json，供 Gateway 與前端 `/meta` 使用。
 * 腳本最後會讀回全部角色與參數並 require；任何不符即整個部署失敗。manifest 寫入的是讀回的鏈上值（FIX_PLAN CP-8）。
 */
contract Deploy is Script {
    struct Deployed {
        address usdc;
        Registry registry;
        Vault vault;
        Dispute dispute;
        ExitManager exitManager;
        address registryImpl;
        address vaultImpl;
        address disputeImpl;
        address exitManagerImpl;
    }

    struct Params {
        address owner;
        address withdrawSigner;
        address attestationSigner;
        uint256 minStake;
        uint256 maxSlashBps;
        uint256 evidencePeriod;
        uint256 challengePeriod;
        uint256 feeBps;
    }

    function run() external returns (Deployed memory d) {
        Params memory p = _readParams();
        require(p.withdrawSigner != p.attestationSigner, "Deploy: signers must differ");

        uint256 deployBlock = block.number;
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        if (p.owner == address(0)) p.owner = deployer;

        d.usdc = _resolveUsdc();
        d = _deploy(d, p, deployer);
        _wire(d, p, deployer);
        vm.stopBroadcast();

        _verify(d, p);
        _writeManifest(d, deployer, deployBlock);
    }

    function _readParams() private view returns (Params memory p) {
        bool strict = !_isTestChain();
        require(!strict || vm.envExists("OWNER"), "Deploy: OWNER must be set explicitly on this chain");
        p.owner = vm.envOr("OWNER", address(0));
        p.withdrawSigner = vm.envAddress("WITHDRAW_SIGNER");
        p.attestationSigner = vm.envAddress("ATTESTATION_SIGNER");
        p.minStake = _uintParam("MIN_STAKE", 100e6, strict);
        p.maxSlashBps = _uintParam("MAX_SLASH_BPS", 5000, strict);
        p.evidencePeriod = _uintParam("EVIDENCE_PERIOD", 2 days, strict);
        p.challengePeriod = _uintParam("CHALLENGE_PERIOD", 12 hours, strict);
        p.feeBps = _uintParam("SETTLEMENT_FEE_BPS", 0, strict);
    }

    /// @dev 本機與測試網可用預設值；其他鏈（例如主網）每個參數都要明確指定
    function _isTestChain() private view returns (bool) {
        return block.chainid == 31337 || block.chainid == 84532 || block.chainid == 11155111;
    }

    function _uintParam(string memory name, uint256 fallback_, bool strict) private view returns (uint256) {
        if (vm.envExists(name)) return vm.envUint(name);
        require(!strict, string.concat("Deploy: ", name, " must be set explicitly on this chain"));
        return fallback_;
    }

    function _resolveUsdc() private returns (address usdc) {
        usdc = vm.envOr("USDC_ADDRESS", address(0));
        if (usdc == address(0)) {
            require(block.chainid == 31337, "Deploy: USDC_ADDRESS required on non-local chains");
            usdc = address(new MockUSDC());
        }
        require(IERC20Metadata(usdc).decimals() == 6, "Deploy: USDC must have 6 decimals");
    }

    function _deploy(Deployed memory d, Params memory p, address deployer) private returns (Deployed memory) {
        // 以部署者為暫時 owner 完成佈線，最後再移交給 p.owner
        d.registryImpl = address(new Registry());
        d.registry = Registry(address(new ERC1967Proxy(
            d.registryImpl, abi.encodeCall(Registry.initialize, (d.usdc, p.minStake, p.maxSlashBps, deployer))
        )));

        d.vaultImpl = address(new Vault());
        d.vault = Vault(address(new ERC1967Proxy(
            d.vaultImpl, abi.encodeCall(Vault.initialize, (d.usdc, p.withdrawSigner, p.attestationSigner, deployer))
        )));

        d.disputeImpl = address(new Dispute());
        d.dispute = Dispute(address(new ERC1967Proxy(
            d.disputeImpl,
            abi.encodeCall(Dispute.initialize, (address(d.vault), address(d.registry), p.evidencePeriod, deployer))
        )));

        d.exitManagerImpl = address(new ExitManager());
        d.exitManager = ExitManager(address(new ERC1967Proxy(
            d.exitManagerImpl, abi.encodeCall(ExitManager.initialize, (address(d.vault), p.challengePeriod, deployer))
        )));
        return d;
    }

    function _wire(Deployed memory d, Params memory p, address deployer) private {
        d.vault.setAuthorizedContract(d.vault.ROLE_DISPUTE(), address(d.dispute));
        d.vault.setAuthorizedContract(d.vault.ROLE_EXIT(), address(d.exitManager));
        if (p.feeBps != 0) d.vault.setSettlementFeeBps(p.feeBps);
        d.registry.setDisputeContract(address(d.dispute));
        d.registry.setVault(address(d.vault));

        if (p.owner != deployer) {
            d.vault.transferOwnership(p.owner);
            d.registry.transferOwnership(p.owner);
            d.dispute.transferOwnership(p.owner);
            d.exitManager.transferOwnership(p.owner);
        }
    }

    /// @dev 讀回驗證：角色、停用模組、參數。任何不符即失敗。
    function _verify(Deployed memory d, Params memory p) private view {
        Vault v = d.vault;
        require(v.getAuthorizedContract(v.ROLE_DISPUTE()) == address(d.dispute), "verify: ROLE_DISPUTE");
        require(v.getAuthorizedContract(v.ROLE_EXIT()) == address(d.exitManager), "verify: ROLE_EXIT");
        require(v.getAuthorizedContract(v.ROLE_PAYMENT_GATEWAY()) == address(0), "verify: gas sponsorship must be off");
        require(v.getAuthorizedContract(v.ROLE_CROSS_CHAIN()) == address(0), "verify: cross-chain must be off");
        require(v.getUSDCAddress() == d.usdc, "verify: usdc");
        require(v.getWithdrawSigner() == p.withdrawSigner, "verify: withdrawSigner");
        require(v.getAttestationSigner() == p.attestationSigner, "verify: attestationSigner");
        require(v.isValidAttestationSigner(p.attestationSigner), "verify: attestation set");
        require(v.getSettlementFeeBps() == p.feeBps, "verify: fee");
        require(v.owner() == p.owner, "verify: vault owner");

        require(d.registry.getDisputeContract() == address(d.dispute), "verify: registry.dispute");
        require(d.registry.getVault() == address(v), "verify: registry.vault");
        require(d.registry.getStakeToken() == d.usdc, "verify: stake token");
        require(d.registry.getMinStake() == p.minStake, "verify: minStake");
        require(d.registry.getMaxSlashPercentage() == p.maxSlashBps, "verify: maxSlashBps");
        require(d.registry.owner() == p.owner, "verify: registry owner");

        require(d.dispute.getVault() == address(v), "verify: dispute.vault");
        require(d.dispute.getRegistry() == address(d.registry), "verify: dispute.registry");
        require(d.dispute.getEvidencePeriod() == p.evidencePeriod, "verify: evidencePeriod");
        require(d.dispute.owner() == p.owner, "verify: dispute owner");

        require(d.exitManager.getVault() == address(v), "verify: exit.vault");
        require(d.exitManager.getChallengePeriod() == p.challengePeriod, "verify: challengePeriod");
        require(
            p.challengePeriod > v.SETTLEMENT_GRACE() + v.SELF_SETTLE_WINDOW(), "verify: challengePeriod <= settle span"
        );
        require(d.exitManager.owner() == p.owner, "verify: exit owner");
    }

    /// @dev 參數與角色一律寫入讀回的鏈上值（_verify 已確認與輸入相同；這裡寫讀回值，讓 manifest 本身就是部署證據）
    function _writeManifest(Deployed memory d, address deployer, uint256 deployBlock) private {
        Vault v = d.vault;
        string memory c = "contracts";
        vm.serializeAddress(c, "usdc", d.usdc);
        vm.serializeAddress(c, "vault", address(d.vault));
        vm.serializeAddress(c, "vaultImplementation", d.vaultImpl);
        vm.serializeAddress(c, "registry", address(d.registry));
        vm.serializeAddress(c, "registryImplementation", d.registryImpl);
        vm.serializeAddress(c, "dispute", address(d.dispute));
        vm.serializeAddress(c, "disputeImplementation", d.disputeImpl);
        vm.serializeAddress(c, "exitManager", address(d.exitManager));
        string memory contractsJson = vm.serializeAddress(c, "exitManagerImplementation", d.exitManagerImpl);

        string memory s = "params";
        vm.serializeUint(s, "minStake", d.registry.getMinStake());
        vm.serializeUint(s, "maxSlashBps", d.registry.getMaxSlashPercentage());
        vm.serializeUint(s, "evidencePeriod", d.dispute.getEvidencePeriod());
        vm.serializeUint(s, "challengePeriod", d.exitManager.getChallengePeriod());
        vm.serializeUint(s, "settlementFeeBps", v.getSettlementFeeBps());
        vm.serializeUint(s, "maxMacaroonTtl", v.MAX_MACAROON_TTL());
        vm.serializeUint(s, "settlementGrace", v.SETTLEMENT_GRACE());
        vm.serializeUint(s, "selfSettleWindow", v.SELF_SETTLE_WINDOW());
        vm.serializeUint(s, "disputeWindow", d.dispute.getDisputeWindow());
        string memory paramsJson = vm.serializeUint(s, "arbitrationPeriod", d.dispute.getArbitrationPeriod());

        string memory r = "roles";
        vm.serializeAddress(r, "owner", v.owner());
        vm.serializeAddress(r, "withdrawSigner", v.getWithdrawSigner());
        vm.serializeAddress(r, "attestationSigner", v.getAttestationSigner());
        vm.serializeAddress(r, "roleDispute", v.getAuthorizedContract(v.ROLE_DISPUTE()));
        vm.serializeAddress(r, "roleExit", v.getAuthorizedContract(v.ROLE_EXIT()));
        vm.serializeAddress(r, "rolePaymentGateway", v.getAuthorizedContract(v.ROLE_PAYMENT_GATEWAY()));
        string memory rolesJson = vm.serializeAddress(r, "roleCrossChain", v.getAuthorizedContract(v.ROLE_CROSS_CHAIN()));

        string memory root = "manifest";
        vm.serializeString(root, "protocolVersion", "v3");
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "deployBlock", deployBlock);
        vm.serializeAddress(root, "deployer", deployer);
        vm.serializeUint(root, "usdcDecimals", IERC20Metadata(d.usdc).decimals());
        vm.serializeString(root, "abiVersion", vm.envOr("ABI_VERSION", string("unrecorded")));
        vm.serializeString(root, "contracts", contractsJson);
        vm.serializeString(root, "params", paramsJson);
        string memory out = vm.serializeString(root, "roles", rolesJson);

        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(out, path);
        console.log("manifest written:", path);
    }
}
