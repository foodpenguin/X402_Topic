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
 *
 * 執行（本機 anvil）：
 *   forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --private-key <測試私鑰>
 *
 * 產出 deployments/<chainId>.json，供 Gateway 與前端 `/meta` 使用。
 * 腳本最後會讀回全部角色與參數並 require；任何不符即整個部署失敗。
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
        _writeManifest(d, p, deployer, deployBlock);
    }

    function _readParams() private view returns (Params memory p) {
        p.owner = vm.envOr("OWNER", address(0));
        p.withdrawSigner = vm.envAddress("WITHDRAW_SIGNER");
        p.attestationSigner = vm.envAddress("ATTESTATION_SIGNER");
        p.minStake = vm.envOr("MIN_STAKE", uint256(100e6));
        p.maxSlashBps = vm.envOr("MAX_SLASH_BPS", uint256(5000));
        p.evidencePeriod = vm.envOr("EVIDENCE_PERIOD", uint256(2 days));
        p.challengePeriod = vm.envOr("CHALLENGE_PERIOD", uint256(12 hours));
        p.feeBps = vm.envOr("SETTLEMENT_FEE_BPS", uint256(0));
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

    function _writeManifest(Deployed memory d, Params memory p, address deployer, uint256 deployBlock) private {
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
        vm.serializeUint(s, "minStake", p.minStake);
        vm.serializeUint(s, "maxSlashBps", p.maxSlashBps);
        vm.serializeUint(s, "evidencePeriod", p.evidencePeriod);
        vm.serializeUint(s, "challengePeriod", p.challengePeriod);
        vm.serializeUint(s, "settlementFeeBps", p.feeBps);
        vm.serializeUint(s, "maxMacaroonTtl", d.vault.MAX_MACAROON_TTL());
        vm.serializeUint(s, "settlementGrace", d.vault.SETTLEMENT_GRACE());
        vm.serializeUint(s, "selfSettleWindow", d.vault.SELF_SETTLE_WINDOW());
        vm.serializeUint(s, "disputeWindow", d.dispute.getDisputeWindow());
        string memory paramsJson = vm.serializeUint(s, "arbitrationPeriod", d.dispute.getArbitrationPeriod());

        string memory r = "roles";
        vm.serializeAddress(r, "owner", p.owner);
        vm.serializeAddress(r, "withdrawSigner", p.withdrawSigner);
        vm.serializeAddress(r, "attestationSigner", p.attestationSigner);
        vm.serializeAddress(r, "roleDispute", address(d.dispute));
        vm.serializeAddress(r, "roleExit", address(d.exitManager));
        vm.serializeAddress(r, "rolePaymentGateway", address(0));
        string memory rolesJson = vm.serializeAddress(r, "roleCrossChain", address(0));

        string memory root = "manifest";
        vm.serializeString(root, "protocolVersion", "v3");
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "deployBlock", deployBlock);
        vm.serializeAddress(root, "deployer", deployer);
        vm.serializeUint(root, "usdcDecimals", 6);
        vm.serializeString(root, "contracts", contractsJson);
        vm.serializeString(root, "params", paramsJson);
        string memory out = vm.serializeString(root, "roles", rolesJson);

        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(out, path);
        console.log("manifest written:", path);
    }
}
