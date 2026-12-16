import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { eq, sql } from 'drizzle-orm';
import {
  CARD_PACK_CARD_COUNT,
  cardPackDefsTable,
  tagsTable,
  usersTable
} from '../../db/index.js';
import type { CardPackFilter } from '../../db/cards/tables.js';

declare module 'fastify' {
  interface FastifyInstance {
    seeder: { seed: () => Promise<void> };
  }
}

const defaultTags = [
  '原创',
  '漫画改',
  '小说改',
  '游戏改',
  '特摄',
  '热血',
  '穿越',
  '奇幻',
  '战斗',
  '玄幻',
  '搞笑',
  '日常',
  '科幻',
  '武侠',
  '萌系',
  '治愈',
  '校园',
  '少儿',
  '泡面',
  '悬疑',
  '恋爱',
  '少女',
  '魔法',
  '冒险',
  '历史',
  '架空',
  '机战',
  '神魔',
  '声控',
  '运动',
  '励志',
  '音乐',
  '推理',
  '社团',
  '智斗',
  '催泪',
  '美食',
  '偶像',
  '乙女',
  '职场',
  '古风',
  '工口'
] as const;

const createSeeder = (fastify: FastifyInstance) => {
  const { db, config } = fastify;

  return {
    /**
     * 检查是否已存在管理员
     */
    async isAdminExists(): Promise<boolean> {
      const result = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(usersTable)
        .where(eq(usersTable.role, 'admin'));

      return (result[0]?.count ?? 0) > 0;
    },

    /**
     * 创建管理员账户
     */
    async seedAdmin(): Promise<void> {
      const adminEmail = config.ADMIN_EMAIL?.trim();

      if (!adminEmail) {
        throw new Error('未配置 ADMIN_EMAIL');
      }

      fastify.log.info(`🔐 开始创建管理员账户: ${adminEmail}`);

      await db.transaction(async tx => {
        // 创建或获取用户
        const [user] = await tx
          .insert(usersTable)
          .values({
            email: adminEmail,
            name: '默认管理员',
            role: 'admin'
          })
          .onConflictDoUpdate({
            target: usersTable.email,
            set: { role: 'admin', updatedAt: sql`now()` }
          })
          .returning();

        if (!user) {
          throw new Error('创建管理员用户失败');
        }

        fastify.log.info(
          `✅ 管理员账户创建成功: ${adminEmail} (ID: ${user.id})`
        );
      });
    },

    /**
     * 检查是否已存在分类
     */
    async isTagExists(): Promise<boolean> {
      const result = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(tagsTable);

      return (result[0]?.count ?? 0) > 0;
    },

    /**
     * 创建默认分类
     */
    async seedTags(): Promise<void> {
      fastify.log.info('🏷️ 开始创建默认分类...');
      const tags = defaultTags.map(name => ({ name }));

      await db.transaction(async tx => {
        await tx
          .insert(tagsTable)
          .values(tags)
          .onConflictDoNothing({ target: tagsTable.name });

        fastify.log.info(
          `✅ 默认分类创建成功，共 ${defaultTags.length} 个分类`
        );
      });
    },

    /**
     * 创建/补齐默认卡包定义（幂等；按 layer + filter 判断是否已存在，标题唯一约束兜底）
     *
     * 四层（层份额合计 100）：
     * - season 84：季度包，每个番剧类型一个（type + 全部年份 + 全部季度）
     * - year 6：年度包，全站大总包（全部年份 + 全部季度），不限类型 / 标签
     * - tag 10：标签包，**每个标签**都会自动补一个（tagId + 全部年份 + 全部季度），层内均分
     * - craft 0：基础包，星尘合成，不参与掉落（filter 为空）
     */
    async seedCardDefs(): Promise<void> {
      fastify.log.info('🎴 开始同步默认卡包定义...');

      const defaultTierWeights = {
        N: 46.5,
        R: 33,
        SR: 15,
        SSR: 4,
        UR: 1.5
      };

      const existingDefs = await db
        .select({
          layer: cardPackDefsTable.layer,
          filter: cardPackDefsTable.filter,
          title: cardPackDefsTable.title
        })
        .from(cardPackDefsTable);
      const defKey = (
        layer: (typeof existingDefs)[number]['layer'],
        filter: CardPackFilter | null
      ) => {
        if (layer === 'season') return `season:${filter?.type ?? ''}`;
        if (layer === 'tag') return `tag:${filter?.tagId ?? ''}`;
        return layer;
      };
      const existingKeys = new Set(
        existingDefs.map(row => defKey(row.layer, row.filter))
      );
      const usedTitles = new Set(existingDefs.map(row => row.title));
      const uniqueTitle = (base: string) => {
        const trimmed = base.slice(0, 24);
        if (!usedTitles.has(trimmed)) {
          usedTitles.add(trimmed);
          return trimmed;
        }
        let suffixIndex = 2;
        while (true) {
          const suffix = `(${suffixIndex})`;
          const candidate = `${base.slice(0, 24 - suffix.length)}${suffix}`;
          if (!usedTitles.has(candidate)) {
            usedTitles.add(candidate);
            return candidate;
          }
          suffixIndex += 1;
        }
      };

      const seasonDefs = [
        {
          title: '日番季包',
          subtitle: '追番人的常驻快乐',
          filter: {
            type: 'japanese',
            year: 'all',
            month: 'all'
          } as CardPackFilter,
          themeHue: 338,
          pattern: 'sakura'
        },
        {
          title: '国创季包',
          subtitle: '国创佳作，越看越上头',
          filter: {
            type: 'chinese',
            year: 'all',
            month: 'all'
          } as CardPackFilter,
          themeHue: 12,
          pattern: 'cloud'
        },
        {
          title: '美漫季包',
          subtitle: '跨越大洋的想象力',
          filter: {
            type: 'american',
            year: 'all',
            month: 'all'
          } as CardPackFilter,
          themeHue: 210,
          pattern: 'starwave'
        },
        {
          title: '剧场版包',
          subtitle: '两小时的完整感动',
          filter: {
            type: 'movie',
            year: 'all',
            month: 'all'
          } as CardPackFilter,
          themeHue: 265,
          pattern: 'film'
        },
        {
          title: '里番季包',
          subtitle: '夜深再看，懂的都懂',
          filter: {
            type: 'adult',
            year: 'all',
            month: 'all'
          } as CardPackFilter,
          themeHue: 348,
          pattern: 'ripple'
        }
      ].map(item => ({
        ...item,
        layer: 'season' as const,
        layerWeight: 84,
        weightMode: 'sqrt' as const,
        tierWeights: defaultTierWeights,
        maxTier: 'UR' as const,
        cardCount: CARD_PACK_CARD_COUNT,
        minPool: 5
      }));

      const yearDefs = [
        {
          title: '年度总包',
          layer: 'year' as const,
          layerWeight: 6,
          weightMode: 'sqrt' as const,
          filter: {
            year: 'all',
            month: 'all'
          } as CardPackFilter,
          subtitle: '全站精华，抽到就是缘分',
          themeHue: 45,
          pattern: 'starwave',
          tierWeights: defaultTierWeights,
          maxTier: 'UR' as const,
          cardCount: CARD_PACK_CARD_COUNT,
          minPool: 5
        }
      ];

      // 标签包按内容切片，不读观众数据；每个标签一个，池 ≥ 5 才有意义
      const tagRows = await db
        .select({ id: tagsTable.id, name: tagsTable.name })
        .from(tagsTable)
        .orderBy(tagsTable.name);

      // 原作类 / 常见题材给固定外观，其余按名称哈希稳定分配
      const tagAppearance: Record<string, { hue: number; pattern: string }> = {
        原创: { hue: 280, pattern: 'starwave' },
        漫画改: { hue: 150, pattern: 'book' },
        小说改: { hue: 190, pattern: 'pad' },
        游戏改: { hue: 175, pattern: 'gear' },
        特摄: { hue: 350, pattern: 'film' },
        热血: { hue: 6, pattern: 'radial' },
        机战: { hue: 205, pattern: 'gear' },
        奇幻: { hue: 265, pattern: 'radial' },
        恋爱: { hue: 330, pattern: 'sakura' },
        治愈: { hue: 170, pattern: 'cloud' },
        悬疑: { hue: 240, pattern: 'lattice' },
        推理: { hue: 235, pattern: 'lattice' },
        日常: { hue: 35, pattern: 'cloud' },
        科幻: { hue: 220, pattern: 'starwave' },
        校园: { hue: 200, pattern: 'sakura' },
        搞笑: { hue: 28, pattern: 'radial' }
      };

      // 标签包副标题：像一句短评，而不是把标签名再写一遍
      const tagSubtitles: Record<string, string> = {
        穿越: '换个世界，重新开始',
        催泪: '纸巾备好，别忍着',
        搞笑: '笑出声来，烦恼清空',
        工口: '懂的都懂，低调收藏',
        古风: '衣袂翩然，江湖入梦',
        机战: '钢铁轰鸣，热血升空',
        架空: '没有历史，只有奇想',
        科幻: '仰望星空，想象无界',
        历史: '以史为骨，重看兴亡',
        励志: '跌倒了，也要往前跑',
        恋爱: '心动这件事，藏不住',
        漫画改: '纸上名场面，动起来',
        冒险: '地图之外，还有世界',
        美食: '看饿了，也算一种幸福',
        萌系: '可爱即正义，心都化了',
        魔法: '挥动法杖，奇迹发生',
        偶像: '舞台亮起，你就是光',
        泡面: '一碗面的时间刚刚好',
        奇幻: '奇想展开，世界不同',
        热血: '拳头握紧，热血沸腾',
        日常: '平凡日子，也有小确幸',
        少儿: '童年该有的样子',
        少女: '心事很轻，心动很甜',
        社团: '放学后，青春才开场',
        神魔: '神明与魔物皆在人间',
        声控: '闭眼听，耳朵会恋爱',
        特摄: '变身吧，光之英雄',
        推理: '细节里，藏着真相',
        武侠: '刀光剑影，快意恩仇',
        小说改: '文字里的世界活了',
        校园: '黑板、蝉鸣和那个人',
        玄幻: '修的是路，问的是心',
        悬疑: '别眨眼，真相在后面',
        乙女: '心动的选择，由你来',
        音乐: '戴上耳机，世界安静',
        游戏改: '手柄放下，故事开场',
        原创: '没有原作，只有惊喜',
        运动: '汗水落地，梦想起跳',
        战斗: '胜负未分，别停下',
        职场: '成年人的战场与温柔',
        治愈: '被世界温柔抱了一下',
        智斗: '看聪明人互相拆招'
      };
      const fallbackPatterns = [
        'sakura',
        'cloud',
        'starwave',
        'ripple',
        'radial',
        'lattice',
        'book',
        'pad',
        'film',
        'gear',
        'flame',
        'frost',
        'leaf',
        'moon',
        'hex',
        'bolt',
        'circuit',
        'music'
      ];
      const hashOf = (text: string) => {
        let hash = 0;
        for (let i = 0; i < text.length; i += 1) {
          hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
        }
        return hash;
      };

      const fixedDefs = [...seasonDefs, ...yearDefs]
        .filter(def => !existingKeys.has(defKey(def.layer, def.filter)))
        .map(def => ({ ...def, title: uniqueTitle(def.title) }));

      const tagDefs = tagRows
        .filter(tag => !existingKeys.has(`tag:${tag.id}`))
        .map(tag => {
          const appearance = tagAppearance[tag.name] ?? {
            hue: hashOf(tag.name) % 360,
            pattern:
              fallbackPatterns[hashOf(tag.name) % fallbackPatterns.length]!
          };

          return {
            title: uniqueTitle(`${tag.name}包`),
            layer: 'tag' as const,
            layerWeight: 10,
            weightMode: 'equal' as const,
            filter: {
              tagId: tag.id,
              year: 'all',
              month: 'all'
            } as CardPackFilter,
            subtitle: (tagSubtitles[tag.name] ?? '这个题材，越看越上头').slice(
              0,
              32
            ),
            themeHue: appearance.hue,
            pattern: appearance.pattern,
            tierWeights: defaultTierWeights,
            maxTier: 'UR' as const,
            cardCount: CARD_PACK_CARD_COUNT,
            minPool: 5
          };
        });

      // 基础包封顶 SR：权重只保留 N/R/SR 并归一到 100（与其它层无关）
      const craftTierWeights = {
        N: 49.2,
        R: 34.9,
        SR: 15.9,
        SSR: 0,
        UR: 0
      };

      const craftDefs = [
        {
          title: '基础包',
          layer: 'craft' as const,
          layerWeight: 0,
          weightMode: 'sqrt' as const,
          filter: {} as CardPackFilter,
          subtitle: '把重复卡变成下一次惊喜',
          themeHue: 200,
          pattern: 'hex',
          tierWeights: craftTierWeights,
          maxTier: 'SR' as const,
          cardCount: CARD_PACK_CARD_COUNT,
          minPool: 1
        }
      ]
        .filter(def => !existingKeys.has(defKey(def.layer, def.filter)))
        .map(def => ({ ...def, title: uniqueTitle(def.title) }));

      const defs = [...fixedDefs, ...tagDefs, ...craftDefs];
      if (defs.length === 0) return;

      // 自检：层份额是层级常量（不随本次是否有新标签包而变化），四层合计 100
      const layerWeights: Record<string, number> = {
        season: 84,
        year: 6,
        tag: 10,
        craft: 0
      };
      for (const def of defs) {
        if (layerWeights[def.layer] !== def.layerWeight) {
          throw new Error(`卡包层权重不一致：${def.layer}`);
        }
      }
      const dropTotal = Object.entries(layerWeights)
        .filter(([layer]) => layer !== 'craft')
        .reduce((sum, [, weight]) => sum + weight, 0);
      if (dropTotal !== 100) {
        throw new Error(`卡包层权重合计应为 100，实际 ${dropTotal}`);
      }

      const inserted = await db.transaction(async tx =>
        tx
          .insert(cardPackDefsTable)
          .values(defs)
          .onConflictDoNothing({ target: cardPackDefsTable.title })
          .returning({ title: cardPackDefsTable.title })
      );

      if (inserted.length > 0) {
        fastify.log.info(
          `✅ 卡包定义同步完成，新增 ${inserted.length} 个（共校验 ${defs.length} 个）`
        );
      }
    },

    /**
     * 初始化应用
     */
    async seed(): Promise<void> {
      // 创建管理员账户
      const hasAdmin = await this.isAdminExists();
      if (!hasAdmin) await this.seedAdmin();

      // 创建默认分类
      const hasTags = await this.isTagExists();
      if (!hasTags) await this.seedTags();

      // 同步默认卡包定义（依赖上面的分类，必须在其后；幂等，并给新标签自动补标签包）
      await this.seedCardDefs();
    }
  };
};

export default fp(
  async (fastify: FastifyInstance) => {
    const seeder = createSeeder(fastify);
    fastify.decorate('seeder', seeder);
  },
  {
    name: 'seeder',
    dependencies: ['db', '@fastify/env']
  }
);
