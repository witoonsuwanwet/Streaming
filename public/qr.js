'use strict';
// Lightweight 100% Offline QR Code SVG Generator (Byte mode, ECC Level L, Versions 1..6 up to 134 bytes)
(function (root) {
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 256) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  }

  function rsGenPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenPoly(ecLen);
    const out = new Uint8Array(data.length + ecLen);
    out.set(data);
    for (let i = 0; i < data.length; i++) {
      const factor = out[i];
      if (factor !== 0) {
        for (let j = 0; j < gen.length; j++) {
          out[i + j] ^= gfMul(gen[j], factor);
        }
      }
    }
    return out.slice(data.length);
  }

  // [version, size, totalDataCW, ecPerBlock, blocks, alignmentCenters, versionInfo18]
  const VERSIONS = [
    null,
    [1, 21, 19, 7, 1, [], 0],
    [2, 25, 34, 10, 1, [6, 18], 0],
    [3, 29, 55, 15, 1, [6, 22], 0],
    [4, 33, 80, 20, 1, [6, 26], 0],
    [5, 37, 108, 26, 1, [6, 30], 0],
    [6, 41, 136, 18, 2, [6, 34], 0],
    [7, 45, 156, 20, 2, [6, 22, 38], 0x07c94],
    [8, 49, 194, 24, 2, [6, 24, 42], 0x085bc],
    [9, 53, 232, 30, 2, [6, 26, 46], 0x09a99],
  ];

  // Format info for ECC L (01), Mask 0 (000) -> 15-bit BCH(15,5) XOR 0x5412 = 0x77C4
  const FORMAT_L_M0 = 0x77c4;

  function encodeQR(text) {
    const bytes = new TextEncoder().encode(text);
    let spec = null;
    for (let v = 1; v < VERSIONS.length; v++) {
      if (bytes.length + 2 <= VERSIONS[v][2]) {
        spec = VERSIONS[v];
        break;
      }
    }
    if (!spec) return null;

    const [ver, size, totalData, ecPerBlock, blocks, align, verInfo] = spec;
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };

    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, 8);
    for (const b of bytes) pushBits(b, 8);
    pushBits(0, Math.min(4, totalData * 8 - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCW = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      dataCW.push(b);
    }
    const padBytes = [0xec, 0x11];
    for (let p = 0; dataCW.length < totalData; p++) dataCW.push(padBytes[p & 1]);

    // Split into blocks & interleave
    const blkSize = totalData / blocks;
    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < blocks; b++) {
      const slice = new Uint8Array(dataCW.slice(b * blkSize, (b + 1) * blkSize));
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, ecPerBlock));
    }

    const codewords = [];
    for (let i = 0; i < blkSize; i++) for (let b = 0; b < blocks; b++) codewords.push(dataBlocks[b][i]);
    for (let i = 0; i < ecPerBlock; i++) for (let b = 0; b < blocks; b++) codewords.push(ecBlocks[b][i]);

    const mat = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setMod = (r, c, dark, func = true) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mat[r][c] = dark ? 1 : 0;
      if (func) isFunc[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const dark =
            dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setMod(r, c, dark);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    for (let i = 8; i < size - 8; i++) {
      setMod(6, i, (i & 1) === 0);
      setMod(i, 6, (i & 1) === 0);
    }

    for (const r0 of align) {
      for (const c0 of align) {
        if (isFunc[r0][c0]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setMod(r0 + dr, c0 + dc, dark);
          }
        }
      }
    }

    // Reserve format areas + dark module + Version 7..9 18-bit version information blocks
    for (let i = 0; i < 9; i++) {
      if (!isFunc[8][i]) setMod(8, i, false);
      if (!isFunc[i][8]) setMod(i, 8, false);
    }
    for (let i = 0; i < 8; i++) {
      setMod(8, size - 1 - i, false);
      setMod(size - 1 - i, 8, false);
    }
    setMod(size - 8, 8, true);

    if (ver >= 7 && verInfo) {
      for (let i = 0; i < 18; i++) {
        const bit = ((verInfo >> i) & 1) === 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        setMod(a, b, bit);
        setMod(b, a, bit);
      }
    }

    // Place data bits with mask 0: (r + c) % 2 === 0
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        const r = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = right - dx;
          if (isFunc[r][c]) continue;
          let dark = false;
          if (bitIdx < totalBits) {
            dark = ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx++;
          }
          if (((r + c) & 1) === 0) dark = !dark;
          mat[r][c] = dark ? 1 : 0;
        }
      }
      upward = !upward;
    }

    // Write 15-bit format info (MSB = bit 14)
    const fmtBit = (i) => ((FORMAT_L_M0 >> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) setMod(8, i, fmtBit(14 - i));
    setMod(8, 7, fmtBit(8));
    setMod(8, 8, fmtBit(7));
    setMod(7, 8, fmtBit(6));
    for (let i = 0; i <= 5; i++) setMod(5 - i, 8, fmtBit(5 - i));

    // Copy #2: top-right horizontal (bits 0..7) and bottom-left vertical bottom-to-top (bits 14..8 per ISO/IEC 18004 Fig. 25)
    for (let i = 0; i < 8; i++) setMod(8, size - 1 - i, fmtBit(i));
    for (let i = 0; i < 7; i++) setMod(size - 1 - i, 8, fmtBit(14 - i));

    return { size, mat };
  }

  function renderQrSvg(text, px = 148) {
    const qr = encodeQR(text);
    if (!qr) return '';
    const { size, mat } = qr;
    const quiet = 4;
    const dim = size + quiet * 2;
    let paths = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (mat[r][c] === 1) {
          paths += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#ffffff"/><path d="${paths}" fill="#09090b"/></svg>`;
  }

  root.renderQrSvg = renderQrSvg;
})(typeof window !== 'undefined' ? window : globalThis);
