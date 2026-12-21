import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Preferences } from '@capacitor/preferences';
import i18n from './i18n';
import { loadNotifySettings, NOTIFY_DAY_OPTIONS } from './settings';
import { db } from './db';
import type { Item } from './types';

/**
 * 通知 id 分配：itemId → baseId 持久映射（SharedPreferences，WebView 存储清了也不丢），
 * id = base*4 + 槽位（每物品最多 4 条：30d/7d/1d/当天）。
 * 旧版曾用 32 位哈希——不同物品可能碰撞互相覆盖，故改为显式分配；
 * 取消路径仍附带 legacy 哈希 id，把老版本已排的遗留通知清干净。
 */
const NID_KEY = 'wugui.notifIds';
const BASE_MAX = 500_000_000; // base*4+4 < 2^31
let idMap: Record<string, number> | null = null;
let nextBase = 1;

async function loadIds(): Promise<void> {
  if (idMap) return;
  try {
    const { value } = await Preferences.get({ key: NID_KEY });
    const j = value ? JSON.parse(value) : null;
    idMap = j?.map && typeof j.map === 'object' ? j.map : {};
    nextBase = Number.isFinite(j?.next) ? j.next : 1;
  } catch {
    idMap = {};
    nextBase = 1;
  }
}

async function allocBase(itemId: string): Promise<number> {
  await loadIds();
  let base = idMap![itemId];
  if (base == null) {
    base = idMap![itemId] = nextBase;
    nextBase = nextBase >= BASE_MAX ? 1 : nextBase + 1;
    void Preferences.set({ key: NID_KEY, value: JSON.stringify({ next: nextBase, map: idMap }) }).catch(() => {});
  }
  return base;
}

const slotIds = (base: number) => NOTIFY_DAY_OPTIONS.map((_, i) => ({ id: base * 4 + i + 1 }));

/** 旧哈希算法（≤v1.5 已排通知的 id） */
function legacyNotifId(itemId: string, slot: number): number {
  let h = 0;
  for (let i = 0; i < itemId.length; i++) h = (h * 31 + itemId.charCodeAt(i)) | 0;
  return (Math.abs(h) % 500000000) * 4 + slot + 1;
}
const legacyIds = (itemId: string) =>
  NOTIFY_DAY_OPTIONS.map((_, i) => ({ id: legacyNotifId(itemId, i) }));

/** 取消用：该物品所有可能的通知 id（新分配 id + legacy 哈希 id） */
async function allIds(itemId: string): Promise<{ id: number }[]> {
  await loadIds();
  const base = idMap![itemId];
  return [...(base == null ? [] : slotIds(base)), ...legacyIds(itemId)];
}

/** 清空全部数据时：重置通知 id 映射（遗留物品 id 的映射一并丢弃） */
export async function resetNotifIds(): Promise<void> {
  idMap = {};
  nextBase = 1;
  await Preferences.remove({ key: NID_KEY }).catch(() => {});
}

async function ensurePermission(): Promise<boolean> {
  const cur = await LocalNotifications.checkPermissions();
  if (cur.display === 'granted') return true;
  const req = await LocalNotifications.requestPermissions();
  return req.display === 'granted';
}

/** 按设置（提醒时间 + 提前量）为物品排本地提醒；无到期日/非原生端直接跳过 */
export async function scheduleExpiry(item: Item): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await LocalNotifications.cancel({ notifications: await allIds(item.id) });
    if (!item.expiryDate) return;
    const { time, days } = loadNotifySettings();
    if (!days.length) return;
    const now = Date.now();
    const base = await allocBase(item.id);
    const list = NOTIFY_DAY_OPTIONS.map((d, i) => ({ d, id: base * 4 + i + 1 }))
      .filter(({ d }) => days.includes(d))
      .map(({ d, id }) => {
        const at = new Date(`${item.expiryDate}T${time}:00`);
        at.setDate(at.getDate() - d);
        if (Number.isNaN(at.getTime()) || at.getTime() <= now) return null;
        return {
          id,
          title: i18n.t('notify.expiryTitle'),
          // 点击通知 → 直达该物品详情（store.tsx 监听 actionPerformed 读 extra.itemId）
          extra: { itemId: item.id },
          body:
            d === 0 ? i18n.t('notify.expiryBodyToday', { name: item.name })
            : d === 1 ? i18n.t('notify.expiryBodyTomorrow', { name: item.name })
            : i18n.t('notify.expiryBodyDays', { name: item.name, days: d }),
          schedule: { at },
        };
      })
      .filter((n): n is NonNullable<typeof n> => n !== null);
    if (!list.length) return;
    if (!(await ensurePermission())) return;
    await LocalNotifications.schedule({ notifications: list });
  } catch {
    /* 通知失败不影响保存 */
  }
}

/** 删除物品时取消对应提醒 */
export async function cancelExpiry(itemId: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await LocalNotifications.cancel({ notifications: await allIds(itemId) });
  } catch { /* ignore */ }
}

/** 提醒设置变更后重排所有物品的提醒 */
export async function rescheduleAllExpiries(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const items = await db.items.filter((it) => !!it.expiryDate).toArray();
    for (const it of items) await scheduleExpiry(it);
  } catch { /* ignore */ }
}

/** 撤销/回收站恢复后：为快照里带到期日的物品补排提醒 */
export async function rescheduleForItems(items: Item[]): Promise<void> {
  for (const it of items) if (it.expiryDate) await scheduleExpiry(it);
}

/** 清空/导入前：取消所有已排提醒（防幽灵通知） */
export async function cancelAllExpiries(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const pend = await LocalNotifications.getPending();
    if (pend.notifications.length) {
      await LocalNotifications.cancel({ notifications: pend.notifications.map((n) => ({ id: n.id })) });
    }
  } catch { /* ignore */ }
}
