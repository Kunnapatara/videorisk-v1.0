import {
  PolicyIntegrityStatus,
  PolicyManifest,
  PolicyVersionRecord,
} from '../../types';
import { computeSha256Hex, stableSerialize } from './fingerprintIntegrity';
import { PolicyIntelligenceEngine } from './policyIntelligence';

export const BASELINE_POLICY_VERSION_ID = 'policy_v1.0.0';
export const POLICY_SCHEMA_VERSION = '1.0.0';
export const BASELINE_POLICY_CREATED_AT = '2026-01-01T00:00:00.000Z';

const POLICY_VERSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;

export class PolicyVersionImmutabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyVersionImmutabilityError';
    Object.setPrototypeOf(this, PolicyVersionImmutabilityError.prototype);
  }
}

export class PolicyVersionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyVersionValidationError';
    Object.setPrototypeOf(this, PolicyVersionValidationError.prototype);
  }
}

export function validatePolicyVersionId(versionId: unknown): string {
  if (typeof versionId !== 'string') {
    throw new PolicyVersionValidationError('Policy versionId must be a string.');
  }
  const trimmed = versionId.trim();
  if (!trimmed || !POLICY_VERSION_ID_REGEX.test(trimmed)) {
    throw new PolicyVersionValidationError(
      'Invalid policy versionId. Must be 2–64 characters matching ^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$.'
    );
  }
  return trimmed;
}

export function buildCanonicalBaselinePolicyManifest(options?: {
  policyVersion?: string;
  schemaVersion?: string;
  pipelineProcessingVersion?: string;
  evidenceIntegrityHashVersion?: number;
}): PolicyManifest {
  const policyVersion = options?.policyVersion
    ? validatePolicyVersionId(options.policyVersion)
    : BASELINE_POLICY_VERSION_ID;
  const schemaVersion = options?.schemaVersion?.trim() || POLICY_SCHEMA_VERSION;
  const pipelineProcessingVersion = options?.pipelineProcessingVersion?.trim() || '2a.1.0';
  const evidenceIntegrityHashVersion = options?.evidenceIntegrityHashVersion ?? 2;

  const detectorMappings: Record<string, string[]> = {};
  for (const [key, aliases] of Object.entries(PolicyIntelligenceEngine.DETECTOR_NAME_MAPPINGS)) {
    detectorMappings[key] = [...aliases];
  }

  return {
    policyVersion,
    policySchemaVersion: schemaVersion,
    authoritativeDisclaimer:
      'VideoRisk helps identify potential publishing risks using the evidence available to its analysis. ' +
      'It cannot guarantee YouTube monetization, YPP eligibility, copyright clearance, or any platform decision. ' +
      'Always review the relevant YouTube Studio checks before publishing.',
    evidenceDomains: ['video_audio', 'title', 'description_tags', 'thumbnail', 'channel_context'],
    detectorMappings,
    riskSignalDetectors: Array.from(PolicyIntelligenceEngine.RISK_SIGNAL_DETECTORS).sort(),
    versionSeparation: {
      policySchemaVersion: schemaVersion,
      pipelineProcessingVersion,
      evidenceIntegrityHashVersion,
      detectorVersionsNote:
        'Detector versions track per-analyzer algorithm versions (DetectorReport.version); ' +
        'processing version tracks detection history normalization (PIPELINE_DETECTION_PROCESSING_VERSION); ' +
        'evidence hash version tracks evidence SHA-256 canonical schema (v1/v2); ' +
        'policy version tracks immutable policy manifest rules.',
    },
    rules: {
      extendedSilenceThresholdSeconds: 6,
      silentAudioRatioThreshold: 0.9,
      titleClickbaitTriggers: [
        'how i built',
        'proof',
        'secret',
        'millionaire',
        'insane',
        'cure',
        'guaranteed',
      ],
      commercialKeywords: [
        'buy now',
        'discount code',
        'affiliate',
        'promo code',
        'use code',
      ],
      commercialDisclosureTerms: [
        'affiliate link',
        'commission',
        'sponsored',
      ],
      thumbnailMaxFileSizeBytes: 2 * 1024 * 1024,
      thumbnailStandardAspect: '16:9',
      overallRiskCriteria: {
        highWarningsMinCount: 1,
        warningsHighRiskMinCount: 3,
        reusedContentHighRiskMinRatio: 40,
        coreAnalyzerFailurePreventsLowRisk: true,
      },
      categoryScoringFormulas: {
        yppMonetization:
          'min(100, 10 + (reusedContentRatio > 25 ? 40 : reusedContentRatio > 0 ? 15 : 0) + (hasSlideshowPattern ? 20 : 0) + (yppSignalsCount * 8))',
        videoMonetization:
          'min(100, 10 + (videoAudioHighCount * 35) + (videoAudioWarningCount * 15))',
        advertiserFriendly:
          'min(100, 10 + (advertiserHighCount * 40) + (advertiserWarningCount * 20))',
        copyrightSignals:
          'min(100, 10 + (reusedContentRatio > 25 ? 30 : reusedContentRatio > 0 ? 15 : 0) + (repeatedSegmentSignalsCount * 10) + (thirdPartyFootageDeclared ? 10 : 0))',
      },
      rescanVerification: {
        requireSameMediaIdentityForUnmodifiedResolution: true,
        requireRiskSignalDetectorsNoSignalDetected: true,
        unassessedOriginalContributionRatio: null,
        unassessedTransformationScore: null,
      },
      contextAnalyzer: {
        sensitiveTerms: [
          { term: 'kill', category: 'sensitive_terms', baseSeverity: 'high', contextPermitted: ['documentary', 'news', 'gaming', 'educational'] },
          { term: 'murder', category: 'sensitive_terms', baseSeverity: 'high', contextPermitted: ['documentary', 'news', 'educational'] },
          { term: 'death', category: 'sensitive_terms', baseSeverity: 'warning', contextPermitted: ['documentary', 'news', 'educational'] },
          { term: 'war', category: 'controversial_issues', baseSeverity: 'warning', contextPermitted: ['documentary', 'news', 'educational', 'gaming'] },
          { term: 'attack', category: 'sensitive_terms', baseSeverity: 'warning', contextPermitted: ['news', 'gaming', 'educational'] },
          { term: 'guaranteed', category: 'exaggerated_guarantee', baseSeverity: 'warning', contextPermitted: [] },
          { term: '100% cure', category: 'sensational_claims', baseSeverity: 'high', contextPermitted: [] },
          { term: 'get rich quick', category: 'sensational_claims', baseSeverity: 'high', contextPermitted: [] },
          { term: 'secret trick', category: 'sensational_claims', baseSeverity: 'warning', contextPermitted: ['satire', 'commentary'] },
          { term: 'insane money', category: 'sensational_claims', baseSeverity: 'warning', contextPermitted: [] },
        ],
        inferredContexts: ['educational', 'documentary', 'commentary', 'gaming', 'satire', 'mixed'],
      },
    },
  };
}

export function serializeCanonicalPolicyManifest(manifest: PolicyManifest): string {
  return stableSerialize(manifest);
}

export function computePolicySnapshotChecksum(manifest: PolicyManifest): string {
  return computeSha256Hex(manifest);
}

export function verifyPolicyVersionIntegrity(
  record: Pick<PolicyVersionRecord, 'versionId' | 'schemaVersion' | 'manifest' | 'snapshotChecksum'>
): {
  integrityVerified: boolean;
  integrityStatus: PolicyIntegrityStatus;
  integrityReason?: string;
} {
  const stored = typeof record.snapshotChecksum === 'string' ? record.snapshotChecksum.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(stored)) {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Stored policy snapshot checksum is missing or invalid SHA-256 hex.',
    };
  }
  if (!record.manifest || typeof record.manifest !== 'object') {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Stored policy manifest payload is missing or malformed.',
    };
  }
  if (record.manifest.policyVersion !== record.versionId || record.manifest.policySchemaVersion !== record.schemaVersion) {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Policy manifest version metadata does not match persisted version record.',
    };
  }
  const computed = computePolicySnapshotChecksum(record.manifest);
  if (computed !== stored) {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Policy snapshot checksum mismatch against stored canonical manifest.',
    };
  }
  return {
    integrityVerified: true,
    integrityStatus: 'VERIFIED',
  };
}

export function buildBaselinePolicyVersionRecord(): PolicyVersionRecord {
  const manifest = buildCanonicalBaselinePolicyManifest({
    policyVersion: BASELINE_POLICY_VERSION_ID,
    schemaVersion: POLICY_SCHEMA_VERSION,
  });
  const snapshotChecksum = computePolicySnapshotChecksum(manifest);
  return {
    versionId: BASELINE_POLICY_VERSION_ID,
    schemaVersion: POLICY_SCHEMA_VERSION,
    manifest,
    snapshotChecksum,
    isActive: true,
    createdAt: BASELINE_POLICY_CREATED_AT,
    effectiveAt: BASELINE_POLICY_CREATED_AT,
    notes: 'Baseline VideoRisk policy manifest reflecting implemented local media, metadata, thumbnail, and context rules.',
    integrityVerified: true,
    integrityStatus: 'VERIFIED',
  };
}
