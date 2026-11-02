// src/redis/luaScripts.js
// Lua scripts（v3）
//
// v3 起 Redis 不再做任何資金運算：餘額以「帶版本的整份快照」覆寫，不做增減。
// 因此 Outbox 重放、多 worker、亂序到達都不會造成重複入帳（CR-LED-01）。

"use strict";

/**
 * 只在版本較新時覆寫帳戶快照。
 * KEYS[1] 帳戶 hash；ARGV[1] version；ARGV[2..] field, value, field, value, ...
 * 回傳 1 = 已寫入；0 = 既有版本相同或較新（略過）
 * 金額以字串保存，Lua 不對金額做數值運算；version 遠小於 2^53，tonumber 比較安全。
 */
const SET_SNAPSHOT_IF_NEWER = `
local cur = redis.call('HGET', KEYS[1], 'version')
if cur and tonumber(cur) >= tonumber(ARGV[1]) then
  return 0
end
redis.call('DEL', KEYS[1])
redis.call('HSET', KEYS[1], 'version', ARGV[1], unpack(ARGV, 2))
return 1
`;

/**
 * 固定窗口限流：原子 INCR + 首次設定 EXPIRE。
 * KEYS[1] 計數 key；ARGV[1] 窗口秒數；ARGV[2] 上限。回傳 {count, ttl, allowed}
 */
const RATE_LIMIT = `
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
 * 出金告警的滑動窗（FIX_PLAN BP-6）：加入一筆、移除窗外者、回傳窗內全部成員。多個 API 行程共享，重啟不歸零。
 * KEYS[1] sorted set；ARGV[1] 現在（毫秒）；ARGV[2] 窗口（毫秒）；ARGV[3] 成員（"毫秒:隨機:金額"）。
 * 只用於告警，不阻擋任何出金；金額由呼叫端加總（Lua 不做金額運算）。
 */
const WITHDRAW_WINDOW = `
local now = tonumber(ARGV[1])
local win = tonumber(ARGV[2])
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - win)
redis.call('PEXPIRE', KEYS[1], win)
return redis.call('ZRANGE', KEYS[1], 0, -1)
`;

function registerScripts(client) {
  client.defineCommand("setSnapshotIfNewer", { numberOfKeys: 1, lua: SET_SNAPSHOT_IF_NEWER });
  client.defineCommand("rateLimit", { numberOfKeys: 1, lua: RATE_LIMIT });
  client.defineCommand("withdrawWindow", { numberOfKeys: 1, lua: WITHDRAW_WINDOW });
}

module.exports = { registerScripts, SET_SNAPSHOT_IF_NEWER, RATE_LIMIT, WITHDRAW_WINDOW };
