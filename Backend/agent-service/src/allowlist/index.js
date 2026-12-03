// src/allowlist/index.js
// 收款對象白名單的對外入口。
//
// 沒有環境變數：上限固定為 DEFAULT_MAX_ENTRIES_PER_OWNER（200），測試可經 createApp 的 allowlistMaxPerOwner 覆蓋。

"use strict";

const { createMemoryAllowlistStore } = require("./store");
const { createPrismaAllowlistStore } = require("./prismaStore");
const { createAllowlistRouter, DEFAULT_MAX_ENTRIES_PER_OWNER } = require("./routes");
const { KINDS, MAX_LABEL_LENGTH, AllowlistInputError, normalizeAddress, normalizeUrlHost, normalizeLabel, normalizeEntry } = require("./normalize");

module.exports = {
  createMemoryAllowlistStore,
  createPrismaAllowlistStore,
  createAllowlistRouter,
  DEFAULT_MAX_ENTRIES_PER_OWNER,
  KINDS,
  MAX_LABEL_LENGTH,
  AllowlistInputError,
  normalizeAddress,
  normalizeUrlHost,
  normalizeLabel,
  normalizeEntry,
};
