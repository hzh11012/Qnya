import { z } from 'zod';

/**
 * 邮箱 Schema
 */
export const EmailSchema = z.email().min(1).max(255);

/**
 * ID Schema（UUID，各表主键/外键均为 UUIDv7）
 */
export const IdSchema = z.uuid();

/**
 * 番剧类型（枚举，前端生成类型即字面量联合）
 *
 * 各端点共用一份：若某处图省事写成 `z.string()`，OpenAPI 里就退化成 string，
 * 前端只能靠 `as` 断言，`type === 'adult'` 这类判断也失去编译期保护。
 */
export const AnimeTypeSchema = z.enum([
  'movie',
  'japanese',
  'american',
  'chinese',
  'adult'
]);

/**
 * 数组型 query 参数
 * Fastify 对 `?a=1` 解析为 string、`?a=1&a=2` 才解析为 array，
 * 单值时自动包裹为数组，避免前端只选一项时校验失败
 */
export const ArrayQuerySchema = <T extends z.ZodTypeAny>(value: T) =>
  z.preprocess(
    val => (val === undefined || Array.isArray(val) ? val : [val]),
    z.array(value).optional()
  );

/**
 * 成功响应 Schema
 */
export const SuccessResponseSchema = <T extends z.ZodTypeAny>(
  dataSchema?: T
) => {
  const base = z.object({
    code: z.literal(200),
    message: z.string()
  });

  if (dataSchema) {
    return base.extend({ data: dataSchema });
  }
  return base;
};

/**
 * 分页 Schema
 */
export const PaginationQuerySchema = {
  page: z.coerce.number().min(1).optional().default(1),
  pageSize: z.coerce.number().min(1).max(50).optional().default(10)
};

/**
 * 选项 Schema
 */
export const OptionSchemaResponse = z.array(
  z.object({
    label: z.string(),
    value: z.string()
  })
);
