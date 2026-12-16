# X GIF 下载器

粘贴一条 X（Twitter）推文链接，解析并下载其中的 **GIF / 视频原始 MP4**，还可以直接在浏览器里把视频转成真正的 **GIF**（无需上传到服务器）。

后端是一个零依赖的 Cloudflare Worker，前端是纯静态页面 —— 可以部署到 **Cloudflare Workers**（单条命令，前后端一起）或 **GitHub Pages**（静态前端 + 已部署的 Worker 作为后端）。

## 功能

- 解析 `x.com` / `twitter.com` 推文链接或推文 ID，无需任何 API Key
- 解析后地址栏自动整理为干净的 `/用户名/推文ID` 分享路径
- 自动识别推文中的 **GIF、视频、图片**，支持多图 / 多媒体的推文（桌面端两栏展示）
- 视频可选画质（按码率从高到低），GIF 直接下载 X 提供的原始 MP4 文件
- 媒体预览（自动播放、静音循环），可复制下载直链
- **浏览器内转真 GIF**：可选帧率（10/12/15/20 fps）与宽度（原始 / 480 / 360 / 240px），带进度条、可取消，超过 15 秒只转换前 15 秒
- 下载接口只允许转发 `video.twimg.com` / `pbs.twimg.com`，不能被当成开放代理滥用

> X 上的 “GIF” 本质上是 MP4 视频文件，所以「下载 MP4」拿到的就是最高画质的原始动图；「转为 GIF」是在你的浏览器里用 Canvas + 自带的纯 JS GIF 编码器现场生成的。

## 界面设计

UI 按 `DESIGN.md`（SpaceX 设计语言）实现：纯黑画布、白色大写 D-DIN 展示字体、细线分隔（hairline）、幽灵描边胶囊按钮，不使用任何强调色、阴影或渐变。D-DIN 字体文件（`public/fonts/`）已本地自托管，无需外网请求。

## 目录结构

```
x-gif/
├── src/index.js              # Cloudflare Worker：解析推文 + 代理下载（纯 Web 标准 API，零依赖）
├── public/                   # 静态前端（Worker 静态资源托管 / GitHub Pages 共用）
│   ├── index.html
│   ├── style.css
│   ├── app.js                # 交互逻辑
│   ├── gif.js                # GIF89a 编码器 + 视频转 GIF
│   ├── 404.html              # GitHub Pages clean URL 回退
│   └── fonts/                # D-DIN / D-DIN-Bold（自托管 woff）
├── scripts/dev.mjs           # 本地开发服务器（静态文件 + 直接复用 Worker 的 fetch 处理函数）
├── .github/workflows/deploy-pages.yml  # 自动部署前端到 GitHub Pages
├── DESIGN.md                 # 设计规范（getdesign spacex）
├── wrangler.toml
└── package.json
```

## 本地运行

需要 Node.js 18+。

```bash
npm run dev        # → http://localhost:8787
# 或指定端口
PORT=9000 npm run dev
```

`npm run dev` 不需要安装任何依赖；它会启动一个小型 Node 服务器，静态托管 `public/`，并把 `/api/*` 交给 `src/index.js` 里的 Worker 处理函数（和线上运行的是同一份代码）。

## 部署到 Cloudflare Workers（推荐，前后端一起）

```bash
npm install
npx wrangler login     # 首次需要登录 Cloudflare 账号（或设置 CLOUDFLARE_API_TOKEN）
npm run deploy         # 等价于 wrangler deploy
```

部署完成后终端会输出访问地址，例如 `https://x-gif.<你的子域>.workers.dev`，打开即可使用。

- `wrangler.toml` 中的 `[assets] directory = "./public"` 会由 Workers Static Assets 托管前端；命中静态文件的请求直接返回文件，`/api/*` 交给 Worker。
- 想改 Worker 名字/自定义域名：修改 `wrangler.toml` 里的 `name` 或取消注释 `routes`。
- 想用 **Workers Builds**（连接 Git 仓库自动部署）：构建命令留空，部署命令填 `npx wrangler deploy`。
- 免费套餐即可运行（解析推文与转发下载几乎不消耗 CPU 时间）。

## 部署到 GitHub Pages（静态前端 + Worker 后端）

如果想把页面托管在 GitHub Pages：

1. **先按上一节部署好 Worker**，拿到 `https://x-gif.<你的子域>.workers.dev` 这样的地址。
2. 把本项目推送到 GitHub 仓库（默认分支 `main`）。
3. 打开仓库 **Settings → Pages → Build and deployment**，Source 选 **GitHub Actions**（只需设置一次）。仓库自带的 `.github/workflows/deploy-pages.yml` 会把 `public/` 发布到 Pages。
4. 前端如何拿到 Worker 地址：
   - Pages 构建时，工作流会自动把 `XGIF_API`（当前是 `https://x-gif.hackdeacon.workers.dev`）写入 `index.html` 的 `<meta name="xgif-api">`，所以**开箱即用，无需手动填写**；
   - 换自己的 Worker：改 `.github/workflows/deploy-pages.yml` 里的 `XGIF_API`，或直接在 `public/index.html` 里改 `<meta name="xgif-api" content="...">`；
   - 也可以不改，在 Pages 页面顶部提示框里填入 Worker 地址并保存（存在该浏览器的 `localStorage`，会优先生效）。

Worker 的 API 已开启 CORS（`Access-Control-Allow-Origin: *`），所以 Pages 页面可以跨域调用它。工作流还会自动处理项目站点子路径（如 `/x-gif/`）和 `/用户名/推文ID` 干净链接刷新（配合 `public/404.html`）。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查，返回 `{ "ok": true }` |
| `GET` | `/api/tweet?url=<推文链接或 ID>` | 解析推文，返回作者、正文和可下载媒体列表（`items`） |
| `GET` | `/api/download?u=<媒体URL>&name=<文件名>[&inline=1]` | 代理下载 X 媒体 CDN 上的文件；`inline=1` 时不带附件头（用于预览 / 转 GIF） |

`/api/tweet` 返回示例（节选）：

```json
{
  "tweet": {
    "id": "1117281960387334147",
    "url": "https://x.com/GIPHY/status/1117281960387334147",
    "text": "…",
    "createdAt": "2019-04-14T04:22:32.000Z",
    "author": { "name": "GIPHY", "handle": "GIPHY", "avatar": "…", "verified": true }
  },
  "items": [
    {
      "type": "gif",
      "thumbnail": "https://pbs.twimg.com/tweet_video_thumb/….jpg",
      "width": 480,
      "height": 266,
      "durationMs": null,
      "variants": [{ "url": "https://video.twimg.com/tweet_video/….mp4", "bitrate": 0, "contentType": "video/mp4" }]
    }
  ]
}
```

- `type` 为 `gif`（`animated_gif`）、`video` 或 `photo`；视频的 `variants` 按码率从高到低排列。
- `/api/download` 支持 `Range` 请求与 `HEAD`，并透传 `Content-Length` / `Content-Range`。

## 工作原理与限制

- 推文数据来自 X 的公开 syndication 接口（`cdn.syndication.twimg.com/tweet-result`），无需登录、无需 API Key，因此**只能解析公开推文**；已删除、受保护或敏感内容推文会提示找不到。
- 下载由 Worker 流式转发 X 的媒体 CDN，不落盘、不缓存到第三方。
- 浏览器内转 GIF 依赖 `<video>` 逐帧 seek + Canvas 采样，完全本地完成；出于性能考虑，单次最多转换 **前 15 秒 / 240 帧**，颜色使用 216 色 Web 安全调色板 + Floyd–Steinberg 抖动。更长或更高画质的需求，请下载 MP4 后使用本地工具（如 ffmpeg）转换。
- 转 GIF 时视频通过 `/api/download?inline=1` 以 Blob 方式加载，因此要求 Worker 可访问（跨域部署时已配置 CORS）。

## 免责声明

本项目仅供个人学习与技术研究使用。请仅下载你有权保存的内容，尊重创作者的版权与 X 的服务条款。
