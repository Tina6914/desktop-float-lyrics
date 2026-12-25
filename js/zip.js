'use strict';

/**
 * 极简 ZIP 读写（零第三方依赖）
 *
 * 为什么自研：增量更新要在「发布机（Node 脚本）」与「客户端主进程」两端都处理这个包，
 * 而项目 devDependencies 只有 electron 与 electron-builder——不想为了几百 KB 的包引入
 * 一个压缩库，也不想依赖安装目录里恰好有 7za.exe。
 *
 * 取舍：
 * - 写入只用 store（method 0，不压缩）：业务文件里最大的是 app.asar，本身已是压缩容器，
 *   再 deflate 收益很小；store 让发布侧实现简单、客户端解包零 CPU。
 * - 读取同时支持 store 与 deflate（method 8），以后换打包工具也能读。
 * - 文件名一律正斜杠、UTF-8（通用标志位 bit 11），中文路径不乱码。
 * - 解包时拒绝 `..`、盘符与绝对路径条目，防路径穿越。
 */

// v1.8.3：解包要往 staging 写 `resources/app.asar`，被打过 asar 补丁的 fs 会抛 `Invalid package`；
// 统一走 fsx（Electron 下取 original-fs，纯 node 下回退 node:fs）。
const { fs } = require('./fsx');
const path = require('node:path');
const zlib = require('node:zlib');

/* ---------------- CRC32 ---------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------------- 写入 ---------------- */

/**
 * 生成 ZIP（store）。
 *
 * @param {Array<{name:string, data:Buffer}>} items 条目名用正斜杠相对路径
 * @returns {Buffer}
 */
function writeZip(items) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const item of items) {
    const name = Buffer.from(String(item.name).replace(/\\/g, '/'), 'utf8');
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || '');
    const crc = crc32(data);
    const size = data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flags: UTF-8 文件名
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date（1980-01-01，固定值保证可复现）
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra length

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory header
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0x20, 38); // external attrs: 普通文件
    central.writeUInt32LE(offset, 42); // local header offset

    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([Buffer.concat(locals), centralBuf, eocd]);
}

/* ---------------- 读取 ---------------- */

function findEocd(buf) {
  const min = Math.max(0, buf.length - 0x10000 - 22);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/** 条目名安全校验：拒绝绝对路径、盘符与 `..` 段 */
function isSafeEntry(name) {
  const n = String(name || '').replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /^[a-zA-Z]:/.test(n)) return false;
  return n.split('/').every((seg) => seg !== '..');
}

/**
 * 读取 ZIP。
 *
 * @param {Buffer} buf
 * @returns {Array<{name:string, data:Buffer, method:number}>}
 * @throws 结构损坏、条目名不安全、不支持的压缩方法
 */
function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('不是有效的 zip（长度不足）');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 zip（缺少目录结尾）');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('zip 目录区越界');

  const out = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 目录项签名不符');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (!isSafeEntry(name)) throw new Error('zip 条目路径不安全：' + name);
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('zip 本地头签名不符：' + name);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (raw.length !== compSize) throw new Error('zip 数据区越界：' + name);

    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('不支持的压缩方法 ' + method + '：' + name);

    out.push({ name: name.replace(/\\/g, '/'), data, method });
  }
  return out;
}

/**
 * 解包到目录（自动建子目录）。
 *
 * @param {Buffer} buf
 * @param {string} destDir
 * @returns {Array<{name:string, size:number, path:string}>}
 */
function extractTo(buf, destDir) {
  const entries = readZip(buf);
  const written = [];
  for (const e of entries) {
    const target = path.join(destDir, e.name.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.data);
    written.push({ name: e.name, size: e.data.length, path: target });
  }
  return written;
}

module.exports = { crc32, writeZip, readZip, extractTo, isSafeEntry };