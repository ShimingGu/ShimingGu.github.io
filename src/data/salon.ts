// 沙龙前端已迁到独立仓库 tdli-activities/monthly-friday-salon；
// 这里只留本仓库还要用的部分：Worker 规则校验（src/lib/salon.ts）、
// 访客地球的 API 地址、以及 /[lang]/salon/* 旧址跳转页的月份范围。

// 规则：每人 >=10 分钟；全场 20-60 分钟；第一位登记 >=20 分钟。
export const SALON_RULES = { perMin: 10, totalMin: 20, totalMax: 60 };

// 旧站生成过的月份范围（跳转页按它铺静态路由）
export const SALON_YEARS = [2025, 2026, 2027];

// 即时报名 / 访客统计后端（Cloudflare Worker + KV + Workers AI 翻译）
// 开发环境走 wrangler dev --remote 的本地隧道（workers.dev 在大陆直连被 SNI 阻断）；
// 生产走 workers.dev（观众默认有国际线 / ECH 浏览器）。
const isDev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;
export const API_BASE = isDev
  ? 'http://localhost:8787'
  : 'https://salon-api.shiminggu.workers.dev';
