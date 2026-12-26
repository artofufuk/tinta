// The few browser classes client/js/raster-engine.js needs to open a photo, for Node.js.
// A test photo is a PNG or JPEG header with a size; every photo shows the same color ramp.
const objectUrls = new Map();
URL.createObjectURL = (blob) => {
  const url = `blob:test/${objectUrls.size}`;
  objectUrls.set(url, blob);
  return url;
};
URL.revokeObjectURL = () => {};

globalThis.Image = class {
  set src(url) {
    objectUrls.get(url).arrayBuffer().then((data) => {
      const view = new DataView(data);
      this.naturalWidth = view.getUint32(16);
      this.naturalHeight = view.getUint32(20);
      this.onload();
    });
  }
};

export function ramp(width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0, p = 0; y < height; y++) {
    for (let x = 0; x < width; x++, p += 4) data.set([(x * 255) / width, (y * 255) / height, (x * 7 + y * 3) % 256, 255], p);
  }
  return data;
}

globalThis.document = {
  createElement: () => ({
    getContext: () => ({
      drawImage() {},
      getImageData: (x, y, width, height) => ({ width, height, data: ramp(width, height) }),
    }),
  }),
};

/** Bytes of a test photo: a PNG header, with a pHYs chunk when a density is given. */
export function photoFile(width, height, pixelsPerMeter = 0) {
  const file = Buffer.alloc(pixelsPerMeter ? 54 : 33);
  file.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13]);
  file.write('IHDR', 12);
  file.writeUInt32BE(width, 16);
  file.writeUInt32BE(height, 20);
  if (pixelsPerMeter) {
    file.writeUInt32BE(9, 33);
    file.write('pHYs', 37);
    file.writeUInt32BE(pixelsPerMeter, 41);
    file.writeUInt32BE(pixelsPerMeter, 45);
    file[49] = 1;
  }
  return file;
}
