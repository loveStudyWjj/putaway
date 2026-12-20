import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

export interface AiSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

const KEY = 'wugui.ai.settings';
let aiCache: AiSettings | null = null;

const normAi = (saved: any): AiSettings => ({
  baseUrl: String(saved?.baseUrl ?? ''),
  apiKey: String(saved?.apiKey ?? ''),
  model: String(saved?.model ?? ''),
});

// AI 配置只存在本机（设置页填写），不内置任何接口地址/密钥/模型。
// 原生端双写 SharedPreferences：localStorage 随 WebView 存储走，可能被清/随重装丢失
export function loadSettings(): AiSettings {
  if (aiCache) return aiCache;
  try {
    aiCache = normAi(JSON.parse(localStorage.getItem(KEY) || '{}'));
  } catch {
    aiCache = { baseUrl: '', apiKey: '', model: '' };
  }
  return aiCache;
}

export function saveSettings(s: AiSettings) {
  aiCache = s;
  const v = JSON.stringify(s);
  localStorage.setItem(KEY, v);
  if (Capacitor.isNativePlatform()) Preferences.set({ key: KEY, value: v }).catch(() => {});
}

export interface NotifySettings {
  /** 'HH:MM' 24 小时制 */
  time: string;
  /** 到期前多少天提醒（0 = 当天） */
  days: number[];
}

const NKEY = 'wugui.notify.settings';
export const NOTIFY_DAY_OPTIONS = [30, 7, 1, 0];
let notifyCache: NotifySettings | null = null;

const normNotify = (saved: any): NotifySettings => {
  const days = Array.isArray(saved?.days)
    ? saved.days.filter((d: unknown) => NOTIFY_DAY_OPTIONS.includes(d as number))
    : [...NOTIFY_DAY_OPTIONS];
  return { time: /^[0-2]\d:[0-5]\d$/.test(saved?.time ?? '') ? saved.time : '09:00', days };
};

export function loadNotifySettings(): NotifySettings {
  if (notifyCache) return notifyCache;
  try {
    notifyCache = normNotify(JSON.parse(localStorage.getItem(NKEY) || '{}'));
  } catch {
    notifyCache = { time: '09:00', days: [...NOTIFY_DAY_OPTIONS] };
  }
  return notifyCache;
}

export function saveNotifySettings(s: NotifySettings) {
  notifyCache = s;
  const v = JSON.stringify(s);
  localStorage.setItem(NKEY, v);
  if (Capacitor.isNativePlatform()) Preferences.set({ key: NKEY, value: v }).catch(() => {});
}

/** 启动时从 SharedPreferences 恢复；老版本只写过 localStorage 的则迁移过去 */
export async function hydrateSettings(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const restore = async <T>(key: string, parse: (v: string) => T, apply: (s: T) => void) => {
    const { value } = await Preferences.get({ key });
    if (value) {
      apply(parse(value));
      localStorage.setItem(key, value);
    } else {
      const local = localStorage.getItem(key);
      if (local) await Preferences.set({ key, value: local });
    }
  };
  try {
    await Promise.all([
      restore(KEY, (v) => normAi(JSON.parse(v)), (s) => { aiCache = s; }),
      restore(NKEY, (v) => normNotify(JSON.parse(v)), (s) => { notifyCache = s; }),
    ]);
  } catch { /* Preferences 不可用时维持 localStorage */ }
}
