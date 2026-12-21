# 架构

## 总览

单页应用，无 react-router——`store.tsx` 自建内存导航栈。`App.tsx` 的 `Router` 把栈内每个 Screen 渲染成一层 `<div>`，非栈顶 `display:none` **保活**（返回时输入/滚动位置原样保留）。

```
main.tsx → hydrateSettings()（SharedPreferences 回填配置）→ <App>
App.tsx  → Providers（Nav/Toast/DataVersion）→ Router（栈渲染）+ Onboarding
```

## 模块地图（src/）

| 文件 | 职责 |
|---|---|
| `store.tsx` | 导航栈（`push/pop/replace/reset`，每 push 打 `_k` 新实例）、toast（可带撤销按钮）、`useDataVersion` 数据版本号（`bump()` 触发页面重取） |
| `App.tsx` | Screen 路由表 + ErrorBoundary（崩了给"回首页"按钮） |
| `db.ts` | Dexie 数据层全集：目录树、物品、图片、回收站快照、日志、拼音搜索、排序、备份导入导出、CSV |
| `image.ts` | `compressImage`/`makeThumb`/`blobToBase64` + **跨页面照片队列**（`stashPendingPhotos`/`takePendingPhoto`/`takePendingPhotos`/`clearPendingPhotos`） |
| `ai.ts` | OpenAI 兼容接口：`recognizeItem`（图→JSON）、`fetchModels`（GET /models）、`testAiConnection`（8×8 测试图实调） |
| `chat.ts` | AI 助手：系统提示词（注入物品索引）+ 9 个 function-calling 工具（`execTool`）+ `runChatTurn` 工具回环；SSE `stream` 逐字渲染（`onDelta`），网关不支持 SSE 自动回落 JSON；delete_item 走用户确认 |
| `settings.ts` | AI/提醒设置。**双写** localStorage + `@capacitor/preferences`（SharedPreferences），`hydrateSettings()` 启动回填——WebView 存储被清也能恢复 |
| `barcode.ts` | BarcodeDetector 条码识别 + OpenFoodFacts 查询 + `stashProduct`/`takeProduct`（sessionStorage 小 JSON 跨页传参） |
| `notify.ts` | `@capacitor/local-notifications` 到期提醒（按 item.expiryDate × 设置的 days[]/time） |
| `qr.ts` | 二维码：`wugui://c/<id>` 目录码 + `wugui://i/<id>` 物品码、qrcode 生成、jsQR 解码（图片/视频帧） |
| `theme.ts` | 浅色/深色/跟随系统 + 状态栏颜色联动 |
| `i18n.ts` | i18next 初始化，`currentLang()` |
| `locales/zh.ts` `en.ts` | 全部文案；en 侧复数用 `_one`/`_other` |
| `ui.tsx` | 图标集、TopBar、Sheet（`<dialog>` 底层）、Confirm、Spinner、Field/inputCls、BottomNav、Empty |
| `viewnav.ts` | `viewNav(dir, update)`：`document.startViewTransition` + `flushSync`，push 右进/pop 左进；`setHeroEl` 卡片图→详情大图共享元素；遵守 `prefers-reduced-motion`、完成后聚焦页面 h1 |
| `pullrefresh.tsx` | `PullToRefresh` 下拉刷新组件 |
| `haptics.ts` | `haptic('light'|'medium'|'success')` 震动 |
| `widget.ts` | `pushWidgetStats()` → Preferences `widget_stats`，供桌面 Widget 读取 |
| `labelsheet.ts` | 二维码标签打印页（canvas 合成 PNG） |
| `sharecard.ts` / `sharefile.ts` | 位置分享卡 / Blob 落盘+系统分享 |
| `CategoryPicker.tsx` | 目录树选择 Sheet |
| `screens/` | 见下 |

## 屏幕（screens/）

| Screen | 路由名 | 说明 |
|---|---|---|
| Browse | `browse` `{categoryId}` | 主页/目录页：子目录、物品网格、最近添加、需关注、批量管理、排序、目录二维码、封面、下拉刷新、备份提醒横幅（`wugui.lastExport`/`wugui.backupDismiss`） |
| ItemForm | `itemForm` `{itemId?, categoryId?}` | 新建/编辑：照片压缩、单张 AI 识别、AI 建议分类、属性/标签/借出/到期 |
| BatchAdd | `batchAdd` `{categoryId?}` | **批量识别**：相册多选 → 卡片列表并发识别（2 路）→ 一次"保存全部" |
| ItemDetail | `item` `{itemId}` | 详情：照片（点击进 ZoomViewer 双指缩放/双击 1↔2.5x）、属性、借出、编辑入口、分享卡、物品二维码、删除 |
| Search | `search` `{q?, filter?}` | 全文搜索 + 已过期/临期/借出 过滤器入口 |
| Chat | `chat` | AI 对话页：气泡消息 + 工具状态行 + 物品/目录结果卡片、会话管理（chats 表持久化、🕐历史/＋新建）、流式占位气泡 |
| QrScan | `qrscan` | 摄像头扫码（目录二维码 + 商品条码） |
| Settings | `settings` | 语言/主题/提醒/AI 配置（获取模型 + 测试连接）/备份/打印标签/清空 |
| Trash | `trash` | 回收站：恢复/彻底删除/清空 |
| Logs | `logs` | 操作日志 |
| Onboarding | （无路由） | 首次启动引导，`needOnboarding()` 判定 |

### `itemForm` 的所有入口（都有约定）

- Browse 拍照/单张相册（**先 stash 照片**再 push）
- Browse 添加 Sheet「手动填写」（空表单）
- ItemDetail「编辑」（带 itemId，跳过 pending 消费）
- QrScan 条码命中 → `nav.replace({name:'itemForm'})`（商品信息经 `takeProduct` 预填）
- 深链 `wugui://add`（store.tsx）

## 关键流程

### 添加物品（拍照/相册）

```
Browse.pickPhoto / onPickFiles
  → 转 Blob（base64→atob / pickImages webPath→convertFileSrc→fetch / File 直接用）
  → stashPendingPhotos(blobs)          ← 内存队列，不写 storage（大图会超配额）
  → nav.push  1 张 → itemForm          ≥2 张 → batchAdd
       itemForm：tookPending 守卫只取一次 → applyPhoto → compress+thumb → runRecognize
       batchAdd：takePendingPhotos 全取 → 2 路并发 processOne → 逐卡回填 → saveAll 逐条 saveItem
       落位优先级：卡片手动指定 > AI categoryPath（ensureCategoryPath 自动建目录）> 入口目录
```

### 删除 → 撤销

`deleteItem/deleteItems/deleteCategoryCascade` → 快照进 `trash` 表 → toast 带「撤销」→ `restoreDeleted` 整包恢复（含图片、通知重排）。

### 设置持久化（防丢设计）

```
save → aiCache/notifyCache + localStorage + Preferences.set（SharedPreferences）
启动 → hydrateSettings：Preferences 有值 → 回填缓存+localStorage；无值但 localStorage 有 → 迁移上去
```

历史教训：`localStorage` 随 WebView 存储走，覆盖安装/清 WebView 数据曾导致 AI 配置丢失；`wugui.pendingPhoto` 写 sessionStorage 存大图曾抛 `QuotaExceededError`——**大图一律走内存队列，小配置走 Preferences 双写**。

### 深链 / Widget / 通知

- `wugui://c/<id>` → push browse；`wugui://i/<id>` → push item；`wugui://search`；`wugui://add` → push itemForm；`wugui://qrscan` → 扫码页
- 到期提醒通知带 `extra.itemId`，点击（`localNotificationActionPerformed`）直达物品详情
- 桌面快捷方式（shortcuts.xml）：添加物品 / 搜索；小部件点击打开搜索页
- 安卓返回键：先关顶层 `<dialog>`，再 pop 栈，栈空退 App
- `pushWidgetStats`：数据版本变化 + 退后台时刷新

### 全局错误

`main.tsx` 挂 `error`/`unhandledrejection` 监听 + App `ErrorBoundary.componentDidCatch` → `log('error')`，设置 → 操作记录可查（离线 App 唯一排障通道）。

## 平台分支约定

`Capacitor.isNativePlatform()` 二分：原生走插件（Camera/Filesystem/Share），web/PWA 走 `<input type=file>` + `URL.createObjectURL` 下载兜底。web 端注册 `sw.js` service worker。
