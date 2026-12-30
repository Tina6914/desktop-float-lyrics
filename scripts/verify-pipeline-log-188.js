'use strict';

/**
 * v1.8.8 自测（N8）：pipeline.log 轮转（超过 LOG_MAX_BYTES → 备份为 .1，再写新行）。
 * 运行：node scripts/verify-pipeline-log-188.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PipelineManager, LOG_MAX_BYTES } = require('../js/pipeline');

let pass = 0;
let fail = 0;
const t = (name, ok, extra) => {
  if (ok) {
    pass += 1;
    console.log('[OK] ' + name);
  } else {
    fail += 1;
    console.log('[NG] ' + name + (extra !== undefined ? ' -> ' + extra : ''));
  }
};

t('LOG_MAX_BYTES 已导出且为 256 KB', LOG_MAX_BYTES === 256 * 1024, LOG_MAX_BYTES);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-188-plog-'));
const logPath = path.join(dir, 'pipeline.log');
const fake = { logPath };
const call = (msg) => PipelineManager.prototype.log.call(fake, 'info', msg);

/* 1) 文件不存在 → 正常创建 */
call('hello-1');
t('首次调用：文件被创建', fs.existsSync(logPath));
let body = fs.readFileSync(logPath, 'utf8');
t('首次调用：内容含标记与级别', /\[info\] hello-1/.test(body), body.slice(0, 80));

/* 2) 未超限 → 直接追加，不轮转 */
call('hello-2');
t('未超限：不产生 .1 文件', !fs.existsSync(logPath + '.1'));
body = fs.readFileSync(logPath, 'utf8');
t('未超限：两行都在同一个文件', /hello-1/.test(body) && /hello-2/.test(body));

/* 3) 超过上限 → 轮转到 .1，新文件仅新行 */
const big = LOG_MAX_BYTES + 10;
fs.writeFileSync(logPath, Buffer.alloc(big, 0x78), 'utf8'); // 'x' * (MAX+10)
fs.rmSync(logPath + '.1', { force: true });
call('after-big');
t('超限：生成 pipeline.log.1', fs.existsSync(logPath + '.1'));
t('超限：.1 恰为轮转前的旧内容（size=MAX+10）', fs.existsSync(logPath + '.1') && fs.statSync(logPath + '.1').size === big, fs.existsSync(logPath + '.1') && fs.statSync(logPath + '.1').size);
const cur = fs.readFileSync(logPath, 'utf8');
t('超限：主文件只剩新写入的这一行', /after-big/.test(cur) && cur.split('\n').filter(Boolean).length === 1, JSON.stringify(cur.slice(0, 80)));
t('超限：主文件不再含旧的填充内容', fs.statSync(logPath).size < 512);

/* 4) 已有 .1 且再次超限 → .1 被覆盖（rm + rename），不多出 .2 */
const big2 = LOG_MAX_BYTES + 20;
fs.writeFileSync(logPath, Buffer.alloc(big2, 0x79), 'utf8');
call('after-big-2');
t('再次超限：.1 被新一份旧日志替换（size=MAX+20）', fs.existsSync(logPath + '.1') && fs.statSync(logPath + '.1').size === big2, fs.statSync(logPath + '.1').size);
t('再次超限：不多留 .2', !fs.existsSync(logPath + '.2'));

/* 5) 目录里只有 .1 与当前文件两份（不累积） */
const files = fs.readdirSync(dir).filter((n) => n.indexOf('pipeline.log') === 0);
t('只保留 pipeline.log 与 pipeline.log.1 两份', files.sort().join(',') === 'pipeline.log,pipeline.log.1', files.join(','));

/* 6) 静态断言：轮转代码在 log() 内、阈值常量已定义 */
const src = fs.readFileSync(path.join(path.resolve(__dirname, '..'), 'js', 'pipeline.js'), 'utf8');
t('源码含 LOG_MAX_BYTES 定义', src.indexOf('const LOG_MAX_BYTES = 256 * 1024;') >= 0);
t('源码含 .1 的 rm+rename 轮转', src.indexOf("fs.renameSync(this.logPath, this.logPath + '.1')") >= 0 && src.indexOf("fs.rmSync(this.logPath + '.1', { force: true })") >= 0);

/* 清理 */
try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch (_) {
  /* ignore */
}

console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);