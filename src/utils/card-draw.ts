import type { CardTierWeights } from '../db/cards/tables.js';
import {
  CARD_TIER_ORDER,
  type CardPackLayer,
  type CardTier,
  type CardWeightMode
} from '../db/cards/enums.js';

/** 参与掉落抽取的 def 摘要（由 repository 从库里算出来，纯函数只认这些数） */
export interface DrawableDef {
  layer: CardPackLayer;
  layerWeight: number;
  weightMode: CardWeightMode;
  poolSize: number;
  minPool: number;
}

export interface DefWeight<T extends DrawableDef> {
  def: T;
  /** 归一化后的最终概率（所有 def 合计为 1） */
  weight: number;
}

/** 层内相对权重：sqrt 按 √池子，equal 均分；未达门槛为 0 */
const innerWeight = (def: DrawableDef) => {
  if (def.poolSize < def.minPool) return 0;
  if (def.layerWeight <= 0) return 0;
  return def.weightMode === 'equal' ? 1 : Math.sqrt(def.poolSize);
};

/**
 * 两层归一：先算层内权重，再乘层份额，最后整体归一。
 *
 * 某层全部未达标时该层整体退出，份额按比例分给其它层——这是「不掉空包」的保障，
 * 也是为什么不能把权重算好缓存在 def 上（池子随时在变）。
 */
export const computeDefWeights = <T extends DrawableDef>(
  defs: T[]
): DefWeight<T>[] => {
  const byLayer = new Map<
    CardPackLayer,
    { layerWeight: number; items: { def: T; inner: number }[] }
  >();

  for (const def of defs) {
    const inner = innerWeight(def);
    if (inner <= 0) continue;
    const bucket = byLayer.get(def.layer) ?? {
      layerWeight: def.layerWeight,
      items: []
    };
    bucket.items.push({ def, inner });
    byLayer.set(def.layer, bucket);
  }

  const activeLayers = [...byLayer.values()].filter(
    layer => layer.items.length > 0 && layer.layerWeight > 0
  );
  const totalLayerWeight = activeLayers.reduce(
    (sum, layer) => sum + layer.layerWeight,
    0
  );
  if (totalLayerWeight <= 0) return [];

  const result: DefWeight<T>[] = [];
  for (const layer of activeLayers) {
    const innerSum = layer.items.reduce((sum, item) => sum + item.inner, 0);
    const layerShare = layer.layerWeight / totalLayerWeight;
    for (const item of layer.items) {
      result.push({
        def: item.def,
        weight: layerShare * (item.inner / innerSum)
      });
    }
  }
  return result;
};

/** 按权重抽一个；权重全为 0 或空数组时返回 null */
export const pickByWeight = <T>(
  items: { value: T; weight: number }[],
  rnd: () => number = Math.random
): T | null => {
  const total = items.reduce(
    (sum, item) => sum + (item.weight > 0 ? item.weight : 0),
    0
  );
  if (total <= 0) return null;

  let roll = rnd() * total;
  for (const item of items) {
    if (item.weight <= 0) continue;
    if (roll < item.weight) return item.value;
    roll -= item.weight;
  }
  // 浮点误差兜底：返回最后一个正权重项
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].weight > 0) return items[i].value;
  }
  return null;
};

/** 抽一个 def（层 + def 两层选择都在 computeDefWeights 里完成） */
export const pickDef = <T extends DrawableDef>(
  defs: T[],
  rnd: () => number = Math.random
): T | null =>
  pickByWeight(
    computeDefWeights(defs).map(item => ({
      value: item.def,
      weight: item.weight
    })),
    rnd
  );

/**
 * 抽档位：先按 `maxTier` 截断再归一。
 *
 * 例：基础包 maxTier=SR，即使 tierWeights 里有 SSR / UR，也只会重归一到 N~SR。
 */
export const pickTier = (
  weights: CardTierWeights,
  maxTier: CardTier = 'UR',
  rnd: () => number = Math.random
): CardTier => {
  const maxIndex = CARD_TIER_ORDER.indexOf(maxTier);
  const entries = CARD_TIER_ORDER.slice(0, maxIndex + 1)
    .map(tier => ({ value: tier, weight: weights[tier] ?? 0 }))
    .filter(entry => entry.weight > 0);

  const picked = pickByWeight(entries, rnd);
  // 配置错误（权重全 0）时退回 N，绝不抛错——开包失败比出低档更糟
  return picked ?? 'N';
};

/** 一次掉落判定（8%）；独立成函数便于用例固定随机数 */
export const rollDrop = (rnd: () => number = Math.random, rate = 0.08) =>
  rnd() < rate;
