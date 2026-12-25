# 预测市场第一版

聚合 Polymarket 真实行情，对比 LokaWorld 推演概率，可跳转到原平台下单，也可在自建订单簿用积分交易。

| 部分 | 状态 |
| --- | --- |
| Polymarket | 真实行情，走官方公开接口，热门榜每分钟更新 |
| Kalshi | 模拟数据，取得书面授权后再接真实行情 |
| LokaWorld | 对接已写好，需要填地址和密钥才能推演 |
| 跳转下单 | Polymarket 可用，后台可关闭 |
| 积分订单簿 | 可用，支持市价单和限价单，积分没有现金价值 |
| 多选项事件 | 可用，可手动新建，也可从 Polymarket 热门榜整组开盘 |
| 走势图、分类、排行榜、评论 | 可用 |

## 在自己电脑上运行

需要 Node 24 或更高版本，不需要安装依赖。

1. 启动：`npm start`，然后打开 http://localhost:4310
2. 另开一个终端，创建管理员：`npm run admin -- 用户名`，按提示设置密码
3. 普通用户在网页上注册

测试用 `npm test`。清空数据：先停止服务，再运行 `npm run reset`（备份也会一起删除）。本机模式的申诉期是 60 秒，方便试用。

## 用 Docker 部署到服务器

需要一台装好 Docker（含 Compose 2.20 以上）的服务器，开放 80 和 443 端口，并把域名解析到这台服务器。

1. 下载代码：`git clone https://github.com/maoaixiao1314/loka-polymarket.git && cd loka-polymarket`
2. 复制配置：`cp .env.example .env`，把 `PUBLIC_ORIGIN` 改成你的域名。内部试用建议同时填 `INVITE_CODE`
3. 启动：`docker compose up -d --build`，HTTPS 证书会自动申请
4. 创建管理员：`docker compose exec app node src/cli.js admin 用户名`

| 要做的事 | 命令 |
| --- | --- |
| 看运行状态 | `docker compose ps` |
| 看日志 | `docker compose logs -f app` |
| 更新版本 | `git pull && docker compose up -d --build` |
| 修改 `.env` 后生效 | `docker compose up -d` |
| 重置管理员密码 | `docker compose exec app node src/cli.js admin 用户名` |

`docker compose down` 不会删数据，**加上 `-v` 会把数据库和备份全部删掉**。撮合在单个进程里完成，app 只能运行一份，不要扩成多份。

### 备份和恢复

启动时和之后每 24 小时自动备份一次，保留最近 14 份。备份和数据库在同一台服务器上，请定期复制到别处：

- 立即备份：`docker compose exec app node src/cli.js backup`
- 复制到当前目录：`docker compose cp app:/data/backups ./backups`

恢复时要先停止服务：

1. `docker compose stop app`
2. `docker compose run --rm --no-deps app node src/cli.js restore /data/backups/备份文件名`
3. `docker compose start app`

恢复后所有人需要重新登录。恢复前的数据库会留一份，文件名以 `.before-restore` 结尾。

### 按地区限制跳转

跳转 Polymarket 的按钮只对能确认地区、且不在限制名单内的用户显示。名单来自 [Polymarket 官方文档](https://docs.polymarket.com/api-reference/geoblock)（2026-12-25 核对），可用 `LINK_BLOCKED_EXTRA` 增加。中国大陆和香港不在官方名单里，但这不代表合法，请由律师确认是否要加上。

地区信息来自 Cloudflare：把域名接入 Cloudflare 并打开代理，再设置 `CLOUDFLARE=1`。同时在服务器防火墙只允许 [Cloudflare 的 IP](https://www.cloudflare.com/ips/) 访问 80 和 443，否则别人可以绕过它伪造地区和 IP。没有启用时，按钮对所有人隐藏。

## 账号和权限

- 普通用户在网页注册，获得 1,000 积分。密码加盐哈希保存，登录 14 天后过期。
- 管理员只能在服务器上用命令行创建，网页上不能把任何人变成管理员。
- 管理员可以重置普通用户的密码、停用账号。所有后台操作都有记录。
- 登录、注册、下单都有频率限制。没有邮箱验证，所以不能完全防止一人注册多个账号。

## 接通 LokaWorld

1. 按 LokaWorld 自己的说明启动后端（默认端口 5001），配好 `LLM_API_KEY`，并设置 `INTERNAL_API_SECRET`（自己定一串随机字符）。
2. 给本项目设置两个环境变量（Docker 部署写在 `.env` 里）：`LOKA_URL`（例如 `http://localhost:5001`）和 `LOKA_SECRET`（与上面的 `INTERNAL_API_SECRET` 相同）。
3. 用管理员账号进入后台，点“开始推演”。

本项目调用 LokaWorld 的 `/api/panel/run`，只发送题目、规则和截止时间，不发送任何平台的行情。没有返回 0–100% 概率时会显示失败，不会编造数字。

## 代码结构

| 文件 | 作用 |
| --- | --- |
| `src/engine.js` | 撮合、积分账本、结算、对账 |
| `src/polymarket.js` | Polymarket 行情和订单簿 |
| `src/loka.js` | LokaWorld 对接 |
| `src/categories.js` | 分类，以及 Polymarket 标签的对应关系 |
| `src/sources.js` | 行情来源列表、Kalshi 模拟数据、同事件候选 |
| `src/seed-data.js` | 初始事件和 Kalshi 模拟价格 |
| `src/seed.js` | 初始数据和演示做市账号 |
| `src/server.js` | 网页服务和接口 |
| `src/auth.js` | 注册、登录、密码和账号管理 |
| `src/guard.js` | 限流、真实 IP、地区限制 |
| `src/backup.js`、`src/cli.js` | 备份恢复和管理命令 |
| `src/config.js` | 读取环境变量 |
| `public/` | 界面 |

## 主要规则

- 金额用整数保存，1 积分 = 100 分，避免小数误差。
- 买「是」0.60 与买「否」0.40 可以直接成交，因为两边凑满 1 积分。
- 按先挂出的价格成交，差价退回；不会和自己的挂单成交。
- 事件作废时，「是」和「否」每份各退 0.50，不是按买入成本退款。
- 市价单买入按预算，卖出按份数，从最优价逐档成交，没成交的部分立即撤销。提交时带有最差价格，防止盘口突变。
- 多选项事件的每个选项是独立的「是 / 否」盘口，概率加起来不一定等于 100%。「最多一个成立」的事件必须整组录入结果和结算。
- 整组开盘最多取 Polymarket 上概率最高的 20 个「是 / 否」选项，结果不在其中时录入「以上都不成立」。
- 本站走势每分钟记录一次盘口中间价。Polymarket 走势实时读取官方接口，只在内存里缓存 5 分钟。
- 排行榜按总收益排序，持仓按现价估值。用户名会公开显示在排行榜和评论里。
- 用户可以删除自己的评论，管理员可以删除任何评论，并留下操作记录。
- 管理员不能交易。结果公示期内有申诉时，必须复核后重新录入才能结算。同一人对同一结果只能申诉一次，管理员改了结果可以再申诉；「最多一个成立」的事件整组算一个结果。

## 数据条款

- Polymarket：公开文档允许无凭证读取行情。使用条款限制抓取网站，以及把数据转卖给金融机构或数据商。完整条款原文尚未核对，公开上线前必须核对。
- Kalshi：开发者协议禁止未经书面授权向第三方展示数据，数据条款禁止用于 AI。真实来源在代码里保持锁定。

## 公开上线前还要做

- 核对 Polymarket 使用条款原文，请律师确认跳转链接和积分盘口在目标地区是否合法。
- 接通并实际验证 LokaWorld。
- 如果积分以后有任何价值，需要先加手机或邮箱验证，防止批量注册。
