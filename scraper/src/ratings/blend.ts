// scraper/src/ratings/blend.ts
// Combines method A (race comparison) and method B (runner history) into a
// single final correction, weighted by how much data backed each one. When
// neither method has enough data (a season/course's very first race, or an
// obscure meet with little Athletic.net coverage), falls back to the
// course's static correction at low confidence rather than guessing.

export interface MethodInput {
  correction: number | null;
  sampleSize: number;
}

export interface BlendResult {
  finalCorrection: number;
  confidence: 'low' | 'medium' | 'high';
  notes: string;
}

function confidenceFor(sampleSize: number): 'low' | 'medium' | 'high' {
  if (sampleSize >= 20) return 'high';
  if (sampleSize >= 8) return 'medium';
  return 'low';
}

export function blendCorrections(methodA: MethodInput, methodB: MethodInput, courseFallback: number | null): BlendResult {
  if (methodA.correction != null && methodB.correction != null) {
    const totalWeight = methodA.sampleSize + methodB.sampleSize;
    const finalCorrection =
      (methodA.correction * methodA.sampleSize + methodB.correction * methodB.sampleSize) / totalWeight;
    return { finalCorrection, confidence: confidenceFor(totalWeight), notes: 'blend of method A (race comparison) and method B (runner history)' };
  }
  if (methodA.correction != null) {
    return { finalCorrection: methodA.correction, confidence: confidenceFor(methodA.sampleSize), notes: 'method A only — no runners with prior ratings' };
  }
  if (methodB.correction != null) {
    return { finalCorrection: methodB.correction, confidence: confidenceFor(methodB.sampleSize), notes: 'method B only — no usable comparison race' };
  }
  if (courseFallback != null) {
    return { finalCorrection: courseFallback, confidence: 'low', notes: 'no method A/B data — fell back to course static correction' };
  }
  return { finalCorrection: 0, confidence: 'low', notes: 'no method A/B data and no course correction on file — defaulted to 0, needs manual review' };
}
