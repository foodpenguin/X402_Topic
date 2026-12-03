// test/mandate-helpers.js
// 支出委託測試共用：在 pay-helpers.js 的假 Gateway 上加「會簽發憑證、有委託與政策」的路由，以及「擁有者的主控台」動作：
// prepare 委託 → 擁有者以錢包簽 SpendingMandate → 在假 Gateway 登記 → 簽政策（AgentPolicy）。
// 不符合 test/*.test.js，不會被當成測試執行。假 Gateway 刻意只模擬簽發端的規則（撤銷、暫停、政策、額度、供應商允許清單），
// 真實 Gateway 的行為由 Backend/test/integration/mandate-gateway.test.js 驗證。

"use strict";

const crypto = require("node:crypto");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const agentPolicy = require("../../sdk/common/agentPolicy");
const { CHAIN_ID, VAULT, USDC, nowSec } = require("./pay-helpers");

const DOMAIN_A = t.domain(CHAIN_ID, VAULT);
const POLICY_DOMAIN = { chainId: CHAIN_ID, vault: VAULT };

/** 預設的 prepare 輸入：單張上限 1 USDC、總額 5 USDC、7 天、1 小時內登記 */
function prepareBody(o = {}) {
  const n = nowSec();
  return { maxPerLock: "1000000", totalCap: "5000000", validAfter: n - 60, expiresAt: n + 7 * 24 * 3600, registerBy: n + 3600, ...o };
}

/**
 * 在 env 的假 Gateway 上接管路由：委託、政策、簽發。回傳控制點 ctl：
 *   ctl.mandates（Map 雜湊 → 紀錄）、ctl.policies（Map 雜湊 → 現行政策檢視）、ctl.issued（Gateway 簽發過的憑證）、
 *   ctl.failIssue（{ status, body }：下一次 /auth/macaroon 回這個錯誤，用一次就清掉）。
 */
function installMandateGateway(env) {
  const { state, gatewayWallet, providerAddress } = env;
  const ctl = { mandates: new Map(), policies: new Map(), issued: [], failIssue: null, gwReads: [] };

  const viewOf = (m, detail = false) => {
    const remaining = m.registered ? (BigInt(m.totalCap) - m.used - m.open).toString() : null;
    const pol = ctl.policies.get(m.mandateHash);
    return {
      mandateHash: m.mandateHash,
      chainId: CHAIN_ID,
      owner: m.owner,
      delegate: m.registered ? m.delegate : null,
      maxPerLock: m.registered ? m.maxPerLock : null,
      totalCap: m.registered ? m.totalCap : null,
      validAfter: m.registered ? m.validAfter : null,
      expiresAt: m.registered ? m.expiresAt : null,
      registerBy: m.registered ? m.registerBy : null,
      salt: m.registered ? m.salt : null,
      registered: m.registered,
      registerTxHash: m.registerTxHash ?? null,
      revokedAt: m.revokedAt ?? null,
      used: m.used.toString(),
      open: m.open.toString(),
      openZeroReport: "0",
      remaining,
      pausedReason: m.pausedReason ?? null,
      policy: pol ? { version: pol.version, policyHash: pol.policyHash, issuedAt: pol.issuedAt } : null,
      ...(detail ? { ownerSignature: m.ownerSignature ?? null, delegateSignature: m.delegateSignature ?? null, registerBlock: m.registerBlock ?? null } : {}),
    };
  };
  const send = (res, status, body) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
    return true;
  };

  state.gwRoutes = async (req, res, u, body) => {
    let m;
    if (req.method === "GET" && u.pathname === "/v1/mandates") {
      ctl.gwReads.push("mandates");
      const owner = String(u.searchParams.get("owner") || "").toLowerCase();
      return send(res, 200, { mandates: [...ctl.mandates.values()].filter((x) => x.owner.toLowerCase() === owner).map((x) => viewOf(x)) });
    }
    if (req.method === "GET" && (m = /^\/v1\/mandates\/(0x[0-9a-fA-F]{64})$/.exec(u.pathname))) {
      ctl.gwReads.push("mandate");
      const rec = ctl.mandates.get(m[1].toLowerCase());
      return rec ? send(res, 200, viewOf(rec, true)) : send(res, 404, { code: 40406, error: "not_found" });
    }
    if (req.method === "GET" && (m = /^\/v1\/policies\/(0x[0-9a-fA-F]{64})$/.exec(u.pathname))) {
      ctl.gwReads.push("policy");
      const pol = ctl.policies.get(m[1].toLowerCase());
      return pol ? send(res, 200, pol) : send(res, 404, { code: 40407, error: "not_found" });
    }
    if (req.method === "POST" && u.pathname === "/v1/auth/macaroon/prepare") {
      const uuid = crypto.randomUUID();
      return send(res, 200, {
        uuid,
        lockAuthorization: {
          user: body.userAddress,
          provider: body.providerAddress,
          macaroonId: t.macaroonIdToBytes32(uuid),
          maxCap: String(body.maxCapAmount),
          chainId: String(CHAIN_ID),
          expiresAt: String(nowSec() + Number(body.ttlSeconds)),
          nonce: String(crypto.randomInt(1, 2 ** 30)),
        },
      });
    }
    if (req.method === "POST" && u.pathname === "/v1/auth/macaroon") {
      if (ctl.failIssue) {
        const f = ctl.failIssue;
        ctl.failIssue = null;
        return send(res, f.status, f.body);
      }
      const a = body.lockAuthorization;
      const norm = t.normalizeLockAuth(a);
      const digest = ethers.TypedDataEncoder.hash(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, norm);
      const signer = ethers.recoverAddress(digest, t.normalizeSignature(body.userSignature));
      if (signer !== norm.user) {
        // 委派簽名：簽名者必須是這個擁有者名下已登記的委派金鑰；以下是真實 Gateway 簽發時的檢查（精簡版）
        const rec = [...ctl.mandates.values()].find((x) => x.registered && x.delegate === signer && x.owner === norm.user);
        if (!rec) return send(res, 400, { code: 40013, error: "bad_signature" });
        if (rec.revokedAt) return send(res, 409, { code: 40910, error: "mandate_revoked" });
        if (rec.pausedReason) return send(res, 409, { code: 40911, error: "mandate_paused" });
        const pol = ctl.policies.get(rec.mandateHash);
        if (!pol) return send(res, 403, { code: 40307, error: "policy_missing" });
        if (!pol.policy.allowedProviders.some((x) => x.toLowerCase() === norm.provider.toLowerCase())) return send(res, 403, { code: 40308, error: "provider_not_allowed" });
        if (norm.maxCap > BigInt(rec.maxPerLock)) return send(res, 400, { code: 40058, error: "mandate_invalid" });
        if (norm.maxCap > BigInt(rec.totalCap) - rec.used - rec.open) return send(res, 403, { code: 40306, error: "mandate_quota_exceeded" });
        rec.open += norm.maxCap;
      }
      ctl.issued.push({ signer, user: norm.user, provider: norm.provider, maxCap: norm.maxCap.toString(), ttl: Number(norm.expiresAt) - nowSec() });
      const uuid = crypto.randomUUID();
      return send(res, 200, {
        macaroonId: uuid,
        macaroonIdHash: a.macaroonId,
        expiresAt: Number(a.expiresAt),
        paymentPayload: {
          x402Version: 2,
          accepted: { scheme: t.SCHEME, network: `eip155:${CHAIN_ID}`, asset: USDC, payTo: a.provider, amount: String(a.maxCap), extra: { vault: VAULT } },
          payload: {
            authorization: a,
            signature: t.normalizeSignature(body.userSignature),
            gatewayAttestation: t.normalizeSignature(await gatewayWallet.signTypedData(DOMAIN_A, t.LOCK_AUTHORIZATION_TYPES, norm)),
          },
        },
      });
    }
    return false;
  };

  /**
   * 擁有者的完整動作：prepare → 簽 SpendingMandate → 在假 Gateway 登記（registered）→（可選）簽政策。
   * 回傳 { hash, mandate, delegateSignature, record, policy }。prepare 失敗（非 201）時回傳該回應，不繼續
   */
  async function registerMandate({ api, wallet = env.owner, prepare = {}, policy = {}, withPolicy = true, register = true }) {
    const r = await api.post("/mandates/prepare", prepareBody(prepare));
    if (r.status !== 201) return { prepareResponse: r };
    const { mandate, mandateHash, delegateSignature } = r.body;
    const out = { hash: mandateHash, mandate, delegateSignature, prepareResponse: r };
    if (!register) return out;
    const td = t.buildSpendingMandateTypedData(DOMAIN_A, mandate);
    const ownerSignature = t.normalizeSignature(await wallet.signTypedData(td.domain, td.types, td.message));
    const rec = {
      mandateHash,
      owner: ethers.getAddress(mandate.owner),
      delegate: ethers.getAddress(mandate.delegate),
      maxPerLock: mandate.maxPerLock,
      totalCap: mandate.totalCap,
      validAfter: mandate.validAfter,
      expiresAt: mandate.expiresAt,
      registerBy: mandate.registerBy,
      salt: mandate.salt,
      registered: true,
      registerTxHash: "0x" + crypto.randomBytes(32).toString("hex"),
      registerBlock: 1234,
      ownerSignature,
      delegateSignature,
      used: 0n,
      open: 0n,
    };
    ctl.mandates.set(mandateHash, rec);
    out.record = rec;
    if (withPolicy) out.policy = await setPolicy({ hash: mandateHash, wallet, ...policy });
    return out;
  }

  /** 擁有者簽新版本的政策（版本 = 現行 + 1）並放進假 Gateway。providers 預設只允許測試的供應商 */
  async function setPolicy({ hash, wallet = env.owner, providers = [providerAddress], agent, maxIssuedPerHour, maxIssuedPerProviderPerHour, version, signWith }) {
    const cur = ctl.policies.get(hash);
    const doc = {
      owner: wallet.address,
      mandateHash: hash,
      version: version ?? (cur ? cur.version + 1 : 1),
      issuedAt: nowSec(),
      allowedProviders: providers,
      ...(maxIssuedPerHour === undefined ? {} : { maxIssuedPerHour }),
      ...(maxIssuedPerProviderPerHour === undefined ? {} : { maxIssuedPerProviderPerHour }),
      ...(agent ? { agent } : {}),
    };
    const td = agentPolicy.buildPolicyTypedData(POLICY_DOMAIN, doc);
    const signature = t.normalizeSignature(await (signWith || wallet).signTypedData(td.domain, td.types, td.message));
    const view = { mandateHash: hash, version: doc.version, issuedAt: doc.issuedAt, policyHash: td.message.policyHash, policy: agentPolicy.normalizePolicy(doc), signature, typedData: td };
    ctl.policies.set(hash, view);
    env.payments.gatewayReader.clearCache();
    return view;
  }

  const mutate = (hash, patch) => {
    Object.assign(ctl.mandates.get(hash), patch);
    env.payments.gatewayReader.clearCache();
  };

  return Object.assign(ctl, {
    ctl,
    registerMandate,
    setPolicy,
    revoke: (hash) => mutate(hash, { revokedAt: nowSec() }),
    pause: (hash, reason = "reconciliation_mismatch") => mutate(hash, { pausedReason: reason }),
    patch: mutate,
    /** 緊急停用：下一版政策把允許清單清空 */
    emergencyStop: (hash, wallet = env.owner) => setPolicy({ hash, wallet, providers: [] }),
    view: (hash) => viewOf(ctl.mandates.get(hash), true),
  });
}

module.exports = { installMandateGateway, prepareBody, DOMAIN_A, POLICY_DOMAIN };
