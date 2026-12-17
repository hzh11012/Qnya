import { z } from 'zod';
import {
  AnimeTypeSchema,
  EmailSchema,
  IdSchema,
  PaginationQuerySchema
} from './common.js';

const CARD_TIER_ORDER = ['N', 'R', 'SR', 'SSR', 'UR'] as const;

/** 卡片档位 */
export const CardTierSchema = z.enum(CARD_TIER_ORDER);

/** 卡包层 */
export const CardPackLayerSchema = z.enum(['season', 'year', 'tag', 'craft']);

/** 客户端可见的卡包定义摘要（不含 filter / weights / enabled） */
export const PublicDefSchema = z.object({
  id: IdSchema,
  layer: CardPackLayerSchema,
  title: z.string(),
  subtitle: z.string(),
  themeHue: z.number(),
  pattern: z.string(),
  maxTier: CardTierSchema,
  cardCount: z.number()
});

/** 开包得到的单张卡 */
export const CardItemSchema = z.object({
  animeId: IdSchema,
  name: z.string(),
  cover: z.string(),
  type: AnimeTypeSchema,
  year: z.number(),
  seasonName: z.string().nullable(),
  tier: CardTierSchema,
  isNew: z.boolean(),
  inCollection: z.boolean()
});

/** 首屏概览 */
export const CardsOverviewSchema = z.object({
  checkedIn: z.boolean(),
  streak: z.number(),
  dust: z.number(),
  packs: z.number(),
  cards: z.number(),
  available: z.array(PublicDefSchema)
});

/** 库存分组（按 def 聚合，只含未开包） */
export const PackGroupSchema = z.object({
  def: PublicDefSchema,
  count: z.number(),
  oldestAt: z.string().nullable(),
  packIds: z.array(IdSchema)
});

/** 库存列表分页参数：粒度是「组」（同 def 的未开包合成一张卡），与其它列表共用 page/pageSize */
export const CardPackListQuerySchema = z.preprocess(
  val => val ?? {},
  z.object({ ...PaginationQuerySchema })
);

export type CardPackListQuery = z.infer<typeof CardPackListQuerySchema>;

/** 库存分页响应：total 是分组数（不是包数） */
export const CardPackListSchema = z.object({
  items: z.array(PackGroupSchema),
  total: z.number()
});

/** 签到结果 */
export const CheckinResultSchema = z.object({
  alreadyChecked: z.boolean(),
  streak: z.number(),
  pack: z
    .object({
      packId: IdSchema,
      def: PublicDefSchema
    })
    .nullable()
});

/** 开包结果 */
export const OpenPacksResultSchema = z.object({
  packs: z.array(
    z.object({
      packId: IdSchema,
      def: PublicDefSchema,
      cards: z.array(CardItemSchema)
    })
  ),
  dust: z.number()
});

/** 图鉴条目 */
const TierCountsSchema = z.object({
  N: z.number(),
  R: z.number(),
  SR: z.number(),
  SSR: z.number(),
  UR: z.number()
});

/** 图鉴条目：一张卡（番剧 × 档位），count 是持有张数（含重复） */
export const BinderCardSchema = z.object({
  animeId: IdSchema,
  name: z.string(),
  cover: z.string(),
  type: AnimeTypeSchema,
  year: z.number(),
  month: z.string(),
  seasonName: z.string().nullable(),
  tier: CardTierSchema,
  count: z.number(),
  lastAt: z.string().nullable()
});

/** 图鉴分页参数：与其它列表共用 page/pageSize，tier 是档位筛选（不传=全部），
 * keyword 按番名筛选（只在自己的收藏里找，不查全站） */
export const BinderQuerySchema = z.preprocess(
  val => val ?? {},
  z.object({
    ...PaginationQuerySchema,
    tier: CardTierSchema.optional(),
    keyword: z.string().trim().max(100).optional()
  })
);

export type BinderQuery = z.infer<typeof BinderQuerySchema>;

/**
 * 图鉴分页响应：total 是当前筛选下的卡种数（番剧 × 档位，去重后）。
 * stats 是全量统计（不受 tier 影响），首屏统计行与筛选角标都读它。
 */
export const BinderSchema = z.object({
  items: z.array(BinderCardSchema),
  total: z.number(),
  stats: z.object({
    /** 可收集番剧数（按角色过滤成人内容后） */
    anime: z.number(),
    /** 已有至少一张卡的番剧数 */
    animeOwned: z.number(),
    /** 可收集卡种总数 = anime × 5 */
    tiers: z.number(),
    /** 已拥有卡种数 */
    owned: z.number(),
    /** 卡张数（含重复） */
    cards: z.number(),
    /** 重复张数 = cards - owned */
    duplicates: z.number(),
    /** 集齐 N/R/SR/SSR 四档的番剧数 */
    fourFull: z.number(),
    /** 已有 UR 的番剧数 */
    ur: z.number(),
    /** 各档已拥有卡种数（筛选角标） */
    tierOwned: TierCountsSchema
  })
});

/** 卡详情 */
export const CardDetailSchema = z.object({
  anime: z.object({
    id: IdSchema,
    name: z.string(),
    cover: z.string(),
    banner: z.string(),
    description: z.string(),
    type: AnimeTypeSchema,
    year: z.number(),
    month: z.string(),
    seasonName: z.string().nullable(),
    avgScore: z.number(),
    scoreCount: z.number()
  }),
  tiers: TierCountsSchema,
  videoId: IdSchema.nullable()
});

/** 分解请求 */
export const DecomposeBodySchema = z
  .object({
    items: z
      .array(
        z.object({
          animeId: IdSchema,
          tier: CardTierSchema,
          count: z.number().int().min(1).max(999)
        })
      )
      .min(1)
      .max(200),
    dryRun: z.boolean().optional().default(false)
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.items.forEach((item, index) => {
      const key = `${item.animeId}:${item.tier}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index],
          message: '同一张卡不能重复提交'
        });
      }
      seen.add(key);
    });
  });

export const DecomposeResultSchema = z.object({
  gained: z.number(),
  dust: z.number(),
  plan: z.array(
    z.object({
      animeId: IdSchema,
      tier: CardTierSchema,
      count: z.number(),
      max: z.number(),
      accepted: z.number()
    })
  )
});

/** 一键分解结果：全账号所有重复卡（每档留 1 张）一次分完 */
export const DecomposeAllResultSchema = z.object({
  count: z.number(),
  gained: z.number(),
  dust: z.number()
});

/** 合成请求 */
export const CraftBodySchema = z.object({
  count: z.number().int().min(1).max(10)
});

export const CraftResultSchema = z.object({
  dust: z.number(),
  packs: z.array(IdSchema),
  def: PublicDefSchema
});

/** 观看掉落进度 */
export const WatchProgressSchema = z.object({
  seconds: z.number(),
  checks: z.number(),
  drops: z.number(),
  nextAt: z.number().nullable()
});

/** 心跳响应里带的 drop（与观看掉落共用同一形状） */
export const WatchDropSchema = z
  .object({
    packId: IdSchema,
    def: PublicDefSchema
  })
  .nullable();

export const OpenPacksBodySchema = z.object({
  packIds: z.array(IdSchema).min(1).max(10)
});

// ============================================
// 管理端（/api/admin/cards）
// ============================================

/** 卡包来源 */
export const CardPackSourceSchema = z.enum([
  'checkin',
  'watch',
  'craft',
  'admin'
]);

/** 层内权重模式 */
export const CardWeightModeSchema = z.enum(['sqrt', 'equal']);

const AnimeMonthSchema = z.enum(['january', 'april', 'july', 'october']);

/** 年份筛选：具体年份或 'all'（全部年份） */
const CardPackFilterYearSchema = z.union([
  z.literal('all'),
  z.number().int().min(1980).max(2100)
]);

/** 季度筛选：四值枚举或 'all'（全部季度） */
const CardPackFilterMonthSchema = z.enum([
  'all',
  'january',
  'april',
  'july',
  'october'
]);

/** 卡包筛选条件：type / tagId 按层约束，year / month 可叠加（'all' = 全部） */
export const CardPackFilterInputSchema = z.object({
  type: AnimeTypeSchema.optional(),
  tagId: IdSchema.optional(),
  year: CardPackFilterYearSchema.optional(),
  month: CardPackFilterMonthSchema.optional()
});

/** 解析后的筛选条件（与 filter 同形；落库与响应统一用它） */
export const ResolvedCardPackFilterSchema = z.object({
  type: AnimeTypeSchema.optional(),
  tagId: IdSchema.optional(),
  year: CardPackFilterYearSchema.optional(),
  month: CardPackFilterMonthSchema.optional()
});

/** 五档权重（缺省按 0，合计必须为 100） */
const CardTierWeightsInputSchema = z
  .object({
    N: z.number().min(0).max(100).default(0),
    R: z.number().min(0).max(100).default(0),
    SR: z.number().min(0).max(100).default(0),
    SSR: z.number().min(0).max(100).default(0),
    UR: z.number().min(0).max(100).default(0)
  })
  .refine(w => Math.abs(w.N + w.R + w.SR + w.SSR + w.UR - 100) < 0.01, {
    message: '档位权重合计必须等于 100'
  });

/** filter 形状随层固定：层决定哪些字段有意义，服务端按层校验避免存进永远不生效的条件 */
const refineFilterForLayer = (
  layer: z.infer<typeof CardPackLayerSchema>,
  filter: z.infer<typeof CardPackFilterInputSchema>,
  ctx: z.RefinementCtx
) => {
  const fail = (message: string) =>
    ctx.addIssue({ code: 'custom', path: ['filter'], message });

  if (layer === 'craft') {
    if (
      filter.type !== undefined ||
      filter.tagId !== undefined ||
      filter.year !== undefined ||
      filter.month !== undefined
    ) {
      fail('基础包不接受筛选条件（filter 必须为空对象）');
    }
    return;
  }

  if (layer === 'tag') {
    if (!filter.tagId) fail('标签包必须指定 tagId');
    if (filter.type !== undefined) {
      fail('标签包只支持 tagId，不能同时指定 type');
    }
    return;
  }

  if (filter.tagId !== undefined) {
    fail('只有标签包可以指定 tagId');
  }

  if (layer === 'season') {
    if (!filter.type) fail('季度包必须指定番剧类型');
    return;
  }

  // year：年度包不限类型 / 标签，可叠加 year / month 筛选
  if (filter.type !== undefined) {
    fail('年度包不能指定番剧类型');
  }
};

const CardPackDefFieldsSchema = z.object({
  layer: CardPackLayerSchema,
  layerWeight: z.number().int().min(0).max(100),
  weightMode: CardWeightModeSchema,
  filter: CardPackFilterInputSchema,
  title: z.string().trim().min(1, '标题不能为空').max(24, '标题最多 24 个字符'),
  subtitle: z
    .string()
    .trim()
    .min(1, '副标题不能为空')
    .max(32, '副标题最多 32 个字符'),
  themeHue: z.number().int().min(0).max(360),
  pattern: z.string().trim().min(1).max(16),
  tierWeights: CardTierWeightsInputSchema,
  maxTier: CardTierSchema,
  minPool: z.number().int().min(0).max(32767),
  enabled: z.boolean()
});

const refineDefFields = (
  value: z.infer<typeof CardPackDefFieldsSchema>,
  ctx: z.RefinementCtx
) => {
  refineFilterForLayer(value.layer, value.filter, ctx);
  if (value.layer === 'craft' && value.layerWeight !== 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['layerWeight'],
      message: '基础包不参与掉落，层权重必须为 0'
    });
  }
  // 高于封顶档位的权重不生效，统一要求为 0，避免配置与实际抽取不一致
  const maxIndex = CARD_TIER_ORDER.indexOf(value.maxTier);
  for (const tier of CARD_TIER_ORDER.slice(maxIndex + 1)) {
    if (value.tierWeights[tier] > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['tierWeights', tier],
        message: `高于封顶档位 ${value.maxTier} 的 ${tier} 权重必须为 0`
      });
    }
  }
};

/** 新建卡包定义 */
export const CardPackDefCreateSchema =
  CardPackDefFieldsSchema.superRefine(refineDefFields);

/** 更新卡包定义（部分字段；repository 合并后按完整定义重新校验） */
export const CardPackDefUpdateSchema = CardPackDefFieldsSchema.partial();

export type CardPackDefFields = z.infer<typeof CardPackDefFieldsSchema>;
export type CardPackDefCreate = z.infer<typeof CardPackDefCreateSchema>;
export type CardPackDefUpdate = z.infer<typeof CardPackDefUpdateSchema>;

/** 管理端看到的卡包定义（含运营字段与实时池子大小） */
export const AdminCardPackDefSchema = z.object({
  id: IdSchema,
  layer: CardPackLayerSchema,
  layerWeight: z.number(),
  weightMode: CardWeightModeSchema,
  filter: CardPackFilterInputSchema,
  title: z.string(),
  subtitle: z.string(),
  themeHue: z.number(),
  pattern: z.string(),
  tierWeights: z.object({
    N: z.number(),
    R: z.number(),
    SR: z.number(),
    SSR: z.number(),
    UR: z.number()
  }),
  maxTier: CardTierSchema,
  minPool: z.number(),
  enabled: z.boolean(),
  /** 当前池子大小（按全量口径，含里番） */
  poolSize: z.number(),
  /** 池子是否达到 minPool（达标的掉落层才参与抽取） */
  eligible: z.boolean(),
  /** 该定义累计发出的包数 */
  packCount: z.number()
});

export type AdminCardPackDef = z.infer<typeof AdminCardPackDefSchema>;

/** 定义列表筛选 */
export const AdminCardPackDefListQuerySchema = z.preprocess(
  val => val ?? {},
  z.object({
    ...PaginationQuerySchema,
    keyword: z.string().trim().max(100).optional(),
    layer: CardPackLayerSchema.optional(),
    enabled: z
      .enum(['true', 'false'])
      .transform(val => val === 'true')
      .optional()
  })
);

export type AdminCardPackDefListQuery = z.infer<
  typeof AdminCardPackDefListQuerySchema
>;

export const AdminCardPackDefListSchema = z.object({
  items: z.array(AdminCardPackDefSchema),
  total: z.number()
});

/** 池子预览：按 filter（不落库）或已存定义查看命中番剧 */
export const AdminCardPackPreviewBodySchema = z
  .object({
    layer: CardPackLayerSchema,
    filter: CardPackFilterInputSchema
  })
  .superRefine((value, ctx) => {
    refineFilterForLayer(value.layer, value.filter, ctx);
  });

export type AdminCardPackPreviewBody = z.infer<
  typeof AdminCardPackPreviewBodySchema
>;

export const AdminCardPackPreviewItemSchema = z.object({
  id: IdSchema,
  name: z.string(),
  cover: z.string(),
  year: z.number(),
  month: AnimeMonthSchema
});

export const AdminCardPackPreviewSchema = z.object({
  resolvedFilter: ResolvedCardPackFilterSchema,
  total: z.number(),
  items: z.array(AdminCardPackPreviewItemSchema)
});

export type AdminCardPackPreview = z.infer<typeof AdminCardPackPreviewSchema>;

/** 发放记录筛选（全站流水，不是个人库存） */
export const AdminCardPackListQuerySchema = z.preprocess(
  val => val ?? {},
  z.object({
    ...PaginationQuerySchema,
    /** 匹配用户邮箱 / 昵称 */
    keyword: z.string().trim().max(100).optional(),
    userId: IdSchema.optional(),
    defId: IdSchema.optional(),
    source: CardPackSourceSchema.optional(),
    opened: z
      .enum(['true', 'false'])
      .transform(val => val === 'true')
      .optional()
  })
);

export type AdminCardPackListQuery = z.infer<
  typeof AdminCardPackListQuerySchema
>;

export const AdminCardPackItemSchema = z.object({
  id: IdSchema,
  userName: z.string(),
  email: z.string(),
  def: z.object({
    id: IdSchema,
    title: z.string(),
    layer: CardPackLayerSchema
  }),
  source: CardPackSourceSchema,
  acquiredAt: z.string(),
  openedAt: z.string().nullable()
});

export type AdminCardPackItem = z.infer<typeof AdminCardPackItemSchema>;

export const AdminCardPackListSchema = z.object({
  items: z.array(AdminCardPackItemSchema),
  total: z.number()
});

/** 手动发放：emails 为空 = 全部启用用户；quantity 为每个目标用户发放的包数 */
export const AdminCardGrantBodySchema = z.object({
  defId: IdSchema,
  /** 每个目标用户发放的数量（默认 1，单次最多 100） */
  quantity: z.number().int().min(1).max(100).default(1),
  emails: z.array(EmailSchema).min(1).max(500).optional()
});

export type AdminCardGrantBody = z.infer<typeof AdminCardGrantBodySchema>;

export const AdminCardGrantResultSchema = z.object({
  defId: IdSchema,
  granted: z.number()
});

/** 分布体检：实际档位分布 vs 配置权重（按已开包折算）与来源构成 */
export const AdminCardsStatsSchema = z.object({
  totals: z.object({
    defs: z.number(),
    enabledDefs: z.number(),
    packs: z.number(),
    unopened: z.number(),
    opened: z.number(),
    checkinsToday: z.number(),
    packsToday: z.number(),
    cardsHeld: z.number(),
    dust: z.number(),
    dustHolders: z.number()
  }),
  sources: z.array(
    z.object({
      source: CardPackSourceSchema,
      packs: z.number(),
      opened: z.number()
    })
  ),
  tiers: z.array(
    z.object({
      tier: CardTierSchema,
      actual: z.number(),
      expected: z.number()
    })
  )
});

export type AdminCardsStats = z.infer<typeof AdminCardsStatsSchema>;
