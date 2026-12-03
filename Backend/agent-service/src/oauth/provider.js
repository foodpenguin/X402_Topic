// src/oauth/provider.js
// OAuth 2.1 授權伺服器的核心：實作 MCP SDK 的 OAuthServerProvider，另提供主控台同意用的方法。
// HTTP 層（參數解析、PKCE 格式、錯誤回應）使用 SDK 的 handlers；這裡負責狀態與安全規則。
//
// 設計重點（規劃 §6.2）：
//   - 權杖都是不透明的隨機字串，資料庫只存 sha256；撤銷立即生效（每個 MCP 請求都查資料庫）。
//   - 授權碼單次使用；用過又被送來，視為重用，撤銷它發出的整個授權家族。
//   - refresh token 每次使用都輪替；舊的被重用，撤銷整個家族。
//   - PKCE 只接受 S256。授權碼在換權杖的第一步就被原子地消耗，PKCE 驗證失敗也不能再用同一個碼重試。
//   - resource（RFC 8707）若有帶，必須完全等於 MCP_RESOURCE_URL；簽出的權杖固定只對這個資源有效。
//   - 全部是公開客戶端（沒有 client secret）；DCR 的 client_name 不可信，只供顯示。
//   - 「家族」（familyId）是一次授權的穩定身分：access token 每小時換新，refresh 輪替後 id 也變，
//     之後「已核准的憑證只限提出請求的客戶端／權杖」要以 familyId 為鍵。
//   - 撤銷要「持久記錄家族已撤銷」（OAuthRevokedFamily），不只是對既有權杖列做一次 UPDATE：
//     issueTokens 在簽發前後各查一次，簽發後發現已被撤銷就把剛插入的列也撤銷並失敗；
//     撤銷端一律「先記錄家族、再標記權杖列」。兩個順序下任何交錯都不會留下有效權杖
//     （撤銷的記錄先於簽發後的查詢 → 查得到；否則撤銷的標記動作晚於我們插入的權杖 → 標得到）。
//   - lastUsedAt 只在成功兌換授權碼或 refresh 時更新（未登入的 authorize 與主控台同意都不更新），
//     從沒兌換過的客戶端會被 cleanup 在 UNUSED_CLIENT_TTL_SECONDS 後清掉，註冊額滿時優先回收它們。

"use strict";

const {
  InvalidRequestError,
  InvalidGrantError,
  InvalidTokenError,
  InvalidTargetError,
  InvalidClientMetadataError,
  CustomOAuthError,
  TemporarilyUnavailableError,
  OAuthError,
} = require("@modelcontextprotocol/sdk/server/auth/errors.js");
const { checkRedirectUri } = require("./redirect");
const { sha256Hex, randomToken, randomId, randomUUID, pkceS256, safeEqual } = require("../util/crypto");

const MAX_REDIRECT_URIS = 5;
const MAX_CLIENT_NAME = 100;
const MAX_STATE_LENGTH = 1024;
const MAX_CLIENTS = 10_000;
const CAP_RECLAIM_GRACE_MS = 3600_000; // 註冊額滿時，只回收「從沒兌換過、而且已註冊超過這麼久」的客戶端
const STALE_CLIENT_MS = 7 * 24 * 3600_000; // 用過、但閒置這麼久且沒有未到期 refresh token 的客戶端
const REVOKED_FAMILY_RETENTION_MS = 24 * 3600_000; // 撤銷記錄在 refresh TTL 之後再多留的時間
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/; // BASE64URL(SHA256) 固定 43 字元
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/; // RFC 7636 §4.1

const ACCESS_PREFIX = "x402a_";
const REFRESH_PREFIX = "x402r_";
const CODE_PREFIX = "x402code_";
const ALLOWED_GRANT_TYPES = new Set(["authorization_code", "refresh_token"]);

// 控制字元與 Unicode 的行、段分隔符（碼位 0x2028、0x2029；在 regex 常值裡直接寫會被當成換行，所以用建構式組出來）
const CONTROL_CHARS = new RegExp("[\x00-\x1f\x7f-\x9f" + String.fromCharCode(0x2028, 0x2029) + "]", "g");

/** 去掉控制字元並截短。client_name 是客戶端自報的字串，不可信 */
function sanitizeName(name) {
  if (typeof name !== "string") return null;
  const cleaned = name.replace(CONTROL_CHARS, " ").trim().slice(0, MAX_CLIENT_NAME);
  return cleaned || null;
}

/**
 * @param {{
 *   config: object, repo: object, now?: () => Date,
 *   modes?: { set: (owner: string, clientId: string, enabled: boolean) => Promise<void>, listAutonomous: (owner: string) => Promise<string[]>, clear: (owner: string, clientId: string) => Promise<void> },
 *     modes：每個 (擁有者, 客戶端) 是否可以自主付款（付款層提供；沒有付款層就沒有這個功能）
 * }} deps
 */
function createOAuthProvider({ config, repo, now = () => new Date(), modes = null }) {
  const resourceHref = new URL(config.mcpResourceUrl).href;
  const maxClients = config.maxClients || MAX_CLIENTS;
  const unusedClientMs = (config.unusedClientTtlSeconds || 24 * 3600) * 1000;

  /** resource 參數若有帶，必須等於本服務的資源；沒帶不算錯（Claude 會帶，其他客戶端不一定） */
  function checkResource(resource) {
    if (resource === undefined || resource === null) return;
    const href = resource instanceof URL ? resource.href : String(resource);
    let norm;
    try {
      norm = new URL(href).href;
    } catch {
      throw new InvalidTargetError("resource 不是合法網址");
    }
    if (norm !== resourceHref) throw new InvalidTargetError("resource 必須等於本服務的 MCP 資源網址");
  }

  function toClientInfo(rec) {
    return {
      client_id: rec.id,
      client_id_issued_at: Math.floor(rec.createdAt.getTime() / 1000),
      redirect_uris: rec.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(rec.clientName ? { client_name: rec.clientName } : {}),
    };
  }

  const clientsStore = {
    async getClient(clientId) {
      if (typeof clientId !== "string" || clientId.length > 100) return undefined;
      const rec = await repo.getClient(clientId);
      return rec ? toClientInfo(rec) : undefined;
    },

    /** DCR（RFC 7591）：只收公開客戶端與白名單內的 redirect_uri。client_id 由 SDK 的 handler 先產生 */
    async registerClient(info) {
      const method = info.token_endpoint_auth_method;
      if (method !== undefined && method !== "none") {
        throw new InvalidClientMetadataError("只支援公開客戶端：token_endpoint_auth_method 必須是 none");
      }
      for (const g of info.grant_types || []) {
        if (!ALLOWED_GRANT_TYPES.has(g)) throw new InvalidClientMetadataError(`不支援的 grant_type：${g}`);
      }
      for (const r of info.response_types || []) {
        if (r !== "code") throw new InvalidClientMetadataError(`不支援的 response_type：${r}`);
      }
      const uris = info.redirect_uris || [];
      if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
        throw new CustomOAuthError("invalid_redirect_uri", `redirect_uris 必須有 1 到 ${MAX_REDIRECT_URIS} 筆`);
      }
      const hosts = new Set();
      for (const uri of uris) {
        const r = checkRedirectUri(uri);
        if (!r.ok) throw new CustomOAuthError("invalid_redirect_uri", r.reason);
        hosts.add(r.host);
      }
      // 一個客戶端的 redirect 必須屬於同一類（claude.ai 或本機 loopback），主控台才能以主機分類顯示
      if (hosts.size > 1 && !(hosts.size === 2 && hosts.has("localhost") && hosts.has("127.0.0.1"))) {
        throw new CustomOAuthError("invalid_redirect_uri", "redirect_uris 不可混用 claude.ai 與 loopback");
      }
      const t = now();
      if ((await repo.countClients()) >= maxClients) {
        // 額滿：先回收從沒兌換過的客戶端（未登入就能註冊，額度不能被它們占滿）；用過的、有授權在身的不動
        await repo.deleteStaleClients(new Date(t.getTime() - STALE_CLIENT_MS), t, new Date(t.getTime() - Math.min(CAP_RECLAIM_GRACE_MS, unusedClientMs)));
        if ((await repo.countClients()) >= maxClients) throw new TemporarilyUnavailableError("註冊的客戶端過多，請稍後再試");
      }

      const rec = {
        id: info.client_id || randomUUID(),
        redirectUris: [...uris],
        redirectHost: [...hosts].sort()[0],
        clientName: sanitizeName(info.client_name),
        createdAt: t,
      };
      await repo.createClient(rec);
      return toClientInfo({ ...rec, lastUsedAt: null });
    },
  };

  /**
   * 簽發一組 access ＋ refresh（同一個家族）。回傳給客戶端的 OAuthTokens。
   * 簽發前先查家族是否已撤銷（提早失敗）；插入之後再查一次：與撤銷並行時，若撤銷的記錄在這次查詢之前就已提交，
   * 這裡查得到；否則撤銷端「標記權杖列」的步驟晚於它的記錄、也就晚於我們插入的列，會把它們一併撤銷。
   * 所以不論怎麼交錯，撤銷之後都不會留下有效權杖；這裡查到時額外 revokeFamily，只是讓付款層的掛鉤也跑一次並回傳明確的錯誤。
   */
  async function issueTokens({ clientId, ownerAddress, familyId, t }) {
    if (await repo.isFamilyRevoked(familyId)) throw new InvalidGrantError("授權已被撤銷");
    const access = randomToken(ACCESS_PREFIX);
    const refresh = randomToken(REFRESH_PREFIX);
    const accessExpires = new Date(t.getTime() + config.accessTokenTtlSeconds * 1000);
    const refreshExpires = new Date(t.getTime() + config.refreshTokenTtlSeconds * 1000);
    await repo.createAccessToken({ id: randomId(), tokenHash: sha256Hex(access), familyId, clientId, ownerAddress, createdAt: t, expiresAt: accessExpires });
    await repo.createRefreshToken({ id: randomId(), tokenHash: sha256Hex(refresh), familyId, clientId, ownerAddress, createdAt: t, expiresAt: refreshExpires });
    if (await repo.isFamilyRevoked(familyId)) {
      await repo.revokeFamily(familyId, t);
      throw new InvalidGrantError("授權已被撤銷");
    }
    return { access_token: access, token_type: "Bearer", expires_in: config.accessTokenTtlSeconds, refresh_token: refresh };
  }

  /** 找出一個明文權杖對應的紀錄（先試提示的種類） */
  async function findToken(token, hint) {
    const h = sha256Hex(token);
    const order = hint === "refresh_token" ? ["refresh", "access"] : ["access", "refresh"];
    for (const kind of order) {
      const rec = kind === "access" ? await repo.getAccessTokenByHash(h) : await repo.getRefreshTokenByHash(h);
      if (rec) return { kind, rec };
    }
    return null;
  }

  return {
    clientsStore,
    // 由本服務自己驗證 PKCE（在授權碼被原子消耗之後），SDK 的 token handler 會把 code_verifier 交給 exchangeAuthorizationCode
    skipLocalPkceValidation: true,

    /** /oauth/authorize：驗證完參數後存成待同意的請求，轉址到主控台的授權頁 */
    async authorize(client, params, res) {
      checkResource(params.resource);
      if (!PKCE_CHALLENGE_RE.test(params.codeChallenge)) throw new InvalidRequestError("code_challenge 必須是 S256 的 BASE64URL 雜湊（43 字元）");
      if (params.state !== undefined && params.state.length > MAX_STATE_LENGTH) throw new InvalidRequestError("state 過長");
      const t = now();
      const id = randomId();
      await repo.createAuthRequest({
        id,
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        state: params.state ?? null,
        scope: params.scopes && params.scopes.length ? params.scopes.join(" ").slice(0, 512) : null,
        resource: resourceHref,
        createdAt: t,
        expiresAt: new Date(t.getTime() + config.authRequestTtlSeconds * 1000),
      });
      // 不更新 lastUsedAt：/oauth/authorize 不需要登入，不能讓任何人靠它讓客戶端「看起來有在用」而躲過清理
      const target = new URL(config.consoleAuthorizeUrl);
      target.searchParams.set("request", id);
      res.redirect(302, target.href);
    },

    // 以下兩個方法只在 skipLocalPkceValidation 為 false 時被 SDK 呼叫；本服務不會走到，保留以符合介面
    async challengeForAuthorizationCode() {
      throw new InvalidGrantError("PKCE 由 exchangeAuthorizationCode 驗證");
    },

    async exchangeAuthorizationCode(client, authorizationCode, codeVerifier, redirectUri, resource) {
      const t = now();
      const consumed = await repo.consumeAuthCode(sha256Hex(authorizationCode), t);
      if (consumed.status === "not_found") throw new InvalidGrantError("授權碼無效");
      const code = consumed.code;
      if (consumed.status === "reused") {
        // 授權碼被重用：可能被攔截，撤銷它換出的整個家族
        await repo.revokeFamily(code.familyId, t);
        throw new InvalidGrantError("授權碼已被使用");
      }
      if (consumed.status === "expired") throw new InvalidGrantError("授權碼已過期");
      if (code.clientId !== client.client_id) throw new InvalidGrantError("授權碼不是發給這個客戶端");
      if (redirectUri !== undefined && redirectUri !== code.redirectUri) throw new InvalidGrantError("redirect_uri 與授權請求不符");
      if (typeof codeVerifier !== "string" || !PKCE_VERIFIER_RE.test(codeVerifier)) throw new InvalidGrantError("code_verifier 缺少或格式錯誤");
      if (!safeEqual(pkceS256(codeVerifier), code.codeChallenge)) throw new InvalidGrantError("code_verifier 與 code_challenge 不符");
      checkResource(resource);
      const tokens = await issueTokens({ clientId: code.clientId, ownerAddress: code.ownerAddress, familyId: code.familyId, t });
      await repo.touchClient(code.clientId, t);
      return tokens;
    },

    /** refresh token 輪替；舊的被重用（或並行重送）就撤銷整個家族 */
    async exchangeRefreshToken(client, refreshToken, _scopes, resource) {
      const t = now();
      const rec = await repo.getRefreshTokenByHash(sha256Hex(refreshToken));
      if (!rec) throw new InvalidGrantError("refresh token 無效");
      if (rec.clientId !== client.client_id) throw new InvalidGrantError("refresh token 不是發給這個客戶端");
      if (rec.revokedAt) throw new InvalidGrantError("refresh token 已撤銷");
      if (rec.usedAt) {
        await repo.revokeFamily(rec.familyId, t);
        throw new InvalidGrantError("refresh token 已被使用過（偵測到重用，整個授權已撤銷）");
      }
      if (rec.expiresAt <= t) throw new InvalidGrantError("refresh token 已過期");
      checkResource(resource);
      if (!(await repo.markRefreshUsed(rec.id, t))) {
        // 並行的另一個請求搶先用掉了：同樣視為重用
        await repo.revokeFamily(rec.familyId, t);
        throw new InvalidGrantError("refresh token 已被使用過（偵測到重用，整個授權已撤銷）");
      }
      const tokens = await issueTokens({ clientId: rec.clientId, ownerAddress: rec.ownerAddress, familyId: rec.familyId, t });
      await repo.touchClient(rec.clientId, t);
      return tokens;
    },

    /**
     * 驗證 access token，回傳 SDK 的 AuthInfo；extra 帶 MCP 請求上下文需要的身分。
     * InvalidTokenError 的訊息會被 SDK 寫進 WWW-Authenticate 標頭，HTTP 標頭只能放 ASCII，所以這三則訊息必須是英文。
     */
    async verifyAccessToken(token) {
      const rec = typeof token === "string" && token.startsWith(ACCESS_PREFIX) && token.length <= 200 ? await repo.getAccessTokenByHash(sha256Hex(token)) : null;
      if (!rec) throw new InvalidTokenError("Invalid access token");
      if (rec.revokedAt) throw new InvalidTokenError("Access token has been revoked");
      if (rec.expiresAt <= now()) throw new InvalidTokenError("Access token has expired");
      if (await repo.isFamilyRevoked(rec.familyId)) throw new InvalidTokenError("Access token has been revoked");
      return {
        token,
        clientId: rec.clientId,
        scopes: [],
        expiresAt: Math.floor(rec.expiresAt.getTime() / 1000),
        resource: new URL(config.mcpResourceUrl),
        extra: { ownerAddress: rec.ownerAddress, tokenId: rec.id, familyId: rec.familyId },
      };
    },

    /** RFC 7009：撤銷權杖。access 與 refresh 都撤銷整個家族；不存在或不是這個客戶端的權杖照樣回成功，不洩漏 */
    async revokeToken(client, { token, token_type_hint: hint }) {
      const found = await findToken(token, hint);
      if (!found || found.rec.clientId !== client.client_id) return;
      await repo.revokeFamily(found.rec.familyId, now());
    },

    // ---------------------------------------------------------------------------
    // 主控台（已 SIWE 登入）使用的方法
    // ---------------------------------------------------------------------------

    /** 取得待同意的請求，供主控台顯示。找不到、已使用或已過期回 null */
    async getAuthRequestForConsole(requestId) {
      if (typeof requestId !== "string" || requestId.length > 100) return null;
      const r = await repo.getAuthRequest(requestId);
      if (!r || r.consumedAt || r.expiresAt <= now()) return null;
      const c = await repo.getClient(r.clientId);
      if (!c) return null;
      return {
        requestId: r.id,
        client: { id: c.id, name: c.clientName, nameTrusted: false, redirectHost: c.redirectHost, createdAt: c.createdAt },
        redirectUri: r.redirectUri,
        resource: r.resource,
        expiresAt: r.expiresAt,
      };
    },

    /**
     * 擁有者同意或拒絕。回傳讓瀏覽器前往的網址（含 code 或 error，state 原樣帶回）。
     * 請求只能用一次；找不到、過期、已使用都拋 InvalidRequestError。
     */
    async decide({ ownerAddress, requestId, approve, autonomous = false }) {
      if (typeof requestId !== "string" || requestId.length > 100) throw new InvalidRequestError("request 無效");
      const t = now();
      const req = await repo.consumeAuthRequest(requestId, t);
      if (!req) throw new InvalidRequestError("授權請求不存在、已使用或已過期");
      const client = await repo.getClient(req.clientId);
      if (!client) throw new InvalidRequestError("客戶端已不存在");

      const target = new URL(req.redirectUri);
      if (!approve) {
        target.searchParams.set("error", "access_denied");
        target.searchParams.set("error_description", "The resource owner denied the request");
      } else {
        const code = randomToken(CODE_PREFIX);
        await repo.createAuthCode({
          codeHash: sha256Hex(code),
          clientId: req.clientId,
          ownerAddress,
          familyId: randomId(),
          redirectUri: req.redirectUri,
          codeChallenge: req.codeChallenge,
          resource: req.resource,
          createdAt: t,
          expiresAt: new Date(t.getTime() + config.authCodeTtlSeconds * 1000),
        });
        target.searchParams.set("code", code);
        // 擁有者在同意頁勾選「允許自主付款」：存成這個 (擁有者, 客戶端) 的旗標（預設不允許）。沒有付款層就沒有這個功能，旗標忽略
        if (modes) await modes.set(ownerAddress, req.clientId, autonomous === true);
      }
      if (req.state) target.searchParams.set("state", req.state);
      // 同意也不更新 lastUsedAt（SIWE 登入不需許可）：只有成功兌換授權碼才算「用過」
      return { redirectUrl: target.href, approved: !!approve };
    },

    /**
     * 這個擁有者授權過的客戶端清單。DCR 每次重新連線都會註冊新的客戶端，自報的名稱不可信，
     * 所以回傳「redirect 的主機加建立時間」供辨識；name 只是附註。
     */
    async listClientsForOwner(ownerAddress) {
      const t = now();
      const tokens = await repo.listRefreshTokensByOwner(ownerAddress);
      const byClient = new Map();
      for (const tok of tokens) {
        const e = byClient.get(tok.clientId) || { families: new Map(), lastIssuedAt: tok.createdAt, firstIssuedAt: tok.createdAt };
        const fam = e.families.get(tok.familyId) || { active: false, revoked: true };
        if (!tok.revokedAt) fam.revoked = false;
        if (!tok.revokedAt && !tok.usedAt && tok.expiresAt > t) fam.active = true;
        e.families.set(tok.familyId, fam);
        if (tok.createdAt > e.lastIssuedAt) e.lastIssuedAt = tok.createdAt;
        if (tok.createdAt < e.firstIssuedAt) e.firstIssuedAt = tok.createdAt;
        byClient.set(tok.clientId, e);
      }
      const autonomousClients = new Set(modes ? await modes.listAutonomous(ownerAddress) : []);
      const out = [];
      for (const [clientId, e] of byClient) {
        const c = await repo.getClient(clientId);
        if (!c) continue;
        const fams = [...e.families.values()];
        const active = fams.filter((f) => f.active).length;
        const status = active > 0 ? "active" : fams.every((f) => f.revoked) ? "revoked" : "expired";
        out.push({
          id: c.id,
          redirectHost: c.redirectHost,
          name: c.clientName,
          nameTrusted: false,
          createdAt: c.createdAt,
          lastUsedAt: c.lastUsedAt,
          firstAuthorizedAt: e.firstIssuedAt,
          lastAuthorizedAt: e.lastIssuedAt,
          activeAuthorizations: active,
          status,
          autonomous: autonomousClients.has(clientId),
        });
      }
      out.sort((a, b) => b.createdAt - a.createdAt);
      return out;
    },

    /** 撤銷這個擁有者在某客戶端的全部權杖。擁有者從沒授權過這個客戶端回 null */
    async revokeClientForOwner(ownerAddress, clientId) {
      // 家族來自權杖與授權碼：授權碼還在兌換中（尚無權杖）的授權也要撤銷
      if ((await repo.listFamiliesForClientOwner(clientId, ownerAddress)).length === 0) return null;
      const revoked = await repo.revokeClientOwnerTokens(clientId, ownerAddress, now());
      // 撤銷客戶端：自主付款的旗標一併清掉（重新授權要重新同意；沒有留下可以被重用的許可）
      if (modes) await modes.clear(ownerAddress, clientId);
      return { revoked };
    },

    /**
     * 開啟或關閉某個客戶端的自主付款。擁有者從沒授權過這個客戶端回 null（404）。
     * 只有擁有者本人（主控台 Bearer）能呼叫；不需要重新授權，但關閉後立即生效（付款流程每次都讀旗標）。
     */
    async setClientAutonomous(ownerAddress, clientId, enabled) {
      if (!modes) return undefined; // 沒有付款層：沒有這個功能
      if ((await repo.listFamiliesForClientOwner(clientId, ownerAddress)).length === 0) return null;
      // 已撤銷的客戶端沒有可用的授權：不能開啟（撤銷時旗標已清掉）；關閉仍是冪等的
      if (enabled) {
        const c = (await this.listClientsForOwner(ownerAddress)).find((x) => x.id === clientId);
        if (!c || c.status === "revoked") return null;
      }
      await modes.set(ownerAddress, clientId, !!enabled);
      return { autonomous: !!enabled };
    },

    /** 清理：到期紀錄與沒在用的客戶端。refresh token 保留到它自己到期，重用偵測在那之前都有效 */
    async cleanup() {
      const t = now();
      const expired = await repo.deleteExpired(new Date(t.getTime() - 60_000));
      // 閒置 7 天、或註冊後 UNUSED_CLIENT_TTL_SECONDS 內從沒兌換過，而且沒有尚未到期的 refresh token 的客戶端（有授權在身的不會被清掉）
      const clients = await repo.deleteStaleClients(new Date(t.getTime() - STALE_CLIENT_MS), t, new Date(t.getTime() - unusedClientMs));
      // 撤銷記錄：留到所有可能受影響的權杖都過期之後
      const revokedFamilies = await repo.deleteRevokedFamilies(new Date(t.getTime() - config.refreshTokenTtlSeconds * 1000 - REVOKED_FAMILY_RETENTION_MS));
      return { expired, clients, revokedFamilies };
    },

    OAuthError,
  };
}

module.exports = { createOAuthProvider, ACCESS_PREFIX, REFRESH_PREFIX, CODE_PREFIX };
