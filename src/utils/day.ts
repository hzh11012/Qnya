/**
 * 业务日（UTC+8）计算
 *
 * 固定 +08:00，与部署时区解耦：容器 `TZ` 改了也不影响签到/掉落的「一天」。
 * 全项目只有卡包（签到、观看掉落、季包解析）用到，独立成文件避免与其它时区逻辑混用。
 */

const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 把任意时刻平移到 UTC+8 的「墙上时间」（后续用 UTC getter 读取即为北京时间） */
export const toTzDate = (now: Date = new Date()) =>
  new Date(now.getTime() + TZ_OFFSET_MS);

/** UTC+8 今天的日期字符串 `YYYY-MM-DD`（可直接写进 date 列） */
export const todayInTz = (now: Date = new Date()) =>
  toTzDate(now).toISOString().slice(0, 10);

/** 偏移若干天，返回 `YYYY-MM-DD` */
export const addDays = (day: string, delta: number) => {
  const base = new Date(`${day}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + delta);
  return base.toISOString().slice(0, 10);
};

/** 某个时刻是否落在 UTC+8 的指定日期 */
export const isDayInTz = (at: Date, day: string) =>
  toTzDate(at).toISOString().slice(0, 10) === day;
