import type { CardPackFilter } from '../db/cards/tables.js';

const MONTHS = new Set(['january', 'april', 'july', 'october']);

/** 是否有效的筛选年份值（具体年份或 'all'） */
export const isValidFilterYear = (
  year: unknown
): year is NonNullable<CardPackFilter['year']> =>
  year === 'all' ||
  (typeof year === 'number' &&
    Number.isInteger(year) &&
    year >= 1980 &&
    year <= 2100);

/** 是否有效的筛选季度值（四值枚举或 'all'） */
export const isValidFilterMonth = (
  month: unknown
): month is NonNullable<CardPackFilter['month']> =>
  month === 'all' || (typeof month === 'string' && MONTHS.has(month));

/**
 * 规范化 def 的筛选条件。
 *
 * 保留 `type` / `tagId` 与 `year` / `month`；历史数据里无法识别的值丢弃，
 * 缺失的 year / month 视为「全部」（不按年份 / 季度限制）。
 */
export const resolveFilter = (filter: CardPackFilter): CardPackFilter => {
  const resolved: CardPackFilter = {};
  if (filter.type) resolved.type = filter.type;
  if (filter.tagId) resolved.tagId = filter.tagId;
  if (isValidFilterYear(filter.year)) resolved.year = filter.year;
  if (isValidFilterMonth(filter.month)) resolved.month = filter.month;
  return resolved;
};

/** 具体筛选年份（'all' / 缺失返回 null） */
export const concreteFilterYear = (
  filter: Pick<CardPackFilter, 'year'>
): number | null =>
  typeof filter.year === 'number' && Number.isFinite(filter.year)
    ? filter.year
    : null;

/** 具体筛选季度（'all' / 缺失返回 null） */
export const concreteFilterMonth = (
  filter: Pick<CardPackFilter, 'month'>
): Exclude<CardPackFilter['month'], 'all' | undefined> | null =>
  filter.month && filter.month !== 'all' ? filter.month : null;
