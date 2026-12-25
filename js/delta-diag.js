'use strict';

/**
 * 增量更新诊断日志与回退原因文案（v1.8.1）
 *
 * 背景：1.7.0→1.8.0 真机增量在「解包写首个文件」阶段失败后静默回退全量安装包，
 * 应用对增量各阶段不落任何日志，现场只剩「目录已建、0 文件、无 patch-plan.json」，
 * 失败瞬间的 OS 错误文本（err.code / errno / message）无法事后取证。
 *
 * 取舍：
 * - 写独立文件 `dfl-delta.log`，不复用 `dfl-update.log`：后者由安装助手脚本在 commit 前
 *   清空重写，写在一起会把本次增量阶段的记录一起抹掉。
 * - 单行一条、键名为 ASCII，方便 grep 与人工阅读；值里换行压平、引号改单引号。
 * - 任何写日志失败都吞掉：诊断能力绝不反过来影响升级。
 * - 超过 MAX_BYTES 轮转一份 `.1`，避免长期累积。
 */

const fs = require('node:fs');
const path = require('node:path');

const LOG_NAME = 'dfl-delta.log';
const MAX_BYTES = 256 * 1024;

function pad(n, width) {
  const s = String(n);
  return s.length >= width ? s : '0'.repeat(width - s.length) + s;
}

function stamp(d) {
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1, 2) +
    '-' +
    pad(d.getDate(), 2) +
    ' ' +
    pad(d.getHours(), 2) +
    ':' +
    pad(d.getMinutes(), 2) +
    ':' +
    pad(d.getSeconds(), 2) +
    '.' +
    pad(d.getMilliseconds(), 3)
  );
}

function field(v) {
  if (v === null || v === undefined) return '""';
  let s = String(v).replace(/[\r\n]+/g, ' ');
  if (s.length > 300) s = s.slice(0, 297) + '...';
  return '"' + s.replace(/"/g, "'") + '"';
}

/**
 * 创建一个追加式诊断日志器。
 *
 * @param {string} dir 日志所在目录（通常是 updater 的 tempRoot）
 * @returns {{file:string, write:(stage:string, fields?:object)=>void}}
 */
function createDeltaLogger(dir) {
  let file = '';
  try {
    file = path.join(dir, LOG_NAME);
  } catch (_) {
    file = '';
  }
  const write = (stage, fields) => {
    if (!file) return;
    try {
      let line = stamp(new Date()) + ' ' + String(stage || 'info');
      if (fields && typeof fields === 'object') {
        for (const k of Object.keys(fields)) {
          const v = fields[k];
          if (v === undefined || v === null || v === '') continue;
          line += ' ' + k + '=' + field(v);
        }
      }
      line += '\n';
      try {
        const st = fs.statSync(file);
        if (st.size > MAX_BYTES) {
          fs.rmSync(file + '.1', { force: true });
          fs.renameSync(file, file + '.1');
        }
      } catch (_) {
        /* 文件还不存在：直接追加即可 */
      }
      fs.appendFileSync(file, line, 'utf8');
    } catch (_) {
      /* 诊断日志绝不阻断升级 */
    }
  };
  return { file, write };
}

/** reason → 用户可读中文。未知 reason 退化为通用说明，不臆造细节。 */
const REASON_TEXT = {
  'pack-missing': '更新清单缺少增量包信息',
  'full-only': '本版改动面较大',
  'runtime-changed': '程序内核版本变化',
  'missing-url': '增量包地址无效',
  'pack-manifest-parse': '增量清单格式错误',
  'pack-manifest-invalid': '增量清单缺少文件列表',
  'pack-version-mismatch': '增量清单版本不符',
  'pack-hash-mismatch': '增量包校验不符',
  'pack-extract-failed': '增量包解压失败',
  'pack-content-mismatch': '增量包内容校验失败',
  'staging-invalid': '增量包内容不完整',
  'scan-failed': '无法读取安装目录',
  'delta-too-big': '本次差异面超过安全阈值',
  'pack-fetch-failed': '读取增量清单失败',
  'delta-error': '增量更新异常',
  'delta-unavailable': '增量更新不可用',
};

/**
 * @param {string} reason stageDelta / main 回传的原因码
 * @returns {string} 界面可直接显示的中文短语
 */
function deltaReasonText(reason) {
  const r = String(reason || '');
  if (Object.prototype.hasOwnProperty.call(REASON_TEXT, r)) return REASON_TEXT[r];
  if (r.indexOf('pack-remote-') === 0) return '增量包下载超时或连接中断';
  if (r.indexOf('pack-') === 0) return '增量包下载失败';
  if (r === 'no-update') return '已是最新版本';
  return '增量更新不可用';
}

module.exports = { createDeltaLogger, deltaReasonText, LOG_NAME, MAX_BYTES, REASON_TEXT };