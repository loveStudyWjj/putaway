import {
  db, searchItems, categoryMap, pathTextFromMap, ensureCategoryPath, descendantIds,
  attentionItems, buildSearchText, invalidateItemsCache, deleteItem, moveItems, log,
} from './db';
import type { Category, Item } from './types';
import type { AiSettings } from './settings';
import i18n, { currentLang } from './i18n';

// ---------- 消息类型（OpenAI chat/completions 格式） ----------

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** 工具执行事件（UI 显示"正在搜索物品…"）；done 时携带结果给 UI 渲染卡片 */
export interface ToolEvent {
  id: string;
  name: string;
  done: boolean;
  result?: any;
}

const MAX_ROUNDS = 6;   // 单回合工具回环上限，防模型死循环
const HISTORY_LIMIT = 40;
const INDEX_LIMIT = 150; // 注入系统提示的物品索引条数上限

// ---------- 工具定义（OpenAI function calling schema，描述用英文最通用） ----------

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_items',
      description: 'Fuzzy-search items by keyword (matches name, pinyin, description, tags, attributes, lentTo, barcode). Use to locate an item.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Short keyword, e.g. "passport" or "衣服"' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_items',
      description: 'List items inside a location (category path), including its sub-locations. Use "" or "root" for top level.',
      parameters: {
        type: 'object',
        properties: { category_path: { type: 'string', description: 'Full path like "卧室/衣柜", or "" for root' } },
        required: ['category_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_item',
      description: 'Get full details of one item by its id.',
      parameters: {
        type: 'object',
        properties: { item_id: { type: 'string' } },
        required: ['item_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_categories',
      description: 'List all category (location) paths in the inventory.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_stats',
      description: 'Get totals: item count, expired / expiring-soon / lent-out lists.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_item',
      description: 'Update fields of an item. Only provided fields are changed; "attributes" are merged key by key.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          patch: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              quantity: { type: 'integer' },
              tags: { type: 'array', items: { type: 'string' }, description: 'Full replacement list' },
              attributes: { type: 'object', description: 'Merged into existing attributes; set a key to "" to remove it' },
              lentTo: { type: 'string', description: 'Person the item is lent to; "" clears (returned)' },
              expiryDate: { type: 'string', description: 'YYYY-MM-DD; "" clears' },
              barcode: { type: 'string' },
            },
          },
        },
        required: ['item_id', 'patch'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_item',
      description: 'Move an item to a location path. Missing path levels are created automatically; "" moves to root.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          category_path: { type: 'string', description: 'Full path like "书房/抽屉", or "" for root' },
        },
        required: ['item_id', 'category_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_category',
      description: 'Create a category path (missing levels are created).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Full path like "车库/工具箱"' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_item',
      description: 'Delete an item (goes to trash, restorable within 30 days). The user is asked to confirm before it runs.',
      parameters: {
        type: 'object',
        properties: { item_id: { type: 'string' } },
        required: ['item_id'],
      },
    },
  },
];

// ---------- 本地工具实现 ----------

type Ctx = {
  map: Map<string, Category>;
  confirm: (title: string, desc: string) => Promise<boolean>;
};

function digest(it: Item, map: Map<string, Category>) {
  return {
    id: it.id,
    name: it.name,
    location: pathTextFromMap(map, it.categoryId),
    /** 首图 id：UI 渲染卡片缩略图用（模型只看得到不透明字符串） */
    imageId: it.imageIds[0],
    quantity: it.quantity,
    description: it.description || undefined,
    tags: it.tags.length ? it.tags : undefined,
    attributes: Object.keys(it.attributes).length ? it.attributes : undefined,
    lentTo: it.lentTo,
    expiryDate: it.expiryDate,
  };
}

export async function execTool(name: string, args: any, ctx: Ctx): Promise<any> {
  switch (name) {
    case 'search_items': {
      const found = await searchItems(String(args?.query ?? ''));
      return {
        count: found.length,
        items: found.slice(0, 20).map((it) => digest(it, ctx.map)),
      };
    }
    case 'list_items': {
      const target = String(args?.category_path ?? '').trim().toLowerCase();
      let catId: string | undefined;
      if (!target || target === 'root' || target === '根目录') catId = '';
      else {
        for (const id of ctx.map.keys()) {
          if (pathTextFromMap(ctx.map, id).toLowerCase() === target) { catId = id; break; }
        }
        if (catId === undefined) {
          const cat = [...ctx.map.values()].find((c) => c.name.toLowerCase() === target);
          if (cat) catId = cat.id;
        }
      }
      if (catId === undefined) return { error: `location not found: ${args?.category_path}` };
      const ids = new Set(await descendantIds(catId));
      const list = (await db.items.toArray()).filter((i) => ids.has(i.categoryId));
      return { path: pathTextFromMap(ctx.map, catId), count: list.length, items: list.slice(0, 50).map((it) => digest(it, ctx.map)) };
    }
    case 'get_item': {
      const it = await db.items.get(String(args?.item_id ?? ''));
      return it ? { item: digest(it, ctx.map) } : { error: 'item not found' };
    }
    case 'list_categories': {
      const cats = [...ctx.map.keys()]
        .map((id) => ({ id, path: pathTextFromMap(ctx.map, id) }))
        .sort((a, b) => a.path.localeCompare(b.path, 'zh'));
      return { count: cats.length, categories: cats };
    }
    case 'get_stats': {
      const [all, att] = await Promise.all([db.items.count(), attentionItems()]);
      return {
        total: all,
        expired: att.expired.map((i) => i.name),
        expiringSoon: att.soon.map((i) => i.name),
        lent: att.lent.map((i) => ({ name: i.name, lentTo: i.lentTo })),
      };
    }
    case 'update_item': {
      const it = await db.items.get(String(args?.item_id ?? ''));
      if (!it) return { error: 'item not found' };
      const p = args?.patch ?? {};
      // 先校验再改：非法 expiryDate 直接报错给模型重试，不能落到 undefined 误清原值
      if (p.expiryDate !== undefined
        && (typeof p.expiryDate !== 'string' || (p.expiryDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(p.expiryDate)))) {
        return { error: 'expiryDate must be "YYYY-MM-DD" or "" to clear' };
      }
      const changed: string[] = [];
      if (typeof p.name === 'string' && p.name.trim()) { it.name = p.name.trim(); changed.push('name'); }
      if (typeof p.description === 'string') { it.description = p.description; changed.push('description'); }
      if (p.quantity != null && Number.isFinite(+p.quantity)) {
        it.quantity = Math.min(9999, Math.max(1, Math.round(+p.quantity))); changed.push('quantity');
      }
      if (Array.isArray(p.tags)) { it.tags = p.tags.map((t: any) => String(t).trim()).filter(Boolean).slice(0, 10); changed.push('tags'); }
      if (p.attributes && typeof p.attributes === 'object') {
        for (const [k, v] of Object.entries(p.attributes)) {
          const key = String(k).trim();
          if (!key) continue;
          const val = String(v ?? '').trim();
          if (val) it.attributes[key] = val; else delete it.attributes[key];
        }
        changed.push('attributes');
      }
      if (typeof p.lentTo === 'string') {
        it.lentTo = p.lentTo.trim() || undefined;
        if (!it.lentTo) it.lentAt = undefined; else it.lentAt = it.lentAt ?? Date.now();
        changed.push('lentTo');
      }
      if (typeof p.expiryDate === 'string') {
        it.expiryDate = p.expiryDate || undefined;
        changed.push('expiryDate');
      }
      if (typeof p.barcode === 'string') { it.barcode = p.barcode.trim() || undefined; changed.push('barcode'); }
      if (!changed.length) return { error: 'no valid fields in patch' };
      it.searchText = buildSearchText(it);
      it.updatedAt = Date.now();
      await db.items.put(it);
      invalidateItemsCache();
      void log('save_item', `AI: ${it.name}`);
      return { ok: true, changed, item: digest(it, ctx.map) };
    }
    case 'move_item': {
      const it = await db.items.get(String(args?.item_id ?? ''));
      if (!it) return { error: 'item not found' };
      const catId = await ensureCategoryPath(String(args?.category_path ?? ''));
      await moveItems([it.id], catId);
      it.categoryId = catId; // moveItems 只改库，内存对象同步后 digest 才是新位置
      ctx.map = await categoryMap();
      return { ok: true, item: digest(it, ctx.map) };
    }
    case 'create_category': {
      const path = String(args?.path ?? '').trim();
      if (!path) return { error: 'empty path' };
      const id = await ensureCategoryPath(path);
      ctx.map = await categoryMap();
      return { ok: true, cat: { id, path: pathTextFromMap(ctx.map, id) } };
    }
    case 'delete_item': {
      const it = await db.items.get(String(args?.item_id ?? ''));
      if (!it) return { error: 'item not found' };
      const ok = await ctx.confirm(i18n.t('chat.confirmDeleteTitle'), i18n.t('chat.confirmDeleteDesc', { name: it.name }));
      if (!ok) return { cancelled: true };
      await deleteItem(it);
      return { ok: true, deleted: it.name };
    }
    default:
      return { error: `unknown tool: ${name}` };
  }
}

// ---------- 系统提示词 ----------

const SYS: Record<string, (index: string) => string> = {
  zh: (index) => `你是「物归处」App 内置的物品管理助手，帮用户管理家庭物品台账。用简洁中文回答。
你可以调用工具来：查物品位置（search_items / list_items）、看详情（get_item）、看目录（list_categories）、统计（get_stats）、修改物品信息（update_item）、移动位置（move_item）、建目录（create_category）、删除（delete_item，用户会看到确认框，被取消就如实说）。
规则：只处理物品管理相关的事，无关闲聊礼貌回绝；找不到就说没找到并建议换关键词或换个位置；回答位置时用完整路径（如 卧室/衣柜）；修改成功后一句话说明改了什么；参数拿不准就先用 search_items 确认 item_id。
物品索引（名称@位置，仅供参考，以工具结果为准）：
${index || '（库是空的）'}`,
  en: (index) => `You are the built-in assistant of "WuGui", a home-inventory app. Answer briefly in English.
Tools: search_items / list_items to locate things, get_item for details, list_categories for locations, get_stats for totals/expiring/lent, update_item to edit fields, move_item to relocate (missing paths are auto-created), create_category, delete_item (the user gets a confirm dialog; if cancelled, say so).
Rules: only handle inventory tasks; if not found, say so and suggest another keyword; always give full location paths; after an edit, summarize what changed in one sentence; when unsure of an item_id, call search_items first.
Item index (name@location, for reference; tool results are authoritative):
${index || '(empty inventory)'}`,
};

async function buildSysPrompt(): Promise<string> {
  const [items, map] = await Promise.all([db.items.toArray(), categoryMap()]);
  const index = items
    .slice(0, INDEX_LIMIT)
    .map((i) => `${i.name}@${pathTextFromMap(map, i.categoryId)}`)
    .join('\n') + (items.length > INDEX_LIMIT ? `\n… (${items.length} total)` : '');
  return SYS[currentLang() === 'zh' ? 'zh' : 'en'](index);
}

// ---------- HTTP ----------

/** 解析 SSE 流：content 增量回调（传累计全文）；tool_calls delta 按 index 静默拼回 */
async function readSse(res: Response, onDelta: (full: string) => void): Promise<{ content: string | null; tool_calls?: ToolCall[] }> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  const calls: ToolCall[] = [];
  let done = false;
  while (!done) {
    const { value, done: eof } = await reader.read();
    if (eof) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { done = true; break; }
        let j: any;
        try { j = JSON.parse(data); } catch { continue; }
        const delta = j?.choices?.[0]?.delta;
        if (delta?.content) {
          content += delta.content;
          onDelta(content);
        }
        for (const tc of delta?.tool_calls ?? []) {
          const i = tc.index ?? calls.length;
          calls[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) calls[i].id += tc.id;
          if (tc.function?.name) calls[i].function.name += tc.function.name;
          if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
        }
      }
    }
  }
  return { content: content || null, tool_calls: calls.length ? calls : undefined };
}

async function callChat(
  s: AiSettings,
  messages: ChatMsg[],
  useTools: boolean,
  onDelta?: (full: string) => void
): Promise<{ content: string | null; tool_calls?: ToolCall[] }> {
  const url = s.baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}),
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: s.model,
        temperature: 0.3,
        max_tokens: 2048,
        chat_template_kwargs: { enable_thinking: false },
        messages,
        stream: !!onDelta,
        ...(useTools ? { tools: TOOLS, tool_choice: 'auto' } : {}),
      }),
    });
  } catch (e: any) {
    throw new Error(e?.name === 'AbortError' ? i18n.t('ai.timeout') : i18n.t('ai.networkError', { msg: e?.message ?? e }));
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const body = await res.text();
    let msg = `HTTP ${res.status}`;
    try {
      msg = JSON.parse(body)?.error?.message ?? msg;
    } catch {
      msg = body.slice(0, 200) || msg;
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  // 网关不支持 SSE 时回普通 JSON；支持则边收边渲染
  if (onDelta && res.body && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    return readSse(res, onDelta);
  }
  const body = await res.text();
  const msg = JSON.parse(body)?.choices?.[0]?.message;
  if (!msg) throw new Error(i18n.t('ai.badFormat'));
  return msg;
}

// ---------- 主入口：一个用户回合（含工具回环） ----------

export async function runChatTurn(
  history: ChatMsg[],
  s: AiSettings,
  hooks: {
    onTool?: (e: ToolEvent) => void;
    onDelta?: (full: string) => void;
    confirm?: (title: string, desc: string) => Promise<boolean>;
  }
): Promise<{ reply: string; degraded: boolean }> {
  if (!s.baseUrl.trim()) throw new Error(i18n.t('settings.needBaseUrl'));
  if (!s.model.trim()) throw new Error(i18n.t('ai.noModel'));

  // 历史截断：从某个 user 消息起切，保证 assistant.tool_calls 与 tool 消息成对不拆散
  let sliceStart = Math.max(0, history.length - HISTORY_LIMIT);
  while (sliceStart < history.length && history[sliceStart].role !== 'user') sliceStart++;
  const msgs: ChatMsg[] = [
    { role: 'system', content: await buildSysPrompt() },
    ...history.slice(sliceStart),
  ];
  const ctx: Ctx = {
    map: await categoryMap(),
    confirm: hooks.confirm ?? (() => Promise.resolve(false)),
  };
  let useTools = true;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    let msg;
    try {
      msg = await callChat(s, msgs, useTools, hooks.onDelta);
    } catch (e: any) {
      // 模型/网关不支持 tools（4xx）：降级纯对话重试一次，查询仍可靠注入的物品索引
      if (useTools && e?.status != null && e.status >= 400 && e.status < 500) {
        useTools = false;
        round--;
        continue;
      }
      throw e;
    }

    const calls = msg.tool_calls ?? [];
    if (!calls.length) {
      const reply = (msg.content ?? '').trim();
      if (!reply) continue; // 空响应且非末轮——再试一轮
      history.push({ role: 'assistant', content: reply });
      return { reply, degraded: !useTools };
    }

    const aMsg: ChatMsg = { role: 'assistant', content: msg.content ?? null, tool_calls: calls };
    msgs.push(aMsg);
    history.push(aMsg);
    for (const tc of calls) {
      const fn = tc.function?.name ?? '';
      hooks.onTool?.({ id: tc.id, name: fn, done: false });
      let out: any;
      try {
        let args: any = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* 参数坏就当空对象 */ }
        out = await execTool(fn, args, ctx);
      } catch (e: any) {
        out = { error: String(e?.message ?? e) };
      }
      hooks.onTool?.({ id: tc.id, name: fn, done: true, result: out });
      const tMsg: ChatMsg = { role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) };
      msgs.push(tMsg);
      history.push(tMsg);
    }
  }
  // 轮数耗尽：把已有信息抛给模型做一次无工具总结也不发了，直接提示
  const tip = i18n.t('chat.tooManyRounds');
  history.push({ role: 'assistant', content: tip });
  return { reply: tip, degraded: !useTools };
}
