// src/redis/luaScripts.js
// 所有 Lua Script 集中管理
//
// 為什麼用 Lua Script 而非 WATCH/MULTI:
//   1. Lua Script 在 Redis 伺服器端原子執行，不存在 WATCH 的樂觀鎖競態問題
//   2. 減少 client ↔ server 之間的網路往返次數
//   3. 複雜的條件判斷邏輯在 Lua 中表達更清晰

"use strict";

/**
 * 結算 Lua Script (對應 Redis_key_struct.txt F 節，第 158~187 行)
 *
 * 確保「結算」和「過期退款」不會同時發生:
 *   1. 嘗試設置冪等鎖 (SETNX)
 *   2. 確認 macaroon 鎖仍存在
 *   3. 原子性完成結算操作
 *
 * KEYS:
 *   [1] macaroon:{id}:locked          — Macaroon 圈存 Hash
 *   [2] idempotent:settle:{id}        — 結算冪等鎖
 *   [3] user:{addr}:available_balance — 使用者可用餘額
 *   [4] user:{addr}:locked_balance    — 使用者圈存總額
 *   [5] provider:{addr}:pending_balance — 供應商待結算
 *
 * ARGV:
 *   [1] maxCapAmount    — 圈存金額
 *   [2] actualAmount    — 實際扣款金額
 *   [3] refundAmount    — 退款金額 (= maxCap - actual)
 *   [4] idempotentTTL   — 冪等鎖 TTL (秒)
 */
const SETTLE_SCRIPT = `
local locked = redis.call('SETNX', KEYS[2], '1')
if locked == 0 then
  return {0, 'ALREADY_SETTLED'}
end
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))

local exists = redis.call('EXISTS', KEYS[1])
if exists == 0 then
  redis.call('DEL', KEYS[2])
  return {0, 'MACAROON_EXPIRED'}
end

redis.call('DEL', KEYS[1])
redis.call('DECRBY', KEYS[4], tonumber(ARGV[1]))
redis.call('INCRBY', KEYS[3], tonumber(ARGV[3]))
redis.call('INCRBY', KEYS[5], tonumber(ARGV[2]))
return {1, 'OK'}
`;

/**
 * 簽發憑證 Lua Script (對應 A 節，第 41~48 行)
 *
 * 原子性從 available_balance 扣款並轉移到 locked_balance。
 * 比 WATCH/MULTI 更可靠，不會因為並發寫入而重試。
 *
 * KEYS:
 *   [1] user:{addr}:available_balance
 *   [2] user:{addr}:locked_balance
 *
 * ARGV:
 *   [1] amount — 圈存金額
 *
 * 返回: {1, 'OK'} 或 {0, 'INSUFFICIENT_BALANCE'}
 */
const TRANSFER_TO_LOCKED_SCRIPT = `
local available = tonumber(redis.call('GET', KEYS[1]) or '0')
local amount = tonumber(ARGV[1])
if available < amount then
  return {0, 'INSUFFICIENT_BALANCE'}
end
redis.call('DECRBY', KEYS[1], amount)
redis.call('INCRBY', KEYS[2], amount)
return {1, 'OK'}
`;

/**
 * 圈存釋放 Lua Script
 *
 * 原子性從 locked_balance 釋放回 available_balance (過期退款時使用)。
 *
 * KEYS:
 *   [1] user:{addr}:available_balance
 *   [2] user:{addr}:locked_balance
 *
 * ARGV:
 *   [1] amount — 釋放金額
 */
const RELEASE_FROM_LOCKED_SCRIPT = `
redis.call('DECRBY', KEYS[2], tonumber(ARGV[1]))
redis.call('INCRBY', KEYS[1], tonumber(ARGV[1]))
return {1, 'OK'}
`;

/**
 * 安全釋放分散式鎖 Lua Script (對應 K 節)
 *
 * 只有持有正確 token 的呼叫者才能釋放鎖，
 * 防止 A 取得的鎖被 B 意外釋放。
 *
 * KEYS:
 *   [1] lock key
 *
 * ARGV:
 *   [1] token (UUID)
 *
 * 返回: 1 = 釋放成功, 0 = token 不符或鎖已不存在
 */
const RELEASE_LOCK_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`;

/**
 * 速率限制 Lua Script (對應 J 節)
 *
 * 原子性 INCR + 條件性 EXPIRE，避免 INCR 和 EXPIRE 之間的競態。
 *
 * KEYS:
 *   [1] ratelimit:{routeId}:{address}
 *
 * ARGV:
 *   [1] windowSeconds — 滑動窗口秒數
 *   [2] maxRequests   — 最大請求數
 *
 * 返回: {currentCount, ttlRemaining, isAllowed (1 or 0)}
 */
const RATE_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call('TTL', KEYS[1])
local allowed = 1
if count > tonumber(ARGV[2]) then
  allowed = 0
end
return {count, ttl, allowed}
`;

/**
 * 安全 DECRBY Script (防止餘額變成負數)
 *
 * KEYS:
 *   [1] 餘額 key
 *
 * ARGV:
 *   [1] 扣除金額
 *
 * 返回: {1, newBalance} 或 {0, currentBalance}
 */
const SAFE_DECRBY_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local amount = tonumber(ARGV[1])
if current < amount then
  return {0, current}
end
local newVal = redis.call('DECRBY', KEYS[1], amount)
return {1, newVal}
`;

/**
 * 向 Redis client 註冊所有自訂 Lua 命令
 * 必須在 client 初始化後呼叫一次。
 *
 * @param {import('ioredis').Redis} redis
 */
function registerScripts(redis) {
  redis.defineCommand("settle", {
    numberOfKeys: 5,
    lua: SETTLE_SCRIPT,
  });

  redis.defineCommand("transferToLocked", {
    numberOfKeys: 2,
    lua: TRANSFER_TO_LOCKED_SCRIPT,
  });

  redis.defineCommand("releaseFromLocked", {
    numberOfKeys: 2,
    lua: RELEASE_FROM_LOCKED_SCRIPT,
  });

  redis.defineCommand("releaseLock", {
    numberOfKeys: 1,
    lua: RELEASE_LOCK_SCRIPT,
  });

  redis.defineCommand("rateLimit", {
    numberOfKeys: 1,
    lua: RATE_LIMIT_SCRIPT,
  });

  redis.defineCommand("safeDecrby", {
    numberOfKeys: 1,
    lua: SAFE_DECRBY_SCRIPT,
  });
}

module.exports = {
  SETTLE_SCRIPT,
  TRANSFER_TO_LOCKED_SCRIPT,
  RELEASE_FROM_LOCKED_SCRIPT,
  RELEASE_LOCK_SCRIPT,
  RATE_LIMIT_SCRIPT,
  SAFE_DECRBY_SCRIPT,
  registerScripts,
};
