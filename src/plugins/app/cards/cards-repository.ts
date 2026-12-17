import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import {
  and,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  ne,
  or,
  sql,
  type SQL
} from 'drizzle-orm';
import {
  animeTable,
  animeToTagsTable,
  CARD_PACK_CARD_COUNT,
  cardPackDefsTable,
  cardPacksTable,
  checkinsTable,
  collectionsTable,
  packItemsTable,
  playPositionsTable,
  userCardsTable,
  userWalletTable,
  usersTable,
  videosTable,
  watchDaysTable
} from '../../../db/index.js';
import type {
  CardPackFilter,
  CardPackMonth,
  CardTierWeights,
  ResolvedCardPackFilter
} from '../../../db/cards/tables.js';
import {
  CARD_TIER_ORDER,
  cardPackSourceEnum,
  type CardPackLayer,
  type CardPackSource,
  type CardTier
} from '../../../db/cards/enums.js';
import type { AnimeType } from '../../../db/anime/enums.js';
import { pickDef, pickTier, rollDrop } from '../../../utils/card-draw.js';
import {
  concreteFilterMonth,
  concreteFilterYear,
  resolveFilter
} from '../../../utils/card-filter.js';
import { addDays, isDayInTz, todayInTz } from '../../../utils/day.js';
import { escapeLike } from '../../../utils/like.js';
import {
  CardPackDefCreateSchema,
  type AdminCardPackDef,
  type AdminCardPackDefListQuery,
  type AdminCardPackItem,
  type AdminCardPackListQuery,
  type AdminCardPackPreview,
  type AdminCardPackPreviewBody,
  type AdminCardGrantBody,
  type AdminCardsStats,
  type CardPackDefFields,
  type CardPackDefUpdate
} from '../../../schemas/cards.js';

declare module 'fastify' {
  interface FastifyInstance {
    cardsRepository: ReturnType<typeof createCardsRepository>;
  }
}

/** 一次判定所需的有效观看秒数（40 分钟） */
const CHECK_SECONDS = 2400;
/** 每日最多判定次数 */
const MAX_CHECKS = 4;
/** 每日最多掉落包数 */
const MAX_DROPS = 2;
/** 单次判定掉落概率 */
const DROP_RATE = 0.08;
/** 合成一个基础包所需星尘 */
const CRAFT_COST = 50;
/** 单张增量上限（心跳 10s，30s 为抖动余量；超出视为拖动/跳转） */
const MAX_DELTA_SECONDS = 30;

/** 分解价：只有 count ≥ 2 的卡能分，保证图鉴永远留一张 */
const DECOMPOSE_DUST: Record<CardTier, number> = {
  N: 1,
  R: 3,
  SR: 10,
  SSR: 30,
  UR: 100
};

type DefRow = typeof cardPackDefsTable.$inferSelect;

export interface DefState {
  def: DefRow;
  resolved: ResolvedCardPackFilter;
  poolSize: number;
  eligible: boolean;
}

/** 客户端拿到的 def 摘要（不含 filter / weights / enabled 等运营字段） */
export interface PublicDef {
  id: string;
  layer: CardPackLayer;
  title: string;
  subtitle: string;
  themeHue: number;
  pattern: string;
  maxTier: CardTier;
  cardCount: number;
}

export interface CardItem {
  animeId: string;
  name: string;
  cover: string;
  type: AnimeType;
  year: number;
  seasonName: string | null;
  tier: CardTier;
  isNew: boolean;
  inCollection: boolean;
}

const toPublicDef = (def: DefRow): PublicDef => ({
  id: def.id,
  layer: def.layer,
  title: def.title,
  subtitle: def.subtitle,
  themeHue: def.themeHue,
  pattern: def.pattern,
  maxTier: def.maxTier,
  // 客户端拿这个值渲染包面「N 张」标签，恒等于实际抽出的张数
  cardCount: CARD_PACK_CARD_COUNT
});

/** 池子索引 Redis 缓存时长（秒） */
const POOL_INDEX_CACHE_TTL = 30;

const createCardsRepository = (fastify: FastifyInstance) => {
  const { db, redis, rbac } = fastify;

  /** 可见性过滤（草稿 + 无权限的成人类型），与现有仓储同一写法 */
  const visibleSql = (excludeTypes?: AnimeType[]) => sql`
    ${animeTable.status} <> 'draft'
    ${
      excludeTypes?.length
        ? sql`AND ${animeTable.type} NOT IN (${sql.join(
            excludeTypes.map(type => sql`${type}`),
            sql`, `
          )})`
        : sql``
    }`;

  /**
   * 池子索引：一份轻量的番剧属性清单（类型 / 年份 / 季度 / 标签），
   * 按 filter 在内存里做交集计数——支持 type + tagId + year + month 任意组合，
   * 不必为每个组合各建聚合切片。
   *
   * 带 30 秒 Redis 缓存（按权限维度分 key，全量 / 排除成人各一份）：
   * 番剧到万级后每次都全表聚合 + 传输一万行不划算，30 秒延迟可接受；
   * 角色权限维度必须进 key，否则普通用户会看到里番数量。
   * Redis 读写失败时降级为直接查库，不阻塞卡包流程。
   */
  const getPoolIndex = async (role: string): Promise<PoolIndex> => {
    const excludeTypes = rbac.excludeTypesFor(role);
    const cacheKey = `cards:pool:v3:${
      excludeTypes?.length ? [...excludeTypes].sort().join(',') : 'full'
    }`;

    const cached = await redis.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached) as PoolIndex;
      } catch {
        // 缓存内容损坏时当作未命中，下面重新查库写入
      }
    }

    const { rows } = await db.execute<{
      type: AnimeType;
      year: number;
      month: CardPackMonth;
      tag_ids: string[] | null;
    }>(sql`
      SELECT ${animeTable.type} AS type,
             ${animeTable.year} AS year,
             ${animeTable.month} AS month,
             COALESCE(
               array_agg(DISTINCT ${animeToTagsTable.tagId})
                 FILTER (WHERE ${animeToTagsTable.tagId} IS NOT NULL),
               ARRAY[]::uuid[]
             ) AS tag_ids
      FROM ${animeTable}
      LEFT JOIN ${animeToTagsTable}
        ON ${animeToTagsTable.animeId} = ${animeTable.id}
      WHERE ${visibleSql(excludeTypes)}
      GROUP BY ${animeTable.id}
    `);

    const index: PoolIndex = {
      entries: rows.map(row => ({
        type: row.type,
        year: row.year,
        month: row.month,
        tagIds: row.tag_ids ?? []
      }))
    };
    await redis
      .set(cacheKey, JSON.stringify(index), 'EX', POOL_INDEX_CACHE_TTL)
      .catch(() => undefined);
    return index;
  };

  /** 按解析后的 filter 从索引取池子大小 */
  const poolSizeOf = (index: PoolIndex, resolved: ResolvedCardPackFilter) => {
    const year = concreteFilterYear(resolved);
    const month = concreteFilterMonth(resolved);
    let count = 0;
    for (const entry of index.entries) {
      if (resolved.type && entry.type !== resolved.type) continue;
      if (resolved.tagId && !entry.tagIds.includes(resolved.tagId)) continue;
      if (year !== null && entry.year !== year) continue;
      if (month !== null && entry.month !== month) continue;
      count += 1;
    }
    return count;
  };

  /** 池子查询条件：与 randomAnimeId 同一套口径（草稿不进池；按角色排除成人类型） */
  const filterConditions = (
    resolved: ResolvedCardPackFilter,
    excludeTypes?: AnimeType[]
  ) => {
    const conditions: SQL[] = [sql`${animeTable.status} <> 'draft'`];
    if (excludeTypes?.length) {
      conditions.push(
        sql`${animeTable.type} NOT IN (${sql.join(
          excludeTypes.map(type => sql`${type}`),
          sql`, `
        )})`
      );
    }
    if (resolved.type) {
      conditions.push(sql`${animeTable.type} = ${resolved.type}`);
    }
    if (resolved.tagId) {
      conditions.push(
        exists(
          db
            .select({ one: sql`1` })
            .from(animeToTagsTable)
            .where(
              and(
                eq(animeToTagsTable.animeId, animeTable.id),
                eq(animeToTagsTable.tagId, resolved.tagId)
              )
            )
        )
      );
    }
    const year = concreteFilterYear(resolved);
    if (year !== null) {
      conditions.push(sql`${animeTable.year} = ${year}`);
    }
    const month = concreteFilterMonth(resolved);
    if (month !== null) {
      conditions.push(sql`${animeTable.month} = ${month}`);
    }
    return conditions;
  };

  const poolWhere = (
    resolved: ResolvedCardPackFilter,
    excludeTypes?: AnimeType[]
  ) => and(...filterConditions(resolved, excludeTypes));

  /** 全部启用中的 def + 池子大小 + 是否达标（admin 与抽取共用） */
  const getDefStates = async (role: string): Promise<DefState[]> => {
    const [defs, index] = await Promise.all([
      db
        .select()
        .from(cardPackDefsTable)
        .where(eq(cardPackDefsTable.enabled, true)),
      getPoolIndex(role)
    ]);

    return defs
      .map(def => {
        const resolved = resolveFilter(def.filter);
        const poolSize = poolSizeOf(index, resolved);
        return {
          def,
          resolved,
          poolSize,
          eligible: def.layer !== 'craft' && poolSize >= def.minPool
        };
      })
      .sort((a, b) => a.def.title.localeCompare(b.def.title, 'zh-CN'));
  };

  /** 抽一个 def（签到与观看掉落共用同一套分布） */
  const pickPackDef = async (role: string, rnd = Math.random) => {
    const states = await getDefStates(role);
    const candidates = states
      .filter(state => state.eligible)
      .map(state => ({
        def: state.def,
        resolved: state.resolved,
        layer: state.def.layer,
        layerWeight: state.def.layerWeight,
        weightMode: state.def.weightMode,
        poolSize: state.poolSize,
        minPool: state.def.minPool
      }));

    const picked = pickDef(candidates, rnd);
    if (!picked) return null;
    return { def: picked.def, resolved: picked.resolved };
  };

  /** 发一个包（必须在事务里调用，tx 可以是 db 也可以是事务对象） */
  const insertPack = async (
    tx: Pick<typeof db, 'insert'>,
    userId: string,
    source: CardPackSource,
    def: DefRow,
    resolved: ResolvedCardPackFilter
  ) => {
    const [pack] = await tx
      .insert(cardPacksTable)
      .values({
        userId,
        defId: def.id,
        source,
        resolvedFilter: resolved
      })
      .returning();
    return pack;
  };

  /** 在当前进程内抽一个 def 并落包；返回 null 表示当下没有合格 def */
  const grantPack = async (
    tx: Pick<typeof db, 'insert'>,
    userId: string,
    role: string,
    source: CardPackSource
  ) => {
    const picked = await pickPackDef(role);
    if (!picked) return null;
    const pack = await insertPack(
      tx,
      userId,
      source,
      picked.def,
      picked.resolved
    );
    return { pack, def: picked.def, resolved: picked.resolved };
  };

  /** 池子里均匀抽一部番（ORDER BY random() 在几百行上足够，且是真均匀） */
  const randomAnimeId = async (
    tx: Pick<typeof db, 'select'>,
    resolved: ResolvedCardPackFilter,
    excludeTypes?: AnimeType[]
  ) => {
    const rows = await tx
      .select({ id: animeTable.id })
      .from(animeTable)
      .where(poolWhere(resolved, excludeTypes))
      .orderBy(sql`random()`)
      .limit(1);

    return rows[0]?.id ?? null;
  };

  /**
   * 抽一包卡：**永远只有一张**
   *
   * 卡牌粒度是「番剧」，所以「一包多张」根本兑现不了多样性——同一部番有
   * 五档装帧，三张大概率是同一个封面，玩家会以为只出了一张。规则就此定死：
   * 一个包 = 一部番 = 一张卡，不读 def.cardCount（那是展示用的历史列）。
   *
   * 筛选条件按 filter 精确交集（类型 / 标签 / 年份 / 季度），不做逐级放宽；
   * 真正抽不到（池子为空）说明配置或数据有问题，直接报错。
   */
  const drawCards = async (
    tx: Pick<typeof db, 'select'>,
    def: DefRow,
    resolved: ResolvedCardPackFilter,
    excludeTypes?: AnimeType[]
  ) => {
    const weights = (def.tierWeights ?? {}) as CardTierWeights;
    const animeId = await randomAnimeId(tx, resolved, excludeTypes);
    if (animeId) {
      return [{ animeId, tier: pickTier(weights, def.maxTier) }];
    }
    throw fastify.httpErrors.conflict(
      '这个卡包对应的番剧池是空的，先补番再开吧'
    );
  };

  /** 签到 */
  const checkin = async (userId: string, role: string) => {
    const day = todayInTz();

    const resolveResult = async (alreadyChecked: boolean) => {
      const [record] = await db
        .select()
        .from(checkinsTable)
        .where(
          and(eq(checkinsTable.userId, userId), eq(checkinsTable.day, day))
        );

      const packs = record?.packId
        ? await db
            .select({
              id: cardPacksTable.id,
              resolvedFilter: cardPacksTable.resolvedFilter,
              def: cardPackDefsTable
            })
            .from(cardPacksTable)
            .innerJoin(
              cardPackDefsTable,
              eq(cardPacksTable.defId, cardPackDefsTable.id)
            )
            .where(eq(cardPacksTable.id, record.packId))
        : [];

      const first = packs[0];
      return {
        alreadyChecked,
        streak: record?.streak ?? 0,
        pack: first
          ? {
              packId: first.id,
              def: toPublicDef(first.def)
            }
          : null
      };
    };

    try {
      const granted = await db.transaction(async tx => {
        const inserted = await tx
          .insert(checkinsTable)
          .values({ userId, day, streak: 1 })
          .onConflictDoNothing({
            target: [checkinsTable.userId, checkinsTable.day]
          })
          .returning({ id: checkinsTable.id });

        // 0 行 = 今天已签，唯一索引是唯一真相源
        if (inserted.length === 0) return null;

        const yesterday = await tx
          .select({ streak: checkinsTable.streak })
          .from(checkinsTable)
          .where(
            and(
              eq(checkinsTable.userId, userId),
              eq(checkinsTable.day, addDays(day, -1))
            )
          );
        const streak = (yesterday[0]?.streak ?? 0) + 1;

        const result = await grantPack(tx, userId, role, 'checkin');

        await tx
          .update(checkinsTable)
          .set({ streak, packId: result?.pack.id ?? null })
          .where(
            and(eq(checkinsTable.userId, userId), eq(checkinsTable.day, day))
          );

        return { streak, result };
      });

      if (!granted) return resolveResult(true);

      return {
        alreadyChecked: false,
        streak: granted.streak,
        pack: granted.result
          ? {
              packId: granted.result.pack.id,
              def: toPublicDef(granted.result.def)
            }
          : null
      };
    } catch (error) {
      // 并发下第二个请求撞唯一索引（23505），转成幂等响应
      if ((error as { cause?: { code?: string } }).cause?.code === '23505') {
        return resolveResult(true);
      }
      throw error;
    }
  };

  /** 库存：按 def 分组，只含未开包。分页粒度是组（同 def 的包合成一张卡），
   * total 是分组数；分组数通常不多，但接口与其它列表同构，客户端可无限滚动 */
  const listPacks = async (
    userId: string,
    { page, pageSize }: { page: number; pageSize: number }
  ) => {
    const where = and(
      eq(cardPacksTable.userId, userId),
      sql`${cardPacksTable.openedAt} IS NULL`
    );

    const [rows, counted] = await Promise.all([
      db
        .select({
          def: cardPackDefsTable,
          count: sql<number>`count(*)::int`,
          oldestAt: sql<Date>`min(${cardPacksTable.acquiredAt})`,
          packIds: sql<
            string[]
          >`(array_agg(${cardPacksTable.id} order by ${cardPacksTable.acquiredAt}))`
        })
        .from(cardPacksTable)
        .innerJoin(
          cardPackDefsTable,
          eq(cardPacksTable.defId, cardPackDefsTable.id)
        )
        .where(where)
        .groupBy(cardPackDefsTable.id)
        // def.id 作次序兜底：同批入库的组 oldestAt 相同，没有它翻页会重复/漏
        .orderBy(
          sql`min(${cardPacksTable.acquiredAt}) asc`,
          cardPackDefsTable.id
        )
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      db
        .select({
          total: sql<number>`count(distinct ${cardPacksTable.defId})::int`
        })
        .from(cardPacksTable)
        .where(where)
    ]);

    return {
      items: rows.map(row => ({
        def: toPublicDef(row.def),
        count: row.count,
        oldestAt: row.oldestAt ? new Date(row.oldestAt).toISOString() : null,
        packIds: row.packIds
      })),
      total: counted[0]?.total ?? 0
    };
  };

  /** 打开卡包（≤10 个；已开过的直接回放，不重抽） */
  const openPacks = async (userId: string, role: string, packIds: string[]) => {
    const excludeTypes = rbac.excludeTypesFor(role);
    return db.transaction(async tx => {
      // 按 id 排序加锁，避免两个请求以不同顺序锁同一批包造成死锁
      const packs = await tx
        .select({ pack: cardPacksTable, def: cardPackDefsTable })
        .from(cardPacksTable)
        .innerJoin(
          cardPackDefsTable,
          eq(cardPacksTable.defId, cardPackDefsTable.id)
        )
        .where(
          and(
            eq(cardPacksTable.userId, userId),
            inArray(cardPacksTable.id, [...packIds].sort())
          )
        )
        .for('update', { of: cardPacksTable });

      if (packs.length !== packIds.length) {
        throw fastify.httpErrors.notFound('卡包不存在或不属于你');
      }

      const myCards = await tx
        .select({
          animeId: userCardsTable.animeId,
          tier: userCardsTable.tier
        })
        .from(userCardsTable)
        .where(eq(userCardsTable.userId, userId));
      const ownedKeys = new Set(
        myCards.map(card => `${card.animeId}:${card.tier}`)
      );

      const results: {
        packId: string;
        def: PublicDef;
        cards: CardItem[];
      }[] = [];
      const allAnimeIds = new Set<string>();

      for (const { pack, def } of packs) {
        let items: { animeId: string; tier: CardTier; isNew: boolean }[];

        if (pack.openedAt) {
          // 回放：不重抽，直接读流水
          items = await tx
            .select({
              animeId: packItemsTable.animeId,
              tier: packItemsTable.tier,
              isNew: packItemsTable.isNew
            })
            .from(packItemsTable)
            .where(eq(packItemsTable.packId, pack.id))
            .orderBy(packItemsTable.ordinal);
        } else {
          // 防御：历史数据里若残留占位值（'last'/'current'），这里再解析一次
          const resolved = resolveFilter(pack.resolvedFilter);
          const drawn = await drawCards(tx, def, resolved, excludeTypes);
          if (drawn.length === 0) {
            throw fastify.httpErrors.conflict('该卡包池子为空，请联系管理员');
          }

          items = [];
          for (let ordinal = 0; ordinal < drawn.length; ordinal += 1) {
            const { animeId, tier } = drawn[ordinal];
            const key = `${animeId}:${tier}`;
            const isNew = !ownedKeys.has(key);
            ownedKeys.add(key);
            items.push({ animeId, tier, isNew });

            await tx
              .insert(userCardsTable)
              .values({ userId, animeId, tier, count: 1 })
              .onConflictDoUpdate({
                target: [
                  userCardsTable.userId,
                  userCardsTable.animeId,
                  userCardsTable.tier
                ],
                set: {
                  count: sql`${userCardsTable.count} + 1`,
                  lastAt: new Date()
                }
              });
          }

          await tx.insert(packItemsTable).values(
            items.map((item, ordinal) => ({
              packId: pack.id,
              animeId: item.animeId,
              tier: item.tier,
              isNew: item.isNew,
              ordinal
            }))
          );

          await tx
            .update(cardPacksTable)
            .set({ openedAt: new Date() })
            .where(eq(cardPacksTable.id, pack.id));
        }

        items.forEach(item => allAnimeIds.add(item.animeId));
        results.push({
          packId: pack.id,
          def: toPublicDef(def),
          cards: items.map(item => ({
            animeId: item.animeId,
            name: '',
            cover: '',
            type: 'japanese' as AnimeType,
            year: 0,
            seasonName: null,
            tier: item.tier,
            isNew: item.isNew,
            inCollection: false
          }))
        });
      }

      // 一次性补齐番剧信息与「在追」标记
      const animeRows = await tx
        .select({
          id: animeTable.id,
          name: animeTable.name,
          cover: animeTable.cover,
          type: animeTable.type,
          year: animeTable.year,
          seasonName: animeTable.seasonName
        })
        .from(animeTable)
        .where(inArray(animeTable.id, [...allAnimeIds]));

      const animeMap = new Map(animeRows.map(row => [row.id, row]));

      const collectionRows =
        allAnimeIds.size > 0
          ? await tx
              .select({ animeId: collectionsTable.animeId })
              .from(collectionsTable)
              .where(
                and(
                  eq(collectionsTable.userId, userId),
                  inArray(collectionsTable.animeId, [...allAnimeIds])
                )
              )
          : [];
      const collectionSet = new Set(collectionRows.map(row => row.animeId));

      const [wallet] = await tx
        .select({ dust: userWalletTable.dust })
        .from(userWalletTable)
        .where(eq(userWalletTable.userId, userId));

      return {
        packs: results.map(result => ({
          ...result,
          cards: result.cards.map(card => {
            const anime = animeMap.get(card.animeId);
            return {
              ...card,
              name: anime?.name ?? '未知番剧',
              cover: anime?.cover ?? '',
              type: anime?.type ?? 'japanese',
              year: anime?.year ?? 0,
              seasonName: anime?.seasonName ?? null,
              inCollection: collectionSet.has(card.animeId)
            } satisfies CardItem;
          })
        })),
        dust: wallet?.dust ?? 0
      };
    });
  };

  /**
   * 图鉴：以「卡」为条目（番剧 × 档位），按最近获得倒序分页。
   *
   * 旧实现按番剧聚合、一次全量返回，前端再摊成「一部番一行 + 五档小方块」；
   * 那样看不到卡本身，也没法复用无限滚动（分页粒度对不上）。
   * 现在一条记录就是一张卡，整个收藏册用同一套 page/pageSize + 哨兵续页。
   */
  const getBinder = async (
    userId: string,
    role: string,
    {
      page,
      pageSize,
      tier,
      keyword
    }: {
      page: number;
      pageSize: number;
      tier?: CardTier;
      keyword?: string;
    }
  ) => {
    const excludeTypes = rbac.excludeTypesFor(role);
    // 角色过滤（成人内容）：列表 / 计数 / 统计三处必须同一口径，
    // 否则会出现「列表有 20 张、total 说 21」这种翻页错位
    const typeScope = excludeTypes?.length
      ? sql`AND a.type NOT IN (${sql.join(
          excludeTypes.map(type => sql`${type}`),
          sql`, `
        )})`
      : sql``;
    // 只在自己的收藏里按番名搜：LIKE 通配符要转义，否则输入 % 会把全部匹配出来
    const escapedKeyword = keyword?.trim().replace(/[\\%_]/g, '\\$&');
    const keywordScope = escapedKeyword
      ? sql`AND a.name ILIKE ${`%${escapedKeyword}%`}`
      : sql``;
    // items / total 共用 scoped（统计 stats 仍是全量口径，不跟筛选走）
    const scoped = sql`uc.user_id = ${userId}
        AND a.status <> 'draft'
        ${typeScope}
        ${tier ? sql`AND uc.tier = ${tier}` : sql``}
        ${keywordScope}`;

    const [itemsRes, countRes, statsRes, tierRes] = await Promise.all([
      db.execute<{
        anime_id: string;
        name: string;
        cover: string;
        type: AnimeType;
        year: number;
        month: string;
        season_name: string | null;
        tier: CardTier;
        count: number;
        last_at: Date | null;
      }>(sql`
        SELECT uc.anime_id, a.name, a.cover, a.type, a.year, a.month,
               a.season_name, uc.tier, uc.count, uc.last_at
        FROM ${userCardsTable} uc
        JOIN ${animeTable} a ON a.id = uc.anime_id
        WHERE ${scoped}
        -- 最近获得的在前；同一次开包拿到的几张 last_at 完全相同，
        -- 用 anime_id / tier 兜底，否则 offset 翻页会重复或漏卡
        ORDER BY uc.last_at DESC NULLS LAST, uc.anime_id, uc.tier
        LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
      `),
      db.execute<{ total: number }>(sql`
        SELECT count(*)::int AS total
        FROM ${userCardsTable} uc
        JOIN ${animeTable} a ON a.id = uc.anime_id
        WHERE ${scoped}
      `),
      // 统计口径是全量（不跟档位筛选走）：切档位时上方进度与角标保持稳定
      db.execute<{
        anime: number;
        anime_owned: number;
        owned: number;
        cards: number;
        four_full: number;
        ur: number;
      }>(sql`
        WITH pool AS (
          SELECT a.id FROM ${animeTable} a
          WHERE a.status <> 'draft' ${typeScope}
        ), mine AS (
          SELECT c.anime_id, c.tier, c.count
          FROM ${userCardsTable} c
          JOIN pool p ON p.id = c.anime_id
          WHERE c.user_id = ${userId}
        )
        SELECT
          (SELECT count(*)::int FROM pool) AS anime,
          (SELECT count(DISTINCT anime_id)::int FROM mine) AS anime_owned,
          (SELECT count(*)::int FROM mine) AS owned,
          (SELECT coalesce(sum(count), 0)::int FROM mine) AS cards,
          (SELECT count(*)::int FROM (
            SELECT anime_id FROM mine
            WHERE tier IN ('N', 'R', 'SR', 'SSR')
            GROUP BY anime_id
            HAVING count(DISTINCT tier) = 4
            -- 别名不能叫 full：FULL 是 SQL 关键字，不带 AS 会直接语法错误
          ) AS four) AS four_full,
          (SELECT count(DISTINCT anime_id)::int FROM mine WHERE tier = 'UR')
            AS ur
      `),
      db.execute<{ tier: CardTier; n: number }>(sql`
        SELECT uc.tier, count(*)::int AS n
        FROM ${userCardsTable} uc
        JOIN ${animeTable} a ON a.id = uc.anime_id
        WHERE uc.user_id = ${userId}
          AND a.status <> 'draft'
          ${typeScope}
        GROUP BY uc.tier
      `)
    ]);

    const stat = statsRes.rows[0];
    const tierOwned = Object.fromEntries(
      CARD_TIER_ORDER.map(tier => [tier, 0])
    ) as Record<CardTier, number>;
    for (const row of tierRes.rows) tierOwned[row.tier] = row.n;

    const animeCount = stat?.anime ?? 0;
    const owned = stat?.owned ?? 0;
    const cards = stat?.cards ?? 0;

    return {
      items: itemsRes.rows.map(row => ({
        animeId: row.anime_id,
        name: row.name,
        cover: row.cover,
        type: row.type,
        year: row.year,
        month: row.month,
        seasonName: row.season_name,
        tier: row.tier,
        count: row.count,
        lastAt: row.last_at ? new Date(row.last_at).toISOString() : null
      })),
      total: countRes.rows[0]?.total ?? 0,
      stats: {
        anime: animeCount,
        animeOwned: stat?.anime_owned ?? 0,
        tiers: animeCount * CARD_TIER_ORDER.length,
        owned,
        cards,
        duplicates: Math.max(0, cards - owned),
        fourFull: stat?.four_full ?? 0,
        ur: stat?.ur ?? 0,
        tierOwned
      }
    };
  };

  /** 卡详情：五档持有数 + 实时评分 + 第一集 */
  const getCardDetail = async (
    userId: string,
    animeId: string,
    role: string
  ) => {
    const [anime] = await db
      .select()
      .from(animeTable)
      .where(eq(animeTable.id, animeId));

    if (!anime || anime.status === 'draft') {
      throw fastify.httpErrors.notFound('番剧不存在');
    }
    if (
      anime.type === 'adult' &&
      rbac.excludeTypesFor(role)?.includes('adult')
    ) {
      throw fastify.httpErrors.forbidden('无权访问该内容');
    }

    const [cards, firstVideo] = await Promise.all([
      db
        .select({
          tier: userCardsTable.tier,
          count: userCardsTable.count,
          firstAt: userCardsTable.firstAt,
          lastAt: userCardsTable.lastAt
        })
        .from(userCardsTable)
        .where(
          and(
            eq(userCardsTable.userId, userId),
            eq(userCardsTable.animeId, animeId)
          )
        ),
      db
        .select({ id: videosTable.id })
        .from(videosTable)
        .where(eq(videosTable.animeId, animeId))
        .orderBy(videosTable.episode)
        .limit(1)
    ]);

    const tiers: Record<CardTier, number> = {
      N: 0,
      R: 0,
      SR: 0,
      SSR: 0,
      UR: 0
    };
    for (const card of cards) tiers[card.tier] = card.count;

    return {
      anime: {
        id: anime.id,
        name: anime.name,
        cover: anime.cover,
        banner: anime.banner,
        description: anime.description,
        type: anime.type,
        year: anime.year,
        month: anime.month,
        seasonName: anime.seasonName,
        avgScore: anime.avgScore,
        scoreCount: anime.scoreCount
      },
      tiers,
      videoId: firstVideo[0]?.id ?? null
    };
  };

  /** 分解：dryRun 只算不写 */
  const decompose = async (
    userId: string,
    items: { animeId: string; tier: CardTier; count: number }[],
    dryRun: boolean
  ) => {
    const animeIds = [...new Set(items.map(item => item.animeId))];
    const owned = await db
      .select({
        animeId: userCardsTable.animeId,
        tier: userCardsTable.tier,
        count: userCardsTable.count
      })
      .from(userCardsTable)
      .where(
        and(
          eq(userCardsTable.userId, userId),
          inArray(userCardsTable.animeId, animeIds)
        )
      );

    const ownedMap = new Map(
      owned.map(row => [`${row.animeId}:${row.tier}`, row.count])
    );

    let gain = 0;
    const plan = items.map(item => {
      const current = ownedMap.get(`${item.animeId}:${item.tier}`) ?? 0;
      const max = Math.max(0, current - 1);
      const accepted = Math.min(item.count, max);
      gain += accepted * DECOMPOSE_DUST[item.tier];
      return { ...item, max, accepted };
    });

    if (plan.some(item => item.accepted <= 0)) {
      throw fastify.httpErrors.badRequest('每张卡最多分解到只剩 1 张');
    }
    if (dryRun) {
      const [wallet] = await db
        .select({ dust: userWalletTable.dust })
        .from(userWalletTable)
        .where(eq(userWalletTable.userId, userId));
      return { gained: gain, dust: wallet?.dust ?? 0, plan };
    }

    const dust = await db.transaction(async tx => {
      // 单条 UPDATE 批量扣减；任意一张库存不足（并发被别人分解）则整体回滚
      const updated = await tx.execute<{
        anime_id: string;
        tier: CardTier;
      }>(sql`
        UPDATE ${userCardsTable} AS uc
        SET count = uc.count - v.accepted,
            last_at = now()
        FROM (VALUES ${sql.join(
          plan.map(
            item =>
              sql`(${item.animeId}::uuid, ${item.tier}::card_tier, ${item.accepted}::int)`
          ),
          sql`, `
        )}) AS v(anime_id, tier, accepted)
        WHERE uc.user_id = ${userId}
          AND uc.anime_id = v.anime_id
          AND uc.tier = v.tier
          AND uc.count >= v.accepted + 1
        RETURNING uc.anime_id, uc.tier
      `);

      if (updated.rows.length !== plan.length) {
        throw fastify.httpErrors.badRequest('库存不足，请刷新后重试');
      }

      const [wallet] = await tx
        .insert(userWalletTable)
        .values({ userId, dust: gain })
        .onConflictDoUpdate({
          target: userWalletTable.userId,
          set: { dust: sql`${userWalletTable.dust} + ${gain}` }
        })
        .returning({ dust: userWalletTable.dust });

      return wallet.dust;
    });

    return { gained: gain, dust, plan };
  };

  /** 一键分解：把当前用户所有 count > 1 的卡都分到只剩 1 张（覆盖全部番剧 × 档位）。
   * 事务 + 行锁：并发点两次不会把同一批重复卡算两遍星尘。 */
  const decomposeAllDuplicates = async (userId: string) =>
    db.transaction(async tx => {
      const rows = await tx
        .select({
          tier: userCardsTable.tier,
          count: userCardsTable.count
        })
        .from(userCardsTable)
        .where(
          and(
            eq(userCardsTable.userId, userId),
            sql`${userCardsTable.count} > 1`
          )
        )
        .for('update');

      const count = rows.reduce((sum, row) => sum + (row.count - 1), 0);
      if (count === 0) {
        throw fastify.httpErrors.badRequest('没有可分解的重复卡');
      }
      const gain = rows.reduce(
        (sum, row) => sum + (row.count - 1) * DECOMPOSE_DUST[row.tier],
        0
      );

      await tx
        .update(userCardsTable)
        .set({ count: 1, lastAt: new Date() })
        .where(
          and(
            eq(userCardsTable.userId, userId),
            sql`${userCardsTable.count} > 1`
          )
        );

      const [wallet] = await tx
        .insert(userWalletTable)
        .values({ userId, dust: gain })
        .onConflictDoUpdate({
          target: userWalletTable.userId,
          set: { dust: sql`${userWalletTable.dust} + ${gain}` }
        })
        .returning({ dust: userWalletTable.dust });

      return { count, gained: gain, dust: wallet.dust };
    });

  /** 合成基础包（扣星尘，条件更新保证不透支） */
  const craft = async (userId: string, count: number) => {
    const [craftDef] = await db
      .select()
      .from(cardPackDefsTable)
      .where(
        and(
          eq(cardPackDefsTable.layer, 'craft'),
          eq(cardPackDefsTable.enabled, true)
        )
      );

    if (!craftDef) throw fastify.httpErrors.serviceUnavailable('基础包未配置');

    const cost = CRAFT_COST * count;
    const resolved = resolveFilter(craftDef.filter);

    return db.transaction(async tx => {
      const updated = await tx
        .update(userWalletTable)
        .set({ dust: sql`${userWalletTable.dust} - ${cost}` })
        .where(
          and(
            eq(userWalletTable.userId, userId),
            sql`${userWalletTable.dust} >= ${cost}`
          )
        )
        .returning({ dust: userWalletTable.dust });

      if (updated.length === 0) {
        throw fastify.httpErrors.badRequest(`星尘不足，需要 ${cost}`);
      }

      const inserted = await tx
        .insert(cardPacksTable)
        .values(
          Array.from({ length: count }, () => ({
            userId,
            defId: craftDef.id,
            source: 'craft' as CardPackSource,
            resolvedFilter: resolved
          }))
        )
        .returning({ id: cardPacksTable.id });

      return {
        dust: updated[0].dust,
        packs: inserted.map(row => row.id),
        def: toPublicDef(craftDef)
      };
    });
  };

  /**
   * 观看掉落：一次心跳的判定
   *
   * 只信「位置在推进」：delta 在 0~30 秒之间才算有效时长；
   * 拖动会把 delta 拉大、切集写 0 会让 delta 为负，两者都丢弃但**仍更新基准**。
   */
  const recordWatch = async (
    userId: string,
    role: string,
    videoId: string,
    time: number
  ) => {
    const day = todayInTz();
    const now = new Date();

    return db.transaction(async tx => {
      const [position] = await tx
        .select()
        .from(playPositionsTable)
        .where(
          and(
            eq(playPositionsTable.userId, userId),
            eq(playPositionsTable.videoId, videoId)
          )
        )
        .for('update');

      let delta = 0;
      if (!position) {
        await tx.insert(playPositionsTable).values({
          userId,
          videoId,
          lastTime: time,
          lastAt: now
        });
      } else {
        if (isDayInTz(position.lastAt, day)) {
          const raw = time - position.lastTime;
          if (raw > 0 && raw <= MAX_DELTA_SECONDS) delta = Math.round(raw);
        }
        await tx
          .update(playPositionsTable)
          .set({ lastTime: time, lastAt: now })
          .where(
            and(
              eq(playPositionsTable.userId, userId),
              eq(playPositionsTable.videoId, videoId)
            )
          );
      }

      let progress = { seconds: 0, checks: 0, drops: 0 };
      if (delta > 0) {
        const [watch] = await tx
          .insert(watchDaysTable)
          .values({ userId, day, seconds: delta })
          .onConflictDoUpdate({
            target: [watchDaysTable.userId, watchDaysTable.day],
            set: { seconds: sql`${watchDaysTable.seconds} + ${delta}` }
          })
          .returning({
            seconds: watchDaysTable.seconds,
            checks: watchDaysTable.checks,
            drops: watchDaysTable.drops
          });
        progress = watch;
      } else {
        const [watch] = await tx
          .select({
            seconds: watchDaysTable.seconds,
            checks: watchDaysTable.checks,
            drops: watchDaysTable.drops
          })
          .from(watchDaysTable)
          .where(
            and(eq(watchDaysTable.userId, userId), eq(watchDaysTable.day, day))
          );
        if (watch) progress = watch;
      }

      let drop: { packId: string; def: PublicDef } | null = null;

      if (progress.seconds >= (progress.checks + 1) * CHECK_SECONDS) {
        // 抢一次判定资格：条件更新同时完成「够不够 40 分钟 / 是否判满」的判断
        const earned = await tx
          .update(watchDaysTable)
          .set({ checks: sql`${watchDaysTable.checks} + 1` })
          .where(
            and(
              eq(watchDaysTable.userId, userId),
              eq(watchDaysTable.day, day),
              sql`${watchDaysTable.checks} < ${MAX_CHECKS}`,
              sql`${watchDaysTable.seconds} >= (${watchDaysTable.checks} + 1) * ${CHECK_SECONDS}`
            )
          )
          .returning({ checks: watchDaysTable.checks });

        if (earned.length > 0) {
          progress = { ...progress, checks: earned[0].checks };

          if (rollDrop(Math.random, DROP_RATE)) {
            // 命中也要先抢掉落名额，否则能靠重试把 8% 刷成必中
            const slot = await tx
              .update(watchDaysTable)
              .set({ drops: sql`${watchDaysTable.drops} + 1` })
              .where(
                and(
                  eq(watchDaysTable.userId, userId),
                  eq(watchDaysTable.day, day),
                  sql`${watchDaysTable.drops} < ${MAX_DROPS}`
                )
              )
              .returning({ drops: watchDaysTable.drops });

            if (slot.length > 0) {
              progress = { ...progress, drops: slot[0].drops };
              const granted = await grantPack(tx, userId, role, 'watch');
              if (granted) {
                drop = {
                  packId: granted.pack.id,
                  def: toPublicDef(granted.def)
                };
              }
            }
          }
        }
      }

      const [latest] = await tx
        .select({
          seconds: watchDaysTable.seconds,
          checks: watchDaysTable.checks,
          drops: watchDaysTable.drops
        })
        .from(watchDaysTable)
        .where(
          and(eq(watchDaysTable.userId, userId), eq(watchDaysTable.day, day))
        );

      const finalProgress = latest ?? progress;

      return {
        drop,
        progress: {
          ...finalProgress,
          nextAt:
            finalProgress.checks >= MAX_CHECKS
              ? null
              : (finalProgress.checks + 1) * CHECK_SECONDS
        }
      };
    });
  };

  /** 当日掉落进度（播放页小圆点） */
  const getWatchProgress = async (userId: string) => {
    const day = todayInTz();
    const [row] = await db
      .select({
        seconds: watchDaysTable.seconds,
        checks: watchDaysTable.checks,
        drops: watchDaysTable.drops
      })
      .from(watchDaysTable)
      .where(
        and(eq(watchDaysTable.userId, userId), eq(watchDaysTable.day, day))
      );

    const progress = row ?? { seconds: 0, checks: 0, drops: 0 };
    return {
      ...progress,
      nextAt:
        progress.checks >= MAX_CHECKS
          ? null
          : (progress.checks + 1) * CHECK_SECONDS
    };
  };

  /** 首屏概览 */
  const getOverview = async (userId: string, role: string) => {
    const day = todayInTz();
    const excludeTypes = rbac.excludeTypesFor(role);

    const [today, wallet, packCount, cardCount, states] = await Promise.all([
      db
        .select({
          streak: checkinsTable.streak,
          packId: checkinsTable.packId
        })
        .from(checkinsTable)
        .where(
          and(eq(checkinsTable.userId, userId), eq(checkinsTable.day, day))
        ),
      db
        .select({ dust: userWalletTable.dust })
        .from(userWalletTable)
        .where(eq(userWalletTable.userId, userId)),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(cardPacksTable)
        .where(
          and(
            eq(cardPacksTable.userId, userId),
            sql`${cardPacksTable.openedAt} IS NULL`
          )
        ),
      // 与图鉴同一口径：草稿 / 当前角色不可见的类型不计入
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(userCardsTable)
        .innerJoin(animeTable, eq(userCardsTable.animeId, animeTable.id))
        .where(
          and(eq(userCardsTable.userId, userId), visibleSql(excludeTypes))
        ),
      getDefStates(role)
    ]);

    const available = states
      .filter(state => state.eligible)
      .map(state => toPublicDef(state.def));

    return {
      checkedIn: today.length > 0,
      streak: today[0]?.streak ?? 0,
      dust: wallet[0]?.dust ?? 0,
      packs: packCount[0]?.count ?? 0,
      cards: cardCount[0]?.count ?? 0,
      available
    };
  };

  // ============================================
  // 管理端（/api/admin/cards）：全站视角，不经用户过滤
  // ============================================

  /** pg 唯一约束冲突（drizzle 有时把原始错误包在 cause 里） */
  const isUniqueViolation = (error: unknown) => {
    const e = error as { code?: string; cause?: { code?: string } };
    return e?.code === '23505' || e?.cause?.code === '23505';
  };

  const badRequestError = (
    issues: { path: PropertyKey[]; message: string }[]
  ) => {
    const issue = issues[0];
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return fastify.httpErrors.badRequest(
      `${path}${issue?.message ?? '卡包定义校验失败'}`
    );
  };

  const audit = (action: string, data: Record<string, unknown>) => {
    fastify.log.info(
      { audit: 'cards', action, ...data },
      `cards audit: ${action}`
    );
  };

  const findDefOrThrow = async (id: string) => {
    const [def] = await db
      .select()
      .from(cardPackDefsTable)
      .where(eq(cardPackDefsTable.id, id));
    if (!def) throw fastify.httpErrors.notFound('卡包定义不存在');
    return def;
  };

  /** 管理端定义形状：带未解析/解析后 filter、实时池子与累计发包数 */
  const toAdminDef = (
    def: DefRow,
    poolSize: number,
    packCount: number
  ): AdminCardPackDef => {
    const weights = (def.tierWeights ?? {}) as Record<string, number>;
    return {
      id: def.id,
      layer: def.layer,
      layerWeight: def.layerWeight,
      weightMode: def.weightMode,
      filter: def.filter,
      title: def.title,
      subtitle: def.subtitle,
      themeHue: def.themeHue,
      pattern: def.pattern,
      tierWeights: {
        N: weights.N ?? 0,
        R: weights.R ?? 0,
        SR: weights.SR ?? 0,
        SSR: weights.SSR ?? 0,
        UR: weights.UR ?? 0
      },
      maxTier: def.maxTier,
      minPool: def.minPool,
      enabled: def.enabled,
      poolSize,
      // 池子门槛是否达标（craft 不参与掉落，但同样以 minPool 判定可开包性）
      eligible: poolSize >= def.minPool,
      packCount
    };
  };

  const packCountOfDef = async (defId: string) => {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(cardPacksTable)
      .where(eq(cardPacksTable.defId, defId));
    return row?.count ?? 0;
  };

  /** 管理端定义列表：全量（含停用），实时池子按全量口径（含里番） */
  const adminListDefs = async (query: AdminCardPackDefListQuery) => {
    const conditions: SQL[] = [];
    if (query.layer) {
      conditions.push(eq(cardPackDefsTable.layer, query.layer));
    }
    if (query.enabled !== undefined) {
      conditions.push(eq(cardPackDefsTable.enabled, query.enabled));
    }
    if (query.keyword) {
      const pattern = `%${escapeLike(query.keyword)}%`;
      conditions.push(ilike(cardPackDefsTable.title, pattern));
    }

    const where = conditions.length ? and(...conditions) : undefined;
    const [defs, counted, index, counts] = await Promise.all([
      db
        .select()
        .from(cardPackDefsTable)
        .where(where)
        .orderBy(desc(cardPackDefsTable.layerWeight), cardPackDefsTable.title)
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize),
      db
        .select({ total: sql<number>`count(*)::int` })
        .from(cardPackDefsTable)
        .where(where),
      getPoolIndex('admin'),
      db
        .select({
          defId: cardPacksTable.defId,
          count: sql<number>`count(*)::int`
        })
        .from(cardPacksTable)
        .groupBy(cardPacksTable.defId)
    ]);
    const countMap = new Map(counts.map(row => [row.defId, row.count]));

    const items = defs.map(def => {
      const resolved = resolveFilter(def.filter);
      return toAdminDef(
        def,
        poolSizeOf(index, resolved),
        countMap.get(def.id) ?? 0
      );
    });

    return { items, total: counted[0]?.total ?? 0 };
  };

  const previewResolved = async (
    resolved: ResolvedCardPackFilter
  ): Promise<AdminCardPackPreview> => {
    const where = poolWhere(resolved);
    const [counted, items] = await Promise.all([
      db
        .select({ total: sql<number>`count(*)::int` })
        .from(animeTable)
        .where(where),
      db
        .select({
          id: animeTable.id,
          name: animeTable.name,
          cover: animeTable.cover,
          year: animeTable.year,
          month: animeTable.month
        })
        .from(animeTable)
        .where(where)
        .orderBy(
          desc(animeTable.year),
          desc(animeTable.createdAt),
          animeTable.id
        )
        .limit(20)
    ]);

    return {
      resolvedFilter: resolved,
      total: counted[0]?.total ?? 0,
      items
    };
  };

  /** 按未保存的 layer + filter 预览池子（编辑弹窗实时反馈） */
  const adminPreviewFilter = async (body: AdminCardPackPreviewBody) => {
    return previewResolved(resolveFilter(body.filter as CardPackFilter));
  };

  /** 新建定义：同层权重自动同步到该层全部定义（层权重是层级属性） */
  const adminCreateDef = async (
    input: CardPackDefFields,
    operatorId: string
  ) => {
    const parsed = CardPackDefCreateSchema.safeParse(input);
    if (!parsed.success) throw badRequestError(parsed.error.issues);
    const data = parsed.data;

    const dup = await db
      .select({ id: cardPackDefsTable.id })
      .from(cardPackDefsTable)
      .where(eq(cardPackDefsTable.title, data.title));
    if (dup.length) throw fastify.httpErrors.conflict('标题已存在');

    try {
      const created = await db.transaction(async tx => {
        const [row] = await tx
          .insert(cardPackDefsTable)
          .values({
            layer: data.layer,
            layerWeight: data.layerWeight,
            weightMode: data.weightMode,
            filter: data.filter,
            title: data.title,
            subtitle: data.subtitle,
            themeHue: data.themeHue,
            pattern: data.pattern,
            tierWeights: data.tierWeights,
            maxTier: data.maxTier,
            cardCount: CARD_PACK_CARD_COUNT,
            minPool: data.minPool,
            enabled: data.enabled
          })
          .returning();

        if (data.layer !== 'craft') {
          await tx
            .update(cardPackDefsTable)
            .set({ layerWeight: data.layerWeight })
            .where(
              and(
                eq(cardPackDefsTable.layer, data.layer),
                ne(cardPackDefsTable.id, row.id)
              )
            );
        }
        return row;
      });

      audit('def.create', {
        operatorId,
        defId: created.id,
        title: created.title,
        layer: created.layer
      });

      const index = await getPoolIndex('admin');
      const resolved = resolveFilter(created.filter);
      return toAdminDef(created, poolSizeOf(index, resolved), 0);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw fastify.httpErrors.conflict('标题已存在');
      }
      throw error;
    }
  };

  /** 更新定义：合并后按完整定义校验（filter 形状随层、档位权重合计 100） */
  const adminUpdateDef = async (
    id: string,
    input: CardPackDefUpdate,
    operatorId: string
  ) => {
    const def = await findDefOrThrow(id);
    if (input.layer !== undefined && input.layer !== def.layer) {
      throw fastify.httpErrors.badRequest(
        '卡包层创建后不可修改，请改为停用后新建'
      );
    }

    const current: CardPackDefFields = {
      layer: def.layer,
      layerWeight: def.layerWeight,
      weightMode: def.weightMode,
      filter: def.filter as CardPackDefFields['filter'],
      title: def.title,
      subtitle: def.subtitle,
      themeHue: def.themeHue,
      pattern: def.pattern,
      tierWeights: {
        N: 0,
        R: 0,
        SR: 0,
        SSR: 0,
        UR: 0,
        ...((def.tierWeights ?? {}) as Record<string, number>)
      },
      maxTier: def.maxTier,
      minPool: def.minPool,
      enabled: def.enabled
    };

    const parsed = CardPackDefCreateSchema.safeParse({ ...current, ...input });
    if (!parsed.success) throw badRequestError(parsed.error.issues);
    const data = parsed.data;

    if (data.title !== def.title) {
      const dup = await db
        .select({ id: cardPackDefsTable.id })
        .from(cardPackDefsTable)
        .where(
          and(
            eq(cardPackDefsTable.title, data.title),
            ne(cardPackDefsTable.id, def.id)
          )
        );
      if (dup.length) throw fastify.httpErrors.conflict('标题已存在');
    }

    try {
      const updated = await db.transaction(async tx => {
        const [row] = await tx
          .update(cardPackDefsTable)
          .set({
            layerWeight: data.layerWeight,
            weightMode: data.weightMode,
            filter: data.filter,
            title: data.title,
            subtitle: data.subtitle,
            themeHue: data.themeHue,
            pattern: data.pattern,
            tierWeights: data.tierWeights,
            maxTier: data.maxTier,
            minPool: data.minPool,
            enabled: data.enabled
          })
          .where(eq(cardPackDefsTable.id, def.id))
          .returning();

        if (data.layer !== 'craft' && data.layerWeight !== def.layerWeight) {
          await tx
            .update(cardPackDefsTable)
            .set({ layerWeight: data.layerWeight })
            .where(
              and(
                eq(cardPackDefsTable.layer, data.layer),
                ne(cardPackDefsTable.id, def.id)
              )
            );
        }
        return row;
      });

      audit('def.update', {
        operatorId,
        defId: updated.id,
        title: updated.title,
        enabled: updated.enabled
      });

      const [index, count] = await Promise.all([
        getPoolIndex('admin'),
        packCountOfDef(updated.id)
      ]);
      const resolved = resolveFilter(updated.filter);
      return toAdminDef(updated, poolSizeOf(index, resolved), count);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw fastify.httpErrors.conflict('标题已存在');
      }
      throw error;
    }
  };

  /** 删除定义：仅允许无发放记录时删，否则提示改用停用 */
  const adminDeleteDef = async (id: string, operatorId: string) => {
    const def = await findDefOrThrow(id);
    const count = await packCountOfDef(def.id);
    if (count > 0) {
      throw fastify.httpErrors.conflict(
        `该卡包定义已有 ${count} 条发放记录，不能删除；可改为停用（enabled=false）`
      );
    }

    await db.delete(cardPackDefsTable).where(eq(cardPackDefsTable.id, def.id));

    audit('def.delete', {
      operatorId,
      defId: def.id,
      title: def.title,
      layer: def.layer
    });
  };

  /** 发放记录（全站流水）：分页 + 用户/来源/定义/是否已开筛选 */
  const adminListPacks = async (query: AdminCardPackListQuery) => {
    const conditions: SQL[] = [];
    if (query.userId) {
      conditions.push(eq(cardPacksTable.userId, query.userId));
    }
    if (query.defId) {
      conditions.push(eq(cardPacksTable.defId, query.defId));
    }
    if (query.source) {
      conditions.push(eq(cardPacksTable.source, query.source));
    }
    if (query.opened !== undefined) {
      conditions.push(
        query.opened
          ? sql`${cardPacksTable.openedAt} IS NOT NULL`
          : sql`${cardPacksTable.openedAt} IS NULL`
      );
    }
    if (query.keyword) {
      const pattern = `%${escapeLike(query.keyword)}%`;
      const keywordCond = or(
        ilike(usersTable.email, pattern),
        ilike(usersTable.name, pattern)
      );
      if (keywordCond) conditions.push(keywordCond);
    }
    const where = conditions.length ? and(...conditions) : undefined;

    const [rows, counted] = await Promise.all([
      db
        .select({
          id: cardPacksTable.id,
          userName: usersTable.name,
          email: usersTable.email,
          defId: cardPackDefsTable.id,
          defTitle: cardPackDefsTable.title,
          defLayer: cardPackDefsTable.layer,
          source: cardPacksTable.source,
          acquiredAt: cardPacksTable.acquiredAt,
          openedAt: cardPacksTable.openedAt
        })
        .from(cardPacksTable)
        .innerJoin(usersTable, eq(cardPacksTable.userId, usersTable.id))
        .innerJoin(
          cardPackDefsTable,
          eq(cardPacksTable.defId, cardPackDefsTable.id)
        )
        .where(where)
        .orderBy(desc(cardPacksTable.acquiredAt), desc(cardPacksTable.id))
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize),
      db
        .select({ total: sql<number>`count(*)::int` })
        .from(cardPacksTable)
        .innerJoin(usersTable, eq(cardPacksTable.userId, usersTable.id))
        .where(where)
    ]);

    const items: AdminCardPackItem[] = rows.map(row => ({
      id: row.id,
      userName: row.userName,
      email: row.email,
      def: {
        id: row.defId,
        title: row.defTitle,
        layer: row.defLayer
      },
      source: row.source,
      acquiredAt: row.acquiredAt.toISOString(),
      openedAt: row.openedAt ? row.openedAt.toISOString() : null
    }));

    return { items, total: counted[0]?.total ?? 0 };
  };

  /** 体检表：总量、来源、实际档位分布 vs 配置权重（按已开包折算） */
  const adminStats = async (): Promise<AdminCardsStats> => {
    const today = todayInTz();

    const [
      defCounts,
      packAgg,
      cardAgg,
      dustAgg,
      sourceRows,
      tierRows,
      openedByDef,
      todayCheckins,
      todayPacks
    ] = await Promise.all([
      db
        .select({
          total: sql<number>`count(*)::int`,
          enabled: sql<number>`(count(*) filter (where ${cardPackDefsTable.enabled}))::int`
        })
        .from(cardPackDefsTable),
      db
        .select({
          total: sql<number>`count(*)::int`,
          opened: sql<number>`(count(*) filter (where ${cardPacksTable.openedAt} IS NOT NULL))::int`
        })
        .from(cardPacksTable),
      db
        .select({
          cards: sql<number>`coalesce(sum(${userCardsTable.count}), 0)::int`
        })
        .from(userCardsTable),
      db
        .select({
          total: sql<number>`coalesce(sum(${userWalletTable.dust}), 0)::int`,
          holders: sql<number>`(count(*) filter (where ${userWalletTable.dust} > 0))::int`
        })
        .from(userWalletTable),
      db
        .select({
          source: cardPacksTable.source,
          packs: sql<number>`count(*)::int`,
          opened: sql<number>`(count(*) filter (where ${cardPacksTable.openedAt} IS NOT NULL))::int`
        })
        .from(cardPacksTable)
        .groupBy(cardPacksTable.source),
      db
        .select({
          tier: packItemsTable.tier,
          n: sql<number>`count(*)::int`
        })
        .from(packItemsTable)
        .groupBy(packItemsTable.tier),
      db
        .select({
          count: sql<number>`count(*)::int`,
          tierWeights: cardPackDefsTable.tierWeights,
          maxTier: cardPackDefsTable.maxTier
        })
        .from(cardPacksTable)
        .innerJoin(
          cardPackDefsTable,
          eq(cardPacksTable.defId, cardPackDefsTable.id)
        )
        .where(sql`${cardPacksTable.openedAt} IS NOT NULL`)
        .groupBy(
          cardPackDefsTable.id,
          cardPackDefsTable.tierWeights,
          cardPackDefsTable.maxTier
        ),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(checkinsTable)
        .where(eq(checkinsTable.day, today)),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(cardPacksTable)
        .where(
          sql`(${cardPacksTable.acquiredAt} AT TIME ZONE 'Asia/Shanghai')::date = ${today}::date`
        )
    ]);

    // 来源固定按枚举顺序补零
    const sourceMap = new Map(sourceRows.map(row => [row.source, row]));
    const sources = cardPackSourceEnum.enumValues.map(source => {
      const row = sourceMap.get(source);
      return {
        source,
        packs: row?.packs ?? 0,
        opened: row?.opened ?? 0
      };
    });

    // 期望档位分布：按已开包所属 def 的 tierWeights（先按 maxTier 截断归一）
    // 计算各档期望占比，再乘以实际抽出的总张数——历史包的张数差异不会造成口径错位
    const expectedShare: Record<CardTier, number> = {
      N: 0,
      R: 0,
      SR: 0,
      SSR: 0,
      UR: 0
    };
    let openedPackCount = 0;
    for (const row of openedByDef) {
      openedPackCount += row.count;
      const maxIndex = CARD_TIER_ORDER.indexOf(row.maxTier);
      const weights = (row.tierWeights ?? {}) as Record<string, number>;
      const allowed = CARD_TIER_ORDER.slice(0, maxIndex + 1).map(tier => ({
        tier,
        weight: weights[tier] ?? 0
      }));
      const weightSum = allowed.reduce((sum, item) => sum + item.weight, 0);
      if (weightSum <= 0) {
        // 与 pickTier 的兜底一致：权重全 0 时必出 N
        expectedShare.N += row.count;
        continue;
      }
      for (const item of allowed) {
        expectedShare[item.tier] += (row.count * item.weight) / weightSum;
      }
    }
    const actualMap = new Map(tierRows.map(row => [row.tier, row.n]));
    const actualTotal = tierRows.reduce((sum, row) => sum + row.n, 0);
    const tiers = CARD_TIER_ORDER.map(tier => ({
      tier,
      actual: actualMap.get(tier) ?? 0,
      expected:
        openedPackCount > 0
          ? Math.round(
              (expectedShare[tier] / openedPackCount) * actualTotal * 100
            ) / 100
          : 0
    }));

    const packsTotal = packAgg[0]?.total ?? 0;
    const packsOpened = packAgg[0]?.opened ?? 0;

    return {
      totals: {
        defs: defCounts[0]?.total ?? 0,
        enabledDefs: defCounts[0]?.enabled ?? 0,
        packs: packsTotal,
        unopened: packsTotal - packsOpened,
        opened: packsOpened,
        checkinsToday: todayCheckins[0]?.n ?? 0,
        packsToday: todayPacks[0]?.n ?? 0,
        cardsHeld: cardAgg[0]?.cards ?? 0,
        dust: dustAgg[0]?.total ?? 0,
        dustHolders: dustAgg[0]?.holders ?? 0
      },
      sources,
      tiers
    };
  };

  /** 删除单条发放记录（仅删流水本身；已开包抽出的卡片不回收） */
  const adminDeletePack = async (id: string, operatorId: string) => {
    const [deleted] = await db
      .delete(cardPacksTable)
      .where(eq(cardPacksTable.id, id))
      .returning({
        id: cardPacksTable.id,
        userId: cardPacksTable.userId,
        defId: cardPacksTable.defId,
        source: cardPacksTable.source,
        openedAt: cardPacksTable.openedAt
      });
    if (!deleted) throw fastify.httpErrors.notFound('发放记录不存在');

    audit('pack.delete', {
      operatorId,
      packId: deleted.id,
      userId: deleted.userId,
      defId: deleted.defId,
      source: deleted.source,
      opened: deleted.openedAt !== null
    });
  };

  /** 手动发放：emails 为空 = 全体启用用户中有权限接收者；quantity 为每人发放数量；单事务分批写入，source 固定 admin */
  const adminGrant = async (
    body: AdminCardGrantBody,
    operatorId: string
  ): Promise<{ defId: string; granted: number }> => {
    const def = await findDefOrThrow(body.defId);
    const resolved = resolveFilter(def.filter);
    const poolSize = poolSizeOf(await getPoolIndex('admin'), resolved);
    if (poolSize < def.minPool) {
      throw fastify.httpErrors.conflict(
        `该卡包池子 ${poolSize} 低于门槛 ${def.minPool}，暂不可发放`
      );
    }

    // 按目标用户角色校验可见池子：无里番权限的用户拿到里番包也开不了
    const poolSizeCache = new Map<string, number>();
    const canReceive = async (role: string) => {
      const key = rbac.excludeTypesFor(role) ? 'safe' : 'full';
      let size = poolSizeCache.get(key);
      if (size === undefined) {
        size = poolSizeOf(await getPoolIndex(role), resolved);
        poolSizeCache.set(key, size);
      }
      return size >= def.minPool;
    };

    let targets: string[];
    if (body.emails?.length) {
      const unique = [
        ...new Set(body.emails.map(email => email.trim().toLowerCase()))
      ];
      const found = await db
        .select({
          id: usersTable.id,
          email: usersTable.email,
          role: usersTable.role
        })
        .from(usersTable)
        .where(
          and(
            inArray(sql`lower(${usersTable.email})`, unique),
            eq(usersTable.status, true)
          )
        );
      if (found.length !== unique.length) {
        const foundEmails = new Set(found.map(row => row.email.toLowerCase()));
        const missing = unique.filter(email => !foundEmails.has(email));
        throw fastify.httpErrors.badRequest(
          `部分用户不存在或已停用：${missing.join('、')}`
        );
      }
      const denied: string[] = [];
      for (const row of found) {
        if (!(await canReceive(row.role))) denied.push(row.email);
      }
      if (denied.length) {
        throw fastify.httpErrors.badRequest(
          `部分用户无权接收该卡包（不可见池子低于门槛 ${def.minPool}）：${denied.join('、')}`
        );
      }
      targets = found.map(row => row.id);
    } else {
      const rows = await db
        .select({ id: usersTable.id, role: usersTable.role })
        .from(usersTable)
        .where(eq(usersTable.status, true));
      const eligible: string[] = [];
      for (const row of rows) {
        if (await canReceive(row.role)) eligible.push(row.id);
      }
      if (!eligible.length) {
        throw fastify.httpErrors.badRequest(
          '当前没有有权限接收该卡包的用户可发放'
        );
      }
      targets = eligible;
    }

    // 每个目标用户发放 quantity 个，批量写入时按总行数分批（每批约 500 行）
    const quantity = body.quantity;
    const granted = await db.transaction(async tx => {
      const usersPerChunk = Math.max(1, Math.floor(500 / quantity));
      let total = 0;
      for (let i = 0; i < targets.length; i += usersPerChunk) {
        const chunk = targets.slice(i, i + usersPerChunk);
        const rows = chunk.flatMap(userId =>
          Array.from({ length: quantity }, () => ({
            userId,
            defId: def.id,
            source: 'admin' as const,
            resolvedFilter: resolved
          }))
        );
        const inserted = await tx
          .insert(cardPacksTable)
          .values(rows)
          .returning({ id: cardPacksTable.id });
        total += inserted.length;
      }
      return total;
    });

    audit('grant', {
      operatorId,
      defId: def.id,
      title: def.title,
      grantAll: !body.emails?.length,
      quantity,
      granted
    });

    return { defId: def.id, granted };
  };

  return {
    getPoolIndex,
    getDefStates,
    pickPackDef,
    checkin,
    listPacks,
    openPacks,
    getBinder,
    getCardDetail,
    decompose,
    decomposeAllDuplicates,
    craft,
    recordWatch,
    getWatchProgress,
    getOverview,
    adminListDefs,
    adminPreviewFilter,
    adminCreateDef,
    adminUpdateDef,
    adminDeleteDef,
    adminListPacks,
    adminDeletePack,
    adminStats,
    adminGrant
  };
};

interface PoolEntry {
  type: AnimeType;
  year: number;
  month: CardPackMonth;
  tagIds: string[];
}

interface PoolIndex {
  entries: PoolEntry[];
}

export default fp(
  async (fastify: FastifyInstance) => {
    fastify.decorate('cardsRepository', createCardsRepository(fastify));
  },
  {
    name: 'cards-repository',
    dependencies: ['db', 'redis', 'rbac-middleware', 'sensible']
  }
);
