# 物归处（WuGui）— Agents Wiki

> 面向编码代理的项目知识库。阅读顺序：本页 → `architecture.md` → `data-model.md` → `conventions.md` → `build-and-test.md`。

## 一句话

离线优先的安卓物品收纳管理 App：无限层级目录 + 物品多图，拍照/相册选图后由 OpenAI 兼容视觉模型自动填表；除 AI 识别外完全离线，数据全在本机。

## 技术栈

- **前端**：Vite 5 + React 18 + TypeScript + Tailwind 3
- **数据**：Dexie（IndexedDB），图片以 Blob 存本机
- **壳**：Capacitor 7（`camera` / `preferences` / `local-notifications` / `filesystem` / `share` / `haptics` / `status-bar` / `app`）
- **网络**：`CapacitorHttp: enabled` —— WebView 里的 `fetch` 走原生 HTTP 栈，**天然绕过 CORS**，可直接调局域网/自签名网关
- **i18n**：react-i18next，zh + en 两套完整词条（`src/locales/`）

## 关键数字

| 项 | 值 |
|---|---|
| DB | `wugui`，schema 版本 5 |
| 原图压缩 | 最长边 1024px JPEG q0.82（`compressImage`） |
| 缩略图 | 最长边 256px JPEG q0.8（`makeThumb`） |
| 目录封面 | 512px / 缩略 256px |
| 批量识别并发 | 2（`BatchAdd.tsx` 的 `CONCURRENCY`） |
| 导航栈上限 | 12（`MAX_STACK`，超出丢根上最旧层） |
| 回收站保留 | 30 天 |
| AI 请求超时 | 识别 90s / 取模型 15s / 测试连接 30s |
| 当前版本 | v1.2（versionCode 2） |

## 文档

- [architecture.md](architecture.md) — 模块地图、路由模型、屏幕清单、关键流程
- [data-model.md](data-model.md) — Dexie 表结构、schema 迁移、图片管线、备份格式
- [conventions.md](conventions.md) — 代码约定、存储选型、资源生命周期、常见坑
- [build-and-test.md](build-and-test.md) — 构建/测试命令、JDK 要求、版本号同步、APK 流水线
