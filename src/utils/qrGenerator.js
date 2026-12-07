// @ts-check
/**
 * EmvcoQr & QRGenerator — ISO/IEC 18004 (Byte Mode, ECC Level L, Versions 1-6)
 * + EMVCo TLV + CRC-16/CCITT-FALSE (BCRA Transferencias 3.0).
 * 100% Offline-First, zero-dependency, Reed-Solomon GF(256).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function polyMul(p, q) {
  const res = new Uint8Array(p.length + q.length - 1);
  for (let i = 0; i < p.length; i++) {
    for (let j = 0; j < q.length; j++) {
      res[i + j] ^= gfMul(p[i], q[j]);
    }
  }
  return res;
}

function rsGeneratorPoly(eccCount) {
  let g = new Uint8Array([1]);
  for (let i = 0; i < eccCount; i++) {
    g = polyMul(g, new Uint8Array([1, GF_EXP[i]]));
  }
  return g;
}

function rsComputeEcc(data, eccCount) {
  const gen = rsGeneratorPoly(eccCount);
  const res = new Uint8Array(data.length + eccCount);
  res.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

const VERSION_SPECS = [
  null,
  { version: 1, size: 21, dataCodewords: 19, eccPerBlock: 7, blocks: 1, align: [] },
  { version: 2, size: 25, dataCodewords: 34, eccPerBlock: 10, blocks: 1, align: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, eccPerBlock: 15, blocks: 1, align: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, eccPerBlock: 20, blocks: 1, align: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, eccPerBlock: 26, blocks: 1, align: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, eccPerBlock: 18, blocks: 2, align: [6, 34] },
  { version: 7, size: 45, dataCodewords: 156, eccPerBlock: 20, blocks: 2, align: [6, 22, 38], versionInfo: 0x07c94 },
  { version: 8, size: 49, dataCodewords: 194, eccPerBlock: 24, blocks: 2, align: [6, 24, 42], versionInfo: 0x085bc },
  { version: 9, size: 53, dataCodewords: 232, eccPerBlock: 30, blocks: 2, align: [6, 26, 46], versionInfo: 0x09a99 }
];

const FORMAT_INFO_L = [
  0x77c4, 0x72f3, 0x7daa, 0x789d,
  0x662f, 0x6318, 0x6c41, 0x6976
];

function encodeByteData(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const totalDataBits = spec.dataCodewords * 8;
  const terminatorLen = Math.min(4, totalDataBits - bits.length);
  pushBits(0, terminatorLen);

  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | bits[i + j];
    }
    codewords.push(byte);
  }

  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < spec.dataCodewords) {
    codewords.push(pads[padIdx % 2]);
    padIdx++;
  }

  const blockDataLen = Math.floor(spec.dataCodewords / spec.blocks);
  const dataBlocks = [];
  const eccBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = new Uint8Array(codewords.slice(b * blockDataLen, (b + 1) * blockDataLen));
    dataBlocks.push(slice);
    eccBlocks.push(rsComputeEcc(slice, spec.eccPerBlock));
  }

  const finalBytes = [];
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < spec.blocks; b++) finalBytes.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) finalBytes.push(eccBlocks[b][i]);
  }

  return finalBytes;
}

function createMatrix(size, versionInfo = 0) {
  const modules = Array.from({ length: size }, () => new Int8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setModule = (r, c, dark, isReserved = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    if (isReserved) reserved[r][c] = 1;
  };

  const drawFinder = (top, left) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = top + r;
        const cc = left + c;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const isBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const isCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setModule(rr, cc, inOuter && (isBorder || isCenter), true);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setModule(6, i, i % 2 === 0, true);
    setModule(i, 6, i % 2 === 0, true);
  }

  setModule(size - 8, 8, true, true);

  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = size - 8; i < size; i++) {
    reserved[8][i] = 1;
    reserved[i][8] = 1;
  }

  if (versionInfo) {
    for (let i = 0; i < 18; i++) {
      const bit = ((versionInfo >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setModule(a, b, bit, true);
      setModule(b, a, bit, true);
    }
  }

  return { modules, reserved, setModule };
}

function drawAlignment(matrix, centers) {
  if (!centers || centers.length === 0) return;
  const size = matrix.modules.length;
  for (const r of centers) {
    for (const c of centers) {
      if ((r < 9 && c < 9) || (r < 9 && c > size - 10) || (r > size - 10 && c < 9)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          matrix.setModule(r + dr, c + dc, dark, true);
        }
      }
    }
  }
}

function placeData(matrix, bytes) {
  const size = matrix.modules.length;
  const bits = [];
  for (const byte of bytes) {
    for (let i = 7; i >= 0; i--) bits.push((byte >>> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!matrix.reserved[r][c]) {
          matrix.modules[r][c] = bitIdx < bits.length ? bits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }
}

function maskCondition(maskId, r, c) {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
    case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
    case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
    default: return false;
  }
}

function applyMaskAndFormat(baseModules, reserved, maskId) {
  const size = baseModules.length;
  const m = baseModules.map((row) => Int8Array.from(row));

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!reserved[r][c] && maskCondition(maskId, r, c)) {
        m[r][c] ^= 1;
      }
    }
  }

  const fmt = FORMAT_INFO_L[maskId];
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >>> i) & 1;
    if (i < 6) m[i][8] = bit;
    else if (i < 8) m[i + 1][8] = bit;
    else m[size - 15 + i][8] = bit;

    if (i < 8) m[8][size - 1 - i] = bit;
    else if (i < 9) m[8][15 - i] = bit;
    else m[8][14 - i] = bit;
  }

  return m;
}

function penaltyScore(m) {
  const size = m.length;
  let score = 0;

  for (let r = 0; r < size; r++) {
    let runColor = m[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (m[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = m[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = m[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (m[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = m[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  return score;
}

export class QRGenerator {
  static encode(text) {
    if (!text || typeof text !== 'string') {
      throw new Error('Texto QR requerido.');
    }
    const bytes = new TextEncoder().encode(text);
    const spec = VERSION_SPECS.find((s) => s && bytes.length <= s.dataCodewords - 2);
    if (!spec) {
      throw new Error(`Contenido QR excede capacidad máxima offline (${bytes.length} bytes).`);
    }

    const codewords = encodeByteData(bytes, spec);
    const matrix = createMatrix(spec.size, spec.versionInfo || 0);
    drawAlignment(matrix, spec.align);
    placeData(matrix, codewords);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestMatrix = null;

    for (let maskId = 0; maskId < 8; maskId++) {
      const candidate = applyMaskAndFormat(matrix.modules, matrix.reserved, maskId);
      const s = penaltyScore(candidate);
      if (s < bestScore) {
        bestScore = s;
        bestMask = maskId;
        bestMatrix = candidate;
      }
    }

    return {
      version: spec.version,
      size: spec.size,
      mask: bestMask,
      matrix: bestMatrix
    };
  }

  static renderSvg(text, sizePx = 200) {
    const { size, matrix } = QRGenerator.encode(text);
    const quiet = 2;
    const total = size + quiet * 2;
    const paths = [];

    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c] === 1) {
          paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
        }
      }
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" role="img" aria-label="Código QR EMVCo BCRA generado offline" class="block bg-white"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${paths.join('')}" fill="#0f172a"/></svg>`;
  }

  static renderCanvas(canvas, text) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { size, matrix } = QRGenerator.encode(text);
    const quiet = 2;
    const total = size + quiet * 2;
    const width = canvas.width || 220;
    const height = canvas.height || width;
    const cellW = width / total;
    const cellH = height / total;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = '#0f172a';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c] === 1) {
          ctx.fillRect(
            Math.floor((c + quiet) * cellW),
            Math.floor((r + quiet) * cellH),
            Math.ceil(cellW),
            Math.ceil(cellH)
          );
        }
      }
    }
  }
}

export class EmvcoQr {
  static formatTLV(tag, value) {
    const valStr = String(value);
    const lenStr = String(valStr.length).padStart(2, '0');
    return `${tag}${lenStr}${valStr}`;
  }

  static calculateCRC16(str) {
    let crc = 0xFFFF;
    for (let c = 0; c < str.length; c++) {
      crc ^= str.charCodeAt(c) << 8;
      for (let i = 0; i < 8; i++) {
        if (crc & 0x8000) crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
        else crc = (crc << 1) & 0xFFFF;
      }
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
  }

  static buildPayload({
    aliasOrCbu,
    merchantName = 'COMERCIO ADHERIDO',
    merchantCity = 'CORDOBA',
    amountARS = 0,
    referenceId = '',
    mcc = '0000',
    guid = 'com.bcra.interoperable'
  }) {
    const cleanAlias = String(aliasOrCbu || '').trim().slice(0, 30);
    if (!cleanAlias) throw new Error('Se requiere CBU o Alias bancario');

    const amount = Math.max(0, Number(amountARS) || 0);
    const cleanName = String(merchantName || 'COMERCIO').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 22) || 'COMERCIO';
    const cleanCity = String(merchantCity || 'CORDOBA').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 15) || 'CORDOBA';
    const cleanRef = String(referenceId || `REF-${Date.now().toString(36).toUpperCase()}`)
      .replace(/[^\x20-\x7E]/g, '')
      .trim()
      .slice(0, 20);

    let payload = EmvcoQr.formatTLV('00', '01');
    payload += EmvcoQr.formatTLV('01', amount > 0 ? '12' : '11');

    const guidTlv = EmvcoQr.formatTLV('00', guid);
    const accTlv = EmvcoQr.formatTLV('01', cleanAlias);
    payload += EmvcoQr.formatTLV('26', `${guidTlv}${accTlv}`);

    payload += EmvcoQr.formatTLV('52', String(mcc || '0000').slice(0, 4).padStart(4, '0'));
    payload += EmvcoQr.formatTLV('53', '032');
    if (amount > 0) {
      payload += EmvcoQr.formatTLV('54', amount.toFixed(2));
    }
    payload += EmvcoQr.formatTLV('58', 'AR');
    payload += EmvcoQr.formatTLV('59', cleanName);
    payload += EmvcoQr.formatTLV('60', cleanCity);

    if (cleanRef) {
      const refTlv = EmvcoQr.formatTLV('05', cleanRef);
      payload += EmvcoQr.formatTLV('62', refTlv);
    }

    const forCrc = `${payload}6304`;
    const crc = EmvcoQr.calculateCRC16(forCrc);
    return {
      payload: `${forCrc}${crc}`,
      referenceId: cleanRef,
      crc
    };
  }

  static verifyPaymentStatus(referenceId) {
    return {
      referenceId,
      status: 'PENDING_MANUAL_CONFIRMATION',
      oracleConnected: false
    };
  }
}
