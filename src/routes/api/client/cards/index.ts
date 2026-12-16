import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { IdSchema, SuccessResponseSchema } from '../../../../schemas/common.js';
import {
  BinderQuerySchema,
  BinderSchema,
  CardDetailSchema,
  CardPackListQuery,
  CardPackListQuerySchema,
  CardPackListSchema,
  CardsOverviewSchema,
  CheckinResultSchema,
  CraftBodySchema,
  CraftResultSchema,
  DecomposeAllResultSchema,
  DecomposeBodySchema,
  DecomposeResultSchema,
  OpenPacksBodySchema,
  OpenPacksResultSchema,
  WatchProgressSchema
} from '../../../../schemas/cards.js';
import type { BinderQuery } from '../../../../schemas/cards.js';

export default async function (fastify: FastifyInstance) {
  const { authenticate, rbac, cardsRepository } = fastify;
  const auth = [authenticate, rbac.requireRoleAtLeast('user')];

  /** 首屏概览：签到状态、库存、星尘、当月可得的包 */
  fastify.get(
    '/overview',
    {
      preHandler: auth,
      schema: {
        response: { 200: SuccessResponseSchema(CardsOverviewSchema) }
      }
    },
    async (request, reply) => {
      const data = await cardsRepository.getOverview(
        request.sessionData!.userId,
        request.sessionData!.role
      );
      return reply.success('获取卡包概览成功', data);
    }
  );

  /** 我的库存：按 def 分组，只含未开包；按组分页（无限滚动与其它列表同一套） */
  fastify.get<{ Querystring: CardPackListQuery }>(
    '/packs',
    {
      preHandler: auth,
      schema: {
        querystring: CardPackListQuerySchema,
        response: { 200: SuccessResponseSchema(CardPackListSchema) }
      }
    },
    async (request, reply) => {
      const { page, pageSize } = request.query;
      const data = await cardsRepository.listPacks(
        request.sessionData!.userId,
        { page, pageSize }
      );
      return reply.success('获取卡包列表成功', data);
    }
  );

  /** 每日签到：并发由唯一索引兜底，重复请求返回已签状态 */
  fastify.post(
    '/checkin',
    {
      // 正常用户一天点一次，10 次/分钟足够，防脚本空刷
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      preHandler: auth,
      schema: {
        response: { 200: SuccessResponseSchema(CheckinResultSchema) }
      }
    },
    async (request, reply) => {
      const data = await cardsRepository.checkin(
        request.sessionData!.userId,
        request.sessionData!.role
      );
      return reply.success(
        data.alreadyChecked ? '今天已经签过到了' : '签到成功',
        data
      );
    }
  );

  /** 开包：一次事务抽完，已开过的包直接回放 */
  fastify.post<{ Body: { packIds: string[] } }>(
    '/packs/open',
    {
      // 重事务接口，正常用户一次最多点 10 包
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      preHandler: auth,
      schema: {
        body: OpenPacksBodySchema,
        response: { 200: SuccessResponseSchema(OpenPacksResultSchema) }
      }
    },
    async (request, reply) => {
      const data = await cardsRepository.openPacks(
        request.sessionData!.userId,
        request.sessionData!.role,
        request.body.packIds
      );
      return reply.success('开包成功', data);
    }
  );

  /** 图鉴：以卡为条目（番剧 × 档位），按最近获得分页；tier 可筛档位，keyword 按番名搜 */
  fastify.get<{ Querystring: BinderQuery }>(
    '/binder',
    {
      preHandler: auth,
      schema: {
        querystring: BinderQuerySchema,
        response: { 200: SuccessResponseSchema(BinderSchema) }
      }
    },
    async (request, reply) => {
      const { page, pageSize, tier, keyword } = request.query;
      const data = await cardsRepository.getBinder(
        request.sessionData!.userId,
        request.sessionData!.role,
        { page, pageSize, tier, keyword }
      );
      return reply.success('获取图鉴成功', data);
    }
  );

  /** 卡详情：五档持有数 + 实时评分 + 第一集 */
  fastify.get<{ Params: { animeId: string } }>(
    '/anime/:animeId',
    {
      preHandler: auth,
      schema: {
        params: z.object({ animeId: IdSchema }),
        response: { 200: SuccessResponseSchema(CardDetailSchema) }
      }
    },
    async (request, reply) => {
      const data = await cardsRepository.getCardDetail(
        request.sessionData!.userId,
        request.params.animeId,
        request.sessionData!.role
      );
      return reply.success('获取卡片详情成功', data);
    }
  );

  /** 分解：dryRun 只算不写 */
  fastify.post<{
    Body: z.infer<typeof DecomposeBodySchema>;
  }>(
    '/decompose',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      preHandler: auth,
      schema: {
        body: DecomposeBodySchema,
        response: { 200: SuccessResponseSchema(DecomposeResultSchema) }
      }
    },
    async (request, reply) => {
      const userId = request.sessionData!.userId;
      const { items, dryRun } = request.body;
      const result = await cardsRepository.decompose(userId, items, dryRun);

      if (dryRun) return reply.success('试算完成', result);

      return reply.success(`分解成功，获得 ${result.gained} 星尘`, result);
    }
  );

  /** 一键分解：全账号所有重复卡（每档留 1 张）一次分完 */
  fastify.post(
    '/decompose-all',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      preHandler: auth,
      schema: {
        response: { 200: SuccessResponseSchema(DecomposeAllResultSchema) }
      }
    },
    async (request, reply) => {
      const result = await cardsRepository.decomposeAllDuplicates(
        request.sessionData!.userId
      );
      return reply.success(`分解成功，获得 ${result.gained} 星尘`, result);
    }
  );

  /** 合成基础包：星尘 → 包（封顶 SR，是经济收敛的锚点） */
  fastify.post<{ Body: { count: number } }>(
    '/craft',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      preHandler: auth,
      schema: {
        body: CraftBodySchema,
        response: { 200: SuccessResponseSchema(CraftResultSchema) }
      }
    },
    async (request, reply) => {
      const data = await cardsRepository.craft(
        request.sessionData!.userId,
        request.body.count
      );
      return reply.success('合成成功', data);
    }
  );

  /** 当日观看掉落进度（播放页小圆点；心跳响应已带时可不调） */
  fastify.get(
    '/watch-progress',
    {
      preHandler: auth,
      schema: {
        response: { 200: SuccessResponseSchema(WatchProgressSchema) }
      }
    },
    async (request, reply) => {
      const data = await cardsRepository.getWatchProgress(
        request.sessionData!.userId
      );
      return reply.success('获取观看进度成功', data);
    }
  );
}
