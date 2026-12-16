import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  smallint,
  timestamp,
  unique,
  uuid,
  varchar
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { idColumn, timestamps } from '../columns.helpers.js';
import { usersTable } from '../users/index.js';
import { animeTable } from '../anime/index.js';
import { videosTable } from '../videos/index.js';
import { animeTypeEnum } from '../anime/enums.js';
import {
  cardPackLayerEnum,
  cardPackSourceEnum,
  cardTierEnum,
  cardWeightModeEnum
} from './enums.js';

/** 番剧季度（对应 anime.month 的四值枚举） */
export type CardPackMonth = 'january' | 'april' | 'july' | 'october';

/** 年份筛选：具体年份或 'all'（全部年份） */
export type CardPackYear = number | 'all';

/** 季度筛选：具体季度或 'all'（全部季度） */
export type CardPackMonthFilter = CardPackMonth | 'all';

/**
 * 卡包筛选条件
 *
 * - `type`：季度包按番剧类型切片
 * - `tagId`：标签包按标签切片
 * - `year`：年份（缺失 / 'all' = 全部年份）
 * - `month`：季度（缺失 / 'all' = 全部季度）
 *
 * 前两者受层约束，`year` / `month` 对非 craft 层都可叠加做交集筛选。
 */
export interface CardPackFilter {
  type?: (typeof animeTypeEnum.enumValues)[number];
  tagId?: string;
  year?: CardPackYear;
  month?: CardPackMonthFilter;
}

/** 解析后的筛选条件（发包时落库；与 filter 同形，保留独立名字兼容历史数据） */
export type ResolvedCardPackFilter = CardPackFilter;

/** 档位权重表，key 为档位，value 为百分比（合计 100） */
export type CardTierWeights = Partial<Record<string, number>>;

/**
 * 一包固定开出一张卡
 *
 * 产品定死的规则，不按 def 配置：卡牌粒度是「番剧」，一包里塞三张很容易
 * 开出同一个封面（同一部番不同装帧），观感像「只出了一张」。做成常量而
 * 不是每个 def 各填一遍，避免有人改 seeder 时漏掉某层。
 * `card_pack_defs.card_count` 保留（客户端展示「1 张」要用、历史包也要能渲染），
 * 但写入值与抽取张数都取自这里。
 */
export const CARD_PACK_CARD_COUNT = 1;

/** 卡包定义 */
export const cardPackDefsTable = pgTable(
  'card_pack_defs',
  {
    id: idColumn(),
    layer: cardPackLayerEnum().notNull(),
    /** 该层份额（同层一致，四层合计 100） */
    layerWeight: smallint('layer_weight').notNull().default(0),
    weightMode: cardWeightModeEnum('weight_mode').notNull().default('sqrt'),
    filter: jsonb().$type<CardPackFilter>().notNull().default({}),
    /** 标题即定义的唯一标识（不可重复） */
    title: varchar({ length: 24 }).notNull().unique(),
    subtitle: varchar({ length: 32 }).notNull(),
    themeHue: smallint('theme_hue').notNull().default(210),
    pattern: varchar({ length: 16 }).notNull(),
    tierWeights: jsonb('tier_weights').$type<CardTierWeights>().notNull(),
    maxTier: cardTierEnum('max_tier').notNull().default('UR'),
    /** 展示用张数，恒等于 CARD_PACK_CARD_COUNT（列保留是为了历史包渲染与客户端字段） */
    cardCount: smallint('card_count').notNull().default(CARD_PACK_CARD_COUNT),
    /** 池子门槛，低于它本次不参与抽取 */
    minPool: smallint('min_pool').notNull().default(5),
    /** 运维开关，不是生命周期：关掉只是本次不上架，历史包照常渲染 */
    enabled: boolean().notNull().default(true),
    ...timestamps
  },
  table => [index('card_pack_defs_layer_idx').on(table.layer, table.enabled)]
);

/** 实物卡包（用户持有） */
export const cardPacksTable = pgTable(
  'card_packs',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => usersTable.id, { onDelete: 'cascade' }),
    /** restrict：定义不可硬删，只能 enabled=false，否则历史包渲染崩 */
    defId: uuid('def_id')
      .notNull()
      .references(() => cardPackDefsTable.id, { onDelete: 'restrict' }),
    source: cardPackSourceEnum().notNull(),
    /** 发包瞬间解析后的 filter（含具体 year/month） */
    resolvedFilter: jsonb('resolved_filter')
      .$type<ResolvedCardPackFilter>()
      .notNull()
      .default({}),
    acquiredAt: timestamp('acquired_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** null = 未开 */
    openedAt: timestamp('opened_at', { withTimezone: true, mode: 'date' })
  },
  table => [
    index('card_packs_user_opened_idx').on(table.userId, table.openedAt),
    index('card_packs_def_acquired_idx').on(table.defId, table.acquiredAt),
    index('card_packs_user_source_idx').on(
      table.userId,
      table.source,
      table.acquiredAt
    ),
    // 库存查询只扫未开包
    index('card_packs_user_unopened_idx')
      .on(table.userId, table.defId)
      .where(sql`${table.openedAt} IS NULL`)
  ]
);

/** 开包流水：兼做幂等回放与审计（已开过的包再请求直接读这里，不重抽） */
export const packItemsTable = pgTable(
  'pack_items',
  {
    id: idColumn(),
    packId: uuid('pack_id')
      .notNull()
      .references(() => cardPacksTable.id, { onDelete: 'cascade' }),
    animeId: uuid('anime_id')
      .notNull()
      .references(() => animeTable.id, { onDelete: 'cascade' }),
    tier: cardTierEnum().notNull(),
    /** 该用户此前没有这张 */
    isNew: boolean('is_new').notNull().default(false),
    /** 包内顺序（动画用） */
    ordinal: smallint().notNull().default(0)
  },
  table => [index('pack_items_pack_idx').on(table.packId)]
);

/** 卡片库存：主键 (user, anime, tier)，同番五档互不覆盖 */
export const userCardsTable = pgTable(
  'user_cards',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => usersTable.id, { onDelete: 'cascade' }),
    animeId: uuid('anime_id')
      .notNull()
      .references(() => animeTable.id, { onDelete: 'cascade' }),
    tier: cardTierEnum().notNull(),
    count: integer().notNull().default(1),
    firstAt: timestamp('first_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [
    primaryKey({ columns: [table.userId, table.animeId, table.tier] }),
    index('user_cards_user_idx').on(table.userId)
  ]
);

/** 每日签到：唯一 (user, day) 是签到幂等的唯一依据 */
export const checkinsTable = pgTable(
  'checkins',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => usersTable.id, { onDelete: 'cascade' }),
    /** UTC+8 的日期 */
    day: date().notNull(),
    /** 当天签到得到的包（重复请求时用于回放，定义可由 pack 反查） */
    packId: uuid('pack_id').references(() => cardPacksTable.id, {
      onDelete: 'set null'
    }),
    /** 连签天数，仅展示 */
    streak: smallint().notNull().default(1),
    ...timestamps
  },
  table => [unique('checkins_user_day_unique').on(table.userId, table.day)]
);

/** 用户钱包（目前只有星尘） */
export const userWalletTable = pgTable('user_wallet', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => usersTable.id, { onDelete: 'cascade' }),
  dust: integer().notNull().default(0),
  updatedAt: timestamps.updatedAt
});

/** 本次进度基准（与 histories 分离，不覆盖续播事实来源） */
export const playPositionsTable = pgTable(
  'play_positions',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => usersTable.id, { onDelete: 'cascade' }),
    videoId: uuid('video_id')
      .notNull()
      .references(() => videosTable.id, { onDelete: 'cascade' }),
    lastTime: real('last_time').notNull().default(0),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [primaryKey({ columns: [table.userId, table.videoId] })]
);

/** 当日观看累计（跨集累计，否则看 3 集各 15 分钟永远不到阈值） */
export const watchDaysTable = pgTable(
  'watch_days',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => usersTable.id, { onDelete: 'cascade' }),
    day: date().notNull(),
    seconds: integer().notNull().default(0),
    /** 已判定次数（≤ 4） */
    checks: smallint().notNull().default(0),
    /** 已掉包数（≤ 2） */
    drops: smallint().notNull().default(0)
  },
  table => [primaryKey({ columns: [table.userId, table.day] })]
);
