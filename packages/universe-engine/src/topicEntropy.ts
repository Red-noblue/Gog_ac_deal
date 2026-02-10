// Topic entropy helpers (V0): compute "focused vs diffuse" score from topic weights.

function clamp(n: number, a: number, b: number) {
  return Math.max(a, Math.min(b, n));
}

export function topicEntropy01FromWeights(weights: number[]): number {
  if (!weights || weights.length === 0) return 0;
  if (weights.length === 1) return 0;

  let sum = 0;
  for (const w of weights) sum += Math.max(0, Number.isFinite(w) ? w : 0);
  if (sum <= 0) return 0;

  let H = 0;
  for (const w0 of weights) {
    const w = Math.max(0, Number.isFinite(w0) ? w0 : 0);
    if (w <= 0) continue;
    const p = w / sum;
    H -= p * Math.log(p);
  }

  const k = weights.length;
  const Hmax = Math.log(k);
  if (Hmax <= 0) return 0;
  return clamp(H / Hmax, 0, 1);
}

export type TopicWeightItem = {
  key: string;
  weight: number;
};

export function topicEntropy01FromTopics(topics: TopicWeightItem[]): number {
  if (!topics || topics.length === 0) return 0;
  const weights = topics.map((t) => (Number.isFinite(t.weight) ? (t.weight as number) : 1));
  return topicEntropy01FromWeights(weights);
}

export function topicFocus01FromTopics(topics: TopicWeightItem[]): number {
  // 1 = very focused, 0 = very diffuse.
  return 1 - topicEntropy01FromTopics(topics);
}
