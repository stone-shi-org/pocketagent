/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Error Correction Level M,
 * Byte mode, Versions 1–10, up to 214 UTF-8 bytes) used by `DeviceAuthSection`
 * to render crisp inline SVG QR codes for zero-secret `pocketagent://pair` URIs.
 *
 * Kept pure and DOM-free so Vitest can verify QR matrices and SVG output directly
 * in Node without jsdom.
 */

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
}

interface VersionSpec {
  readonly version: number;
  readonly ecPerBlock: number;
  readonly groups: readonly (readonly [blocks: number, dataCodewords: number])[];
  readonly alignment: readonly number[];
}

// ISO/IEC 18004 Error Correction Level M (15% recovery), Versions 1..10.
const VERSION_SPECS_M: readonly VersionSpec[] = [
  { version: 1, ecPerBlock: 10, groups: [[1, 16]], alignment: [] },
  { version: 2, ecPerBlock: 16, groups: [[1, 28]], alignment: [6, 18] },
  { version: 3, ecPerBlock: 26, groups: [[1, 44]], alignment: [6, 22] },
  { version: 4, ecPerBlock: 18, groups: [[2, 32]], alignment: [6, 26] },
  { version: 5, ecPerBlock: 24, groups: [[2, 43]], alignment: [6, 30] },
  { version: 6, ecPerBlock: 16, groups: [[4, 27]], alignment: [6, 34] },
  { version: 7, ecPerBlock: 18, groups: [[4, 31]], alignment: [6, 22, 38] },
  { version: 8, ecPerBlock: 22, groups: [[2, 38], [2, 39]], alignment: [6, 24, 42] },
  { version: 9, ecPerBlock: 22, groups: [[3, 36], [2, 37]], alignment: [6, 26, 46] },
  { version: 10, ecPerBlock: 26, groups: [[4, 43], [1, 44]], alignment: [6, 28, 50] },
];

// GF(256) exp/log tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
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
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1]!;
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] = (rem[j] ?? 0) ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function totalDataCodewords(spec: VersionSpec): number {
  let total = 0;
  for (const [blocks, dataLen] of spec.groups) {
    total += blocks * dataLen;
  }
  return total;
}

function chooseVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS_M) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBits = totalDataCodewords(spec) * 8;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= capacityBits) {
      return spec;
    }
  }
  throw new Error(`QR payload (${byteLength} bytes) exceeds Version 10-M capacity.`);
}

function buildDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalBytes = totalDataCodewords(spec);
  const bits: number[] = [];

  const pushBits = (value: number, width: number): void => {
    for (let i = width - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + character count.
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i]!, 8);
  }

  // Terminator (up to 4 zero bits) and pad to byte boundary.
  const maxBits = totalBytes * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(totalBytes);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i + j]!;
    }
    out[byteIdx++] = b;
  }

  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalBytes) {
    out[byteIdx++] = pads[padIdx++ % 2]!;
  }
  return out;
}

function interleaveCodewords(dataCodewords: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (const [blockCount, dataLen] of spec.groups) {
    for (let b = 0; b < blockCount; b++) {
      const slice = dataCodewords.subarray(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const totalLen = dataCodewords.length + ecBlocks.length * spec.ecPerBlock;
  const out = new Uint8Array(totalLen);
  let outIdx = 0;

  for (let col = 0; col < maxDataLen; col++) {
    for (const block of dataBlocks) {
      if (col < block.length) {
        out[outIdx++] = block[col]!;
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const block of ecBlocks) {
      out[outIdx++] = block[col]!;
    }
  }
  return out;
}

function computeFormatBits(mask: number): number {
  // Error Correction Level M = 0b00.
  const data = (0b00 << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function makeMaskPredicate(mask: number): (r: number, c: number) => boolean {
  switch (mask) {
    case 0:
      return (r, c) => (r + c) % 2 === 0;
    case 1:
      return (r) => r % 2 === 0;
    case 2:
      return (_r, c) => c % 3 === 0;
    case 3:
      return (r, c) => (r + c) % 3 === 0;
    case 4:
      return (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(grid: boolean[][]): number {
  const n = grid.length;
  let score = 0;

  // Rule 1: runs of 5+ same-color modules in rows and columns.
  for (let r = 0; r < n; r++) {
    let runColor = grid[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r]![c]! === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = grid[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r]![c]! === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color.
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const color = grid[r]![c]!;
      if (
        grid[r]![c + 1]! === color &&
        grid[r + 1]![c]! === color &&
        grid[r + 1]![c + 1]! === color
      ) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side.
  const isPatternA = (get: (i: number) => boolean): boolean =>
    get(0) &&
    !get(1) &&
    get(2) &&
    get(3) &&
    get(4) &&
    !get(5) &&
    get(6) &&
    !get(7) &&
    !get(8) &&
    !get(9) &&
    !get(10);
  const isPatternB = (get: (i: number) => boolean): boolean =>
    !get(0) &&
    !get(1) &&
    !get(2) &&
    !get(3) &&
    get(4) &&
    !get(5) &&
    get(6) &&
    get(7) &&
    get(8) &&
    !get(9) &&
    get(10);

  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      const rowGet = (i: number) => grid[r]![c + i]!;
      if (isPatternA(rowGet) || isPatternB(rowGet)) score += 40;
    }
  }
  for (let c = 0; c < n; c++) {
    for (let r = 0; r <= n - 11; r++) {
      const colGet = (i: number) => grid[r + i]![c]!;
      if (isPatternA(colGet) || isPatternB(colGet)) score += 40;
    }
  }

  // Rule 4: dark/light balance.
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r]![c]!) darkCount++;
    }
  }
  const percent = (darkCount * 100) / (n * n);
  const k = Math.floor(Math.abs(percent - 50) / 5);
  score += k * 10;

  return score;
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 QR Code matrix (Level M).
 */
export function encodeQrCode(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = chooseVersion(bytes.length);
  const size = spec.version * 4 + 17;

  const dataCodewords = buildDataCodewords(bytes, spec);
  const finalCodewords = interleaveCodewords(dataCodewords, spec);

  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  const baseModules: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  const setFunction = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    isFunction[r]![c] = true;
    baseModules[r]![c] = dark;
  };

  // Finder patterns + separators (top-left, top-right, bottom-left).
  const drawFinder = (topR: number, leftC: number): void => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunction(r, c, inOuter && (onBorder || inCenter));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }

  // Alignment patterns (Versions 2+).
  const coords = spec.alignment;
  for (let i = 0; i < coords.length; i++) {
    for (let j = 0; j < coords.length; j++) {
      const cr = coords[i]!;
      const cc = coords[j]!;
      // Skip corners overlapping the 3 finder patterns.
      const isTopLeft = i === 0 && j === 0;
      const isTopRight = i === 0 && j === coords.length - 1;
      const isBottomLeft = i === coords.length - 1 && j === 0;
      if (isTopLeft || isTopRight || isBottomLeft) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunction(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info strips + fixed dark module.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunction(8, i, false);
      setFunction(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunction(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunction(size - 1 - i, 8, false);
  }
  setFunction(size - 8, 8, true);

  // Version info blocks (Versions 7+).
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunction(a, b, bit);
      setFunction(b, a, bit);
    }
  }

  // Place data + EC bits in standard right-to-left two-column zigzag.
  let bitIdx = 0;
  const totalBits = finalCodewords.length * 8;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5; // Skip vertical timing column.
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (isFunction[r]![c]) continue;
        let bit = false;
        if (bitIdx < totalBits) {
          const byteVal = finalCodewords[bitIdx >>> 3]!;
          bit = ((byteVal >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        baseModules[r]![c] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick the lowest-penalty pattern.
  let bestGrid: boolean[][] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask++) {
    const pred = makeMaskPredicate(mask);
    const candidate: boolean[][] = Array.from({ length: size }, (_, r) =>
      Array.from({ length: size }, (_, c) => {
        const raw = baseModules[r]![c]!;
        return isFunction[r]![c]! ? raw : pred(r, c) ? !raw : raw;
      }),
    );

    const fmt = computeFormatBits(mask);
    const fmtBit = (i: number): boolean => ((fmt >>> i) & 1) === 1;

    // Top-left format strip (bits 14..0).
    for (let i = 0; i <= 5; i++) candidate[8]![i] = fmtBit(14 - i);
    candidate[8]![7] = fmtBit(8);
    candidate[8]![8] = fmtBit(7);
    candidate[7]![8] = fmtBit(6);
    for (let i = 0; i <= 5; i++) candidate[5 - i]![8] = fmtBit(5 - i);

    // Bottom-left + top-right format strips.
    for (let i = 0; i <= 6; i++) candidate[size - 1 - i]![8] = fmtBit(14 - i);
    for (let i = 0; i <= 7; i++) candidate[8]![size - 8 + i] = fmtBit(7 - i);

    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    modules: bestGrid!,
  };
}

/**
 * Renders a `QrMatrix` into a compact single-`<path>` SVG geometry string
 * with a standard 4-module quiet zone (`viewBox = "0 0 (size+8) (size+8)"`).
 */
export function buildQrSvgPath(matrix: QrMatrix, quietZone = 4): {
  readonly viewBoxSize: number;
  readonly pathData: string;
} {
  const viewBoxSize = matrix.size + quietZone * 2;
  const segments: string[] = [];
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.modules[r]!;
    let c = 0;
    while (c < matrix.size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < matrix.size && row[c]) c++;
      const runLen = c - start;
      segments.push(`M${start + quietZone},${r + quietZone}h${runLen}v1h-${runLen}z`);
    }
  }
  return {
    viewBoxSize,
    pathData: segments.join(''),
  };
}
