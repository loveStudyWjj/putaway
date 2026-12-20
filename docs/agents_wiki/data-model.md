# 数据模型

Dexie 库名 `wugui`，schema 版本 **6**（`src/db.ts` 的 `AppDB` 构造器里有全部迁移历史）。

## 表

### `categories` — `id, parentId`

```ts
{ id: string; name: string; parentId: string; imageId?: string; createdAt: number }
```

- 根目录 `parentId = ''`；无限层级
- `imageId` → `images` 表封面图（512px）
- `pathOf`/`pathText` 得面包屑；`descendantIds` BFS 子孙；`itemCountsByCategory` 单趟聚合各目录物品数（含子孙）
- `ensureCategoryPath('厨房/调料')`：按 `/` 分层补齐目录，返回末级 id（AI 建议分类用）

### `items` — `id, categoryId, updatedAt, name`

```ts
{ id, name, categoryId, description, attributes: Record<string,string>,
  quantity, tags: string[], imageIds: string[],
  lentTo?, lentAt?, expiryDate?: 'YYYY-MM-DD', barcode?,
  searchText?, createdAt, updatedAt }
```

- `imageIds` → `images` 表多图（v2 从单 `imageId` 迁移而来）
- `searchText`：保存时由 `buildSearchText` 预生成的小写串 = 名称 + 完整拼音 + 拼音连写 + 首字母 + 描述 + 标签 + 属性键值 + 借出人 + 条码 → `searchItems` 按空格分词全匹配
- `expiryDaysLeft`/`expiryState`：到期当天为 0、`<0` 已过期、`≤30` 天为 `soon` 临期；`attentionItems` 汇总过期/临期/借出三类

### `images` — `id`

```ts
{ id: string; blob: Blob; thumb?: Blob }
```

- `blob`：≤1024px JPEG；`thumb`：≤256px JPEG；列表优先 `thumbOf(rec)` 取缩略图
- `PhotoToSave = { id } | { blob, thumb? }`：`saveItem` 区分"已存在图"与"新图"，统一写入并回填 `imageIds`

### `trash` — `id, deletedAt`（v4 新增）

```ts
{ id, kind: 'item'|'items'|'category', name, deletedAt, snap: { cats, items, images } }
```

- 删除即整体快照（含关联图片），可无损 `restoreTrash`；30 天自动清理
- 撤销走的是内存 `DeletedSnapshot`（不经过 trash 表），进 trash 的是落盘副本

### `logs` — `++id, ts`（v4 新增）

```ts
{ id?, ts, action, text }   // log('act_save_item' 等动作键，UI 按 logs.act_* 词条翻译)
```

### `chats` — `id, updatedAt`（v6 新增）

```ts
{ id, title, createdAt, updatedAt, msgs: ChatMsg[] }   // ChatMsg = OpenAI 格式（含 tool 消息）
```

- AI 助手会话：每回合结束 `saveChat` 落库；标题取首条用户消息
- **清空全部 / 导入备份都要处理这张表**（v1.5.1 起已接入；导入时备份无 chats 则清空）

## Schema 迁移史

| v | 内容 |
|---|---|
| 1 | categories + items + images |
| 2 | item 单图 `imageId` → `imageIds[]` |
| 3 | items 加 `name` 索引 + 回填 `searchText` |
| 4 | 加 `trash`、`logs` 表 |
| 5 | `searchText` 加入 `barcode`，全量回填 |
| 6 | 加 `chats` 表（AI 会话） |

**改 schema 时**：递增 `version(n)` + `stores()` + `upgrade()` 回填；同时更新 `src/db.test.ts` / `db.stress.test.ts`（vitest + fake-indexeddb 会真实跑迁移路径）。

## 图片管线

```
原图 Blob ──compressImage(1024, 0.82)──▶ images.blob   （详情页原图）
         └─makeThumb(256, 0.8)────────▶ images.thumb  （列表/封面缩略图）
```

- canvas 缩放，输出 JPEG；objectURL 生命周期见 `conventions.md`
- 目录封面走 `setCategoryImage(categoryId, blob512, thumb256)`

## 备份格式（`exportData` / `importData`）

```json
{ "version": 3, "exportedAt": <ts>,
  "categories": [...], "items": [...],
  "images": [{ "id": "...", "type": "image/jpeg", "base64": "...",
               "thumbType": "image/jpeg", "thumbBase64": "..." }],
  "chats": [...] }
```

- `importData`：整包覆盖写入，校验 `version`/`db.badBackup`；导入前调 `cancelAllExpiries`，导入后 `rescheduleAllExpiries`
- `exportCsv`：扁平清单 CSV（含 BOM，Excel 直开）

## 非 IndexedDB 的存储

| 位置 | 内容 | 说明 |
|---|---|---|
| localStorage `wugui.ai.settings` / `wugui.notify.settings` | AI/提醒配置 | 与 Preferences 双写，Preferences 为准 |
| SharedPreferences（原生） | 同上 + `widget_stats` + `wugui.notifIds`（物品→通知 id 映射） | 独立于 WebView，Auto Backup 覆盖；web 端插件自动回落 localStorage |
| localStorage `wugui.lang` / `wugui.theme` / `wugui.sort` / onboarding key | 偏好 | 非关键数据，暂留在 localStorage |
| 内存（`image.ts` 队列 / `viewnav` / `barcode.takeProduct`） | 跨页面传参 | 页面间 Blob/对象传递的唯一通道；**禁止写 Web Storage**（配额教训） |
