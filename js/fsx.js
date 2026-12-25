'use strict';

/**
 * v1.8.3：更新链路专用的文件系统实现。
 *
 * 背景（真机三次同构失败的根因）：
 * Electron 主进程里的 `fs` 被 asar 补丁接管——任何以 `.asar` 结尾的路径都被当作 asar 包处理。
 * 增量更新要把 `resources/app.asar` 写进 staging（解包）、再读它算哈希（校验、扫描安装目录），
 * 这两个动作在打了补丁的 fs 上直接抛 `Invalid package <path>`（`code`/`errno` 均为空），
 * 于是真机 1.7.0→1.8.0、1.8.0→1.8.1、1.8.1→1.8.2 都倒在「解包写首个文件」这一步，
 * 而纯 node 下的复现脚本没有补丁，永远复现不出来。
 *
 * 取舍：
 * - 用 Electron 的 `original-fs`（未打补丁的原生 fs），而不是全局 `process.noAsar = true`：
 *   后者是进程级开关，增量阶段（读 44 MB app.asar 分块哈希 + 扫描数百文件）持续较久，
 *   期间若应用其它代码动态 require 模块，会因 asar 支持被关掉而失败。
 * - 纯 node（单元测试、发布脚本 `scripts/make-pack.js`）没有 `original-fs` 模块，
 *   自动回退 `node:fs`，行为与改动前完全一致。
 */

let impl;
let isOriginal = false;
try {
  // eslint-disable-next-line node/no-missing-require
  impl = require('original-fs');
  isOriginal = true;
} catch (_) {
  impl = require('node:fs');
}

module.exports = { fs: impl, isOriginal };