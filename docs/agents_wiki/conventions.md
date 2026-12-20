# 代码约定

## 通用

- TypeScript strict；React 函数组件 + hooks；无 class（ErrorBoundary 除外）
- 注释：中文、只在非显然处写一行 `//` 或 `/** */`；不写注释墙
- 错误处理：边界处一个 try/catch → `toast(t('...', { msg: e?.message ?? e }))`；用户取消（`/cancel/i.test(e.message)`）静默
- 样式：Tailwind + `dark:` 前缀全覆盖；圆角 `rounded-xl/2xl`、主色 `brand-600`、触控态 `active:*`（不用 `hover` 做主反馈）；安全区 `env(safe-area-inset-bottom)` 计入底部留白
- 无 ESLint 配置；`tsc --noEmit` 是唯一的静态门禁

## i18n

- 用户可见文案一律 `t('key')`，zh/en 双侧同步加词条（文件结构扁平分组：`browse.*`/`form.*`/`settings.*`…）
- en 侧复数：`xxx_one` / `xxx_other`；zh 单词条
- i18n key 允许跨组复用（如 `ai.ts` 里用 `settings.needBaseUrl`）

## 存储选型（重要）

| 数据 | 用哪 | 原因 |
|---|---|---|
| 页面间传大图/对象 | **内存暂存**（`image.ts` 队列、`barcode.ts` 的 stash/take 模式） | `sessionStorage` 写大图曾抛 `QuotaExceededError`；SPA 内存路由不需要持久化 |
| 持久配置 | **Preferences 双写** localStorage（`settings.ts` 模式：缓存 + 双写 + 启动 hydrate） | WebView 的 localStorage 可能被清/随重装丢；SharedPreferences 独立且入 Auto Backup |
| 业务数据 | Dexie/IndexedDB | — |
| 易丢可重建的小偏好 | localStorage | 语言/主题/排序/引导标记 |

**新增 Dexie 表必须同步三处**（v1.5.1 审计教训：`chats` 表曾漏接）：① `Settings.tsx` 清空全部的 `Promise.all` 清单；② `exportData` 导出字段 + 备份 `version` 号；③ `importData` 的 `transaction('rw', ...)` 表清单和 `clear()` 清单（旧备份没有该表字段时也要清，防残留引用）

## 资源生命周期

- **objectURL**：创建即登记到 `xxxUrls.current` 数组 → setState 换批时先 revoke 旧的 → **unmount 统一 revoke**。照 `ItemForm.photoUrls` / `BatchAdd.urls` / `Browse.imgUrls` 的写法
- **跨页队列**：任何退出表单的路径（标题栏返回/安卓返回键）都经 unmount → `clearPendingPhotos()`；有多个"空表单"入口，残留队列会污染它们，必须清
- **effect 只消费一次的队列**：用 `tookPending` ref 守卫——`[item]` 依赖的 effect 在每次 `setItem`（每次输入）都会重跑
- 按稳定 `key` 定位卡片而非数组下标（BatchAdd 允许中途删卡）

## 导航

- `nav.push` 新页面（`_k` 自增 → 全新实例）；`replace` 复用 top；`pop` 返回；`reset` 回首页
- 同路由 + 同 props 的连续 push 会因 `key` 相同复用组件——需要"再来一遍"的循环要**在组件内重置状态**（BatchAdd 就是这么做的），别指望 replace 重挂载
- 新屏幕：① `store.tsx` 的 `Screen` 联合类型加成员 → ② `App.tsx` `ScreenView` 加 case（带稳定 key）→ ③ 语言包补标题词条

## AI 调用（`ai.ts`）

- 端点：`{baseUrl}/chat/completions`、`{baseUrl}/models`；Bearer 仅在有 apiKey 时发（兼容免 key 网关）
- 提示词按 `currentLang()` 取 zh/en；要求模型只回 JSON（`/no_think` + `chat_template_kwargs.enable_thinking:false`，vLLM/Qwen 兼容写法）
- 超时/网络/HTTP/格式错误统一抛**已翻译**的 Error；调用方直接 toast `e.message`
- 新增类似接口时复用同一套错误处理块（见 `fetchModels`/`testAiConnection`）

## Capacitor

- 平台分支：`Capacitor.isNativePlatform()`；插件调用尽量只在原生侧（web 端给 `<input>`/Blob URL 兜底）
- `CapacitorHttp` 已开启：`fetch` 在原生端无 CORS；不要换用 XHR/axios
- 安卓返回键由 `store.tsx` 统一接管（先关 dialog 再 pop），页面里不要再自己监听 `backButton`
- 权限：Manifest 已声明 CAMERA / POST_NOTIFICATIONS / SCHEDULE_EXACT_ALARM；新权限要同步 `android/app/src/main/AndroidManifest.xml`

## 测试

- vitest + `fake-indexeddb` + `jsdom`；测试文件 `*.test.ts` 与源码同目录
- 测试文件开头 mock 掉 `localStorage`/`matchMedia` 等 jsdom 缺失件（照 `db.test.ts` 头几行）
- `db.stress.test.ts` 是性能基线（1000 物品 × 全链路），改动数据层后必跑
