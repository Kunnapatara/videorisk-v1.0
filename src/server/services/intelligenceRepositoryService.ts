import crypto from 'crypto';
import {
  ChannelContextProfile,
  ChannelIntelligenceRecord,
  ChannelPatternsResponse,
  DetectionHistoryEvent,
  DetectionHistoryInput,
  DetectionHistoryStatus,
  DetectorReport,
  EvidenceIntegrityStatus,
  EvidenceItem,
  FingerprintInput,
  FingerprintIntegrityStatus,
  FingerprintRecord,
  MediaMetadata,
  PersistedEvidenceRecord,
  ReScanComparison,
  RiskReport,
  ScanJob,
  StoredAudioSignature,
  StoredVisualSignature,
} from '../../types';
import { AudioAnalysisResult } from '../pipeline/audioProcessor';
import { VideoAnalysisResult } from '../pipeline/videoProcessor';
import { policyIntelligenceEngine } from '../intelligence/policyIntelligence';

export const PIPELINE_DETECTION_PROCESSING_VERSION = '2a.1.0';
export const EVIDENCE_INTEGRITY_HASH_VERSION = 2;

function normalizeNumericForCanonical(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Object.is(value, -0) ? 0 : value;
}

export function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableSerialize(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`)
    .join(',')}}`;
}

export function computeSha256Hex(value: unknown): string {
  const serialized = typeof value === 'string' ? value : stableSerialize(value);
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function computeEvidenceIntegritySha256V1(item: EvidenceItem): string {
  const canonicalPayload = {
    id: item.id,
    scanId: item.scanId,
    domain: item.domain,
    timestampStart: Number.isFinite(item.timestampStart) ? item.timestampStart : 0,
    timestampEnd: Number.isFinite(item.timestampEnd) ? item.timestampEnd : 0,
    timestampLabel: item.timestampLabel || '',
    type: item.type || '',
    category: item.category || '',
    severity: item.severity || 'info',
    confidence: item.confidence === undefined ? null : item.confidence,
    confidenceLevel: item.confidenceLevel || 'UNKNOWN',
    uncertaintyReason: item.uncertaintyReason || 'NONE',
    evidenceStatus: item.evidenceStatus || 'OBSERVED',
    provenance: item.provenance || '',
    source: item.source || '',
    label: item.label || '',
    details: item.details || '',
  };
  return computeSha256Hex(canonicalPayload);
}

export function buildCanonicalEvidenceMetadataJson(
  item: EvidenceItem,
  integrityHashVersion: number = EVIDENCE_INTEGRITY_HASH_VERSION
): Record<string, unknown> {
  return {
    uncertaintyReason: item.uncertaintyReason || 'NONE',
    confidence:
      item.confidence === undefined || item.confidence === null
        ? null
        : normalizeNumericForCanonical(item.confidence),
    category: item.category || null,
    severity: item.severity || null,
    integrityHashVersion,
  };
}

function normalizeMetadataJsonForV2Hash(
  metadataJson: Record<string, unknown> | undefined,
  fallbackItem: EvidenceItem
): Record<string, unknown> {
  const baseMeta =
    metadataJson && typeof metadataJson === 'object' && !Array.isArray(metadataJson)
      ? { ...metadataJson }
      : buildCanonicalEvidenceMetadataJson(fallbackItem, EVIDENCE_INTEGRITY_HASH_VERSION);
  delete baseMeta.integrityHashVersion;
  return baseMeta;
}

export function computeEvidenceIntegritySha256V2(
  item: EvidenceItem,
  options?: {
    stage?: string;
    metadataJson?: Record<string, unknown>;
  }
): string {
  const itemAsPersisted = item as Partial<PersistedEvidenceRecord>;
  const resolvedStage =
    options?.stage !== undefined
      ? options.stage
      : itemAsPersisted.stage !== undefined
        ? itemAsPersisted.stage
        : deriveEvidenceStage(item);
  const resolvedMetadata = normalizeMetadataJsonForV2Hash(
    options?.metadataJson !== undefined ? options.metadataJson : itemAsPersisted.metadataJson,
    item
  );

  const canonicalPayload = {
    hashVersion: 2,
    id: item.id,
    scanId: item.scanId,
    domain: item.domain,
    stage: resolvedStage || '',
    timestampStart: normalizeNumericForCanonical(
      Number.isFinite(item.timestampStart) ? item.timestampStart : 0
    ),
    timestampEnd: normalizeNumericForCanonical(
      Number.isFinite(item.timestampEnd) ? item.timestampEnd : 0
    ),
    timestampLabel: item.timestampLabel || '',
    assetLocation: item.assetLocation ?? null,
    frameThumbnailUrl: item.frameThumbnailUrl ?? null,
    type: item.type || '',
    category: item.category || '',
    severity: item.severity || 'info',
    confidence:
      item.confidence === undefined || item.confidence === null
        ? null
        : normalizeNumericForCanonical(item.confidence),
    confidenceLevel: item.confidenceLevel || 'UNKNOWN',
    uncertaintyReason: item.uncertaintyReason || 'NONE',
    evidenceStatus: item.evidenceStatus || 'OBSERVED',
    provenance: item.provenance || '',
    source: item.source || '',
    label: item.label || '',
    details: item.details || '',
    contextualInterpretation: item.contextualInterpretation ?? null,
    limitations: item.limitations ?? null,
    recommendedAction: item.recommendedAction ?? null,
    metadataJson: resolvedMetadata,
  };
  return computeSha256Hex(canonicalPayload);
}

export function computeEvidenceIntegritySha256(
  item: EvidenceItem,
  options?: {
    stage?: string;
    metadataJson?: Record<string, unknown>;
  }
): string {
  return computeEvidenceIntegritySha256V2(item, options);
}

export interface EvidenceIntegrityEvaluation {
  integrityVerified: boolean;
  integrityStatus: EvidenceIntegrityStatus;
  integrityHashVersion: number | null;
  integrityReason?: string;
}

export function evaluateEvidenceIntegrity(
  record: Partial<PersistedEvidenceRecord> & EvidenceItem,
  options?: { expectedScanId?: string | null }
): EvidenceIntegrityEvaluation {
  const hasExplicitMetaVer =
    Boolean(record?.metadataJson) &&
    typeof record.metadataJson === 'object' &&
    !Array.isArray(record.metadataJson) &&
    'integrityHashVersion' in (record.metadataJson as Record<string, unknown>);

  const rawMetaVer: unknown = hasExplicitMetaVer
    ? (record.metadataJson as Record<string, unknown>).integrityHashVersion
    : record?.integrityHashVersion !== undefined
      ? record.integrityHashVersion
      : null;

  const numericVersion: number | null =
    rawMetaVer === null
      ? null
      : typeof rawMetaVer === 'number' && Number.isInteger(rawMetaVer)
        ? rawMetaVer
        : Number.NaN;

  if (options?.expectedScanId && record.scanId && options.expectedScanId !== record.scanId) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: Number.isFinite(numericVersion as number) ? (numericVersion as number | null) : null,
      integrityReason: 'Evidence scanId metadata mismatch detected.',
    };
  }

  const storedHash =
    typeof record?.integritySha256 === 'string' ? record.integritySha256.trim().toLowerCase() : '';
  if (!storedHash) {
    return {
      integrityVerified: false,
      integrityStatus: 'UNVERIFIED_MISSING_HASH',
      integrityHashVersion: Number.isFinite(numericVersion as number) ? (numericVersion as number | null) : null,
      integrityReason: 'Stored evidence integrity SHA-256 checksum is missing.',
    };
  }

  const isV1 = numericVersion === null || numericVersion === 1;
  const isV2 = numericVersion === 2;
  if (!isV1 && !isV2) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: Number.isFinite(numericVersion as number) ? (numericVersion as number | null) : null,
      integrityReason: `Unsupported evidence integrity hash version (${String(rawMetaVer)}).`,
    };
  }

  const resolvedVersion = isV2 ? 2 : 1;

  if (!/^[a-f0-9]{64}$/.test(storedHash)) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: resolvedVersion,
      integrityReason: 'Stored evidence integrity checksum format is invalid.',
    };
  }

  const computedHash = isV2
    ? computeEvidenceIntegritySha256V2(record, {
        stage: record.stage,
        metadataJson: record.metadataJson,
      })
    : computeEvidenceIntegritySha256V1(record);

  if (computedHash !== storedHash) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: resolvedVersion,
      integrityReason: 'Evidence payload checksum mismatch against stored SHA-256 hash.',
    };
  }

  return {
    integrityVerified: true,
    integrityStatus: 'VERIFIED',
    integrityHashVersion: resolvedVersion,
  };
}

export function verifyEvidenceIntegrity(record: PersistedEvidenceRecord): boolean {
  if (!record) return false;
  return evaluateEvidenceIntegrity(record).integrityVerified;
}

export function redactHostFilesystemPaths(value?: string): string | undefined {
  if (typeof value !== 'string') return value;
  // Preserve safe web/API paths like /uploads/<fileId>, /api/..., http(s)://... while redacting OS directories
  return value
    .replace(/file:\/\/[^\s"'()<>]+/gi, '[REDACTED_PATH]')
    .replace(/[A-Za-z]:\\[^\s"'()<>]+/g, '[REDACTED_PATH]')
    .replace(
      /(^|[\s"'(=:,\[])(\/(?:app|var|tmp|home|Users|root|etc|usr|opt|srv|private|mnt|data|workspace)(?:\/[^\s"'()<>\]\\,;]+)+\/?)/g,
      (_match, prefix: string) => `${prefix}[REDACTED_PATH]`
    );
}

export function redactHostPathsRecursive<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return (redactHostFilesystemPaths(value) ?? value) as unknown as T;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactHostPathsRecursive(item)) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    out[k] = redactHostPathsRecursive(v);
  }
  return out as T;
}

export function sanitizeErrorMessageForApi(message: unknown, fallback: string): string {
  if (typeof message !== 'string' || !message.trim()) {
    return fallback;
  }
  return redactHostFilesystemPaths(message) || fallback;
}

export function sanitizeEvidenceRecordForApi(record: PersistedEvidenceRecord): PersistedEvidenceRecord {
  // Always compute integrity on the authoritative stored record BEFORE path redaction
  const integrity = evaluateEvidenceIntegrity(record);

  const sanitizedAssetLocation =
    record.assetLocation &&
    (/^\/(?:uploads|api)\//.test(record.assetLocation.trim()) || /^https?:\/\//i.test(record.assetLocation.trim()))
      ? record.assetLocation
      : record.assetLocation
        ? redactHostFilesystemPaths(record.assetLocation)
        : undefined;

  const sanitizedThumbUrl =
    record.frameThumbnailUrl &&
    (/^\/(?:uploads|api)\//.test(record.frameThumbnailUrl.trim()) ||
      /^https?:\/\//i.test(record.frameThumbnailUrl.trim()))
      ? record.frameThumbnailUrl
      : record.frameThumbnailUrl
        ? redactHostFilesystemPaths(record.frameThumbnailUrl)
        : undefined;

  return {
    ...record,
    assetLocation: sanitizedAssetLocation,
    frameThumbnailUrl: sanitizedThumbUrl,
    label: redactHostFilesystemPaths(record.label) || record.label,
    details: redactHostFilesystemPaths(record.details) || record.details,
    provenance: redactHostFilesystemPaths(record.provenance) || record.provenance,
    contextualInterpretation: record.contextualInterpretation
      ? redactHostFilesystemPaths(record.contextualInterpretation)
      : undefined,
    limitations: record.limitations ? redactHostFilesystemPaths(record.limitations) : undefined,
    recommendedAction: record.recommendedAction
      ? redactHostFilesystemPaths(record.recommendedAction)
      : undefined,
    metadataJson: record.metadataJson
      ? redactHostPathsRecursive(record.metadataJson)
      : undefined,
    integritySha256: record.integritySha256 || null,
    integrityHashVersion: integrity.integrityHashVersion,
    integrityVerified: integrity.integrityVerified,
    integrityStatus: integrity.integrityStatus,
    ...(integrity.integrityReason ? { integrityReason: redactHostFilesystemPaths(integrity.integrityReason) } : {}),
  };
}

function sanitizeScanMediaPathField(value?: string): string | undefined {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (/^\/(?:uploads|api)\//.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const redacted = redactHostFilesystemPaths(trimmed);
  if (redacted && redacted !== trimmed) {
    return redacted;
  }
  // Any bare host OS absolute path or drive path that didn't match allowlist prefixes
  if (/^(?:\/|[A-Za-z]:\\)/.test(trimmed)) {
    return '[REDACTED_PATH]';
  }
  return trimmed;
}

export function sanitizeScanForApi(scan: ScanJob): ScanJob {
  const base = redactHostPathsRecursive(scan);
  return {
    ...base,
    videoPath: sanitizeScanMediaPathField(scan.videoPath) ?? '',
    thumbnailPath: scan.thumbnailPath !== undefined ? sanitizeScanMediaPathField(scan.thumbnailPath) : undefined,
    proxyPath: scan.proxyPath !== undefined ? sanitizeScanMediaPathField(scan.proxyPath) : undefined,
    error: scan.error !== undefined ? redactHostFilesystemPaths(scan.error) : undefined,
  };
}

export function sanitizeReportForApi(report: RiskReport): RiskReport {
  return redactHostPathsRecursive(report);
}

export function sanitizeComparisonForApi(comparison: ReScanComparison): ReScanComparison {
  return redactHostPathsRecursive(comparison);
}

export function sanitizeDetectionHistoryEventForApi(
  event: DetectionHistoryEvent
): DetectionHistoryEvent {
  return redactHostPathsRecursive(event);
}

export function sanitizeFingerprintForApi(
  record: FingerprintRecord
): FingerprintRecord {
  return redactHostPathsRecursive(record);
}

export function sanitizeChannelRecordForApi<
  T extends ChannelContextProfile | ChannelIntelligenceRecord | ChannelPatternsResponse | Record<string, any> | null
>(record: T): T {
  return redactHostPathsRecursive(record);
}

export function deriveEvidenceStage(item: EvidenceItem): string {
  const source = (item.source || '').toLowerCase();
  const prov = (item.provenance || '').toLowerCase();
  if (prov.includes('ffprobe') || source.includes('mediainfo')) {
    return 'Media inspection';
  }
  if (prov.includes('whisper') || prov.includes('audio') || source.includes('audio')) {
    return 'Audio & transcript';
  }
  if (
    prov.includes('video') ||
    prov.includes('tesseract') ||
    prov.includes('perceptual_hash') ||
    prov.includes('ocr') ||
    source.includes('video')
  ) {
    return 'Scene analysis';
  }
  if (item.domain === 'thumbnail' || source.includes('thumbnail')) {
    return 'Visual evidence';
  }
  return 'Visual evidence';
}

const SUPPORTED_FINGERPRINT_ALGO_VERSIONS: Record<
  FingerprintRecord['fingerprintType'],
  { algorithms: Set<string>; versions: Set<string> }
> = {
  media_sha256: {
    algorithms: new Set(['sha256_container_digest']),
    versions: new Set(['1.0.0']),
  },
  visual_dhash_sequence: {
    algorithms: new Set(['perceptual_hash_comparator', 'perceptual_hash_dhash_ncc']),
    versions: new Set(['1.0.0']),
  },
  audio_spectral_sequence: {
    algorithms: new Set(['subband_spectral_audio_fingerprint']),
    versions: new Set(['1.0.0', '1.1.0']),
  },
};

const CANONICAL_VISUAL_SIG_KEYS = new Set([
  'timestamp',
  'hGrad',
  'vGrad',
  'meanY',
  'stdDevY',
  'meanR',
  'meanG',
  'meanB',
]);

const CANONICAL_AUDIO_SIG_KEYS = new Set([
  'sec',
  'duration',
  'rms',
  'zcr',
  'spectralProfile',
]);

function isCanonicalVisualPayloadItem(item: unknown): item is StoredVisualSignature {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const obj = item as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CANONICAL_VISUAL_SIG_KEYS.has(key)) return false;
  }
  return (
    typeof obj.timestamp === 'number' &&
    Number.isFinite(obj.timestamp) &&
    obj.timestamp >= 0 &&
    typeof obj.hGrad === 'string' &&
    /^[a-f0-9]{4,}$/i.test(obj.hGrad) &&
    typeof obj.vGrad === 'string' &&
    /^[a-f0-9]{4,}$/i.test(obj.vGrad) &&
    typeof obj.meanY === 'number' &&
    Number.isFinite(obj.meanY) &&
    typeof obj.stdDevY === 'number' &&
    Number.isFinite(obj.stdDevY) &&
    obj.stdDevY >= 0 &&
    typeof obj.meanR === 'number' &&
    Number.isFinite(obj.meanR) &&
    typeof obj.meanG === 'number' &&
    Number.isFinite(obj.meanG) &&
    typeof obj.meanB === 'number' &&
    Number.isFinite(obj.meanB)
  );
}

function isCanonicalAudioPayloadItem(item: unknown): item is StoredAudioSignature {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const obj = item as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CANONICAL_AUDIO_SIG_KEYS.has(key)) return false;
  }
  return (
    typeof obj.sec === 'number' &&
    Number.isFinite(obj.sec) &&
    obj.sec >= 0 &&
    typeof obj.duration === 'number' &&
    Number.isFinite(obj.duration) &&
    obj.duration >= 0 &&
    typeof obj.rms === 'number' &&
    Number.isFinite(obj.rms) &&
    obj.rms >= 0 &&
    typeof obj.zcr === 'number' &&
    Number.isFinite(obj.zcr) &&
    obj.zcr >= 0 &&
    Array.isArray(obj.spectralProfile) &&
    obj.spectralProfile.length === 16 &&
    obj.spectralProfile.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
  );
}

export interface FingerprintIntegrityEvaluation {
  verified: boolean;
  status: FingerprintIntegrityStatus;
  reason?: string;
}

export function computeCanonicalFingerprintHash(
  record: Pick<FingerprintRecord, 'fingerprintType' | 'algorithm' | 'algorithmVersion' | 'payload'>
): string | null {
  if (record.fingerprintType === 'media_sha256') {
    if (!record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
      return null;
    }
    const sha = (record.payload as Record<string, unknown>).sha256;
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/i.test(sha.trim())) {
      return null;
    }
    return sha.trim().toLowerCase();
  }

  if (record.fingerprintType === 'audio_spectral_sequence') {
    if (!Array.isArray(record.payload) || record.payload.length === 0) return null;
    return computeSha256Hex({
      type: 'audio_spectral_sequence',
      algorithm: record.algorithm,
      algorithmVersion: record.algorithmVersion,
      signatures: record.payload,
    });
  }

  if (record.fingerprintType === 'visual_dhash_sequence') {
    if (!Array.isArray(record.payload) || record.payload.length === 0) return null;
    return computeSha256Hex({
      type: 'visual_dhash_sequence',
      algorithm: record.algorithm,
      algorithmVersion: record.algorithmVersion,
      signatures: record.payload,
    });
  }

  return null;
}

export function verifyFingerprintPayloadIntegrity(
  record: Partial<FingerprintRecord> | null | undefined
): FingerprintIntegrityEvaluation {
  if (!record) {
    return {
      verified: false,
      status: 'INVALID_PAYLOAD',
      reason: 'Fingerprint record is missing.',
    };
  }

  const storedHash =
    typeof record.fingerprintHash === 'string' ? record.fingerprintHash.trim().toLowerCase() : '';
  if (!storedHash) {
    return {
      verified: false,
      status: 'UNVERIFIED_MISSING_HASH',
      reason: `Fingerprint ${record.fingerprintType || 'unknown'} is missing fingerprintHash.`,
    };
  }

  if (!record.fingerprintType) {
    return {
      verified: false,
      status: 'UNSUPPORTED_VERSION',
      reason: 'Fingerprint type is missing.',
    };
  }
  const fpType = record.fingerprintType;
  const typeSpec = SUPPORTED_FINGERPRINT_ALGO_VERSIONS[fpType];
  const algorithm = typeof record.algorithm === 'string' ? record.algorithm.trim() : '';
  const algorithmVersion =
    typeof record.algorithmVersion === 'string' ? record.algorithmVersion.trim() : '';

  if (
    !typeSpec ||
    !algorithm ||
    !algorithmVersion ||
    !typeSpec.algorithms.has(algorithm) ||
    !typeSpec.versions.has(algorithmVersion)
  ) {
    return {
      verified: false,
      status: 'UNSUPPORTED_VERSION',
      reason: `Unsupported fingerprint type/algorithm/version (${fpType} / ${algorithm || 'missing'} v${algorithmVersion || 'missing'}).`,
    };
  }

  // Validate payload structure before or alongside hash check
  const payload = record.payload;
  if (fpType === 'media_sha256') {
    if (
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      Object.keys(payload).length !== 1 ||
      typeof (payload as Record<string, unknown>).sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(((payload as Record<string, unknown>).sha256 as string).trim())
    ) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: 'Fingerprint media_sha256 payload is missing, null, or malformed.',
      };
    }
    if (typeof record.signatureCount === 'number' && record.signatureCount !== 1) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: `Fingerprint media_sha256 signatureCount (${record.signatureCount}) does not match expected count 1.`,
      };
    }
  } else if (fpType === 'visual_dhash_sequence') {
    if (!Array.isArray(payload) || payload.length === 0 || !payload.every(isCanonicalVisualPayloadItem)) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: 'Fingerprint visual_dhash_sequence payload is missing, empty, or fails canonical schema validation.',
      };
    }
    if (typeof record.signatureCount === 'number' && record.signatureCount !== payload.length) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: `Fingerprint visual_dhash_sequence signatureCount (${record.signatureCount}) does not match payload length (${payload.length}).`,
      };
    }
  } else if (fpType === 'audio_spectral_sequence') {
    if (!Array.isArray(payload) || payload.length === 0 || !payload.every(isCanonicalAudioPayloadItem)) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: 'Fingerprint audio_spectral_sequence payload is missing, empty, or fails canonical schema validation.',
      };
    }
    if (typeof record.signatureCount === 'number' && record.signatureCount !== payload.length) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: `Fingerprint audio_spectral_sequence signatureCount (${record.signatureCount}) does not match payload length (${payload.length}).`,
      };
    }
  }

  if (!/^[a-f0-9]{64}$/.test(storedHash)) {
    return {
      verified: false,
      status: 'HASH_MISMATCH',
      reason: `Stored fingerprintHash for ${fpType} is malformed (expected 64-character hex SHA-256).`,
    };
  }

  const computedHash = computeCanonicalFingerprintHash({
    fingerprintType: fpType,
    algorithm,
    algorithmVersion,
    payload,
  });

  if (!computedHash || computedHash !== storedHash) {
    return {
      verified: false,
      status: 'HASH_MISMATCH',
      reason: `Fingerprint payload checksum mismatch against stored fingerprintHash for ${record.fingerprintType}.`,
    };
  }

  return {
    verified: true,
    status: 'VERIFIED',
  };
}

export function extractMediaSha256Fingerprint(
  scan: Pick<ScanJob, 'id' | 'userId'>,
  metadata?: MediaMetadata | null
): FingerprintInput | null {
  const rawSha = typeof metadata?.sha256 === 'string' ? metadata.sha256.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(rawSha)) {
    return null;
  }

  return {
    scanId: scan.id,
    userId: scan.userId,
    fingerprintType: 'media_sha256',
    algorithm: 'sha256_container_digest',
    algorithmVersion: '1.0.0',
    fingerprintHash: rawSha,
    signatureCount: 1,
    payload: { sha256: rawSha },
    provenance: 'mediaInspector.ts:sha256',
    sourceStage: 'Media inspection',
  };
}

export function extractAudioSpectralFingerprint(
  scan: Pick<ScanJob, 'id' | 'userId'>,
  audioResult?: AudioAnalysisResult | null
): FingerprintInput | null {
  if (!audioResult) return null;
  const detector: DetectorReport | undefined = audioResult.detectors?.audio_repeated_segments;
  if (!detector) return null;
  if (detector.status === 'ANALYSIS_UNAVAILABLE' || detector.status === 'NOT_ASSESSED' || detector.status === 'NOT_PROVIDED') {
    return null;
  }

  const rawSigs = detector.details?.audioSignatures;
  if (!Array.isArray(rawSigs) || rawSigs.length === 0) {
    return null;
  }

  const normalizedSigs: StoredAudioSignature[] = rawSigs
    .filter((s: any) => s && (Array.isArray(s.spectralProfile) || ArrayBuffer.isView(s.spectralProfile)) && (s.spectralProfile as ArrayLike<number>).length === 16)
    .map((s: any) => ({
      sec: Math.max(0, normalizeNumericForCanonical(Number(s.sec || 0))),
      duration: Math.max(0, normalizeNumericForCanonical(Number(s.duration || 0))),
      rms: Math.max(0, normalizeNumericForCanonical(Number(s.rms || 0))),
      zcr: Math.max(0, normalizeNumericForCanonical(Number(s.zcr || 0))),
      spectralProfile: Array.from(s.spectralProfile as ArrayLike<number>, (v: any) =>
        Math.max(0, normalizeNumericForCanonical(Number(v || 0)))
      ),
    }));

  if (normalizedSigs.length === 0) {
    return null;
  }

  const algorithm = detector.detectorName || 'subband_spectral_audio_fingerprint';
  const algorithmVersion = detector.version || '1.1.0';
  const fingerprintHash = computeSha256Hex({
    type: 'audio_spectral_sequence',
    algorithm,
    algorithmVersion,
    signatures: normalizedSigs,
  });

  return {
    scanId: scan.id,
    userId: scan.userId,
    fingerprintType: 'audio_spectral_sequence',
    algorithm,
    algorithmVersion,
    fingerprintHash,
    signatureCount: normalizedSigs.length,
    payload: normalizedSigs,
    provenance: detector.provenance
      ? `${detector.provenance.sourceFile || 'audioProcessor.ts'}:${detector.provenance.method || algorithm}`
      : `audioProcessor.ts:${algorithm}`,
    sourceStage: 'Audio & transcript',
  };
}

export function extractVisualDhashFingerprint(
  scan: Pick<ScanJob, 'id' | 'userId'>,
  videoResult?: VideoAnalysisResult | null
): FingerprintInput | null {
  if (!videoResult) return null;
  const detector: DetectorReport | undefined = videoResult.detectors?.video_repeated_footage;
  if (!detector) return null;
  if (detector.status === 'ANALYSIS_UNAVAILABLE' || detector.status === 'NOT_ASSESSED' || detector.status === 'NOT_PROVIDED') {
    return null;
  }

  const rawSigs = detector.details?.visualSignatures;
  if (!Array.isArray(rawSigs) || rawSigs.length === 0) {
    return null;
  }

  const normalizedSigs: StoredVisualSignature[] = rawSigs
    .filter((s: any) => s && typeof s.hGrad === 'string' && typeof s.vGrad === 'string')
    .map((s: any) => ({
      timestamp: Math.max(0, normalizeNumericForCanonical(Number(s.timestamp || 0))),
      hGrad: String(s.hGrad).toLowerCase(),
      vGrad: String(s.vGrad).toLowerCase(),
      meanY: normalizeNumericForCanonical(Number(s.meanY || 0)),
      stdDevY: Math.max(0, normalizeNumericForCanonical(Number(s.stdDevY || 0))),
      meanR: normalizeNumericForCanonical(Number(s.meanR || 0)),
      meanG: normalizeNumericForCanonical(Number(s.meanG || 0)),
      meanB: normalizeNumericForCanonical(Number(s.meanB || 0)),
    }));

  if (normalizedSigs.length === 0) {
    return null;
  }

  const algorithm = detector.detectorName || 'perceptual_hash_comparator';
  const algorithmVersion = detector.version || '1.0.0';
  const fingerprintHash = computeSha256Hex({
    type: 'visual_dhash_sequence',
    algorithm,
    algorithmVersion,
    signatures: normalizedSigs,
  });

  return {
    scanId: scan.id,
    userId: scan.userId,
    fingerprintType: 'visual_dhash_sequence',
    algorithm,
    algorithmVersion,
    fingerprintHash,
    signatureCount: normalizedSigs.length,
    payload: normalizedSigs,
    provenance: detector.provenance
      ? `${detector.provenance.sourceFile || 'videoProcessor.ts'}:${detector.provenance.method || algorithm}`
      : `videoProcessor.ts:${algorithm}`,
    sourceStage: 'Scene analysis',
  };
}

function makeShortKeyHash(raw: string): string {
  return crypto.createHash('sha256').update(raw.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 16);
}

function normalizeDetectionKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${cleaned || 'signal'}_${makeShortKeyHash(raw).slice(0, 8)}`;
}

function pickFingerprintForDomain(
  domain: string,
  fingerprints: FingerprintRecord[]
): string | null {
  if (!fingerprints || fingerprints.length === 0) return null;
  if (domain === 'video_audio') {
    const visual = fingerprints.find((f) => f.fingerprintType === 'visual_dhash_sequence');
    if (visual) return visual.id;
    const audio = fingerprints.find((f) => f.fingerprintType === 'audio_spectral_sequence');
    if (audio) return audio.id;
  }
  const media = fingerprints.find((f) => f.fingerprintType === 'media_sha256');
  return media ? media.id : fingerprints[0].id;
}

function pickEvidenceIdsForIssue(
  domain: string,
  category: string,
  evidence: EvidenceItem[],
  options?: { type?: string; timestampSeconds?: number }
): string[] {
  const isFailureQuery = options?.type === 'core_analyzer_unavailable';
  const domainFiltered = evidence.filter((ev) => {
    if (ev.domain !== domain) return false;
    if (!isFailureQuery && ev.type === 'core_analyzer_unavailable') return false;
    return true;
  });

  if (!category) {
    return domainFiltered.map((ev) => ev.id);
  }

  let matched = domainFiltered.filter((ev) => ev.category === category);
  if (matched.length === 0) {
    return [];
  }

  if (options?.type) {
    const typeMatched = matched.filter((ev) => ev.type === options.type);
    if (typeMatched.length > 0) {
      matched = typeMatched;
    }
  }

  if (typeof options?.timestampSeconds === 'number' && Number.isFinite(options.timestampSeconds) && matched.length > 1) {
    const ts = options.timestampSeconds;
    const overlapping = matched.filter(
      (ev) => ts >= (ev.timestampStart ?? 0) - 2 && ts <= (ev.timestampEnd ?? 0) + 2
    );
    if (overlapping.length > 0) {
      matched = overlapping;
    }
  }

  return matched.map((ev) => ev.id);
}

export function buildDetectionHistoryEventsForScan(params: {
  scan: ScanJob;
  report: RiskReport;
  evidence: EvidenceItem[];
  fingerprints: FingerprintRecord[];
  comparison?: ReScanComparison | null;
  parentReport?: RiskReport | null;
  parentScan?: ScanJob | null;
  parentFingerprints?: FingerprintRecord[];
}): DetectionHistoryInput[] {
  const { scan, report, evidence, fingerprints, comparison, parentReport, parentScan, parentFingerprints } = params;
  const detectedAt = scan.completedAt || new Date().toISOString();
  const events: DetectionHistoryInput[] = [];
  const defaultFingerprintId = pickFingerprintForDomain('video_audio', fingerprints);

  const detectorVersions = Object.entries(report.detectors || {})
    .map(([k, v]) => `${k}:${v?.version || 'unknown'}`)
    .sort()
    .join(',');
  const processingVersion = detectorVersions
    ? `${PIPELINE_DETECTION_PROCESSING_VERSION}|${detectorVersions}`
    : PIPELINE_DETECTION_PROCESSING_VERSION;

  const emitNotVerifiedCoverageEvents = () => {
    for (const [domainKey, domReport] of Object.entries(report.domainReports || {})) {
      if (
        domReport.status === 'ANALYSIS_UNAVAILABLE' ||
        domReport.status === 'INSUFFICIENT_EVIDENCE' ||
        domReport.status === 'NOT_ASSESSED'
      ) {
        const detectionKey = `coverage_${domainKey}`;
        const domEvidence = pickEvidenceIdsForIssue(domainKey, '', evidence);
        events.push({
          scanId: scan.id,
          userId: scan.userId,
          parentScanId: scan.parentScanId || null,
          comparisonScanId: comparison ? comparison.originalScanId : null,
          fingerprintId: pickFingerprintForDomain(domainKey, fingerprints),
          evidenceId: domEvidence[0] || null,
          evidenceIds: domEvidence,
          detectionType: 'verification_coverage',
          detectionKey,
          detectorName: domainKey,
          detectorStatus: domReport.status,
          resultStatus: 'NOT VERIFIED',
          processingVersion,
          verificationReason: `${domReport.domainLabel}: ${domReport.status} — ${domReport.limitations || domReport.summary}`,
          idempotencyKey: `det_hist:${scan.id}:coverage:${domainKey}`,
          details: {
            domain: domainKey,
            domainStatus: domReport.status,
            summary: domReport.summary,
          },
          detectedAt,
        });
      }
    }

    for (const [detKey, detRep] of Object.entries(report.detectors || {})) {
      if (
        detRep &&
        (detRep.status === 'ANALYSIS_UNAVAILABLE' ||
          detRep.status === 'INSUFFICIENT_EVIDENCE' ||
          detRep.status === 'NOT_ASSESSED')
      ) {
        const detectionKey = `detector_${detKey}`;
        events.push({
          scanId: scan.id,
          userId: scan.userId,
          parentScanId: scan.parentScanId || null,
          comparisonScanId: comparison ? comparison.originalScanId : null,
          fingerprintId: defaultFingerprintId,
          evidenceId: null,
          evidenceIds: [],
          detectionType: 'detector_coverage',
          detectionKey,
          detectorName: detRep.detectorName || detKey,
          detectorStatus: detRep.status,
          resultStatus: 'NOT VERIFIED',
          processingVersion: `${PIPELINE_DETECTION_PROCESSING_VERSION}|${detKey}:${detRep.version || 'unknown'}`,
          verificationReason: detRep.failureReason || detRep.limitations || `Detector ${detKey} reported ${detRep.status}`,
          idempotencyKey: `det_hist:${scan.id}:detector:${detKey}`,
          details: {
            detectorName: detRep.detectorName || detKey,
            detectorVersion: detRep.version || null,
            status: detRep.status,
          },
          detectedAt,
        });
      }
    }
  };

  if (comparison && parentReport) {
    // Re-scan with comparison: map baseline + revised issues into explicit lifecycle statuses
    const origIssues = parentReport.topIssues || [];
    const revIssues = report.topIssues || [];

    const verifyByIssueWhat = (what: string) => {
      const matchedOrig = origIssues.find((o) => o.what === what);
      if (!matchedOrig) {
        return { verifiable: false, reason: 'Baseline issue not found for resolution verification' };
      }
      return policyIntelligenceEngine.canVerifyResolution(
        matchedOrig.domain,
        parentReport,
        report,
        {
          originalScanRecord: parentScan || undefined,
          revisedScanRecord: scan,
          originalFingerprints: parentFingerprints,
          revisedFingerprints: parentFingerprints !== undefined ? fingerprints : undefined,
        },
        matchedOrig
      );
    };

    for (const resolvedWhat of comparison.resolvedIssues || []) {
      const matchedOrig = origIssues.find((o) => o.what === resolvedWhat);
      const verification = verifyByIssueWhat(resolvedWhat);
      const resultStatus: DetectionHistoryStatus = verification.verifiable ? 'Resolved' : 'NOT VERIFIED';
      const domain = matchedOrig?.domain || 'video_audio';
      const category = matchedOrig?.category || 'resolved_finding';
      const detectionKey = normalizeDetectionKey(`${domain}_${category}_${resolvedWhat}`);
      const evIds = pickEvidenceIdsForIssue(domain, category, evidence, {
        type: matchedOrig?.type,
        timestampSeconds: matchedOrig?.timestampSeconds,
      });

      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: pickFingerprintForDomain(domain, fingerprints),
        evidenceId: evIds[0] || null,
        evidenceIds: evIds,
        detectionType: category,
        detectionKey,
        detectorName: matchedOrig?.type || domain,
        detectorStatus: report.domainReports?.[domain]?.status || null,
        resultStatus,
        processingVersion,
        verificationReason: verification.verifiable
          ? 'Verified absence of prior finding in revised scan'
          : verification.reason || 'Resolution verification unavailable',
        idempotencyKey: `det_hist:${scan.id}:resolved:${makeShortKeyHash(resolvedWhat)}`,
        details: {
          what: resolvedWhat,
          where: matchedOrig?.where || null,
          mediaIdentity: comparison.mediaIdentity || null,
        },
        detectedAt,
      });
    }

    for (const remainingLabel of comparison.remainingIssues || []) {
      const matchedIssue =
        origIssues.find((o) => `${o.where}: ${o.what}` === remainingLabel) ||
        revIssues.find((r) => `${r.where}: ${r.what}` === remainingLabel);
      const domain = matchedIssue?.domain || 'video_audio';
      const category = matchedIssue?.category || 'persisting_finding';
      const evIds = pickEvidenceIdsForIssue(domain, category, evidence, {
        type: matchedIssue?.type,
        timestampSeconds: matchedIssue?.timestampSeconds,
      });
      const detectionKey = normalizeDetectionKey(`${domain}_${category}_${matchedIssue?.what || remainingLabel}`);

      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: pickFingerprintForDomain(domain, fingerprints),
        evidenceId: evIds[0] || null,
        evidenceIds: evIds,
        detectionType: category,
        detectionKey,
        detectorName: matchedIssue?.type || domain,
        detectorStatus: report.domainReports?.[domain]?.status || null,
        resultStatus: 'Still Present',
        processingVersion,
        verificationReason: 'Issue persists across baseline and revised scans',
        idempotencyKey: `det_hist:${scan.id}:still_present:${makeShortKeyHash(remainingLabel)}`,
        details: {
          label: remainingLabel,
          severity: matchedIssue?.severity || null,
          domain,
        },
        detectedAt,
      });
    }

    for (const newLabel of comparison.newIssues || []) {
      const matchedIssue = revIssues.find((r) => `${r.where}: ${r.what}` === newLabel);
      const domain = matchedIssue?.domain || 'video_audio';
      const category = matchedIssue?.category || 'new_finding';
      const evIds = pickEvidenceIdsForIssue(domain, category, evidence, {
        type: matchedIssue?.type,
        timestampSeconds: matchedIssue?.timestampSeconds,
      });
      const detectionKey = normalizeDetectionKey(`${domain}_${category}_${matchedIssue?.what || newLabel}`);

      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: pickFingerprintForDomain(domain, fingerprints),
        evidenceId: evIds[0] || null,
        evidenceIds: evIds,
        detectionType: category,
        detectionKey,
        detectorName: matchedIssue?.type || domain,
        detectorStatus: report.domainReports?.[domain]?.status || null,
        resultStatus: 'New',
        processingVersion,
        verificationReason: 'Newly detected in revised scan',
        idempotencyKey: `det_hist:${scan.id}:new:${makeShortKeyHash(newLabel)}`,
        details: {
          label: newLabel,
          severity: matchedIssue?.severity || null,
          domain,
        },
        detectedAt,
      });
    }

    for (const unverifiedLabel of comparison.notVerifiedIssues || []) {
      const detectionKey = normalizeDetectionKey(`not_verified_${unverifiedLabel}`);
      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: defaultFingerprintId,
        evidenceId: null,
        evidenceIds: [],
        detectionType: 'rescan_verification',
        detectionKey,
        detectorName: null,
        detectorStatus: 'NOT_ASSESSED',
        resultStatus: 'NOT VERIFIED',
        processingVersion,
        verificationReason: unverifiedLabel,
        idempotencyKey: `det_hist:${scan.id}:not_verified:${makeShortKeyHash(unverifiedLabel)}`,
        details: {
          summary: unverifiedLabel,
        },
        detectedAt,
      });
    }

    emitNotVerifiedCoverageEvents();
    return events;
  }

  // Baseline scan (or re-scan whose parent report is unavailable)
  for (const issue of report.topIssues || []) {
    const evIds = pickEvidenceIdsForIssue(issue.domain, issue.category, evidence, {
      type: issue.type,
      timestampSeconds: issue.timestampSeconds,
    });
    const detectionKey = normalizeDetectionKey(`${issue.domain}_${issue.category}_${issue.what}`);
    events.push({
      scanId: scan.id,
      userId: scan.userId,
      parentScanId: scan.parentScanId || null,
      comparisonScanId: null,
      fingerprintId: pickFingerprintForDomain(issue.domain, fingerprints),
      evidenceId: evIds[0] || null,
      evidenceIds: evIds,
      detectionType: issue.category,
      detectionKey,
      detectorName: issue.type || issue.domain,
      detectorStatus: report.domainReports?.[issue.domain]?.status || null,
      resultStatus: 'New',
      processingVersion,
      verificationReason: scan.parentScanId
        ? 'Parent scan report unavailable; finding recorded as observed in this scan'
        : 'Initial baseline detection',
      idempotencyKey: `det_hist:${scan.id}:issue:${makeShortKeyHash(`${issue.domain}:${issue.where}:${issue.what}`)}`,
      details: {
        what: issue.what,
        where: issue.where,
        severity: issue.severity,
        domain: issue.domain,
        timestampSeconds: issue.timestampSeconds,
      },
      detectedAt,
    });
  }

  if (scan.parentScanId && !parentReport) {
    events.push({
      scanId: scan.id,
      userId: scan.userId,
      parentScanId: scan.parentScanId,
      comparisonScanId: scan.parentScanId,
      fingerprintId: defaultFingerprintId,
      evidenceId: null,
      evidenceIds: [],
      detectionType: 'rescan_verification',
      detectionKey: 'parent_comparison_unavailable',
      detectorName: 'policyIntelligence',
      detectorStatus: 'NOT_ASSESSED',
      resultStatus: 'NOT VERIFIED',
      processingVersion,
      verificationReason: 'Baseline parent report not available; prior issue resolution cannot be verified',
      idempotencyKey: `det_hist:${scan.id}:parent_missing`,
      details: {
        parentScanId: scan.parentScanId,
      },
      detectedAt,
    });
  }

  emitNotVerifiedCoverageEvents();
  return events;
}

export function buildFailedScanDetectionHistoryEvent(
  scan: ScanJob,
  failureReason: string,
  detectorName?: string
): DetectionHistoryInput {
  return {
    scanId: scan.id,
    userId: scan.userId,
    parentScanId: scan.parentScanId || null,
    comparisonScanId: scan.parentScanId || null,
    fingerprintId: null,
    evidenceId: null,
    evidenceIds: [],
    detectionType: 'scan_execution',
    detectionKey: 'scan_pipeline_execution',
    detectorName: detectorName || 'jobOrchestrator',
    detectorStatus: 'ANALYSIS_UNAVAILABLE',
    resultStatus: 'NOT VERIFIED',
    processingVersion: PIPELINE_DETECTION_PROCESSING_VERSION,
    verificationReason: failureReason || 'Scan processing failed before verification completed',
    idempotencyKey: `det_hist:${scan.id}:scan_failed`,
    details: {
      scanStatus: 'FAILED',
      error: failureReason,
    },
    detectedAt: new Date().toISOString(),
  };
}
