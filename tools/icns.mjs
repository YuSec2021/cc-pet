// 零依赖 ICNS 编码器。
//
// .icns 就是一个容器：'icns' 魔数 + 总长度，后面跟若干条目，
// 每条是 4 字节 OSType + 4 字节条目长度（含这 8 字节本身）+ 数据。
// macOS 10.7 之后，下面这些 OSType 的数据可以直接是 PNG 字节，
// 所以我们可以完全绕开 iconutil / sips。

/** OSType → 该槽位期望的像素尺寸 */
export const ICNS_SLOTS = {
  icp4: 16,
  icp5: 32,
  ic11: 32,   // 16@2x
  ic12: 64,   // 32@2x
  ic07: 128,
  ic13: 256,  // 128@2x
  ic08: 256,
  ic14: 512,  // 256@2x
  ic09: 512,
  ic10: 1024, // 512@2x
};

/**
 * @param {Record<string, Buffer>} pngs OSType → PNG 字节
 * @returns {Buffer}
 */
export function encodeICNS(pngs) {
  const entries = [];
  for (const [type, png] of Object.entries(pngs)) {
    if (type.length !== 4) throw new Error(`OSType 必须是 4 字节: ${type}`);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    entries.push(head, png);
  }
  const body = Buffer.concat(entries);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

/** 解析回来做自检：返回 [{type, size}] */
export function readICNS(buf) {
  if (buf.toString('ascii', 0, 4) !== 'icns') throw new Error('不是 ICNS');
  const total = buf.readUInt32BE(4);
  if (total !== buf.length) throw new Error(`总长度不符: 头声明 ${total}，实际 ${buf.length}`);
  const out = [];
  let off = 8;
  while (off < buf.length) {
    const type = buf.toString('ascii', off, off + 4);
    const len = buf.readUInt32BE(off + 4);
    if (len < 8 || off + len > buf.length) throw new Error(`条目 ${type} 长度非法: ${len}`);
    out.push({ type, bytes: len - 8 });
    off += len;
  }
  return out;
}
