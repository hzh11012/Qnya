import { pgEnum } from 'drizzle-orm/pg-core';

/**
 * 卡包层枚举
 * @enum
 * @member season 季度包（按 type 覆盖全部年份的番剧）
 * @member year 年度包（全站大总包，不限年/季/标签）
 * @member tag 标签包（按 tag 切片，每个标签一个）
 * @member craft 基础包（星尘合成，不参与掉落）
 */
export const cardPackLayerEnum = pgEnum('card_pack_layer', [
  'season',
  'year',
  'tag',
  'craft'
]);

/**
 * 层内权重模式
 * @enum
 * @member sqrt 按 √池子加权
 * @member equal 层内均分
 */
export const cardWeightModeEnum = pgEnum('card_weight_mode', ['sqrt', 'equal']);

/**
 * 卡片档位（装帧规格，不是番剧属性）
 * 顺序即稀有度升序，比较大小请用 CARD_TIER_ORDER
 */
export const cardTierEnum = pgEnum('card_tier', ['N', 'R', 'SR', 'SSR', 'UR']);

/**
 * 卡包来源
 * @enum
 * @member checkin 每日签到
 * @member watch 观看掉落
 * @member craft 星尘合成
 * @member admin 后台发放
 */
export const cardPackSourceEnum = pgEnum('card_pack_source', [
  'checkin',
  'watch',
  'craft',
  'admin'
]);

export type CardPackLayer = (typeof cardPackLayerEnum.enumValues)[number];
export type CardWeightMode = (typeof cardWeightModeEnum.enumValues)[number];
export type CardTier = (typeof cardTierEnum.enumValues)[number];
export type CardPackSource = (typeof cardPackSourceEnum.enumValues)[number];

/** 档位升序，用于 max_tier 截断判断 */
export const CARD_TIER_ORDER: readonly CardTier[] = [
  'N',
  'R',
  'SR',
  'SSR',
  'UR'
];
