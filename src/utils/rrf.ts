/**
 * RRF（Reciprocal Rank Fusion）——标准排名融合算法。
 * score = Σ weight_i /(k + rank + 1)，k=60。
 *
 * 支持按通道加权：两个通道的信噪比通常不同（本项目实测向量通道能稳定召回语义相关项，
 * 而 BM25 在中文 2-gram 下容易被泛词与短碎片主导），等权融合会把优质通道的结果稀释掉。
 */
export const RRF_K = 60;

export function rrfMerge<T>(
  lists: T[][],
  getId: (item: T) => string,
  k: number = RRF_K,
  weights?: readonly number[],
): { item: T; rrfScore: number }[] {
  // 权重归一化（按总和缩放）：保证融合分数与等权时同一量级，
  // 下游的分数阈值（如相对收敛）不会因为调整权重而整体漂移。
  const raw = weights?.map((w) => (w > 0 ? w : 0));
  const sum = raw ? raw.reduce((a, b) => a + b, 0) : 0;
  const norm = raw && sum > 0 ? raw.map((w) => (w / sum) * raw.length) : undefined;

  const map = new Map<string, { item: T; rrfScore: number }>();
  lists.forEach((list, li) => {
    const w = norm?.[li] ?? 1;
    if (!(w > 0)) return;
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank]!;
      const id = getId(item);
      const score = w / (k + rank + 1);
      const existing = map.get(id);
      if (existing) existing.rrfScore += score;
      else map.set(id, { item, rrfScore: score });
    }
  });
  return [...map.values()].sort((a, b) => b.rrfScore - a.rrfScore);
}
