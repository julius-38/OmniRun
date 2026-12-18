import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GgufCompatibilityInfo, LlamaVersionInfo } from '../lib/types';
import { estimateModelVramMb } from './hardwareMatrix';

const execFileAsync = promisify(execFile);

export const MIN_RECOMMENDED_LLAMA_BUILD = 3500;

// GGUF metadata value type IDs per ggml GGUF specification
const GGUF_TYPE = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12,
} as const;

const ARCH_MIN_BUILDS: Record<string, number> = {
  llama: 2000,
  mistral: 2000,
  qwen2: 2600,
  gemma: 2500,
  gemma2: 3300,
  gemma3: 4800,
  phi3: 2800,
  deepseek2: 3400,
  qwen3: 5100,
  'command-r': 2700,
};

function inferQuantFromFilename(filename: string): string | null {
  const match =
    /(IQ[1-4]_[A-Z0-9]+|Q[2-8]_[01K](?:_[SML])?|F16|BF16|F32|TQ[12]_[0-9]+)/i.exec(filename);
  return match ? match[1].toUpperCase() : null;
}

function readGgufString(buf: Buffer, offset: number, version: number): { value: string; next: number } | null {
  let len = 0;
  let cur = offset;
  if (version === 1) {
    if (cur + 4 > buf.length) return null;
    len = buf.readUInt32LE(cur);
    cur += 4;
  } else {
    if (cur + 8 > buf.length) return null;
    const bigLen = buf.readBigUInt64LE(cur);
    if (bigLen > BigInt(1024 * 64)) return null;
    len = Number(bigLen);
    cur += 8;
  }
  if (cur + len > buf.length) return null;
  const value = buf.subarray(cur, cur + len).toString('utf8');
  return { value, next: cur + len };
}

function skipGgufValue(buf: Buffer, offset: number, valueType: number, version: number): number | null {
  switch (valueType) {
    case GGUF_TYPE.UINT8:
    case GGUF_TYPE.INT8:
    case GGUF_TYPE.BOOL:
      return offset + 1 <= buf.length ? offset + 1 : null;
    case GGUF_TYPE.UINT16:
    case GGUF_TYPE.INT16:
      return offset + 2 <= buf.length ? offset + 2 : null;
    case GGUF_TYPE.UINT32:
    case GGUF_TYPE.INT32:
    case GGUF_TYPE.FLOAT32:
      return offset + 4 <= buf.length ? offset + 4 : null;
    case GGUF_TYPE.UINT64:
    case GGUF_TYPE.INT64:
    case GGUF_TYPE.FLOAT64:
      return offset + 8 <= buf.length ? offset + 8 : null;
    case GGUF_TYPE.STRING: {
      const s = readGgufString(buf, offset, version);
      return s ? s.next : null;
    }
    case GGUF_TYPE.ARRAY: {
      if (offset + 4 > buf.length) return null;
      const elemType = buf.readUInt32LE(offset);
      let cur = offset + 4;
      let count = 0;
      if (version === 1) {
        if (cur + 4 > buf.length) return null;
        count = buf.readUInt32LE(cur);
        cur += 4;
      } else {
        if (cur + 8 > buf.length) return null;
        const bigCount = buf.readBigUInt64LE(cur);
        if (bigCount > BigInt(1024)) return null;
        count = Number(bigCount);
        cur += 8;
      }
      for (let i = 0; i < count; i++) {
        const next = skipGgufValue(buf, cur, elemType, version);
        if (next === null) return null;
        cur = next;
      }
      return cur;
    }
    default:
      return null;
  }
}

export function parseGgufHeaderBuffer(
  buf: Buffer,
  fileSizeBytes: number,
  filename: string,
  ctxSize = 4096,
  llamaBuildNumber: number | null = null
): GgufCompatibilityInfo {
  const quant = inferQuantFromFilename(filename);
  const estimatedVramMb = estimateModelVramMb(fileSizeBytes, ctxSize, -1);

  if (buf.length < 16) {
    return {
      validHeader: false,
      magic: buf.subarray(0, 4).toString('ascii'),
      ggufVersion: null,
      tensorCount: null,
      kvCount: null,
      architecture: null,
      quantization: quant,
      fileSizeBytes,
      estimatedVramMb,
      minLlamaBuild: null,
      compatible: false,
      warnings: ['File is smaller than a valid GGUF header (possibly truncated or corrupted).'],
      migrationHint: 'Delete and re-download the model file cleanly.',
    };
  }

  const magic = buf.subarray(0, 4).toString('ascii');
  if (magic !== 'GGUF') {
    const isLegacyGgml = magic === 'ggml' || magic === 'ggjt' || magic === 'ggmf';
    return {
      validHeader: false,
      magic,
      ggufVersion: null,
      tensorCount: null,
      kvCount: null,
      architecture: null,
      quantization: quant,
      fileSizeBytes,
      estimatedVramMb,
      minLlamaBuild: null,
      compatible: false,
      warnings: [
        isLegacyGgml
          ? `Legacy GGML format ("${magic}") detected; modern llama.cpp requires GGUF v2/v3.`
          : `Invalid GGUF magic header "${magic.replace(/[^\x20-\x7e]/g, '?')}".`,
      ],
      migrationHint: isLegacyGgml
        ? 'Convert the legacy weights to GGUF v3 using convert_hf_to_gguf.py or download a GGUF v3 release.'
        : 'Verify checksum and re-download from a valid GGUF repository.',
    };
  }

  const ggufVersion = buf.readUInt32LE(4);
  let tensorCount: number | null = null;
  let kvCount: number | null = null;
  let offset = 8;

  if (ggufVersion === 1) {
    tensorCount = buf.readUInt32LE(8);
    kvCount = buf.readUInt32LE(12);
    offset = 16;
  } else if (ggufVersion === 2 || ggufVersion === 3) {
    if (buf.length >= 24) {
      tensorCount = Number(buf.readBigUInt64LE(8));
      kvCount = Number(buf.readBigUInt64LE(16));
      offset = 24;
    }
  }

  let architecture: string | null = null;
  const maxKvScan = Math.min(kvCount ?? 0, 48);

  for (let i = 0; i < maxKvScan; i++) {
    const keyRes = readGgufString(buf, offset, ggufVersion);
    if (!keyRes) break;
    offset = keyRes.next;
    if (offset + 4 > buf.length) break;
    const valType = buf.readUInt32LE(offset);
    offset += 4;

    if (keyRes.value === 'general.architecture' && valType === GGUF_TYPE.STRING) {
      const valRes = readGgufString(buf, offset, ggufVersion);
      if (valRes) {
        architecture = valRes.value.toLowerCase();
        offset = valRes.next;
        continue;
      }
    }

    const nextOffset = skipGgufValue(buf, offset, valType, ggufVersion);
    if (nextOffset === null) break;
    offset = nextOffset;
  }

  const warnings: string[] = [];
  let migrationHint: string | null = null;
  let minLlamaBuild = 2000;

  if (ggufVersion === 1) {
    warnings.push('GGUF v1 is deprecated in modern llama.cpp builds.');
    migrationHint = 'Re-export or download a GGUF v3 version of this model.';
  } else if (ggufVersion > 3) {
    warnings.push(`GGUF v${ggufVersion} is newer than v3; ensure llama-server is updated.`);
    migrationHint = 'Upgrade llama.cpp to the latest release to support this GGUF format.';
    minLlamaBuild = 5200;
  }

  if (architecture && ARCH_MIN_BUILDS[architecture]) {
    minLlamaBuild = Math.max(minLlamaBuild, ARCH_MIN_BUILDS[architecture]);
  }
  if (quant && quant.startsWith('IQ')) {
    minLlamaBuild = Math.max(minLlamaBuild, 2900);
  }
  if (quant === 'BF16') {
    minLlamaBuild = Math.max(minLlamaBuild, 3100);
  }

  if (llamaBuildNumber !== null && llamaBuildNumber < minLlamaBuild) {
    warnings.push(
      `Installed llama-server build b${llamaBuildNumber} is older than required b${minLlamaBuild} for ${
        architecture || quant || 'this GGUF'
      }.`
    );
    migrationHint = `Upgrade llama.cpp to at least build b${minLlamaBuild}.`;
  }

  const compatible =
    ggufVersion >= 2 &&
    ggufVersion <= 3 &&
    (llamaBuildNumber === null || llamaBuildNumber >= minLlamaBuild);

  return {
    validHeader: true,
    magic,
    ggufVersion,
    tensorCount,
    kvCount,
    architecture,
    quantization: quant,
    fileSizeBytes,
    estimatedVramMb,
    minLlamaBuild,
    compatible,
    warnings,
    migrationHint,
  };
}

export function inspectGgufFile(
  filePath: string,
  ctxSize = 4096,
  llamaBuildNumber: number | null = null
): GgufCompatibilityInfo | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const stat = fs.statSync(filePath);
    const readLen = Math.min(stat.size, 65536);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(readLen);
    try {
      fs.readSync(fd, buf, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }
    return parseGgufHeaderBuffer(
      buf,
      stat.size,
      path.basename(filePath),
      ctxSize,
      llamaBuildNumber
    );
  } catch {
    return null;
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function verifyEd25519Signature(
  payloadUtf8: string,
  signatureEncoded: string,
  publicKeyPem: string
): boolean {
  try {
    const isHex = /^[a-fA-F0-9]{128}$/.test(signatureEncoded.trim());
    const sigBuf = Buffer.from(signatureEncoded.trim(), isHex ? 'hex' : 'base64');
    return crypto.verify(null, Buffer.from(payloadUtf8, 'utf8'), publicKeyPem, sigBuf);
  } catch {
    return false;
  }
}

export function parseLlamaVersionOutput(
  rawOutput: string,
  binaryPath: string | null
): LlamaVersionInfo {
  const clean = rawOutput.trim();
  const buildMatch = /version:\s*(\d+)\s*\(([a-f0-9]+)\)/i.exec(clean) || /\bb(\d{3,6})\b/i.exec(clean);
  const buildNumber = buildMatch ? Number(buildMatch[1]) : null;
  const commitHash = buildMatch?.[2] ?? null;

  const compatible =
    buildNumber === null ? Boolean(binaryPath) : buildNumber >= MIN_RECOMMENDED_LLAMA_BUILD;

  return {
    binaryPath,
    available: Boolean(binaryPath),
    rawVersion: clean.split('\n')[0]?.slice(0, 160) || null,
    buildNumber,
    commitHash,
    minSupportedBuild: MIN_RECOMMENDED_LLAMA_BUILD,
    compatible,
    upgradeAdvice:
      !binaryPath
        ? 'Install llama.cpp (llama-server) locally for GGUF inference.'
        : buildNumber !== null && buildNumber < MIN_RECOMMENDED_LLAMA_BUILD
        ? `Upgrade llama.cpp from b${buildNumber} to b${MIN_RECOMMENDED_LLAMA_BUILD}+ for GGUF v3, flash attention, and newer model architectures.`
        : null,
  };
}

export async function detectLlamaServerVersion(
  binaryPath: string | null
): Promise<LlamaVersionInfo> {
  if (!binaryPath) {
    return parseLlamaVersionOutput('', null);
  }
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: 3000,
    });
    return parseLlamaVersionOutput(`${stdout}\n${stderr}`, binaryPath);
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '')
        : '';
    const stdout =
      err && typeof err === 'object' && 'stdout' in err
        ? String((err as { stdout?: unknown }).stdout ?? '')
        : '';
    return parseLlamaVersionOutput(`${stdout}\n${stderr}`, binaryPath);
  }
}
