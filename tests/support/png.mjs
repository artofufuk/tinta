// Reads the 8-bit RGB and RGBA PNG files that Tinta writes
import zlib from 'node:zlib';

export function decodePNG(file) {
  const chunks = {};
  for (let p = 8, size; p < file.length; p += size + 12) {
    size = file.readUInt32BE(p);
    const type = file.toString('latin1', p + 4, p + 8);
    if (zlib.crc32) {
      const crc = zlib.crc32(file.subarray(p + 4, p + 8 + size));
      if (crc !== file.readUInt32BE(p + 8 + size)) throw new Error(`wrong CRC in ${type}`);
    }
    chunks[type] = Buffer.concat([chunks[type] ?? Buffer.alloc(0), file.subarray(p + 8, p + 8 + size)]);
  }
  const width = chunks.IHDR.readUInt32BE(0), height = chunks.IHDR.readUInt32BE(4);
  const channels = chunks.IHDR[9] === 2 ? 3 : 4;
  const raw = zlib.inflateSync(chunks.IDAT), stride = width * channels;
  const rows = Buffer.alloc(stride * height), pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const a = x >= channels ? rows[at - channels] : 0;
      const b = y > 0 ? rows[at - stride] : 0;
      const c = x >= channels && y > 0 ? rows[at - stride - channels] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      rows[at] = raw[y * (stride + 1) + 1 + x] + [0, a, b, (a + b) >> 1, paeth][filter];
      pixels[(y * width + Math.floor(x / channels)) * 4 + (x % channels)] = rows[at];
    }
  }
  return { width, height, channels, pixels, pixelsPerMeter: chunks.pHYs ? chunks.pHYs.readUInt32BE(0) : 0 };
}
