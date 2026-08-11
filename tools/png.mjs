// 零依赖 PNG 编码器（8-bit RGBA / color type 6）。
// 只用 Node 内置 zlib，避免 node-canvas 之类的原生依赖。
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/**
 * @param {number} w
 * @param {number} h
 * @param {Uint8Array} rgba  长度 = w*h*4
 * @returns {Buffer} PNG 文件字节
 */
export function encodePNG(w, h, rgba) {
  if (rgba.length !== w * h * 4) throw new Error(`rgba 长度不匹配: ${rgba.length} != ${w * h * 4}`);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type: RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // interlace

  // 每行前置 filter byte 0（None）。像素艺术色块多，zlib 已足够高效。
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    const o = y * (1 + w * 4);
    raw[o] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, o + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 读取 PNG 的 IHDR 宽高，用于校验工具（不解码像素）。 */
export function readPNGSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  if (buf.toString('ascii', 12, 16) !== 'IHDR') throw new Error('缺少 IHDR');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/**
 * 解码 8-bit RGBA PNG（color type 6，非隔行）。
 * 只支持本工具链自己产出的那一种格式 —— 够用来做剪影比对，
 * 不打算做通用解码器。
 * @returns {{w:number,h:number,data:Uint8Array}}
 */
export function decodePNG(buf) {
  const { w, h } = readPNGSize(buf);
  const depth = buf[24], colorType = buf[25], interlace = buf[28];
  if (depth !== 8 || colorType !== 6) throw new Error(`只支持 8-bit RGBA，实际 depth=${depth} colorType=${colorType}`);
  if (interlace !== 0) throw new Error('不支持隔行 PNG');

  // 收集所有 IDAT
  const parts = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') parts.push(buf.subarray(off + 8, off + 8 + len));
    if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts));

  const bpp = 4, stride = w * bpp;
  const out = new Uint8Array(w * h * bpp);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;   // 左
      const b = prev[i];                        // 上
      const c = i >= bpp ? prev[i - bpp] : 0;   // 左上
      let v = line[i];
      switch (filter) {
        case 0: break;                                    // None
        case 1: v += a; break;                            // Sub
        case 2: v += b; break;                            // Up
        case 3: v += (a + b) >> 1; break;                 // Average
        case 4: {                                         // Paeth
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default: throw new Error(`未知 filter ${filter}`);
      }
      cur[i] = v & 0xff;
    }
    out.set(cur, y * stride);
    prev = cur;
  }
  return { w, h, data: out };
}
