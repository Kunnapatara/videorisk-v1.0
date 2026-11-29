import {
  FingerprintRecord,
  MediaMetadata,
  StoredAudioSignature,
  StoredVisualSignature,
} from '../../types';

export type FingerprintVerificationStatus =
  | 'BYTE_IDENTICAL'
  | 'REENCODED_IDENTICAL'
  | 'VERIFIED_EDIT_ALIGNED'
  | 'SHIFTED_ALIGNED'
  | 'CROSS_MODAL_DIVERGENCE'
  | 'UNRELATED_MEDIA'
  | 'INCOMPATIBLE_VERSION'
  | 'MISSING_OR_CORRUPTED'
  | 'NOT_AVAILABLE';

export function hexToBits(hex: string): boolean[] {
  const bits: boolean[] = [];
  for (let i = 0; i < hex.length; i++) {
    const val = parseInt(hex[i], 16);
    bits.push((val & 8) !== 0);
    bits.push((val & 4) !== 0);
    bits.push((val & 2) !== 0);
    bits.push((val & 1) !== 0);
  }
  return bits;
}

export function compareFrameSignatures(
  f1: StoredVisualSignature,
  f2: StoredVisualSignature
): { isMatch: boolean; similarity: number } {
  const colorDiff =
    (Math.abs(f1.meanR - f2.meanR) +
      Math.abs(f1.meanG - f2.meanG) +
      Math.abs(f1.meanB - f2.meanB)) /
    (3 * 255);
  const colorSim = Math.max(0, 1 - colorDiff);

  const isFlat1 = f1.stdDevY < 2.5;
  const isFlat2 = f2.stdDevY < 2.5;
  if (isFlat1 || isFlat2) {
    if (isFlat1 && isFlat2) {
      const lumDiff = Math.abs(f1.meanY - f2.meanY) / 255;
      const isMatch = colorSim >= 0.95 && lumDiff <= 0.05;
      return {
        isMatch,
        similarity: isMatch
          ? parseFloat((colorSim * 0.95).toFixed(3))
          : parseFloat((colorSim * 0.5).toFixed(3)),
      };
    }
    return { isMatch: false, similarity: Math.min(colorSim, 0.6) };
  }

  const h1 = hexToBits(f1.hGrad);
  const h2 = hexToBits(f2.hGrad);
  const v1 = hexToBits(f1.vGrad);
  const v2 = hexToBits(f2.vGrad);

  let gradMatches = 0;
  const bitCount = Math.min(56, h1.length, h2.length);
  if (bitCount === 0) {
    return { isMatch: false, similarity: 0 };
  }
  for (let i = 0; i < bitCount; i++) {
    if (h1[i] === h2[i]) gradMatches++;
    if (v1[i] === v2[i]) gradMatches++;
  }
  const gradSim = gradMatches / (bitCount * 2);

  const lumDiff = Math.abs(f1.meanY - f2.meanY) / 255;
  const lumSim = Math.max(0, 1 - lumDiff);

  const similarity = parseFloat(
    (0.6 * gradSim + 0.25 * colorSim + 0.15 * lumSim).toFixed(3)
  );
  const isMatch = gradSim >= 0.88 && colorSim >= 0.8 && similarity >= 0.86;

  return { isMatch, similarity };
}

export function compareAudioChunkSignatures(
  c1: StoredAudioSignature,
  c2: StoredAudioSignature
): { isMatch: boolean; similarity: number; isSilentOrTone: boolean } {
  if (c1.rms < 50 || c2.rms < 50) {
    return { isMatch: false, similarity: 0, isSilentOrTone: true };
  }

  const p1 = c1.spectralProfile;
  const p2 = c2.spectralProfile;
  if (!p1 || !p2 || p1.length < 16 || p2.length < 16) {
    return { isMatch: false, similarity: 0, isSilentOrTone: false };
  }

  const mean1 = p1.reduce((a, b) => a + b, 0) / p1.length;
  const mean2 = p2.reduce((a, b) => a + b, 0) / p2.length;
  const var1 = p1.reduce((a, b) => a + (b - mean1) ** 2, 0) / p1.length;
  const var2 = p2.reduce((a, b) => a + (b - mean2) ** 2, 0) / p2.length;

  if (var1 < 0.0001 || var2 < 0.0001) {
    return { isMatch: false, similarity: 0, isSilentOrTone: true };
  }

  let dot = 0;
  let norm1 = 0;
  let norm2 = 0;
  for (let i = 0; i < 16; i++) {
    dot += p1[i] * p2[i];
    norm1 += p1[i] * p1[i];
    norm2 += p2[i] * p2[i];
  }

  const cosine =
    norm1 > 0 && norm2 > 0 ? dot / (Math.sqrt(norm1) * Math.sqrt(norm2)) : 0;
  const similarity = parseFloat(Math.max(0, Math.min(1, cosine)).toFixed(3));
  const isMatch = similarity >= 0.92;

  return { isMatch, similarity, isSilentOrTone: false };
}

const SUPPORTED_VISUAL_ALGORITHMS = new Set([
  'perceptual_hash_comparator',
  'perceptual_hash_dhash_ncc',
]);

const SUPPORTED_AUDIO_ALGORITHMS = new Set([
  'subband_spectral_audio_fingerprint',
]);

function extractMajorVersion(ver?: string): number | null {
  if (!ver || typeof ver !== 'string') return null;
  const trimmed = ver.trim();
  const match = trimmed.match(/^(\d+)/);
  return match ? Number(match[1]) : null;
}

function isValidVisualSignature(item: unknown): item is StoredVisualSignature {
  if (!item || typeof item !== 'object') return false;
  const v = item as StoredVisualSignature;
  return (
    typeof v.timestamp === 'number' &&
    Number.isFinite(v.timestamp) &&
    typeof v.hGrad === 'string' &&
    v.hGrad.length >= 4 &&
    typeof v.vGrad === 'string' &&
    v.vGrad.length >= 4 &&
    typeof v.meanY === 'number' &&
    Number.isFinite(v.meanY) &&
    typeof v.stdDevY === 'number' &&
    Number.isFinite(v.stdDevY)
  );
}

function isValidAudioSignature(item: unknown): item is StoredAudioSignature {
  if (!item || typeof item !== 'object') return false;
  const a = item as StoredAudioSignature;
  return (
    typeof a.sec === 'number' &&
    Number.isFinite(a.sec) &&
    typeof a.rms === 'number' &&
    Number.isFinite(a.rms) &&
    Array.isArray(a.spectralProfile) &&
    a.spectralProfile.length >= 16 &&
    a.spectralProfile.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

export interface FingerprintComparisonResult {
  status: FingerprintVerificationStatus;
  fingerprintsAvailable: boolean;
  versionCompatible: boolean;
  detectedOffsetSeconds: number;
  alignmentConfidence: number;
  visualMatchedRatio: number | null;
  audioMatchedRatio: number | null;
  visualUnchanged: boolean;
  audioUnchanged: boolean;
  crossModalDisagreement: boolean;
  summary: string;
  incompatibleReason?: string;
  origVisualSigs: StoredVisualSignature[];
  revVisualSigs: StoredVisualSignature[];
  origAudioSigs: StoredAudioSignature[];
  revAudioSigs: StoredAudioSignature[];
}

function pickLatestFingerprint(
  records: FingerprintRecord[] | undefined,
  type: FingerprintRecord['fingerprintType']
): FingerprintRecord | undefined {
  if (!records || records.length === 0) return undefined;
  const matches = records.filter((r) => r.fingerprintType === type);
  return matches.length > 0 ? matches[matches.length - 1] : undefined;
}

function estimateBestTemporalOffset(
  origVisual: StoredVisualSignature[],
  revVisual: StoredVisualSignature[],
  origAudio: StoredAudioSignature[],
  revAudio: StoredAudioSignature[]
): { offsetSeconds: number; score: number } {
  const candidates = new Set<number>([0]);

  for (const ov of origVisual) {
    for (const rv of revVisual) {
      if (compareFrameSignatures(ov, rv).isMatch) {
        candidates.add(Math.round((rv.timestamp - ov.timestamp) * 2) / 2);
      }
    }
  }

  for (const oa of origAudio) {
    for (const ra of revAudio) {
      if (compareAudioChunkSignatures(oa, ra).isMatch) {
        candidates.add(Math.round((ra.sec - oa.sec) * 2) / 2);
      }
    }
  }

  let bestOffset = 0;
  let bestScore = -1;

  for (const cand of candidates) {
    let score = 0;
    const usedRevV = new Set<number>();
    for (const ov of origVisual) {
      const targetT = ov.timestamp + cand;
      let bestSim = 0;
      let bestIdx = -1;
      for (let i = 0; i < revVisual.length; i++) {
        if (usedRevV.has(i)) continue;
        if (Math.abs(revVisual[i].timestamp - targetT) <= 2.5) {
          const cmp = compareFrameSignatures(ov, revVisual[i]);
          if (cmp.isMatch && cmp.similarity > bestSim) {
            bestSim = cmp.similarity;
            bestIdx = i;
          }
        }
      }
      if (bestIdx >= 0) {
        usedRevV.add(bestIdx);
        score += 1 + bestSim;
      }
    }

    const usedRevA = new Set<number>();
    for (const oa of origAudio) {
      if (oa.rms < 50) continue;
      const targetS = oa.sec + cand;
      let bestSim = 0;
      let bestIdx = -1;
      for (let i = 0; i < revAudio.length; i++) {
        if (usedRevA.has(i)) continue;
        if (Math.abs(revAudio[i].sec - targetS) <= 2.5) {
          const cmp = compareAudioChunkSignatures(oa, revAudio[i]);
          if (cmp.isMatch && cmp.similarity > bestSim) {
            bestSim = cmp.similarity;
            bestIdx = i;
          }
        }
      }
      if (bestIdx >= 0) {
        usedRevA.add(bestIdx);
        score += 1 + bestSim;
      }
    }

    // Slight preference for smaller absolute shift / zero offset on exact ties
    const tieAdjusted = score - Math.abs(cand) * 0.0001;
    if (tieAdjusted > bestScore) {
      bestScore = tieAdjusted;
      bestOffset = cand;
    }
  }

  return { offsetSeconds: bestOffset, score: Math.max(0, bestScore) };
}

function computeAlignedVisualMatchRatio(
  origVisual: StoredVisualSignature[],
  revVisual: StoredVisualSignature[],
  offsetSeconds: number
): { matchedRatio: number; matchedCount: number; comparableCount: number } {
  if (origVisual.length === 0 || revVisual.length === 0) {
    return { matchedRatio: 0, matchedCount: 0, comparableCount: 0 };
  }
  const usedRev = new Set<number>();
  let matchedCount = 0;

  for (const ov of origVisual) {
    const expectedT = ov.timestamp + offsetSeconds;
    let bestIdx = -1;
    let bestSim = 0;
    for (let i = 0; i < revVisual.length; i++) {
      if (usedRev.has(i)) continue;
      if (Math.abs(revVisual[i].timestamp - expectedT) <= 2.5) {
        const cmp = compareFrameSignatures(ov, revVisual[i]);
        if (cmp.isMatch && cmp.similarity > bestSim) {
          bestSim = cmp.similarity;
          bestIdx = i;
        }
      }
    }
    if (bestIdx >= 0) {
      usedRev.add(bestIdx);
      matchedCount++;
    }
  }

  const denom = Math.max(1, Math.min(origVisual.length, revVisual.length));
  return {
    matchedRatio: parseFloat((matchedCount / denom).toFixed(3)),
    matchedCount,
    comparableCount: denom,
  };
}

function computeAlignedAudioMatchRatio(
  origAudio: StoredAudioSignature[],
  revAudio: StoredAudioSignature[],
  offsetSeconds: number
): { matchedRatio: number; matchedCount: number; comparableCount: number; allSilentOrTone: boolean } {
  if (origAudio.length === 0 || revAudio.length === 0) {
    return { matchedRatio: 0, matchedCount: 0, comparableCount: 0, allSilentOrTone: false };
  }

  const activeOrig = origAudio.filter((c) => c.rms >= 50);
  const activeRev = revAudio.filter((c) => c.rms >= 50);
  if (activeOrig.length === 0 && activeRev.length === 0) {
    return { matchedRatio: 0, matchedCount: 0, comparableCount: 0, allSilentOrTone: true };
  }
  if (activeOrig.length === 0 || activeRev.length === 0) {
    return {
      matchedRatio: 0,
      matchedCount: 0,
      comparableCount: Math.max(activeOrig.length, activeRev.length),
      allSilentOrTone: false,
    };
  }

  const usedRev = new Set<number>();
  let matchedCount = 0;

  for (const oa of activeOrig) {
    const expectedS = oa.sec + offsetSeconds;
    let bestIdx = -1;
    let bestSim = 0;
    for (let i = 0; i < activeRev.length; i++) {
      if (usedRev.has(i)) continue;
      if (Math.abs(activeRev[i].sec - expectedS) <= 2.5) {
        const cmp = compareAudioChunkSignatures(oa, activeRev[i]);
        if (cmp.isMatch && cmp.similarity > bestSim) {
          bestSim = cmp.similarity;
          bestIdx = i;
        }
      }
    }
    if (bestIdx >= 0) {
      usedRev.add(bestIdx);
      matchedCount++;
    }
  }

  const denom = Math.max(1, Math.min(activeOrig.length, activeRev.length));
  return {
    matchedRatio: parseFloat((matchedCount / denom).toFixed(3)),
    matchedCount,
    comparableCount: denom,
    allSilentOrTone: false,
  };
}

export function evaluateFingerprintPair(
  originalFingerprints?: FingerprintRecord[],
  revisedFingerprints?: FingerprintRecord[],
  origMeta?: MediaMetadata,
  revMeta?: MediaMetadata
): FingerprintComparisonResult {
  const emptyResult: FingerprintComparisonResult = {
    status: 'NOT_AVAILABLE',
    fingerprintsAvailable: false,
    versionCompatible: true,
    detectedOffsetSeconds: 0,
    alignmentConfidence: 0,
    visualMatchedRatio: null,
    audioMatchedRatio: null,
    visualUnchanged: false,
    audioUnchanged: false,
    crossModalDisagreement: false,
    summary: 'Fingerprints not provided for comparison.',
    origVisualSigs: [],
    revVisualSigs: [],
    origAudioSigs: [],
    revAudioSigs: [],
  };

  if (originalFingerprints === undefined && revisedFingerprints === undefined) {
    return emptyResult;
  }

  const origList = originalFingerprints || [];
  const revList = revisedFingerprints || [];

  if (origList.length === 0 && revList.length === 0) {
    return {
      ...emptyResult,
      status: 'MISSING_OR_CORRUPTED',
      summary: 'Neither baseline nor revised scan has persisted fingerprints.',
      incompatibleReason: 'persisted fingerprints missing for both baseline and revised scans',
    };
  }

  if (origList.length === 0 || revList.length === 0) {
    return {
      ...emptyResult,
      fingerprintsAvailable: true,
      versionCompatible: false,
      status: 'MISSING_OR_CORRUPTED',
      summary: 'Persisted fingerprints missing on one scan version.',
      incompatibleReason:
        origList.length === 0
          ? 'baseline scan lacks persisted fingerprints'
          : 'revised scan lacks persisted fingerprints',
    };
  }

  const origShaFp = pickLatestFingerprint(origList, 'media_sha256');
  const revShaFp = pickLatestFingerprint(revList, 'media_sha256');
  const origVisFp = pickLatestFingerprint(origList, 'visual_dhash_sequence');
  const revVisFp = pickLatestFingerprint(revList, 'visual_dhash_sequence');
  const origAudFp = pickLatestFingerprint(origList, 'audio_spectral_sequence');
  const revAudFp = pickLatestFingerprint(revList, 'audio_spectral_sequence');

  const isShaSame =
    Boolean(origShaFp && revShaFp) &&
    origShaFp!.fingerprintHash.trim().toLowerCase() === revShaFp!.fingerprintHash.trim().toLowerCase();

  // Check version & algorithm compatibility for visual fingerprints
  if (origVisFp && revVisFp) {
    if (
      !SUPPORTED_VISUAL_ALGORITHMS.has(origVisFp.algorithm) ||
      !SUPPORTED_VISUAL_ALGORITHMS.has(revVisFp.algorithm)
    ) {
      const reason = `unsupported visual fingerprint algorithm (${origVisFp.algorithm} vs ${revVisFp.algorithm})`;
      return {
        ...emptyResult,
        fingerprintsAvailable: true,
        versionCompatible: false,
        status: 'INCOMPATIBLE_VERSION',
        summary: reason,
        incompatibleReason: reason,
      };
    }
    const origMajor = extractMajorVersion(origVisFp.algorithmVersion);
    const revMajor = extractMajorVersion(revVisFp.algorithmVersion);
    if (origMajor === null || revMajor === null || origMajor !== revMajor || origMajor !== 1) {
      const reason = `incompatible visual fingerprint version (baseline: ${origVisFp.algorithmVersion}, revised: ${revVisFp.algorithmVersion})`;
      return {
        ...emptyResult,
        fingerprintsAvailable: true,
        versionCompatible: false,
        status: 'INCOMPATIBLE_VERSION',
        summary: reason,
        incompatibleReason: reason,
      };
    }
  }

  // Check version & algorithm compatibility for audio fingerprints
  if (origAudFp && revAudFp) {
    if (
      !SUPPORTED_AUDIO_ALGORITHMS.has(origAudFp.algorithm) ||
      !SUPPORTED_AUDIO_ALGORITHMS.has(revAudFp.algorithm)
    ) {
      const reason = `unsupported audio fingerprint algorithm (${origAudFp.algorithm} vs ${revAudFp.algorithm})`;
      return {
        ...emptyResult,
        fingerprintsAvailable: true,
        versionCompatible: false,
        status: 'INCOMPATIBLE_VERSION',
        summary: reason,
        incompatibleReason: reason,
      };
    }
    const origMajor = extractMajorVersion(origAudFp.algorithmVersion);
    const revMajor = extractMajorVersion(revAudFp.algorithmVersion);
    if (origMajor === null || revMajor === null || origMajor !== revMajor || origMajor !== 1) {
      const reason = `incompatible audio fingerprint version (baseline: ${origAudFp.algorithmVersion}, revised: ${revAudFp.algorithmVersion})`;
      return {
        ...emptyResult,
        fingerprintsAvailable: true,
        versionCompatible: false,
        status: 'INCOMPATIBLE_VERSION',
        summary: reason,
        incompatibleReason: reason,
      };
    }
  }

  // Parse & validate payloads
  const origVisualRaw = origVisFp?.payload;
  const revVisualRaw = revVisFp?.payload;
  const origAudioRaw = origAudFp?.payload;
  const revAudioRaw = revAudFp?.payload;

  const visualCorrupted =
    (origVisFp && (!Array.isArray(origVisualRaw) || !origVisualRaw.every(isValidVisualSignature) || origVisualRaw.length === 0)) ||
    (revVisFp && (!Array.isArray(revVisualRaw) || !revVisualRaw.every(isValidVisualSignature) || revVisualRaw.length === 0));

  const audioCorrupted =
    (origAudFp && (!Array.isArray(origAudioRaw) || !origAudioRaw.every(isValidAudioSignature) || origAudioRaw.length === 0)) ||
    (revAudFp && (!Array.isArray(revAudioRaw) || !revAudioRaw.every(isValidAudioSignature) || revAudioRaw.length === 0));

  if (visualCorrupted || audioCorrupted) {
    const reason = 'corrupted or malformed fingerprint signature payload';
    return {
      ...emptyResult,
      fingerprintsAvailable: true,
      versionCompatible: false,
      status: 'MISSING_OR_CORRUPTED',
      summary: reason,
      incompatibleReason: reason,
    };
  }

  const origVisualSigs: StoredVisualSignature[] = Array.isArray(origVisualRaw)
    ? origVisualRaw.filter(isValidVisualSignature).sort((a, b) => a.timestamp - b.timestamp)
    : [];
  const revVisualSigs: StoredVisualSignature[] = Array.isArray(revVisualRaw)
    ? revVisualRaw.filter(isValidVisualSignature).sort((a, b) => a.timestamp - b.timestamp)
    : [];
  const origAudioSigs: StoredAudioSignature[] = Array.isArray(origAudioRaw)
    ? origAudioRaw.filter(isValidAudioSignature).sort((a, b) => a.sec - b.sec)
    : [];
  const revAudioSigs: StoredAudioSignature[] = Array.isArray(revAudioRaw)
    ? revAudioRaw.filter(isValidAudioSignature).sort((a, b) => a.sec - b.sec)
    : [];

  if (isShaSame) {
    return {
      status: 'BYTE_IDENTICAL',
      fingerprintsAvailable: true,
      versionCompatible: true,
      detectedOffsetSeconds: 0,
      alignmentConfidence: 1,
      visualMatchedRatio: origVisualSigs.length > 0 && revVisualSigs.length > 0 ? 1 : null,
      audioMatchedRatio: origAudioSigs.length > 0 && revAudioSigs.length > 0 ? 1 : null,
      visualUnchanged: origVisualSigs.length > 0,
      audioUnchanged: origAudioSigs.length > 0,
      crossModalDisagreement: false,
      summary: 'Baseline and revised media share an identical container SHA-256.',
      origVisualSigs,
      revVisualSigs,
      origAudioSigs,
      revAudioSigs,
    };
  }

  const hasVisualPair = origVisualSigs.length > 0 && revVisualSigs.length > 0;
  const hasAudioPair = origAudioSigs.length > 0 && revAudioSigs.length > 0;

  if (!hasVisualPair && !hasAudioPair) {
    const onlyAudioMissing =
      Boolean(origVisFp && revVisFp) === false &&
      Boolean(origMeta?.hasAudio === false || revMeta?.hasAudio === false);
    const reason = onlyAudioMissing
      ? 'visual fingerprints unavailable to compare media content'
      : 'perceptual visual and audio fingerprints missing for one or both scans';
    return {
      ...emptyResult,
      fingerprintsAvailable: true,
      versionCompatible: false,
      status: 'MISSING_OR_CORRUPTED',
      summary: reason,
      incompatibleReason: reason,
      origVisualSigs,
      revVisualSigs,
      origAudioSigs,
      revAudioSigs,
    };
  }

  const { offsetSeconds } = estimateBestTemporalOffset(
    origVisualSigs,
    revVisualSigs,
    origAudioSigs,
    revAudioSigs
  );

  const visualStats = hasVisualPair
    ? computeAlignedVisualMatchRatio(origVisualSigs, revVisualSigs, offsetSeconds)
    : null;
  const audioStats = hasAudioPair
    ? computeAlignedAudioMatchRatio(origAudioSigs, revAudioSigs, offsetSeconds)
    : null;

  const visualMatchedRatio = visualStats ? visualStats.matchedRatio : null;
  const audioMatchedRatio =
    audioStats && !audioStats.allSilentOrTone ? audioStats.matchedRatio : null;

  const visualMatched = visualMatchedRatio !== null && visualMatchedRatio >= 0.45;
  const audioMatched = audioMatchedRatio !== null && audioMatchedRatio >= 0.65;
  const visualUnchanged = visualMatchedRatio !== null && visualMatchedRatio >= 0.9;
  const audioUnchanged = audioMatchedRatio !== null && audioMatchedRatio >= 0.9;

  // Cross-modal disagreement: one modality strongly matches (>=0.70) while the other completely diverges (<0.20)
  const hasStrongVisual = visualMatchedRatio !== null && visualMatchedRatio >= 0.7;
  const hasWeakVisual = visualMatchedRatio !== null && visualMatchedRatio < 0.2;
  const hasStrongAudio = audioMatchedRatio !== null && audioMatchedRatio >= 0.7;
  const hasWeakAudio = audioMatchedRatio !== null && audioMatchedRatio < 0.2;
  const crossModalDisagreement =
    (hasStrongVisual && hasWeakAudio) || (hasStrongAudio && hasWeakVisual);

  const validRatios = [visualMatchedRatio, audioMatchedRatio].filter(
    (v): v is number => v !== null
  );
  const alignmentConfidence =
    validRatios.length > 0
      ? parseFloat(
          (validRatios.reduce((a, b) => a + b, 0) / validRatios.length).toFixed(3)
        )
      : 0;

  let status: FingerprintVerificationStatus;
  let summary: string;

  if (
    (visualUnchanged || visualMatchedRatio === null) &&
    (audioUnchanged || audioMatchedRatio === null) &&
    (visualUnchanged || audioUnchanged) &&
    Math.abs(offsetSeconds) <= 2.5
  ) {
    status = 'REENCODED_IDENTICAL';
    summary =
      'Perceptual visual and audio fingerprints match baseline across timeline despite different container SHA-256 (re-encoded/remuxed identical content).';
  } else if (crossModalDisagreement) {
    status = 'CROSS_MODAL_DIVERGENCE';
    summary = `Cross-modal divergence detected between visual alignment (${visualMatchedRatio ?? 'n/a'}) and audio alignment (${audioMatchedRatio ?? 'n/a'}) at offset ${offsetSeconds >= 0 ? `+${offsetSeconds}` : offsetSeconds}s.`;
  } else if (!visualMatched && !audioMatched) {
    status = 'UNRELATED_MEDIA';
    summary =
      'Neither visual dHash sequence nor spectral audio fingerprints match baseline across any temporal offset (unrelated upload).';
  } else if (Math.abs(offsetSeconds) > 2.5) {
    status = 'SHIFTED_ALIGNED';
    summary = `Media fingerprints align cleanly at temporal offset ${offsetSeconds > 0 ? `+${offsetSeconds}` : offsetSeconds}s (intro/outro shift detected).`;
  } else {
    status = 'VERIFIED_EDIT_ALIGNED';
    summary =
      'Media fingerprints establish continuity with baseline while reflecting localized modifications.';
  }

  return {
    status,
    fingerprintsAvailable: true,
    versionCompatible: true,
    detectedOffsetSeconds: offsetSeconds,
    alignmentConfidence,
    visualMatchedRatio,
    audioMatchedRatio,
    visualUnchanged,
    audioUnchanged,
    crossModalDisagreement,
    summary,
    origVisualSigs,
    revVisualSigs,
    origAudioSigs,
    revAudioSigs,
  };
}

export function assessIssueResolutionWithFingerprints(params: {
  fpResult: FingerprintComparisonResult;
  findingModality: 'audio' | 'visual' | 'unknown';
  findingStart: number;
  findingEnd: number;
  origDuration?: number;
  revDuration?: number;
}): {
  verifiable: boolean;
  reason?: string;
  excisionConfirmed?: boolean;
} {
  const { fpResult, findingModality, findingStart, findingEnd, origDuration, revDuration } = params;

  if (!fpResult.fingerprintsAvailable) {
    return { verifiable: true };
  }

  if (!fpResult.versionCompatible) {
    return {
      verifiable: false,
      reason:
        fpResult.incompatibleReason ||
        'fingerprint version incompatibility or missing payload prevents verification',
    };
  }

  if (fpResult.status === 'UNRELATED_MEDIA') {
    return {
      verifiable: false,
      reason:
        'fingerprint comparison indicates revised upload is unrelated to baseline media; resolution cannot be verified across unrelated videos',
    };
  }

  const offset = fpResult.detectedOffsetSeconds;
  const winStart = Math.max(0, findingStart);
  const winEnd = Math.max(winStart, findingEnd);
  const revWinStart = Math.max(0, winStart + offset);
  const revWinEnd = Math.max(revWinStart, winEnd + offset);

  // Inspect visual window & outside context
  const checkVisualWindow = () => {
    if (fpResult.origVisualSigs.length === 0 || fpResult.revVisualSigs.length === 0) {
      return { hasData: false, windowUnchanged: false, outsideMatched: false, outsideCount: 0, suffixMatched: false };
    }
    const inWinOrig = fpResult.origVisualSigs.filter(
      (s) => s.timestamp >= winStart - 1.5 && s.timestamp <= winEnd + 1.5
    );
    const inWinRev = fpResult.revVisualSigs.filter(
      (s) => s.timestamp >= revWinStart - 1.5 && s.timestamp <= revWinEnd + 1.5
    );

    let winMatchCount = 0;
    for (const ov of inWinOrig) {
      const targetT = ov.timestamp + offset;
      const matched = inWinRev.some(
        (rv) => Math.abs(rv.timestamp - targetT) <= 2.5 && compareFrameSignatures(ov, rv).isMatch
      );
      if (matched) winMatchCount++;
    }
    const windowUnchanged =
      inWinOrig.length > 0 && inWinRev.length > 0 && winMatchCount / inWinOrig.length >= 0.8;

    const outsideOrig = fpResult.origVisualSigs.filter(
      (s) => s.timestamp < winStart - 1.5 || s.timestamp > winEnd + 1.5
    );
    let outsideMatchCount = 0;
    for (const ov of outsideOrig) {
      const targetT = ov.timestamp + offset;
      const matched = fpResult.revVisualSigs.some(
        (rv) => Math.abs(rv.timestamp - targetT) <= 2.5 && compareFrameSignatures(ov, rv).isMatch
      );
      if (matched) outsideMatchCount++;
    }
    const outsideMatched =
      outsideOrig.length > 0 && outsideMatchCount / outsideOrig.length >= 0.45;

    // Post-defect suffix alignment (handles trimmed/excised segment where suffix shifts earlier by ~(winEnd - winStart))
    const suffixOrig = fpResult.origVisualSigs.filter((s) => s.timestamp > winEnd + 1.0);
    let suffixMatched = false;
    if (suffixOrig.length > 0) {
      const defectSpan = Math.max(0, winEnd - winStart);
      const excisionShift = offset - defectSpan;
      let sufMatches = 0;
      for (const sv of suffixOrig) {
        const expectedA = sv.timestamp + offset;
        const expectedB = sv.timestamp + excisionShift;
        const matched = fpResult.revVisualSigs.some(
          (rv) =>
            (Math.abs(rv.timestamp - expectedA) <= 2.5 ||
              Math.abs(rv.timestamp - expectedB) <= 2.5) &&
            compareFrameSignatures(sv, rv).isMatch
        );
        if (matched) sufMatches++;
      }
      suffixMatched = sufMatches / suffixOrig.length >= 0.5;
    }

    return {
      hasData: true,
      windowUnchanged,
      outsideMatched,
      outsideCount: outsideOrig.length,
      suffixMatched,
    };
  };

  // Inspect audio window & outside context
  const checkAudioWindow = () => {
    const activeOrig = fpResult.origAudioSigs.filter((s) => s.rms >= 50);
    const activeRev = fpResult.revAudioSigs.filter((s) => s.rms >= 50);
    if (activeOrig.length === 0 || activeRev.length === 0) {
      return { hasData: false, windowUnchanged: false, outsideMatched: false, outsideCount: 0, suffixMatched: false };
    }
    const inWinOrig = activeOrig.filter(
      (s) => s.sec >= winStart - 1.5 && s.sec <= winEnd + 1.5
    );
    const inWinRev = activeRev.filter(
      (s) => s.sec >= revWinStart - 1.5 && s.sec <= revWinEnd + 1.5
    );

    let winMatchCount = 0;
    for (const oa of inWinOrig) {
      const targetS = oa.sec + offset;
      const matched = inWinRev.some(
        (ra) => Math.abs(ra.sec - targetS) <= 2.5 && compareAudioChunkSignatures(oa, ra).isMatch
      );
      if (matched) winMatchCount++;
    }
    const windowUnchanged =
      inWinOrig.length > 0 && inWinRev.length > 0 && winMatchCount / inWinOrig.length >= 0.8;

    const outsideOrig = activeOrig.filter(
      (s) => s.sec < winStart - 1.5 || s.sec > winEnd + 1.5
    );
    let outsideMatchCount = 0;
    for (const oa of outsideOrig) {
      const targetS = oa.sec + offset;
      const matched = activeRev.some(
        (ra) => Math.abs(ra.sec - targetS) <= 2.5 && compareAudioChunkSignatures(oa, ra).isMatch
      );
      if (matched) outsideMatchCount++;
    }
    const outsideMatched =
      outsideOrig.length > 0 && outsideMatchCount / outsideOrig.length >= 0.5;

    const suffixOrig = activeOrig.filter((s) => s.sec > winEnd + 1.0);
    let suffixMatched = false;
    if (suffixOrig.length > 0) {
      const defectSpan = Math.max(0, winEnd - winStart);
      const excisionShift = offset - defectSpan;
      let sufMatches = 0;
      for (const sa of suffixOrig) {
        const expectedA = sa.sec + offset;
        const expectedB = sa.sec + excisionShift;
        const matched = activeRev.some(
          (ra) =>
            (Math.abs(ra.sec - expectedA) <= 2.5 ||
              Math.abs(ra.sec - expectedB) <= 2.5) &&
            compareAudioChunkSignatures(sa, ra).isMatch
        );
        if (matched) sufMatches++;
      }
      suffixMatched = sufMatches / suffixOrig.length >= 0.5;
    }

    return {
      hasData: true,
      windowUnchanged,
      outsideMatched,
      outsideCount: outsideOrig.length,
      suffixMatched,
    };
  };

  const visWin = checkVisualWindow();
  const audWin = checkAudioWindow();

  // Re-encoded identical check
  if (fpResult.status === 'REENCODED_IDENTICAL') {
    if (
      (findingModality === 'visual' && visWin.windowUnchanged) ||
      (findingModality === 'audio' && audWin.windowUnchanged) ||
      (visWin.windowUnchanged && (audWin.windowUnchanged || !audWin.hasData)) ||
      (audWin.windowUnchanged && !visWin.hasData)
    ) {
      return {
        verifiable: false,
        reason:
          'fingerprint comparison confirms revised media is re-encoded identical content in the flagged segment without localized modification',
      };
    }
  }

  if (findingModality === 'visual') {
    if (visWin.windowUnchanged) {
      return {
        verifiable: false,
        reason:
          'visual dHash fingerprints inside flagged segment remain unchanged in revised media',
      };
    }
    if (fpResult.crossModalDisagreement && (fpResult.visualMatchedRatio ?? 0) < 0.2) {
      return {
        verifiable: false,
        reason:
          'cross-modal disagreement detected (audio aligns while visual stream lacks continuity with baseline media)',
      };
    }
    const targetDurationThreshold = winEnd > winStart ? winEnd : winStart;
    if (
      typeof revDuration === 'number' &&
      targetDurationThreshold > 0 &&
      revDuration + 0.5 < targetDurationThreshold &&
      visWin.suffixMatched
    ) {
      return { verifiable: true, excisionConfirmed: true };
    }
    if (visWin.outsideCount > 0 && !visWin.outsideMatched && (fpResult.audioMatchedRatio ?? 0) < 0.65) {
      return {
        verifiable: false,
        reason:
          'surrounding visual and audio context does not match baseline upload to confirm targeted edit',
      };
    }
    return { verifiable: true };
  }

  if (findingModality === 'audio') {
    if (audWin.windowUnchanged) {
      return {
        verifiable: false,
        reason:
          'spectral audio fingerprints inside flagged segment remain unchanged in revised media',
      };
    }
    if (fpResult.crossModalDisagreement) {
      return {
        verifiable: false,
        reason:
          'cross-modal disagreement detected across media streams (audio and visual alignment diverge)',
      };
    }
    const targetDurationThreshold = winEnd > winStart ? winEnd : winStart;
    if (
      typeof revDuration === 'number' &&
      targetDurationThreshold > 0 &&
      revDuration + 0.5 < targetDurationThreshold &&
      (audWin.suffixMatched || visWin.suffixMatched)
    ) {
      return { verifiable: true, excisionConfirmed: true };
    }
    return { verifiable: true };
  }

  // Unknown modality in video_audio domain
  if (visWin.windowUnchanged && audWin.windowUnchanged) {
    return {
      verifiable: false,
      reason:
        'media fingerprints inside flagged segment remain unchanged in revised upload',
    };
  }
  if (fpResult.crossModalDisagreement) {
    return {
      verifiable: false,
      reason:
        'cross-modal disagreement between visual and audio fingerprints prevents unambiguous resolution verification',
    };
  }
  return { verifiable: true };
}
