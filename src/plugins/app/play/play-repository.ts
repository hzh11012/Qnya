import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { and, asc, desc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import {
  animeTable,
  animeToTagsTable,
  collectionsTable,
  historiesTable,
  scoresTable,
  seriesTable,
  tagsTable,
  videosTable,
  type AnimeType
} from '../../../db/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    playRepository: ReturnType<typeof createPlayRepository>;
  }
}

/** 播放页「相关推荐」展示数量 */
const RECOMMEND_LIMIT = 10;

/** 番剧条目的基础查询列（系列/推荐共用） */
const animeItemColumns = {
  id: animeTable.id,
  name: animeTable.name,
  season: animeTable.season,
  seasonName: animeTable.seasonName,
  cover: animeTable.cover,
  banner: animeTable.banner,
  status: animeTable.status,
  avgScore: animeTable.avgScore,
  scoreCount: animeTable.scoreCount,
  seriesId: animeTable.seriesId,
  type: animeTable.type
};

type AnimeItemRow = {
  id: string;
  name: string;
  season: number;
  seasonName: string | null;
  cover: string;
  banner: string;
  status: 'upcoming' | 'airing' | 'completed';
  avgScore: number;
  scoreCount: number;
  seriesId: string;
  type: AnimeType;
};

const createPlayRepository = (fastify: FastifyInstance) => {
  const db = fastify.db;
  const { batchStats } = fastify.videosRepository;

  /** 客户端列在 raw SQL 里的片段（由 animeItemColumns 派生，避免两处列名漂移） */
  const clientSelect = sql.join(
    Object.entries(animeItemColumns).map(
      ([key, col]) => sql`${col} AS ${sql.identifier(key)}`
    ),
    sql`, `
  );

  /** 可见性过滤（草稿 + 无权限的成人类型）；raw SQL 片段，anime 表不带别名 */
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
   * 相关推荐：与当前番剧的**标签相似度**降序
   *
   * 之前是「同类型 + 按评分人数排序取前 10」，同类型下每部番拿到的都是同一份全局
   * 排行榜，跟正在看什么毫无关系。现在按内容做 item-to-item 相似：
   *   sim = Σ(共同标签的 w) / (‖A‖·‖B‖)，w = ln(1 + N / df)
   * df 是该标签在全站可见番剧里出现的次数，所以「战斗」「恋爱」这类大众标签权重低，
   * 「机战」「推理」这类定位标签权重高——同标签数量下，题材越贴近排得越前。
   *
   * 候选限定**同类型**（日本 TV / 剧场版 / 国产 / 美漫 各自成池），不跨类型混排；
   * 同时排除同系列（上方系列列表已负责）与无权限的成人类型。
   * 标签完全不重合的番不会进结果；不足 RECOMMEND_LIMIT 时（新番还没打标签、
   * 冷门题材无可比项）用同类型热门补齐尾部，宁可垫底也不留空。
   */
  const findRelated = async (
    anime: { id: string; seriesId: string; type: AnimeType },
    excludeTypes?: AnimeType[]
  ): Promise<AnimeItemRow[]> => {
    const visible = visibleSql(excludeTypes);

    const { rows } = await db.execute(sql`
      WITH total AS (
        SELECT count(*)::float AS n FROM ${animeTable} WHERE ${visible}
      ),
      freq AS (
        SELECT att.tag_id, count(*)::float AS df
        FROM ${animeToTagsTable} att
        JOIN ${animeTable} ON ${animeTable.id} = att.anime_id
        WHERE ${visible}
        GROUP BY att.tag_id
      ),
      weighted AS (
        SELECT att.anime_id, att.tag_id, ln(1 + total.n / freq.df) AS w
        FROM ${animeToTagsTable} att
        JOIN freq ON freq.tag_id = att.tag_id
        CROSS JOIN total
      ),
      norms AS (
        SELECT anime_id, sqrt(sum(w * w)) AS norm FROM weighted GROUP BY anime_id
      ),
      matched AS (
        SELECT w.anime_id, sum(w.w * t.w) AS dot
        FROM weighted w
        JOIN weighted t ON t.tag_id = w.tag_id AND t.anime_id = ${anime.id}
        WHERE w.anime_id <> ${anime.id}
        GROUP BY w.anime_id
      )
      SELECT ${clientSelect},
        m.dot / nullif(nb.norm * nt.norm, 0) AS similarity
      FROM matched m
      JOIN ${animeTable} ON ${animeTable.id} = m.anime_id
      JOIN norms nb ON nb.anime_id = m.anime_id
      CROSS JOIN (SELECT norm FROM norms WHERE anime_id = ${anime.id}) nt
      WHERE ${visible}
        AND ${animeTable.type} = ${anime.type}
        AND ${animeTable.seriesId} <> ${anime.seriesId}
      ORDER BY
        similarity DESC NULLS LAST,
        ${animeTable.scoreCount} DESC,
        ${animeTable.avgScore} DESC,
        ${animeTable.id}
      LIMIT ${RECOMMEND_LIMIT}
    `);

    const related = (
      rows as unknown as (AnimeItemRow & { similarity: number | null })[]
    ).map(({ similarity, ...rest }) => rest);

    if (related.length >= RECOMMEND_LIMIT) return related;

    // 补齐：同类型、不同系列，按评分人数排序（即原来的全局榜，只用于尾部兜底）
    const fill = await db
      .select(animeItemColumns)
      .from(animeTable)
      .where(
        and(
          eq(animeTable.type, anime.type),
          ne(animeTable.seriesId, anime.seriesId),
          ne(animeTable.status, 'draft'),
          ...(excludeTypes ? [notInArray(animeTable.type, excludeTypes)] : []),
          ...(related.length
            ? [
                notInArray(
                  animeTable.id,
                  related.map(row => row.id)
                )
              ]
            : [])
        )
      )
      .orderBy(
        desc(animeTable.scoreCount),
        desc(animeTable.avgScore),
        asc(animeTable.id)
      )
      .limit(RECOMMEND_LIMIT - related.length);

    return [...related, ...(fill as AnimeItemRow[])];
  };

  /**
   * 批量附加播放量/追番数/集数与首个视频 ID（保持原有顺序，单次聚合查询）
   *
   * 只剔除 seriesId（客户端不需要，判定「同系列」已在服务端做）。type 必须留着：
   * 响应 schema 与客户端都依赖它判断封面要不要打码，剔除后会 500。
   */
  const attachStats = async <T extends AnimeItemRow>(
    rows: T[]
  ): Promise<
    (Omit<T, 'seriesId'> & {
      videoCount: number;
      videoId: string | null;
      playCount: number;
      collectionCount: number;
      scoreCount: number;
    })[]
  > => {
    if (rows.length === 0) return [];
    const animeIds = rows.map(r => r.id);

    const [videoStats, collectionRows] = await Promise.all([
      batchStats(animeIds),
      db
        .select({
          animeId: collectionsTable.animeId,
          collectionCount: sql<number>`count(*)::int`
        })
        .from(collectionsTable)
        .where(inArray(collectionsTable.animeId, animeIds))
        .groupBy(collectionsTable.animeId)
    ]);

    const collectionsByAnime = new Map(
      collectionRows.map(r => [r.animeId, r.collectionCount])
    );

    return rows.map(({ seriesId, ...rest }) => ({
      ...rest,
      videoCount: videoStats.get(rest.id)?.count ?? 0,
      videoId: videoStats.get(rest.id)?.firstId ?? null,
      playCount: videoStats.get(rest.id)?.playCount ?? 0,
      collectionCount: collectionsByAnime.get(rest.id) ?? 0
    }));
  };

  return {
    /** 根据视频 ID 查所属番剧（追番/评分前定位番剧用） */
    async findAnimeByVideo(videoId: string) {
      const [video] = await db
        .select({
          animeId: videosTable.animeId,
          type: animeTable.type
        })
        .from(videosTable)
        .innerJoin(animeTable, eq(videosTable.animeId, animeTable.id))
        .where(eq(videosTable.id, videoId))
        .limit(1);
      return video ?? null;
    },

    /** 播放详情：当前视频 + 番剧信息 + 选集 + 历史/追番/评分状态 + 系列 + 推荐
     *
     * 返回值比 ClientPlayDetailSchema 多 season/seasonName（路由拼季后缀用），
     * 响应序列化时会被 schema 自动剥离
     */
    async findDetail(
      videoId: string,
      userId: string,
      excludeTypes: AnimeType[] | undefined
    ) {
      // video + anime + series 一次 join 查出（video 不存在或番剧不存在同属无效）
      const [row] = await db
        .select({
          video: videosTable,
          anime: animeTable,
          seriesName: seriesTable.name
        })
        .from(videosTable)
        .innerJoin(animeTable, eq(videosTable.animeId, animeTable.id))
        .innerJoin(seriesTable, eq(animeTable.seriesId, seriesTable.id))
        .where(eq(videosTable.id, videoId))
        .limit(1);
      if (!row) return null;

      const { video, anime, seriesName } = row;
      if (excludeTypes?.includes(anime.type)) return null;

      const [
        videos,
        animeHistory,
        collection,
        score,
        seriesRows,
        recommendRows,
        tagRows
      ] = await Promise.all([
        db
          .select({
            id: videosTable.id,
            episode: videosTable.episode,
            title: videosTable.title
          })
          .from(videosTable)
          .where(eq(videosTable.animeId, anime.id))
          .orderBy(asc(videosTable.episode)),
        // 动漫维度唯一历史：该动漫下最后观看的一条记录
        db
          .select({
            videoId: historiesTable.videoId,
            time: historiesTable.time
          })
          .from(historiesTable)
          .where(
            and(
              eq(historiesTable.userId, userId),
              eq(historiesTable.animeId, anime.id)
            )
          )
          .limit(1),
        db
          .select({ id: collectionsTable.id })
          .from(collectionsTable)
          .where(
            and(
              eq(collectionsTable.userId, userId),
              eq(collectionsTable.animeId, anime.id)
            )
          )
          .limit(1),
        db
          .select({ id: scoresTable.id })
          .from(scoresTable)
          .where(
            and(
              eq(scoresTable.userId, userId),
              eq(scoresTable.animeId, anime.id)
            )
          )
          .limit(1),
        // 同系列的其他季
        db
          .select(animeItemColumns)
          .from(animeTable)
          .where(
            and(
              eq(animeTable.seriesId, anime.seriesId),
              ne(animeTable.id, anime.id),
              ne(animeTable.status, 'draft')
            )
          )
          .orderBy(
            asc(animeTable.season),
            asc(animeTable.year),
            asc(animeTable.month)
          ),
        // 推荐：按标签相似度（见 findRelated），不足时同类型热门补齐
        findRelated(anime, excludeTypes),
        // 风格标签
        db
          .select({ name: tagsTable.name })
          .from(animeToTagsTable)
          .innerJoin(tagsTable, eq(animeToTagsTable.tagId, tagsTable.id))
          .where(eq(animeToTagsTable.animeId, anime.id))
      ]);

      // 三组 stats 互不依赖，并行执行（attachStats 内部各 2 个查询，共 1 轮往返）
      const [[animeStats], series, recommendations] = await Promise.all([
        attachStats([
          {
            ...anime,
            status: anime.status as 'upcoming' | 'airing' | 'completed'
          }
        ] as AnimeItemRow[]),
        attachStats(seriesRows as AnimeItemRow[]),
        attachStats(recommendRows)
      ]);

      return {
        animeId: anime.id,
        videoId: video.id,
        name: anime.name,
        season: anime.season,
        seasonName: anime.seasonName,
        description: anime.description,
        cover: anime.cover,
        status: anime.status as 'upcoming' | 'airing' | 'completed',
        type: anime.type,
        year: anime.year,
        month: anime.month,
        director: anime.director,
        cv: anime.cv,
        tags: tagRows.map(t => t.name),
        avgScore: anime.avgScore,
        scoreCount: anime.scoreCount,
        playCount: animeStats?.playCount ?? 0,
        collectionCount: animeStats?.collectionCount ?? 0,
        videoCount: videos.length,
        video: {
          id: video.id,
          url: video.url,
          episode: video.episode
        },
        videos,
        history: animeHistory[0] ?? null,
        // 当前集恢复进度：仅当历史属于当前集时非 0
        time: animeHistory[0]?.videoId === videoId ? animeHistory[0].time : 0,
        isCollected: collection.length > 0,
        isRating: score.length > 0,
        seriesName,
        series,
        recommendations
      };
    },

    /** 播放数 +1 */
    async incrementViews(videoId: string) {
      await db
        .update(videosTable)
        .set({ views: sql`${videosTable.views} + 1` })
        .where(eq(videosTable.id, videoId));
    }
  };
};

export default fp(
  async (fastify: FastifyInstance) => {
    fastify.decorate('playRepository', createPlayRepository(fastify));
  },
  {
    name: 'play-repository',
    dependencies: ['db', 'videos-repository']
  }
);
