import crypto from 'crypto';
import {
  DetectionHistoryInput,
  DetectionHistoryStatus,
  DetectorReport,
  EvidenceIntegrityStatus,
  EvidenceItem,
  FingerprintInput,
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
export const EVIDENCE_INTEGRITY_HASH_VERSION = 1;

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`)
    .join(',')}}`;
}

export function computeSha256Hex(value: unknown): string {
  const serialized = typeof value === 'string' ? value : stableSerialize(value);
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function computeEvidenceIntegritySha256(item: EvidenceItem): string {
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
  const rawMetaVer =
    record?.metadataJson && typeof record.metadataJson.integrityHashVersion === 'number'
      ? Number(record.metadataJson.integrityHashVersion)
      : record?.integrityHashVersion !== undefined
        ? record.integrityHashVersion
        : null;

  if (options?.expectedScanId && record.scanId && options.expectedScanId !== record.scanId) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: rawMetaVer,
      integrityReason: 'Evidence scanId metadata mismatch detected.',
    };
  }

  const storedHash =
    typeof record?.integritySha256 === 'string' ? record.integritySha256.trim().toLowerCase() : '';
  if (!storedHash) {
    return {
      integrityVerified: false,
      integrityStatus: 'UNVERIFIED_MISSING_HASH',
      integrityHashVersion: rawMetaVer,
      integrityReason: 'Stored evidence integrity SHA-256 checksum is missing.',
    };
  }

  if (rawMetaVer !== null && rawMetaVer !== EVIDENCE_INTEGRITY_HASH_VERSION) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: rawMetaVer,
      integrityReason: `Unsupported evidence integrity hash version (${rawMetaVer}).`,
    };
  }

  if (!/^[a-f0-9]{64}$/.test(storedHash)) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: rawMetaVer ?? EVIDENCE_INTEGRITY_HASH_VERSION,
      integrityReason: 'Stored evidence integrity checksum format is invalid.',
    };
  }

  const computedHash = computeEvidenceIntegritySha256(record);
  if (computedHash !== storedHash) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: rawMetaVer ?? EVIDENCE_INTEGRITY_HASH_VERSION,
      integrityReason: 'Evidence payload checksum mismatch against stored SHA-256 hash.',
    };
  }

  return {
    integrityVerified: true,
    integrityStatus: 'VERIFIED',
    integrityHashVersion: rawMetaVer ?? EVIDENCE_INTEGRITY_HASH_VERSION,
  };
}

export function verifyEvidenceIntegrity(record: PersistedEvidenceRecord): boolean {
  if (!record) return false;
  return evaluateEvidenceIntegrity(record).integrityVerified;
}

function redactHostFilesystemPaths(value?: string): string | undefined {
  if (typeof value !== 'string') return value;
  // Preserve safe web/API paths like /uploads/<fileId> or /api/... while redacting OS directories
  return value
    .replace(
      /(?:\/app\/applet\/[^\s"'()]+|\/var\/[^\s"'()]+|\/tmp\/[^\s"'()]+|\/home\/[^\s"'()]+|\/Users\/[^\s"'()]+|[A-Za-z]:\\[^\s"'()]+)/g,
      '[REDACTED_PATH]'
    )
    .replace(/(?:^|\s)(\/(?:app|root|etc|usr|opt|srv|private)\/[^\s"'()]+)/g, (m) =>
      m.startsWith(' ') ? ' [REDACTED_PATH]' : '[REDACTED_PATH]'
    );
}

export function sanitizeEvidenceRecordForApi(record: PersistedEvidenceRecord): PersistedEvidenceRecord {
  const integrity = evaluateEvidenceIntegrity(record);
  const sanitizedAssetLocation =
    record.assetLocation &&
    (/^(?:\/(?!uploads\/|api\/)|[A-Za-z]:\\)/.test(record.assetLocation.trim()) ||
      record.assetLocation.includes('/tmp/') ||
      record.assetLocation.includes('/app/'))
      ? redactHostFilesystemPaths(record.assetLocation)
      : record.assetLocation;

  const sanitizedThumbUrl =
    record.frameThumbnailUrl &&
    (/^\/(?:uploads|api)\//.test(record.frameThumbnailUrl) || /^https?:\/\//i.test(record.frameThumbnailUrl))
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
    limitations: record.limitations ? redactHostFilesystemPaths(record.limitations) : undefined,
    integritySha256: record.integritySha256 || null,
    integrityHashVersion: integrity.integrityHashVersion,
    integrityVerified: integrity.integrityVerified,
    integrityStatus: integrity.integrityStatus,
    ...(integrity.integrityReason ? { integrityReason: redactHostFilesystemPaths(integrity.integrityReason) } : {}),
  };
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
    .filter((s: any) => s && Array.isArray(s.spectralProfile) && s.spectralProfile.length > 0)
    .map((s: any) => ({
      sec: Number(s.sec || 0),
      duration: Number(s.duration || 0),
      rms: Number(s.rms || 0),
      zcr: Number(s.zcr || 0),
      spectralProfile: s.spectralProfile.map((v: any) => Number(v || 0)),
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
      timestamp: Number(s.timestamp || 0),
      hGrad: String(s.hGrad),
      vGrad: String(s.vGrad),
      meanY: Number(s.meanY || 0),
      stdDevY: Number(s.stdDevY || 0),
      meanR: Number(s.meanR || 0),
      meanG: Number(s.meanG || 0),
      meanB: Number(s.meanB || 0),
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
