export interface DecodedGifFrame {
  canvas: HTMLCanvasElement;
  durationMs: number;
}

function readSubBlocks(bytes: Uint8Array, offset: number): { data: Uint8Array; nextOffset: number } {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const blockLen = bytes[pos++];
    if (blockLen === 0) break;
    const end = Math.min(bytes.length, pos + blockLen);
    const slice = bytes.subarray(pos, end);
    chunks.push(slice);
    total += slice.length;
    pos = end;
  }
  const out = new Uint8Array(total);
  let writePos = 0;
  for (const chunk of chunks) {
    out.set(chunk, writePos);
    writePos += chunk.length;
  }
  return { data: out, nextOffset: pos };
}

function skipSubBlocks(bytes: Uint8Array, offset: number): number {
  let pos = offset;
  while (pos < bytes.length) {
    const blockLen = bytes[pos++];
    if (blockLen === 0) break;
    pos = Math.min(bytes.length, pos + blockLen);
  }
  return pos;
}

function lzwDecode(minCodeSize: number, data: Uint8Array, pixelCount: number): Uint8Array {
  const out = new Uint8Array(pixelCount);
  if (minCodeSize < 2 || minCodeSize > 11 || data.length === 0 || pixelCount <= 0) {
    return out;
  }

  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const MAX_CODES = 4096;

  const prefix = new Int32Array(MAX_CODES);
  const suffix = new Uint8Array(MAX_CODES);
  const stack = new Uint8Array(MAX_CODES + 1);

  for (let i = 0; i < clearCode; i++) {
    prefix[i] = -1;
    suffix[i] = i;
  }

  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let nextCode = eoiCode + 1;
  let prevCode = -1;
  let firstChar = 0;

  let bitBuf = 0;
  let bitCount = 0;
  let bytePos = 0;
  let outPos = 0;

  while (outPos < pixelCount) {
    while (bitCount < codeSize && bytePos < data.length) {
      bitBuf |= data[bytePos++] << bitCount;
      bitCount += 8;
    }
    if (bitCount < codeSize) break;

    const code = bitBuf & codeMask;
    bitBuf >>= codeSize;
    bitCount -= codeSize;

    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      nextCode = eoiCode + 1;
      prevCode = -1;
      continue;
    }
    if (code === eoiCode) {
      break;
    }

    if (prevCode === -1) {
      if (code < clearCode) {
        out[outPos++] = code;
        prevCode = code;
        firstChar = code;
      }
      continue;
    }

    let inCode = code;
    let stackTop = 0;

    if (code >= nextCode) {
      if (code > nextCode) break;
      stack[stackTop++] = firstChar;
      inCode = prevCode;
    }

    while (inCode >= clearCode && stackTop < MAX_CODES) {
      stack[stackTop++] = suffix[inCode];
      inCode = prefix[inCode];
      if (inCode < 0) break;
    }
    if (inCode < 0 || inCode >= clearCode) break;

    firstChar = suffix[inCode];
    stack[stackTop++] = firstChar;

    while (stackTop > 0 && outPos < pixelCount) {
      out[outPos++] = stack[--stackTop];
    }

    if (nextCode < MAX_CODES) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstChar;
      nextCode++;
      if (nextCode === 1 << codeSize && codeSize < 12) {
        codeSize++;
        codeMask = (1 << codeSize) - 1;
      }
    }

    prevCode = code;
  }

  return out;
}

/**
 * Pure-JS GIF87a/GIF89a frame decoder fallback for browsers/WebViews
 * where WebCodecs `ImageDecoder` is unavailable (e.g. older iOS WebViews).
 */
export function decodeGifFramesFallback(
  buffer: ArrayBuffer,
  options?: { maxFrames?: number; maxDim?: number }
): DecodedGifFrame[] {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 13) return [];

  const header = String.fromCharCode(
    bytes[0],
    bytes[1],
    bytes[2],
    bytes[3],
    bytes[4],
    bytes[5]
  );
  if (header !== 'GIF87a' && header !== 'GIF89a') {
    return [];
  }

  const logicalW = bytes[6] | (bytes[7] << 8);
  const logicalH = bytes[8] | (bytes[9] << 8);
  if (logicalW <= 0 || logicalH <= 0 || logicalW > 4096 || logicalH > 4096) {
    return [];
  }

  const packed = bytes[10];
  const hasGct = (packed & 0x80) !== 0;
  const gctSize = 1 << ((packed & 0x07) + 1);
  let pos = 13;

  let gct: Uint8Array | null = null;
  if (hasGct) {
    const gctBytes = gctSize * 3;
    if (pos + gctBytes > bytes.length) return [];
    gct = bytes.subarray(pos, pos + gctBytes);
    pos += gctBytes;
  }

  interface RawFrameEntry {
    left: number;
    top: number;
    width: number;
    height: number;
    interlaced: boolean;
    colorTable: Uint8Array | null;
    minCodeSize: number;
    lzwData: Uint8Array;
    disposal: number;
    delayMs: number;
    transparentIndex: number;
  }

  const rawFrames: RawFrameEntry[] = [];
  let disposal = 0;
  let delayMs = 100;
  let transparentIndex = -1;

  while (pos < bytes.length) {
    const introducer = bytes[pos++];
    if (introducer === 0x3b) {
      // GIF Trailer
      break;
    }

    if (introducer === 0x21) {
      // Extension block
      if (pos >= bytes.length) break;
      const label = bytes[pos++];
      if (label === 0xf9 && pos + 5 < bytes.length) {
        // Graphic Control Extension
        const blockSize = bytes[pos++];
        if (blockSize === 4) {
          const gcePacked = bytes[pos];
          disposal = (gcePacked >> 2) & 0x07;
          const hasTrans = (gcePacked & 0x01) !== 0;
          const delayCs = bytes[pos + 1] | (bytes[pos + 2] << 8);
          delayMs = delayCs >= 2 ? delayCs * 10 : 100;
          transparentIndex = hasTrans ? bytes[pos + 3] : -1;
          pos += 4;
          if (pos < bytes.length && bytes[pos] === 0) pos++;
        } else {
          pos = skipSubBlocks(bytes, pos + blockSize);
        }
      } else {
        pos = skipSubBlocks(bytes, pos);
      }
      continue;
    }

    if (introducer === 0x2c) {
      // Image Descriptor
      if (pos + 9 > bytes.length) break;
      const left = bytes[pos] | (bytes[pos + 1] << 8);
      const top = bytes[pos + 2] | (bytes[pos + 3] << 8);
      const width = bytes[pos + 4] | (bytes[pos + 5] << 8);
      const height = bytes[pos + 6] | (bytes[pos + 7] << 8);
      const imgPacked = bytes[pos + 8];
      pos += 9;

      const hasLct = (imgPacked & 0x80) !== 0;
      const interlaced = (imgPacked & 0x40) !== 0;
      const lctSize = 1 << ((imgPacked & 0x07) + 1);

      let lct: Uint8Array | null = null;
      if (hasLct) {
        const lctBytes = lctSize * 3;
        if (pos + lctBytes > bytes.length) break;
        lct = bytes.subarray(pos, pos + lctBytes);
        pos += lctBytes;
      }

      if (pos >= bytes.length) break;
      const minCodeSize = bytes[pos++];
      const { data: lzwData, nextOffset } = readSubBlocks(bytes, pos);
      pos = nextOffset;

      if (width > 0 && height > 0) {
        rawFrames.push({
          left,
          top,
          width,
          height,
          interlaced,
          colorTable: lct ?? gct,
          minCodeSize,
          lzwData,
          disposal,
          delayMs,
          transparentIndex,
        });
      }

      // Reset GCE state for next frame
      disposal = 0;
      delayMs = 100;
      transparentIndex = -1;
      continue;
    }

    // Unknown byte; stop parsing safely
    break;
  }

  if (rawFrames.length === 0) return [];

  const maxFrames = options?.maxFrames ?? 60;
  const maxDim = options?.maxDim ?? 420;
  const step = Math.max(1, Math.ceil(rawFrames.length / maxFrames));
  const scale = Math.min(1, maxDim / Math.max(logicalW, logicalH));
  const outW = Math.max(1, Math.round(logicalW * scale));
  const outH = Math.max(1, Math.round(logicalH * scale));

  const compCanvas = document.createElement('canvas');
  compCanvas.width = logicalW;
  compCanvas.height = logicalH;
  const compCtx = compCanvas.getContext('2d', { willReadFrequently: true });
  if (!compCtx) return [];

  const compImageData = compCtx.createImageData(logicalW, logicalH);
  const compPixels = compImageData.data;
  let prevRestoreBackup: Uint8ClampedArray | null = null;

  const result: DecodedGifFrame[] = [];
  let accumulatedDurationMs = 0;

  for (let idx = 0; idx < rawFrames.length; idx++) {
    const rf = rawFrames[idx];

    if (rf.disposal === 3) {
      prevRestoreBackup = new Uint8ClampedArray(compPixels);
    }

    const indices = lzwDecode(rf.minCodeSize, rf.lzwData, rf.width * rf.height);
    const ct = rf.colorTable;

    if (ct) {
      const interlaceStarts = [0, 4, 2, 1];
      const interlaceSteps = [8, 8, 4, 2];
      let srcRow = 0;

      const blitRow = (destRowInPatch: number, srcRowIdx: number) => {
        const py = rf.top + destRowInPatch;
        if (py < 0 || py >= logicalH) return;
        const srcRowOffset = srcRowIdx * rf.width;
        const dstRowOffset = py * logicalW;

        for (let x = 0; x < rf.width; x++) {
          const px = rf.left + x;
          if (px < 0 || px >= logicalW) continue;
          const colorIdx = indices[srcRowOffset + x];
          if (colorIdx === rf.transparentIndex) continue;
          const ctOffset = colorIdx * 3;
          if (ctOffset + 2 >= ct.length) continue;
          const dstIdx = (dstRowOffset + px) * 4;
          compPixels[dstIdx] = ct[ctOffset];
          compPixels[dstIdx + 1] = ct[ctOffset + 1];
          compPixels[dstIdx + 2] = ct[ctOffset + 2];
          compPixels[dstIdx + 3] = 255;
        }
      };

      if (rf.interlaced) {
        for (let pass = 0; pass < 4; pass++) {
          for (let y = interlaceStarts[pass]; y < rf.height; y += interlaceSteps[pass]) {
            blitRow(y, srcRow++);
          }
        }
      } else {
        for (let y = 0; y < rf.height; y++) {
          blitRow(y, y);
        }
      }
    }

    accumulatedDurationMs += rf.delayMs;

    if (idx % step === 0) {
      compCtx.putImageData(compImageData, 0, 0);
      const frameCanvas = document.createElement('canvas');
      frameCanvas.width = outW;
      frameCanvas.height = outH;
      const fctx = frameCanvas.getContext('2d', { willReadFrequently: true });
      fctx?.drawImage(compCanvas, 0, 0, outW, outH);
      result.push({
        canvas: frameCanvas,
        durationMs: accumulatedDurationMs,
      });
      accumulatedDurationMs = 0;
    } else if (idx === rawFrames.length - 1 && result.length > 0) {
      result[result.length - 1].durationMs += accumulatedDurationMs;
      accumulatedDurationMs = 0;
    }

    // Apply disposal after rendering frame
    if (rf.disposal === 2) {
      for (let y = 0; y < rf.height; y++) {
        const py = rf.top + y;
        if (py < 0 || py >= logicalH) continue;
        const dstRowOffset = py * logicalW;
        for (let x = 0; x < rf.width; x++) {
          const px = rf.left + x;
          if (px < 0 || px >= logicalW) continue;
          const dstIdx = (dstRowOffset + px) * 4;
          compPixels[dstIdx] = 0;
          compPixels[dstIdx + 1] = 0;
          compPixels[dstIdx + 2] = 0;
          compPixels[dstIdx + 3] = 0;
        }
      }
    } else if (rf.disposal === 3 && prevRestoreBackup) {
      compPixels.set(prevRestoreBackup);
      prevRestoreBackup = null;
    }
  }

  compCanvas.width = 0;
  compCanvas.height = 0;

  return result;
}
