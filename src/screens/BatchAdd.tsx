import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { db, saveItem, uid, ensureCategoryPath, pathText } from '../db';
import type { AiResult, Item } from '../types';
import { useNav, useToast, useDataVersion } from '../store';
import { compressImage, makeThumb, blobToBase64, takePendingPhotos } from '../image';
import { recognizeItem } from '../ai';
import { loadSettings } from '../settings';
import { scheduleExpiry } from '../notify';
import { CategoryPicker } from '../CategoryPicker';
import { TopBar, Spinner, IconClose, IconCheck, IconSparkle, IconPin, inputCls } from '../ui';

interface BatchCard {
  key: number;
  raw: Blob;
  url: string;
  blob?: Blob;
  thumb?: Blob;
  status: 'pending' | 'ready' | 'fail';
  name: string;
  result?: AiResult;
  error?: string;
  /** 用户手动指定的落位（覆盖 AI 建议） */
  catId?: string;
  catLabel?: string;
}

/** 并发数：压缩是 CPU 活、识别是网络活，2 路兼顾低端机与网关限流 */
const CONCURRENCY = 2;

export function BatchAddScreen({ categoryId }: { categoryId?: string }) {
  const nav = useNav();
  const { toast } = useToast();
  const { bump } = useDataVersion();
  const { t } = useTranslation();

  const [cards, setCards] = useState<BatchCard[]>([]);
  const [saving, setSaving] = useState(false);
  const [pickForKey, setPickForKey] = useState<number | null>(null);
  const [baseLabel, setBaseLabel] = useState('');
  const live = useRef(true);
  const started = useRef(false);
  const urls = useRef<string[]>([]);

  // 入口目录名（卡片位置 chip 的兜底显示）
  useEffect(() => {
    void (categoryId ? pathText(categoryId) : Promise.resolve(t('picker.root'))).then(setBaseLabel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [categoryId]);

  // 按稳定 key 更新（删除卡片后下标会变，不能用 i）
  const patch = (key: number, p: Partial<BatchCard>) => {
    if (!live.current) return;
    setCards((cs) => cs.map((c) => (c.key === key ? { ...c, ...p } : c)));
  };

  /** 单张处理：先压缩出图（识别失败也能手动填名保存），再 AI 识别 */
  const processOne = async (key: number, raw: Blob) => {
    try {
      const [blob, thumb] = await Promise.all([compressImage(raw), makeThumb(raw)]);
      if (!live.current) return;
      patch(key, { blob, thumb });
      const r = await recognizeItem(await blobToBase64(blob), loadSettings());
      patch(key, { status: 'ready', name: r.name, result: r, error: undefined });
    } catch (e: any) {
      patch(key, { status: 'fail', error: e?.message ?? t('batchAdd.failed') });
    }
  };

  // 挂载即开跑：取空队列 → 并发流水线逐张回填状态
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const blobs = takePendingPhotos();
    if (!blobs.length) { nav.pop(); return; }
    setCards(blobs.map((raw, i) => {
      const url = URL.createObjectURL(raw);
      urls.current.push(url);
      return { key: i, raw, url, status: 'pending', name: '' };
    }));
    let idx = 0;
    const work = async () => {
      for (let i = idx++; i < blobs.length; i = idx++) {
        if (!live.current) return;
        await processOne(i, blobs[i]);
      }
    };
    void Promise.all(Array.from({ length: Math.min(CONCURRENCY, blobs.length) }, work));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(
    () => () => {
      live.current = false;
      urls.current.forEach((u) => URL.revokeObjectURL(u));
    },
    []
  );

  const pendingN = cards.filter((c) => c.status === 'pending').length;
  const doneN = cards.length - pendingN;
  const savable = cards.filter((c) => c.blob && c.name.trim()).length;

  const retry = (c: BatchCard) => {
    patch(c.key, { status: 'pending', error: undefined });
    void processOne(c.key, c.raw);
  };

  const removeCard = (c: BatchCard) => {
    URL.revokeObjectURL(c.url);
    setCards((cs) => cs.filter((x) => x.key !== c.key));
  };

  const saveAll = async () => {
    const ready = cards.filter((c) => c.blob && c.name.trim());
    if (!ready.length) { toast(t('batchAdd.empty')); return; }
    setSaving(true);
    try {
      let savedN = 0;
      for (const c of ready) {
        const r = c.result;
        // 落位优先级：手动指定 > AI 建议路径（自动建目录）> 入口目录
        const targetCat = c.catId ?? (r?.categoryPath ? await ensureCategoryPath(r.categoryPath) : categoryId ?? '');
        const item: Item = {
          id: uid(), name: c.name.trim(), categoryId: targetCat,
          description: r?.description ?? '', attributes: r?.attributes ?? {},
          quantity: r?.quantity ?? 1, tags: r?.tags ?? [],
          imageIds: [], createdAt: Date.now(), updatedAt: Date.now(),
        };
        await saveItem(item, [{ blob: c.blob!, thumb: c.thumb }]);
        scheduleExpiry(item);
        savedN++;
        // 存一张撤一张：中途失败时剩余卡片可重试，已存的不会重复入库
        setCards((cs) => cs.filter((x) => x.key !== c.key));
      }
      bump();
      toast(t('batchAdd.saved', { count: savedN }));
      nav.pop();
    } catch (e: any) {
      toast(t('form.saveFailed', { msg: e?.message ?? e }));
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 pb-[calc(6rem+env(safe-area-inset-bottom))]">
      <TopBar title={t('batchAdd.title')} onBack={nav.pop} />

      {cards.length > 0 && (
        <div className="px-4 pt-3">
          <p className="text-xs text-gray-400 mb-1.5" role="status">
            {pendingN > 0 ? t('batchAdd.progress', { i: doneN, n: cards.length }) : t('batchAdd.progressDone', { n: cards.length })}
          </p>
          <progress value={doneN} max={cards.length}
            aria-label={t('batchAdd.title')}
            className="w-full h-1.5 accent-brand-600" />
        </div>
      )}

      <div className="px-4 py-3 space-y-2.5">
        {cards.map((c) => (
          <div key={c.key}
            className="flex gap-3 items-center bg-white dark:bg-gray-900 rounded-2xl p-3 shadow-sm">
            <div className="w-14 h-14 rounded-xl overflow-hidden bg-gray-100 dark:bg-gray-800 shrink-0">
              <img src={c.url} className="w-full h-full object-cover" />
            </div>
            <div className="flex-1 min-w-0">
              <input className={inputCls} value={c.name} placeholder={t('form.name')}
                onChange={(e) => patch(c.key, { name: e.target.value })} />
              <button onClick={() => setPickForKey(c.key)}
                className={`mt-1.5 flex items-center gap-1 max-w-full px-2 py-0.5 rounded-full text-[11px] active:opacity-60 ${
                  c.catId
                    ? 'bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400'
                    : c.result?.categoryPath
                      ? 'bg-brand-50 dark:bg-brand-500/15 text-brand-600 dark:text-brand-500'
                      : 'bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400'
                }`}>
                {c.catId ? <IconPin className="w-3 h-3 shrink-0" /> : c.result?.categoryPath ? <IconSparkle className="w-3 h-3 shrink-0" /> : <IconPin className="w-3 h-3 shrink-0" />}
                <span className="truncate">{c.catLabel ?? c.result?.categoryPath ?? baseLabel}</span>
              </button>
              {c.status === 'fail' && (
                <p className="text-xs text-red-500 mt-1 truncate">{c.error ?? t('batchAdd.failed')}</p>
              )}
            </div>
            {c.status === 'pending' ? (
              <Spinner className="w-5 h-5 text-brand-500 shrink-0" />
            ) : c.status === 'fail' ? (
              <button onClick={() => retry(c)}
                className="text-xs text-brand-600 font-medium shrink-0 px-1.5 py-1 active:opacity-60">
                {t('common.retry')}
              </button>
            ) : (
              <IconCheck className="w-5 h-5 text-brand-600 shrink-0" />
            )}
            <button onClick={() => removeCard(c)}
              className="p-1 text-gray-300 active:text-red-500 shrink-0">
              <IconClose className="w-4 h-4" />
            </button>
          </div>
        ))}
      </div>

      <div className="fixed bottom-0 left-0 right-0 px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-6 bg-gradient-to-t from-gray-50 via-gray-50 dark:from-gray-950 dark:via-gray-950 to-transparent">
        <button onClick={saveAll}
          disabled={saving || pendingN > 0 || savable === 0}
          className="w-full py-3.5 rounded-2xl bg-brand-600 text-white text-[15px] font-medium active:bg-brand-700 disabled:opacity-40">
          {saving ? t('common.saving') : t('batchAdd.saveAll', { count: savable })}
        </button>
      </div>

      <CategoryPicker open={pickForKey !== null} onClose={() => setPickForKey(null)}
        onPick={async (id) => {
          const key = pickForKey;
          setPickForKey(null);
          patch(key ?? -1, { catId: id, catLabel: id ? await pathText(id) : t('picker.root') });
        }} />
    </div>
  );
}
