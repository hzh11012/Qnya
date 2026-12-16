import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { IdSchema, SuccessResponseSchema } from '../../../../schemas/common.js';
import {
  AdminCardGrantBodySchema,
  AdminCardGrantResultSchema,
  AdminCardPackDefListQuerySchema,
  AdminCardPackDefListSchema,
  AdminCardPackDefSchema,
  AdminCardPackListQuerySchema,
  AdminCardPackListSchema,
  AdminCardPackPreviewBodySchema,
  AdminCardPackPreviewSchema,
  AdminCardsStatsSchema,
  CardPackDefCreateSchema,
  CardPackDefUpdateSchema,
  type AdminCardGrantBody,
  type AdminCardPackDefListQuery,
  type AdminCardPackListQuery,
  type AdminCardPackPreviewBody,
  type CardPackDefCreate,
  type CardPackDefUpdate
} from '../../../../schemas/cards.js';

/**
 * 管理端卡包接口（全站视角）
 *
 * 与 `/api/client/cards` 分开一套：client 按会话 userId 过滤且只出展示字段；
 * admin 字段（邮箱 / 来源 / filter / enabled）绝不能进 client 响应 schema，
 * 否则 openapi:export 会把别人的数据形状带进用户端类型。
 */
export default async function (fastify: FastifyInstance) {
  const { authenticate, rbac, cardsRepository: repo } = fastify;
  const adminOnly = [authenticate, rbac.requireAnyRole('admin')];
  const DefParamsSchema = z.object({ id: IdSchema });

  /** 卡包定义列表（含停用与实时池子；keyword 匹配标题） */
  fastify.get<{ Querystring: AdminCardPackDefListQuery }>(
    '/defs',
    {
      preHandler: adminOnly,
      schema: {
        querystring: AdminCardPackDefListQuerySchema,
        response: {
          200: SuccessResponseSchema(AdminCardPackDefListSchema)
        }
      }
    },
    async (request, reply) => {
      const data = await repo.adminListDefs(request.query);
      return reply.success('获取卡包定义列表成功', data);
    }
  );

  /** 按未保存的 layer + filter 预览池子（编辑表单防抖实时查看，不落库） */
  fastify.post<{ Body: AdminCardPackPreviewBody }>(
    '/defs/preview',
    {
      preHandler: adminOnly,
      schema: {
        body: AdminCardPackPreviewBodySchema,
        response: {
          200: SuccessResponseSchema(AdminCardPackPreviewSchema)
        }
      }
    },
    async (request, reply) => {
      const data = await repo.adminPreviewFilter(request.body);
      return reply.success('获取池子预览成功', data);
    }
  );

  /** 新建卡包定义 */
  fastify.post<{ Body: CardPackDefCreate }>(
    '/defs',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      preHandler: adminOnly,
      schema: {
        body: CardPackDefCreateSchema,
        response: {
          200: SuccessResponseSchema(AdminCardPackDefSchema)
        }
      }
    },
    async (request, reply) => {
      const data = await repo.adminCreateDef(
        request.body,
        request.sessionData!.userId
      );
      return reply.success('创建卡包定义成功', data);
    }
  );

  /** 更新卡包定义（层不可改；同层权重自动同步） */
  fastify.patch<{ Params: { id: string }; Body: CardPackDefUpdate }>(
    '/defs/:id',
    {
      preHandler: adminOnly,
      schema: {
        params: DefParamsSchema,
        body: CardPackDefUpdateSchema,
        response: {
          200: SuccessResponseSchema(AdminCardPackDefSchema)
        }
      }
    },
    async (request, reply) => {
      const data = await repo.adminUpdateDef(
        request.params.id,
        request.body,
        request.sessionData!.userId
      );
      return reply.success('更新卡包定义成功', data);
    }
  );

  /** 删除卡包定义：仅无发放记录时允许，否则提示改用停用 */
  fastify.delete<{ Params: { id: string } }>(
    '/defs/:id',
    {
      preHandler: adminOnly,
      schema: {
        params: DefParamsSchema,
        response: {
          200: SuccessResponseSchema()
        }
      }
    },
    async (request, reply) => {
      await repo.adminDeleteDef(request.params.id, request.sessionData!.userId);
      return reply.success('删除卡包定义成功');
    }
  );

  /** 发放记录（全站流水）：分页 + 用户/来源/定义/是否已开筛选 */
  fastify.get<{ Querystring: AdminCardPackListQuery }>(
    '/packs',
    {
      preHandler: adminOnly,
      schema: {
        querystring: AdminCardPackListQuerySchema,
        response: {
          200: SuccessResponseSchema(AdminCardPackListSchema)
        }
      }
    },
    async (request, reply) => {
      const data = await repo.adminListPacks(request.query);
      return reply.success('获取发放记录成功', data);
    }
  );

  /** 删除单条发放记录（仅删流水；已开出的卡片留在用户图鉴） */
  fastify.delete<{ Params: { id: string } }>(
    '/packs/:id',
    {
      preHandler: adminOnly,
      schema: {
        params: DefParamsSchema,
        response: {
          200: SuccessResponseSchema()
        }
      }
    },
    async (request, reply) => {
      await repo.adminDeletePack(
        request.params.id,
        request.sessionData!.userId
      );
      return reply.success('删除发放记录成功');
    }
  );

  /** 体检数据：总量、来源与档位分布（配置权重折算） */
  fastify.get(
    '/stats',
    {
      preHandler: adminOnly,
      schema: {
        response: {
          200: SuccessResponseSchema(AdminCardsStatsSchema)
        }
      }
    },
    async (_request, reply) => {
      const data = await repo.adminStats();
      return reply.success('获取卡包统计成功', data);
    }
  );

  /** 手动发放：emails 为空 = 全体启用用户，source 固定 admin */
  fastify.post<{ Body: AdminCardGrantBody }>(
    '/grant',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      preHandler: adminOnly,
      schema: {
        body: AdminCardGrantBodySchema,
        response: {
          200: SuccessResponseSchema(AdminCardGrantResultSchema)
        }
      }
    },
    async (request, reply) => {
      const data = await repo.adminGrant(
        request.body,
        request.sessionData!.userId
      );
      return reply.success(`已发放 ${data.granted} 个卡包`, data);
    }
  );
}
