import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { runChatTurn, type ChatMsg } from '../chat';
import { loadSettings } from '../settings';
import { db, uid, listChats, getChat, saveChat, deleteChat, thumbOf } from '../db';
import type { ChatSession } from '../types';
import { useNav, useDataVersion } from '../store';
import { TopBar, IconBtn, Confirm, Empty, Spinner, Sheet, SheetBtn, IconSparkle, IconTrash, IconClock, IconPlus, IconBox, IconFolder } from '../ui';

interface CardItem {
  id: string;
  name: string;
  location?: string;
  quantity?: number;
  imageId?: string;
}
interface CardCat {
  id: string;
  path: string;
}

type UiMsg =
  | { id: string; kind: 'user' | 'assistant' | 'sys'; text: string; err?: boolean }
  | { id: string; kind: 'tool'; name: string; done: boolean }
  | { id: string; kind: 'items'; items: CardItem[] }
  | { id: string; kind: 'cats'; cats: CardCat[] };

const IconSend = ({ className = 'w-5 h-5' }: { className?: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" className={className}>
    <path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" />
  </svg>
);

/** API 历史 → 渲染消息：tool 消息的名字从前一条 assistant.tool_calls 里查 */
function toUi(hist: ChatMsg[]): UiMsg[] {
  const names = new Map<string, string>();
  const out: UiMsg[] = [];
  for (const m of hist) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) names.set(tc.id, tc.function?.name ?? '');
    }
    if (m.role === 'user' && m.content) out.push({ id: uid(), kind: 'user', text: String(m.content) });
    else if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      out.push({ id: uid(), kind: 'assistant', text: m.content });
    } else if (m.role === 'tool') {
      const tid = m.tool_call_id ?? uid();
      out.push({ id: tid, kind: 'tool', name: names.get(m.tool_call_id ?? '') ?? 'tool', done: true });
      // 结果里带物品/目录的，恢复卡片
      try {
        const r = JSON.parse(String(m.content ?? ''));
        const items: CardItem[] = [];
        if (Array.isArray(r?.items)) items.push(...r.items.slice(0, 12));
        if (r?.item && typeof r.item === 'object') items.push(r.item);
        if (items.length) out.push({ id: `${tid}-items`, kind: 'items', items });
        const cats: CardCat[] = [];
        if (Array.isArray(r?.categories)) cats.push(...r.categories.slice(0, 12));
        if (r?.cat && typeof r.cat === 'object') cats.push(r.cat);
        if (cats.length) out.push({ id: `${tid}-cats`, kind: 'cats', cats });
      } catch { /* 非 JSON 结果忽略 */ }
    }
  }
  return out;
}

export function ChatScreen() {
  const nav = useNav();
  const { bump } = useDataVersion();
  const { t } = useTranslation();

  const [msgs, setMsgs] = useState<UiMsg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmReq, setConfirmReq] = useState<{ title: string; desc: string; resolve: (ok: boolean) => void } | null>(null);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  // 发给 API 的完整历史（含 tool 消息），与 UI 消息分开维护
  const history = useRef<ChatMsg[]>([]);
  const chatId = useRef<string>(uid());
  const createdAt = useRef(Date.now());
  const listRef = useRef<HTMLDivElement>(null);

  const scrollToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  useEffect(scrollToBottom, [msgs, busy]);
  // 键盘弹出/收起（视口变化）时滚到底部
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    vv.addEventListener('resize', scrollToBottom);
    return () => vv.removeEventListener('resize', scrollToBottom);
  }, []);

  /** 当前会话落库（标题取首条用户消息） */
  const persist = async () => {
    const h = history.current;
    if (!h.length) return;
    const firstUser = h.find((m) => m.role === 'user');
    const title = String(firstUser?.content ?? '').trim().slice(0, 24) || t('chat.title');
    await saveChat({ id: chatId.current, title, createdAt: createdAt.current, updatedAt: Date.now(), msgs: h });
  };

  const openSessions = async () => {
    if (busy) return;
    setSessions(await listChats());
    setSessionsOpen(true);
  };

  const resetCurrent = () => {
    history.current = [];
    setMsgs([]);
    chatId.current = uid();
    createdAt.current = Date.now();
  };

  // 会话操作在回合进行中一律禁用：运行中的 runChatTurn 持有 history 数组引用，
  // 此时切换/新建/删除会让它继续写旧数组并把结果 persist 进别的会话
  const newChat = async () => {
    if (busy) return;
    await persist();
    resetCurrent();
    setSessionsOpen(false);
  };

  const openChat = async (id: string) => {
    if (busy) return;
    if (id === chatId.current) { setSessionsOpen(false); return; }
    await persist();
    const s = await getChat(id);
    if (!s) return;
    history.current = s.msgs as ChatMsg[];
    setMsgs(toUi(history.current));
    chatId.current = s.id;
    createdAt.current = s.createdAt;
    setSessionsOpen(false);
  };

  const removeChat = async (id: string) => {
    if (busy) return;
    await deleteChat(id);
    setSessions((s) => s.filter((x) => x.id !== id));
    if (id === chatId.current) resetCurrent();
  };

  const confirm = (title: string, desc: string) =>
    new Promise<boolean>((resolve) => setConfirmReq({ title, desc, resolve }));

  const send = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    const s = loadSettings();
    if (!s.baseUrl.trim()) {
      nav.push({ name: 'settings' });
      return;
    }
    setInput('');
    setBusy(true);
    setMsgs((m) => [...m, { id: uid(), kind: 'user', text: q }]);
    history.current.push({ role: 'user', content: q });
    try {
      const { reply, degraded } = await runChatTurn(history.current, s, {
        confirm,
        // SSE 增量：'stream' 占位气泡边收边更新，回合结束换成正式消息
        onDelta: (full) =>
          setMsgs((m) => {
            const i = m.findIndex((x) => x.id === 'stream');
            const msg = { id: 'stream', kind: 'assistant' as const, text: full };
            if (i >= 0) { const n = [...m]; n[i] = msg; return n; }
            return [...m, msg];
          }),
        onTool: (e) =>
          setMsgs((m) => {
            const i = m.findIndex((x) => x.kind === 'tool' && x.id === e.id);
            const next = [...m];
            if (i >= 0) next[i] = { ...(next[i] as UiMsg & { kind: 'tool' }), done: e.done };
            else next.push({ id: e.id, kind: 'tool', name: e.name, done: e.done });
            // 工具完成：结果里有物品/目录就紧跟卡片
            if (e.done && e.result && typeof e.result === 'object') {
              const r = e.result;
              const items: CardItem[] = [];
              if (Array.isArray(r.items)) items.push(...r.items.slice(0, 12));
              if (r.item && typeof r.item === 'object') items.push(r.item);
              if (items.length) {
                next.splice((i >= 0 ? i : next.length - 1) + 1, 0, { id: `${e.id}-items`, kind: 'items', items });
              }
              const cats: CardCat[] = [];
              if (Array.isArray(r.categories)) cats.push(...r.categories.slice(0, 12));
              if (r.cat && typeof r.cat === 'object') cats.push(r.cat);
              if (cats.length) {
                next.splice((i >= 0 ? i : next.length - 1) + 1, 0, { id: `${e.id}-cats`, kind: 'cats', cats });
              }
            }
            return next;
          }),
      });
      setMsgs((m) => [
        ...m.filter((x) => x.id !== 'stream'),
        ...(degraded ? [{ id: uid(), kind: 'sys' as const, text: t('chat.degraded') }] : []),
        { id: uid(), kind: 'assistant', text: reply },
      ]);
      bump(); // 本轮可能改过数据，通知其他页面刷新
      void persist();
    } catch (e: any) {
      setMsgs((m) => [...m.filter((x) => x.id !== 'stream'), { id: uid(), kind: 'assistant', text: e?.message ?? String(e), err: true }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    // h-dvh 锁死视口高：min-h-* 只设下限，容器会被内容撑高，flex 子项无确定高度可缩、overflow 失效
    <div className="h-screen h-[100dvh] bg-gray-50 dark:bg-gray-950 flex flex-col">
      <TopBar
        title={t('chat.title')}
        onBack={nav.pop}
        right={
          <>
            <IconBtn label={t('chat.sessions')} onClick={openSessions} disabled={busy}>
              <IconClock />
            </IconBtn>
            <IconBtn label={t('chat.newChat')} onClick={newChat} disabled={busy}>
              <IconPlus />
            </IconBtn>
          </>
        }
      />

      {/* min-h-0 同理：flex-1 子项可收缩，overflow 才生效 */}
      <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-4 py-4" style={{ scrollPaddingBottom: '1rem' }}>
        {msgs.length === 0 && !busy && (
          <div className="pt-10">
            <Empty
              icon={<IconSparkle className="w-16 h-16" />}
              title={t('chat.empty')}
              desc={t('chat.emptyDesc')}
            />
            <div className="flex flex-wrap justify-center gap-2 px-6">
              {[t('chat.eg1'), t('chat.eg2'), t('chat.eg3')].map((q) => (
                <button key={q} onClick={() => send(q)}
                  className="px-3.5 py-2 rounded-full bg-white dark:bg-gray-900 shadow-sm text-sm text-brand-600 dark:text-brand-400 font-medium active:scale-95 transition-transform">
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2.5">
          {msgs.map((m) => {
            if (m.kind === 'tool') {
              return (
                <div key={m.id} className="mx-auto flex items-center gap-1.5 text-xs text-gray-400">
                  {m.done ? <IconSparkle className="w-3.5 h-3.5" /> : <Spinner className="w-3.5 h-3.5" />}
                  {t(`chat.tool.${m.name}`, { defaultValue: m.name })}
                </div>
              );
            }
            if (m.kind === 'items') {
              return (
                <div key={m.id} className="flex gap-2 overflow-x-auto py-1 -mx-1 px-1">
                  {m.items.map((it) => (
                    <button key={it.id}
                      onClick={() => nav.push({ name: 'item', itemId: it.id })}
                      className="w-32 shrink-0 bg-white dark:bg-gray-900 rounded-xl shadow-sm overflow-hidden text-left active:scale-[0.97] transition-transform">
                      <div className="w-32 h-24 bg-gray-100 dark:bg-gray-800 flex items-center justify-center text-gray-300 dark:text-gray-600">
                        <ItemThumb imageId={it.imageId} />
                      </div>
                      <div className="p-2">
                        <p className="text-[13px] font-medium text-gray-800 dark:text-gray-100 truncate">{it.name}</p>
                        <p className="text-[11px] text-gray-400 truncate mt-0.5">
                          {it.location ?? ''}{it.quantity && it.quantity > 1 ? ` ×${it.quantity}` : ''}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              );
            }
            if (m.kind === 'cats') {
              return (
                <div key={m.id} className="flex flex-wrap gap-2 py-1">
                  {m.cats.map((c) => (
                    <button key={c.id}
                      onClick={() => nav.push({ name: 'browse', categoryId: c.id })}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white dark:bg-gray-900 shadow-sm text-sm text-gray-700 dark:text-gray-200 active:scale-95 transition-transform">
                      <IconFolder className="w-3.5 h-3.5 text-brand-600" />
                      <span className="max-w-40 truncate">{c.path}</span>
                    </button>
                  ))}
                </div>
              );
            }
            if (m.kind === 'sys') {
              return <p key={m.id} className="mx-auto text-xs text-amber-500">{m.text}</p>;
            }
            const mine = m.kind === 'user';
            return (
              <div key={m.id}
                className={`max-w-[85%] px-3.5 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words ${
                  mine
                    ? 'ml-auto bg-brand-600 text-white rounded-2xl rounded-br-md'
                    : m.err
                      ? 'mr-auto bg-red-50 dark:bg-red-500/10 text-red-600 dark:text-red-400 rounded-2xl rounded-bl-md'
                      : 'mr-auto bg-white dark:bg-gray-900 text-gray-800 dark:text-gray-100 shadow-sm rounded-2xl rounded-bl-md'
                }`}>
                {m.text}
              </div>
            );
          })}
          {busy && (
            <div className="mr-auto flex items-center gap-2 px-3.5 py-2.5 bg-white dark:bg-gray-900 shadow-sm rounded-2xl rounded-bl-md text-gray-400">
              <Spinner className="w-4 h-4" />
              <span className="text-sm">{t('chat.thinking')}</span>
            </div>
          )}
        </div>
      </div>

      {/* 输入条：流内布局——WebView 被键盘插件压缩时容器整体变矮，输入条自然贴键盘顶 */}
      <div className="shrink-0 bg-white dark:bg-gray-900 border-t border-gray-100 dark:border-gray-800 px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center gap-2">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // IME 安全：isComposing + keyCode 229 双保险，中文输入法确认候选的 Enter 不触发发送
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              send(input);
            }}
            placeholder={t('chat.placeholder')}
            aria-label={t('chat.inputLabel')}
            className="flex-1 bg-gray-100 dark:bg-gray-800 rounded-full px-4 py-2.5 text-[15px] text-gray-900 dark:text-gray-100 outline-none placeholder:text-gray-400 dark:placeholder:text-gray-500"
          />
          <button
            onClick={() => send(input)}
            disabled={!input.trim() || busy}
            aria-label={t('chat.send')}
            className="w-10 h-10 rounded-full bg-brand-600 text-white flex items-center justify-center active:scale-95 transition-transform disabled:opacity-40">
            <IconSend />
          </button>
        </div>
      </div>

      {/* 会话管理 */}
      <Sheet open={sessionsOpen} onClose={() => setSessionsOpen(false)} title={t('chat.sessions')}>
        <SheetBtn icon={<IconPlus />} label={t('chat.newChat')} onClick={newChat} />
        {sessions.length === 0 && <p className="text-sm text-gray-400 text-center py-4">{t('chat.sessionsEmpty')}</p>}
        {sessions.map((s) => (
          <div key={s.id} className="flex items-center gap-1">
            <button onClick={() => openChat(s.id)}
              className={`flex-1 min-w-0 text-left px-3 py-3 rounded-xl active:bg-gray-100 dark:active:bg-gray-800 ${
                s.id === chatId.current ? 'bg-brand-50 dark:bg-brand-500/10' : ''
              }`}>
              <p className="text-[15px] text-gray-800 dark:text-gray-100 truncate">{s.title}</p>
              <p className="text-xs text-gray-400 mt-0.5">{new Date(s.updatedAt).toLocaleString()}</p>
            </button>
            <button onClick={() => removeChat(s.id)} aria-label={t('common.delete')}
              className="p-2.5 text-gray-400 active:text-red-500">
              <IconTrash className="w-4 h-4" />
            </button>
          </div>
        ))}
      </Sheet>

      <Confirm
        open={!!confirmReq}
        danger
        title={confirmReq?.title ?? ''}
        desc={confirmReq?.desc}
        okText={t('common.delete')}
        onOk={() => { confirmReq?.resolve(true); setConfirmReq(null); }}
        onCancel={() => { confirmReq?.resolve(false); setConfirmReq(null); }}
      />
    </div>
  );
}

/** 卡片缩略图：组件级加载 + 卸载 revoke，避免在父组件里管 objectURL 生命周期 */
function ItemThumb({ imageId }: { imageId?: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let live = true;
    let u = '';
    if (imageId) {
      void db.images.get(imageId).then((r) => {
        const blob = thumbOf(r);
        if (live && blob) {
          u = URL.createObjectURL(blob);
          setUrl(u);
        }
      });
    }
    return () => {
      live = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [imageId]);
  return url
    ? <img src={url} loading="lazy" decoding="async" className="w-full h-full object-cover" />
    : <IconBox className="w-7 h-7" />;
}
