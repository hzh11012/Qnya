import {
  index,
  integer,
  uuid,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  unique,
  varchar
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { idColumn, timestamps } from '../columns.helpers.js';
import { animeMonthEnum, animeStatusEnum, animeTypeEnum } from './enums.js';
import { seriesTable } from '../series/index.js';

/** 动漫表 */
export const animeTable = pgTable(
  'anime',
  {
    /** 动漫ID */
    id: idColumn(),
    /** 所属系列ID (外键) */
    seriesId: uuid('series_id')
      .notNull()
      .references(() => seriesTable.id, { onDelete: 'cascade' }),
    /** 动漫名 */
    name: varchar({ length: 100 }).notNull(),
    /** 动漫简介 */
    description: text().notNull(),
    /** 动漫短评 */
    remark: varchar({ length: 25 }).notNull(),
    /** 动漫封面 */
    cover: varchar({ length: 255 }).notNull(),
    /** 动漫横幅 */
    banner: varchar({ length: 255 }).notNull(),
    /** 动漫状态 */
    status: animeStatusEnum().notNull(),
    /** 动漫类型 */
    type: animeTypeEnum().notNull(),
    /** 动漫年份 */
    year: smallint().notNull(),
    /** 动漫月份 */
    month: animeMonthEnum().notNull(),
    /** 动漫导演 */
    director: varchar({ length: 25 }).notNull(),
    /** 动漫声优 */
    cv: text().notNull(),
    /** 动漫所属季 / 系列内排序号：必填，支持 0 与 x.5（同剧集集号） */
    season: real().notNull(),
    /** 动漫所属季名称 */
    seasonName: varchar('season_name', { length: 25 }),
    /** 动漫平均评分 */
    avgScore: real('avg_score').notNull().default(0),
    /** 动漫评分人数 */
    scoreCount: integer('score_count').notNull().default(0),
    ...timestamps
  },
  table => [
    index('anime_series_id_idx').on(table.seriesId),
    // pg_trgm 索引：btree 无法服务 ILIKE '%kw%'，模糊搜索统一走 trgm
    index('anime_name_trgm_idx').using('gin', sql`${table.name} gin_trgm_ops`),
    // 同一系列下每季唯一，防止并发插入重复番剧（路由层的预检查存在竞态）
    unique('anime_series_season_unique').on(table.seriesId, table.season),
    index('anime_filter_idx').on(
      table.type,
      table.status,
      table.year,
      table.month
    )
  ]
);

/**
 * 番剧亲和表（协同过滤共现矩阵）：
 * 由定时任务全量重建，score = 同时与两番剧有过互动（观看/追番/评分）的用户数，
 * 单番剧仅保留 top N 相关番，供「猜你喜欢」做 CF 加权
 */
export const animeAffinityTable = pgTable(
  'anime_affinity',
  {
    /** 源番剧ID */
    animeId: uuid('anime_id')
      .notNull()
      .references(() => animeTable.id, { onDelete: 'cascade' }),
    /** 相关番剧ID */
    relatedAnimeId: uuid('related_anime_id')
      .notNull()
      .references(() => animeTable.id, { onDelete: 'cascade' }),
    /** 共现得分：同时与两番剧互动的用户数 */
    score: integer().notNull(),
    ...timestamps
  },
  table => [
    primaryKey({ columns: [table.animeId, table.relatedAnimeId] }),
    index('anime_affinity_related_idx').on(table.relatedAnimeId)
  ]
);
