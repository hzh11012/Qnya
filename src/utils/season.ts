import type { AnimeType } from '../db/anime/enums.js';

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 阿拉伯数字转中文数字（支持 1-99，超出回退阿拉伯数字） */
export const toChineseNumber = (n: number): string => {
  if (!Number.isInteger(n) || n <= 0 || n > 99) return String(n);
  if (n < 10) return CN_DIGITS[n];
  if (n === 10) return '十';
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${tens > 1 ? CN_DIGITS[tens] : ''}十${ones ? CN_DIGITS[ones] : ''}`;
};

/**
 * 季展示后缀（season 必填，只作系列内排序号）：
 * 1. 优先 seasonName（剧场版/总集篇等可自由覆盖）；
 * 2. type=movie → 默认「剧场版」（名称已含时不重复拼接）；
 * 3. 正整数且 >1 → 「第N季」；
 * 4. 0 / x.5 只作系列内排序位置（同剧集集号），不自动拼接。
 * 拼接时带前置空格。
 */
export const buildSeasonSuffix = (
  // 数据库列 NOT NULL；入参允许 null 仅兜底 leftJoin 未命中时的可空推导
  season: number | null,
  seasonName: string | null,
  type?: AnimeType | null,
  name?: string | null
) => {
  if (seasonName) return ` ${seasonName}`;
  if (type === 'movie') return name?.includes('剧场版') ? '' : ' 剧场版';
  if (season !== null && Number.isInteger(season) && season > 1)
    return ` 第${toChineseNumber(season)}季`;
  return '';
};
