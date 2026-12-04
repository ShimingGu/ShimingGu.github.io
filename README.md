# Shiming Gu · 个人网站

基于 [Astro](https://astro.build) 的中英双语个人主页：白底黑星的负片宇宙主题 + 苹果式字体排版。
线上地址：<https://shiminggu.github.io>（推送 `main` 分支后由 GitHub Actions 自动部署）。

## 本地开发

```sh
npm install
npm run dev          # http://localhost:4321
```

后台模式（推荐）：

```sh
npx astro dev --background   # 启动
npx astro dev status         # 查看状态
npx astro dev logs           # 查看日志
npx astro dev stop           # 停止
```

构建与预览：

```sh
npm run build        # 输出到 dist/
npm run preview
```

## 内容维护（不需要懂框架）

所有文字内容都在 `src/data/` 下的 TypeScript 文件里，改完保存即可，
开发服务器会自动刷新，推送后自动上线。双语字段格式为 `{ en: '...', zh: '...' }`。

| 文件 | 内容 |
| :-- | :-- |
| `src/data/profile.ts` | 姓名、职位、单位、邮箱、简介、研究兴趣、外链、CV |
| `src/data/publications.ts` | 已上线论文列表（arXiv 编号自动生成 arXiv/ADS 链接） |
| `src/data/research.ts` | 研究方向卡片 `topics`（含本人论文与延伸阅读链接） |
| `src/data/photos.ts` | 摄影作品登记（图片文件放 `public/photos/`） |
| `src/data/widgets.ts` | 小工具注册表 |

约定：

- 留空字符串 `''` 的字段不会显示（如职位、单位、邮箱尚未填写时）。
- 论文 `status`：`published` / `preprint` / `inprep` / `submitted`。
- 论文作者列表中的 `Shiming Gu` 会自动加粗；`arxiv` 填编号即可，自动生成 arXiv 与 ADS 链接。
- CV：把 PDF 放到 `public/cv.pdf`，然后把 `profile.ts` 中 `cv` 改为 `'/cv.pdf'`。

界面文案（导航、按钮、板块标题等）在 `src/i18n/ui.ts`。

## 添加一个小工具

1. 在 `src/components/widgets/` 新建组件（参考 `CosmoCalc.astro`、`GroupPicker.astro`）；
2. 在 `src/data/widgets.ts` 登记 id、标题、简介；
3. 在 `src/pages/[lang]/widgets.astro` 的 `registry` 中加一行映射。

## 添加一种语言 / 一个页面

- 页面在 `src/pages/[lang]/` 下，`getStaticPaths` 返回 `en` / `zh` 两个路由；
  新页面照抄现有页面结构即可，根路径 `/` 会按浏览器语言自动跳转。
- 新语言：在 `src/i18n/ui.ts` 的 `languages` 与 `ui` 中增加字典，
  并在 `astro.config.mjs` 的 `i18n.locales` 与各页面 `getStaticPaths` 中登记。

## 部署

- 仓库：`ShimingGu/ShimingGu.github.io`（GitHub Pages 要求仓库为 **public**）。
- `.github/workflows/deploy.yml` 已配置：推送 `main` 自动构建并发布。
- 首次使用需在仓库 Settings → Pages 中将 Source 设为 **GitHub Actions**。

## 学术沙龙（李所天文·疯狂星期五 / T. D. Lee Astronomical Jamboree）

**前端已迁到独立站点** <https://tdli-activities.github.io/monthly-friday-salon/>
（GitHub 组织 `tdli-activities`，仓库 `monthly-friday-salon`，二级路径部署）。
本仓库只留两件事：小工具页底部的入口卡片，以及旧址 `/zh/salon/*`、`/en/salon/*` 的跳转页
（月份范围来自 `src/data/salon.ts` 的 `SALON_YEARS`，加年份改它）。
规则、订餐风向、皮肤与日常维护见那个仓库的 README。

后端仍在本仓库 `workers/salon-api/`，线上 `https://salon-api.shiminggu.workers.dev`：

- **跨域白名单**：`workers/salon-api/wrangler.toml` 的 `ALLOWED_ORIGINS`；前端换域名要同步加上
  并 `npx wrangler deploy`（**先部署 Worker，再推前端**，否则新站点一上线就被 CORS 挡住）。
- 规则校验复用 `src/lib/salon.ts`（依赖 `src/data/salon.ts` 的 `SALON_RULES`）；
  `src/data/salon.ts` 的 `API_BASE` 同时给访客地球用。
- 报名 POST/PUT 即上看板，identifier 只存 SHA-256 哈希；`PUT /admin/:month`（header `X-Admin-Key`）
  可改/删任意登记，密钥是 Worker secret（`wrangler secret put ADMIN_KEY`），不入仓库。
- **即时翻译**：Workers AI 主模型 `@cf/qwen/qwen3.8-27b`（关思考），
  唯一备用 `@cf/google/gemma-4-26b-a4b-it`；deepseek-v4.1-flash 等付费计划模型 Free plan 不可用。
- **网络注意**：workers.dev 在大陆直连被 SNI 阻断；Chrome/Edge 等支持 ECH 的浏览器可直连，
  其余自动走沙龙站点的离线回退。
- **本地预览直播**：`cd workers/salon-api && npx wrangler dev --remote --port 8787`
  （走 api.cloudflare.com，不受 SNI 阻断影响）；停止用 `pkill -f "wrangler dev --remote"`。
  首次翻译有模型冷启动（约 10 秒）。

## 目录结构

```text
├── public/            # 静态资源（照片、favicon、CV）
├── src/
│   ├── components/    # 组件（含 widgets/ 小工具）
│   ├── data/          # ★ 内容数据（日常维护只改这里）
│   ├── i18n/          # 双语文案与工具函数
│   ├── layouts/       # 页面骨架
│   ├── pages/         # 路由页面
│   └── styles/        # 主题样式
└── .github/workflows/ # 自动部署
```