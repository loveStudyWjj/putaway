import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import type { Item } from './types';

(globalThis as any).localStorage ??= {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
};
(globalThis as any).navigator ??= { language: 'zh-CN' };

const {
  db, uid, ensureCategoryPath, categoryMap, saveItem, listTrash,
  invalidateItemsCache, pathTextFromMap,
} = await import('./db');
const { execTool } = await import('./chat');

function makeItem(name: string, categoryId = '', extra: Partial<Item> = {}): Item {
  return {
    id: uid(), name, categoryId, description: '', attributes: {}, tags: [],
    imageIds: [], quantity: 1, createdAt: Date.now(), updatedAt: Date.now(), ...extra,
  };
}

const ctx = async (confirm: () => Promise<boolean> = async () => true) => ({
  map: await categoryMap(),
  confirm,
});

async function clear() {
  await Promise.all([
    db.categories.clear(), db.items.clear(), db.images.clear(),
    db.trash.clear(), db.logs.clear(), db.chats.clear(),
  ]);
  invalidateItemsCache();
}

beforeEach(clear);

describe('AI 工具 execTool', () => {
  it('search_items 按拼音/名称命中并带位置路径', async () => {
    const cat = await ensureCategoryPath('卧室/衣柜');
    await saveItem(makeItem('红色羽绒服', cat), []);
    const r = await execTool('search_items', { query: '羽绒服' }, await ctx());
    expect(r.count).toBe(1);
    expect(r.items[0].location).toBe('卧室/衣柜');
    const r2 = await execTool('search_items', { query: 'yurongfu' }, await ctx());
    expect(r2.count).toBe(1);
  });

  it('update_item 修改字段并回报 changed', async () => {
    const it = makeItem('杯子');
    await saveItem(it, []);
    const r = await execTool('update_item', {
      item_id: it.id,
      patch: { description: '蓝色保温杯', tags: ['厨房'], quantity: 3 },
    }, await ctx());
    expect(r.ok).toBe(true);
    expect(r.changed).toEqual(expect.arrayContaining(['description', 'tags', 'quantity']));
    const back = (await db.items.get(it.id))!;
    expect(back.description).toBe('蓝色保温杯');
    expect(back.quantity).toBe(3);
  });

  it('update_item 非法 expiryDate 报错且不动原值', async () => {
    const it = makeItem('牛奶', '', { expiryDate: '2030-01-01' });
    await saveItem(it, []);
    const r = await execTool('update_item', {
      item_id: it.id, patch: { expiryDate: '2030-01-01T00:00:00Z' },
    }, await ctx());
    expect(r.error).toBeTruthy();
    expect((await db.items.get(it.id))!.expiryDate).toBe('2030-01-01');
    // 空字符串显式清空
    const r2 = await execTool('update_item', { item_id: it.id, patch: { expiryDate: '' } }, await ctx());
    expect(r2.ok).toBe(true);
    expect((await db.items.get(it.id))!.expiryDate).toBeUndefined();
  });

  it('move_item 自动建路径并返回新位置', async () => {
    const it = makeItem('书');
    await saveItem(it, []);
    const c = await ctx();
    const r = await execTool('move_item', { item_id: it.id, category_path: '书房/书架' }, c);
    expect(r.ok).toBe(true);
    expect(r.item.location).toBe('书房/书架');
    const moved = (await db.items.get(it.id))!;
    expect(pathTextFromMap(await categoryMap(), moved.categoryId)).toBe('书房/书架');
  });

  it('delete_item 需用户确认：取消保留、确认进回收站', async () => {
    const it = makeItem('旧台灯');
    await saveItem(it, []);
    const r1 = await execTool('delete_item', { item_id: it.id }, await ctx(async () => false));
    expect(r1.cancelled).toBe(true);
    expect(await db.items.get(it.id)).toBeTruthy();
    const r2 = await execTool('delete_item', { item_id: it.id }, await ctx(async () => true));
    expect(r2.ok).toBe(true);
    expect(await db.items.get(it.id)).toBeUndefined();
    expect(await listTrash()).toHaveLength(1);
  });

  it('create_category 建目录；未知工具报错', async () => {
    const c = await ctx();
    const r = await execTool('create_category', { path: '厨房/调料' }, c);
    expect(r.ok).toBe(true);
    expect(r.cat.path).toBe('厨房/调料');
    const bad = await execTool('no_such_tool', {}, c);
    expect(bad.error).toContain('unknown tool');
  });
});
