# 拾间 · 私人剪贴板

单密码网页剪贴板，在自己的几台电脑和手机之间传递文字、截图和小文件。原生 HTML / CSS / JavaScript 前端，Cloudflare Workers + D1 + 私有 R2，无第三方 CDN、分析脚本或运行时框架。

![桌面界面](docs/screenshots/desktop.png)

## 当前功能

- 单密码登录，会话 Cookie 保留 30 天，可退出撤销；登录限速、同源写入保护。
- 发送多行纯文本并一键复制；粘贴截图、拖拽或选择文件上传，带进度、图片预览和原文件下载。
- 按文字 / 图片 / 文件筛选，游标分页；页面可见时自适应同步（5 秒起，空闲逐步延长到 60 秒）。
- 1 小时、24 小时（默认）或 7 天有效期，创建后点按条目上的“X 后过期”可从现在起重新计时（文件最长不超过上传后 7 天）；单文件 20 MiB、总容量 1 GiB、单条文字 64 KiB。
- 桌面双栏与手机单栏布局，PWA 安装、独立窗口和离线提示。
- 系统分享接收：在 Android Chrome 等支持的平台上，把文字、链接、图片或多个文件直接分享到拾间。
- iPhone / iPad 快捷指令：专用的仅上传令牌，配置指南位于站点的 `/iphone` 页面。
- 单条分享：点“分享”即生成并复制链接，好友无需登录即可查看或下载；链接由条目 ID 与空间密码签名得到，取消分享、条目过期 / 删除或修改密码后立即失效。
- 请求去重与安全重试、本机生成的图片缩略图、访问时后台清理过期内容（无需 Cron）。

所有登录者共享同一个空间，没有注册或多用户；内容默认私有，只有单独分享的条目可通过链接公开访问。内容在服务端可读，未实现端到端加密。

## 本地运行

需要 Node.js 22 或更新版本（已安装 nvm 时可执行 `nvm use`）。

```bash
npm ci
npm run setup   # 交互输入至少 12 位的本地密码，写入 .dev.vars 并初始化本地 D1
npm run dev
```

打开 `http://127.0.0.1:8790`，用刚才设置的密码登录。也可以手动 `cp .dev.vars.example .dev.vars` 后修改密码。本地 D1/R2 数据位于 `.wrangler/`，与线上隔离；本地密码仅用于测试，不要用作生产密码。

## 校验

```bash
npm run check   # TypeScript 与前端语法检查
npm test        # workerd + D1/R2 集成测试、PWA、分享与前端 DOM 测试
npm run build   # Wrangler 打包验证，不发布
```

测试使用独立的临时数据，不接触线上资源。

## 部署到自己的 Cloudflare

D1、R2 免费额度与 Workers 免费套餐独立，R2 是否启用以及支付资料要求取决于账户状态。以下方式任选其一，部署时都会在你的账户里自动创建 D1 数据库 `airclip` 和 R2 存储桶 `airclip`，Worker 第一次处理请求时自动建表，不需要手动执行 SQL。

### 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/imvmi/AirClip)

点击按钮后按页面提示登录 Cloudflare、确认资源名称，并在 `PASSWORD` 一栏填写空间密码（至少 12 位）即可。Cloudflare 会把仓库复制到你的 GitHub 账号并自动构建部署。部署完成后需再绑定自定义域名才能访问，见下文[自定义域名](#自定义域名)。

### 可视化快速部署

1. Fork 本仓库到自己的 GitHub 账号。
2. 进入 [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create)，选择导入 Git 仓库（Continue with GitHub），选中你 Fork 的仓库。
3. 项目名称填 `airclip`（需与 `wrangler.jsonc` 中的 `name` 一致）；构建命令留空，部署命令填 `npm run deploy`。
4. 部署完成后，到该 Worker 的“设置 → 变量和机密”添加类型为 **Secret（密钥）** 的 `PASSWORD`，值为你的空间密码。配置中启用了 `keep_vars`，之后自动重新部署不会覆盖控制台里添加的变量。
5. 在“设置 → 域和路由”添加自定义域名（见下文[自定义域名](#自定义域名)），然后用该域名登录。
6. 之后向 Fork 的仓库推送代码，Cloudflare 会自动重新构建部署。

### 命令行部署

```bash
npx wrangler login
npm run password   # 交互输入密码，通过 stdin 写入 PASSWORD secret，不出现在命令参数或日志中
npm run deploy
```

首次 `npm run deploy` 时 Wrangler 会自动创建并绑定 D1 和 R2。部署后还需绑定自定义域名才能访问，见下文[自定义域名](#自定义域名)。

建议为 R2 桶添加 8 天生命周期规则作为兜底，长期无人访问时也能回收文件本体（长于应用最长 7 天有效期，不影响正常访问）：

```bash
npx wrangler r2 bucket lifecycle add airclip airclip-orphan-cleanup clips/ --expire-days 8
```

不要对 R2 开启 `r2.dev` 公共访问或公开自定义域名，所有文件下载都应经过 Worker 的会话验证。

### 自定义域名

本项目默认关闭 Workers 默认域名（`*.workers.dev`）和预览地址（`wrangler.jsonc` 中 `"workers_dev": false`、`"preview_urls": false`），部署后只能通过自定义域名访问，减少暴露面。因此部署完成后必须绑定一个自定义域名，前提是域名已托管在该 Cloudflare 账户、且该主机名未被其他服务使用。任选其一：

- 控制台：在 Worker 的“设置 → 域和路由”中添加自定义域名。之后重新部署不会移除它。
- 命令行：在 `wrangler.jsonc` 中加入下列字段（将 `clip.example.com` 换成自己的域名）后执行 `npm run deploy`：

  ```json
  "routes": [{ "pattern": "clip.example.com", "custom_domain": true }]
  ```

如确实需要临时启用 `workers.dev` 地址，可把 `workers_dev` 改为 `true` 后重新部署；改回 `false` 再部署即会关闭。

### 密码

密码以 Worker Secret 保存，仅供服务端读取比较，不存入 D1、前端或日志。修改 `PASSWORD` 后，所有旧会话和快捷指令令牌都会失效。忘记密码时，通过有权限的 Cloudflare 账户重新设置 Secret，不设公开找回入口。

部署后在 iPhone Safari 打开自定义域名，通过分享菜单添加到主屏幕即可像应用一样使用；Chrome / Edge 可直接安装。

## iPhone / iPad 快捷指令

iOS Safari 不支持 PWA 分享接收，可改用快捷指令。登录后打开 `/iphone` 配置指南生成上传令牌，并按步骤手动搭建“发送到拾间”快捷指令。

接收接口：`POST /api/shortcuts/receive`，请求头 `Authorization: Bearer sc_…`。每个请求只接收一个文本（JSON / 表单字段 `text`）或文件（multipart 字段 `file`），可选 `ttl`（3600、86400、604800）和 `device`。成功返回 HTTP 201 和 `{ "ok": true, "id": "…", "kind": "text|image|file" }`，失败返回 `{ "error": "…" }`。

上传令牌只能调用该接口，不能读取、下载、删除条目或创建其他令牌。令牌只显示一次，最多 10 个，有效期 1 年，可单独撤销；D1 只保存令牌摘要。分享快捷指令给别人前请移除令牌。

## 结构

- `public/`：网页、样式、客户端逻辑、Service Worker 与 PWA 清单。
- `src/index.ts`：Worker API、身份验证、上传、访问时后台清理。
- `src/schema.ts`：首次请求时按 `migrations/` 自动建表，并写入 Wrangler 迁移记录。
- `migrations/`：D1 表结构、索引和原子容量限制触发器。
- `scripts/`：本地密码配置与线上 secret 更新。
- `tests/`：集成测试与前端测试。

文件分两步上传：先在 D1 中原子预留容量（触发器拒绝超额，多设备并发也不会突破上限），再流式写入私有 R2，成功后才对其他设备可见。删除先标记不可访问，再删除 R2 对象和数据库记录，失败时由后续访问重试。只为 PNG/JPEG/GIF/WebP/AVIF 提供内联预览，SVG/HTML 等强制下载并附带 `nosniff` 和 CSP；API 与下载均为 `Cache-Control: no-store`。

数据库结构变更请追加新的迁移文件并加入 `src/schema.ts` 的列表，不要修改已执行过的迁移。

## 许可证

[MIT](LICENSE)
