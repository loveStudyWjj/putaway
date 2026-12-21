import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { Capacitor } from '@capacitor/core';
import { loadSettings, saveSettings, loadNotifySettings, saveNotifySettings, NOTIFY_DAY_OPTIONS } from '../settings';
import { fetchModels, testAiConnection } from '../ai';
import { setLanguage, type Lang } from '../i18n';
import { setTheme, currentTheme, type Theme } from '../theme';
import { db, exportData, importData, exportCsv } from '../db';
import { rescheduleAllExpiries, cancelAllExpiries, resetNotifIds } from '../notify';
import { useNav, useToast, useDataVersion } from '../store';
import {
  TopBar, Field, inputCls, BottomNav, Confirm, IconSparkle, IconBox, IconClock,
  Sheet, IconCheck, IconQr, Spinner,
} from '../ui';
import { makeLabelSheet } from '../labelsheet';
import { shareBlobFile } from '../sharefile';
import { categoryMap, pathTextFromMap, invalidateItemsCache } from '../db';
import type { Category } from '../types';

export function SettingsScreen() {
  const nav = useNav();
  const { toast } = useToast();
  const { bump } = useDataVersion();
  const { t, i18n } = useTranslation();
  const [s, setS] = useState(loadSettings());
  const [theme, setThemeState] = useState<Theme>(currentTheme());
  const [ns, setNs] = useState(loadNotifySettings());
  const [clearConfirm, setClearConfirm] = useState(false);
  const [importConfirm, setImportConfirm] = useState(false);
  const [importText, setImportText] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(-1); // -1 = 空闲；0~1 进行中
  const [printOpen, setPrintOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [modelsFilter, setModelsFilter] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [printCats, setPrintCats] = useState<{ cat: Category; path: string }[]>([]);
  const [printSel, setPrintSel] = useState<Set<string>>(new Set());
  const fileRef = useRef<HTMLInputElement>(null);

  const save = () => {
    saveSettings({ baseUrl: s.baseUrl.trim(), apiKey: s.apiKey.trim(), model: s.model.trim() });
    toast(t('settings.saved'));
  };

  /** 从网关拉模型列表，弹 Sheet 供点选 */
  const fetchModelList = async () => {
    const baseUrl = s.baseUrl.trim();
    if (!baseUrl) { toast(t('settings.needBaseUrl')); return; }
    setFetchingModels(true);
    try {
      const list = await fetchModels({ baseUrl, apiKey: s.apiKey.trim() });
      if (!list.length) { toast(t('settings.modelsEmpty')); return; }
      setModels(list);
      setModelsFilter('');
      setModelsOpen(true);
    } catch (e: any) {
      toast(e?.message ?? t('settings.modelsFail', { msg: e }));
    } finally {
      setFetchingModels(false);
    }
  };

  /** 测试连接：真实调一次 chat/completions（带测试图） */
  const testConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      await testAiConnection({ baseUrl: s.baseUrl.trim(), apiKey: s.apiKey.trim(), model: s.model.trim() });
      setTestResult({ ok: true, msg: t('settings.testOk') });
    } catch (e: any) {
      setTestResult({ ok: false, msg: e?.message ?? String(e) });
    } finally {
      setTesting(false);
    }
  };

  const pickTheme = (th: Theme) => {
    setThemeState(th);
    setTheme(th);
  };

  const reschedTimer = useRef<ReturnType<typeof setTimeout>>();

  const updateNotify = (next: typeof ns) => {
    setNs(next);
    saveNotifySettings(next);
    // 拖动时间/切换提前量会连续触发，防抖后再全量重排（N 物品 × 取消+重排是串行 IO）
    clearTimeout(reschedTimer.current);
    reschedTimer.current = setTimeout(() => void rescheduleAllExpiries(), 400);
  };

  const toggleNotifyDay = (d: number) => {
    const days = ns.days.includes(d) ? ns.days.filter((x) => x !== d) : [...ns.days, d];
    updateNotify({ ...ns, days: days.sort((a, b) => b - a) });
  };

  const shareOrDownload = async (content: string, fileName: string, mime: string, doneMsg: string) => {
    if (Capacitor.isNativePlatform()) {
      const res = await Filesystem.writeFile({
        path: fileName, data: content,
        directory: Directory.Documents, encoding: Encoding.UTF8,
      });
      await Share.share({ title: fileName, url: res.uri });
      toast(t('settings.exportedDoc'));
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([content], { type: mime }));
      a.download = fileName;
      a.click();
      toast(doneMsg);
    }
  };

  const doExport = async () => {
    setBusy(true);
    setProgress(0);
    try {
      const json = await exportData(setProgress);
      const fileName = `${t('settings.backupFileName')}-${new Date().toISOString().slice(0, 10)}.json`;
      await shareOrDownload(json, fileName, 'application/json', t('settings.exported'));
      localStorage.setItem('wugui.lastExport', String(Date.now())); // 首页备份提醒以此为准
    } catch (e: any) {
      toast(t('settings.exportFailed', { msg: e?.message ?? e }));
    } finally {
      setBusy(false);
      setProgress(-1);
    }
  };

  const doExportCsv = async () => {
    setBusy(true);
    try {
      const csv = await exportCsv();
      const fileName = `wugui-items-${new Date().toISOString().slice(0, 10)}.csv`;
      await shareOrDownload(csv, fileName, 'text/csv', t('settings.exportCsvDone'));
    } catch (e: any) {
      toast(t('settings.exportFailed', { msg: e?.message ?? e }));
    } finally {
      setBusy(false);
    }
  };

  const doImport = async () => {
    setBusy(true);
    setProgress(0);
    try {
      await cancelAllExpiries();
      const r = await importData(importText, setProgress);
      rescheduleAllExpiries();
      bump();
      toast(t('settings.imported', { cats: r.cats, items: r.items }));
      setImportConfirm(false);
    } catch (e: any) {
      toast(t('settings.importFailed', { msg: e?.message ?? e }));
    } finally {
      setBusy(false);
      setProgress(-1);
    }
  };

  const busyLabel = progress >= 0 ? `${Math.round(progress * 100)}%` : undefined;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 pb-[calc(5.5rem+env(safe-area-inset-bottom))]">
      <TopBar title={t('settings.title')} onBack={nav.pop} />

      <div className="p-4">
        <div className="bg-white dark:bg-gray-900 rounded-2xl p-4 shadow-sm">
          <Field label={t('settings.language')}>
            <div className="flex gap-2">
              {(['zh', 'en'] as Lang[]).map((l) => (
                <button key={l} onClick={() => setLanguage(l)}
                  className={`flex-1 py-2.5 rounded-xl text-[15px] font-medium transition-colors ${
                    i18n.language.startsWith(l) ? 'bg-brand-600 text-white' : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 active:bg-gray-200'
                  }`}>
                  {l === 'zh' ? '中文' : 'English'}
                </button>
              ))}
            </div>
          </Field>
          <Field label={t('settings.theme')}>
            <div className="flex gap-2">
              {([
                ['system', t('settings.themeSystem')],
                ['light', t('settings.themeLight')],
                ['dark', t('settings.themeDark')],
              ] as [Theme, string][]).map(([th, label]) => (
                <button key={th} onClick={() => pickTheme(th)}
                  className={`flex-1 py-2.5 rounded-xl text-[15px] font-medium transition-colors ${
                    theme === th ? 'bg-brand-600 text-white' : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 active:bg-gray-200'
                  }`}>
                  {label}
                </button>
              ))}
            </div>
          </Field>
        </div>

        <div className="bg-white dark:bg-gray-900 rounded-2xl p-4 shadow-sm mt-4">
          <div className="flex items-center gap-2 mb-3">
            <IconClock className="w-5 h-5 text-brand-600" />
            <h2 className="font-semibold text-gray-900 dark:text-gray-100">{t('settings.notifyTitle')}</h2>
          </div>
          <Field label={t('settings.notifyTime')}>
            <input className={inputCls} type="time" value={ns.time}
              onChange={(e) => e.target.value && updateNotify({ ...ns, time: e.target.value })} />
          </Field>
          <Field label={t('settings.notifyDays')}>
            <div className="flex gap-2">
              {NOTIFY_DAY_OPTIONS.map((d) => (
                <button key={d} onClick={() => toggleNotifyDay(d)}
                  className={`flex-1 py-2.5 rounded-xl text-[13px] font-medium transition-colors ${
                    ns.days.includes(d) ? 'bg-brand-600 text-white' : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 active:bg-gray-200'
                  }`}>
                  {t(`settings.notifyDaysOpt.d${d}`)}
                </button>
              ))}
            </div>
          </Field>
          <p className="text-xs text-gray-400 mt-1 leading-relaxed">{t('settings.notifyHint')}</p>
        </div>

        <div className="bg-white dark:bg-gray-900 rounded-2xl p-4 shadow-sm mt-4">
          <div className="flex items-center gap-2 mb-3">
            <IconSparkle className="w-5 h-5 text-brand-600" />
            <h2 className="font-semibold text-gray-900 dark:text-gray-100">{t('settings.aiTitle')}</h2>
          </div>
          <Field label={t('settings.baseUrl')}>
            <input className={inputCls} value={s.baseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={(e) => setS({ ...s, baseUrl: e.target.value })} />
          </Field>
          <Field label={t('settings.apiKey')}>
            <input className={inputCls} type="password" value={s.apiKey}
              placeholder="sk-..."
              onChange={(e) => setS({ ...s, apiKey: e.target.value })} />
          </Field>
          <Field label={t('settings.model')}>
            <div className="flex gap-2">
              <div className="flex-1 min-w-0">
                <input className={inputCls} value={s.model}
                  placeholder={t('settings.modelPlaceholder')}
                  onChange={(e) => setS({ ...s, model: e.target.value })} />
              </div>
              <button onClick={fetchModelList} disabled={fetchingModels}
                className="px-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-brand-600 text-sm font-medium shrink-0 disabled:opacity-40 flex items-center gap-1.5">
                {fetchingModels && <Spinner className="w-4 h-4" />}{t('settings.fetchModels')}
              </button>
            </div>
          </Field>
          <div className="flex gap-2">
            <button onClick={testConnection} disabled={testing}
              className="flex-1 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 text-[15px] font-medium active:bg-gray-200 disabled:opacity-50 flex items-center justify-center gap-1.5">
              {testing && <Spinner className="w-4 h-4" />}
              {testing ? t('settings.testing') : t('settings.test')}
            </button>
            <button onClick={save}
              className="flex-1 py-3 rounded-xl bg-brand-600 text-white text-[15px] font-medium active:bg-brand-700">
              {t('settings.save')}
            </button>
          </div>
          {testResult && (
            <p className={`text-xs mt-3 leading-relaxed ${testResult.ok ? 'text-brand-600' : 'text-red-500'}`}>
              {testResult.ok ? `✓ ${testResult.msg}` : `✗ ${t('settings.testFail', { msg: testResult.msg })}`}
            </p>
          )}
          <p className="text-xs text-gray-400 mt-3 leading-relaxed">
            {t('settings.aiNote')}
          </p>
          {s.baseUrl.trim().toLowerCase().startsWith('http://') && (
            <p className="text-xs text-amber-500 mt-1.5 leading-relaxed">
              {t('settings.aiHttpHint')}
            </p>
          )}
        </div>

        <div className="bg-white dark:bg-gray-900 rounded-2xl p-4 shadow-sm mt-4">
          <div className="flex items-center gap-2 mb-3">
            <IconBox className="w-5 h-5 text-brand-600" />
            <h2 className="font-semibold text-gray-900 dark:text-gray-100">{t('settings.backup')}</h2>
          </div>
          <div className="flex gap-2">
            <button onClick={doExport} disabled={busy}
              className="flex-1 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 text-[15px] font-medium active:bg-gray-200 disabled:opacity-50">
              {busy && progress >= 0 ? `${t('settings.exporting')} ${busyLabel}` : t('settings.export')}
            </button>
            <button onClick={() => fileRef.current?.click()} disabled={busy}
              className="flex-1 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 text-[15px] font-medium active:bg-gray-200 disabled:opacity-50">
              {busy && progress >= 0 ? `${t('settings.importing')} ${busyLabel}` : t('settings.import')}
            </button>
            <input ref={fileRef} type="file" accept=".json,application/json" className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                setImportText(await f.text());
                setImportConfirm(true);
              }} />
          </div>
          <button onClick={doExportCsv} disabled={busy}
            className="w-full mt-2 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 text-[15px] font-medium active:bg-gray-200 disabled:opacity-50">
            {t('settings.exportCsv')}
          </button>
          <p className="text-xs text-gray-400 mt-3 leading-relaxed">{t('settings.backupHint')}</p>
          <div className="flex gap-2 mt-3">
            <button onClick={() => nav.push({ name: 'trash' })}
              className="flex-1 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 text-sm font-medium active:bg-gray-200">
              {t('trash.title')}
            </button>
            <button onClick={() => nav.push({ name: 'logs' })}
              className="flex-1 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 text-sm font-medium active:bg-gray-200">
              {t('logs.title')}
            </button>
          </div>
          <button onClick={async () => {
              const map = await categoryMap();
              const all = Array.from(map.values())
                .map((cat) => ({ cat, path: pathTextFromMap(map, cat.id) }))
                .sort((a, b) => a.path.localeCompare(b.path, 'zh'));
              setPrintCats(all); setPrintSel(new Set()); setPrintOpen(true);
            }}
            className="w-full mt-2 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 text-sm font-medium active:bg-gray-200 flex items-center justify-center gap-2">
            <IconQr className="w-4 h-4" /> {t('printQr.title')}
          </button>
          <button onClick={() => setClearConfirm(true)}
            className="w-full mt-3 py-3 rounded-xl border border-red-100 dark:border-red-900/40 text-red-500 text-[15px] font-medium active:bg-red-50 dark:active:bg-red-500/10">
            {t('settings.clearAll')}
          </button>
        </div>

        <p className="text-center text-xs text-gray-300 dark:text-gray-600 mt-6">
          {t('settings.footer')}
        </p>
      </div>

      {/* 网关模型选择 */}
      <Sheet open={modelsOpen} onClose={() => setModelsOpen(false)} title={t('settings.modelsTitle')}>
        <input className={`${inputCls} mb-2`} value={modelsFilter}
          placeholder={t('settings.modelsFilter')} onChange={(e) => setModelsFilter(e.target.value)} />
        <div className="max-h-72 overflow-y-auto space-y-1">
          {models.filter((m) => m.toLowerCase().includes(modelsFilter.trim().toLowerCase())).map((m) => (
            <button key={m} onClick={() => { setS({ ...s, model: m }); setModelsOpen(false); }}
              className="w-full flex items-center gap-2 px-3 py-2.5 rounded-xl text-left active:bg-gray-50 dark:active:bg-gray-800">
              <span className="flex-1 min-w-0 truncate text-sm text-gray-800 dark:text-gray-100">{m}</span>
              {s.model === m && <IconCheck className="w-4 h-4 text-brand-600 shrink-0" />}
            </button>
          ))}
        </div>
      </Sheet>

      <Confirm open={importConfirm} title={t('settings.importTitle')}
        desc={t('settings.importDesc')} okText={t('settings.importOk')}
        onCancel={() => setImportConfirm(false)} onOk={doImport} />
      <Confirm open={clearConfirm} danger title={t('settings.clearTitle')}
        desc={t('settings.clearDesc')} okText={t('settings.clearOk')}
        onCancel={() => setClearConfirm(false)}
        onOk={async () => {
          await cancelAllExpiries();
          await resetNotifIds();
          await Promise.all([db.categories.clear(), db.items.clear(), db.images.clear(), db.trash.clear(), db.logs.clear(), db.chats.clear()]);
          invalidateItemsCache();
          bump();
          toast(t('settings.cleared'));
          setClearConfirm(false);
        }} />

      <Sheet open={printOpen} onClose={() => setPrintOpen(false)} title={t('printQr.title')}>
        <p className="text-xs text-gray-400 px-1 mb-2">{t('printQr.pick')}</p>
        <div className="max-h-72 overflow-y-auto space-y-1 mb-3">
          {printCats.map(({ cat, path }) => {
            const on = printSel.has(cat.id);
            return (
              <button key={cat.id}
                onClick={() => {
                  const next = new Set(printSel);
                  if (on) next.delete(cat.id);
                  else if (next.size < 12) next.add(cat.id);
                  else { toast(t('printQr.tooMany')); return; }
                  setPrintSel(next);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-left active:bg-gray-50 dark:active:bg-gray-800">
                <span className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${
                  on ? 'bg-brand-600 border-brand-600 text-white' : 'border-gray-300 dark:border-gray-600'}`}>
                  {on && <IconCheck className="w-3.5 h-3.5" />}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm text-gray-800 dark:text-gray-100 truncate">{cat.name}</span>
                  <span className="block text-[11px] text-gray-400 truncate">{path}</span>
                </span>
              </button>
            );
          })}
        </div>
        <button disabled={printSel.size === 0 || busy}
          onClick={async () => {
            setBusy(true);
            try {
              const picked = printCats.filter((c) => printSel.has(c.cat.id));
              const blob = await makeLabelSheet(picked);
              await shareBlobFile(blob, `wugui-labels-${picked.length}.png`);
              toast(t('printQr.done'));
              setPrintOpen(false);
            } finally { setBusy(false); }
          }}
          className="w-full py-3 rounded-xl bg-brand-600 text-white text-[15px] font-medium active:bg-brand-700 disabled:opacity-40">
          {t('printQr.make')}{printSel.size > 0 ? ` (${printSel.size})` : ''}
        </button>
      </Sheet>

      <BottomNav active="settings"
        onHome={() => nav.reset()}
        onSearch={() => nav.replace({ name: 'search' })}
        onSettings={() => {}} />
    </div>
  );
}
