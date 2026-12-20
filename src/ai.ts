import type { AiResult } from './types';
import type { AiSettings } from './settings';
import i18n, { currentLang } from './i18n';

const PROMPTS: Record<string, string> = {
  zh: `你是物品识别助手。观察图片中的物品，只输出一个 JSON 对象（不要输出其他文字、不要用代码块包裹）：
{"name":"物品名称","categoryPath":"建议分类路径，层级用/分隔，例如 厨房/调料","description":"一句话描述","quantity":1,"attributes":{"属性名":"属性值"},"tags":["标签"]}
规则：name 用简洁中文名；attributes 只保留图片中能看出的属性（如品牌/颜色/材质/型号/规格/数量单位），不确定就留空对象；quantity 取整数；tags 给 1-3 个。 /no_think`,
  en: `You are an item recognition assistant. Look at the item in the image and output ONLY a JSON object (no other text, no code fences):
{"name":"item name","categoryPath":"suggested category path, levels separated by /, e.g. Kitchen/Spices","description":"one-sentence description","quantity":1,"attributes":{"attr name":"attr value"},"tags":["tag"]}
Rules: name should be concise; attributes only include properties visible in the image (brand/color/material/model/spec/unit), use an empty object when unsure; quantity is an integer; provide 1-3 tags. /no_think`,
};

function extractJson(text: string): any {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  return JSON.parse(t);
}

/** 拉取网关可用模型列表（OpenAI 兼容 GET /models） */
export async function fetchModels(s: Pick<AiSettings, 'baseUrl' | 'apiKey'>): Promise<string[]> {
  const url = s.baseUrl.replace(/\/+$/, '') + '/models';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {},
      signal: ctrl.signal,
    });
  } catch (e: any) {
    throw new Error(e?.name === 'AbortError' ? i18n.t('ai.timeout') : i18n.t('ai.networkError', { msg: e?.message ?? e }));
  } finally {
    clearTimeout(timer);
  }

  const body = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = JSON.parse(body)?.error?.message ?? msg;
    } catch {
      msg = body.slice(0, 200) || msg;
    }
    throw new Error(i18n.t('ai.failed', { msg }));
  }
  const data = JSON.parse(body)?.data;
  if (!Array.isArray(data)) throw new Error(i18n.t('ai.badFormat'));
  return data.map((m: any) => String(m?.id ?? '').trim()).filter(Boolean);
}

/** 测试连接：发一张 8×8 测试图跑 chat/completions，一次验证 地址/密钥/模型/图片输入 */
export async function testAiConnection(s: AiSettings): Promise<void> {
  if (!s.baseUrl.trim()) throw new Error(i18n.t('settings.needBaseUrl'));
  if (!s.model.trim()) throw new Error(i18n.t('ai.noModel'));
  const url = s.baseUrl.replace(/\/+$/, '') + '/chat/completions';

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 8;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 8, 8);
  const b64 = canvas.toDataURL('image/jpeg', 0.6).split(',')[1];

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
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
        temperature: 0,
        max_tokens: 32,
        // 与 recognizeItem 保持一致：关思考模式，避免推理吃光 max_tokens 返回空
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Reply with the single word: OK' },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
            ],
          },
        ],
      }),
    });
  } catch (e: any) {
    throw new Error(e?.name === 'AbortError' ? i18n.t('ai.timeout') : i18n.t('ai.networkError', { msg: e?.message ?? e }));
  } finally {
    clearTimeout(timer);
  }

  const body = await res.text();
  if (!res.ok) {
    // 能拿到 HTTP 响应说明网关是通的，锅在 密钥/模型名/模型不支持图片——直接透出服务端报错
    let msg = `HTTP ${res.status}`;
    try {
      msg = JSON.parse(body)?.error?.message ?? msg;
    } catch {
      msg = body.slice(0, 200) || msg;
    }
    throw new Error(msg);
  }
  const content = JSON.parse(body)?.choices?.[0]?.message?.content;
  if (!content) throw new Error(i18n.t('ai.noContent'));
}

export async function recognizeItem(base64Jpeg: string, s: AiSettings): Promise<AiResult> {
  if (!s.baseUrl.trim()) throw new Error(i18n.t('settings.needBaseUrl'));
  if (!s.model) throw new Error(i18n.t('ai.noModel'));

  const url = s.baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // apiKey 留空不发头：兼容免 key 的本地网关（与 fetchModels/testAiConnection 一致）
        ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}),
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: s.model,
        temperature: 0.2,
        max_tokens: 1500,
        // vLLM/Qwen：关闭思考模式，直接输出 JSON
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: PROMPTS[currentLang()] },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } },
            ],
          },
        ],
      }),
    });
  } catch (e: any) {
    throw new Error(e?.name === 'AbortError' ? i18n.t('ai.timeout') : i18n.t('ai.networkError', { msg: e?.message ?? e }));
  } finally {
    clearTimeout(timer);
  }

  const body = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = JSON.parse(body)?.error?.message ?? msg;
    } catch {
      msg = body.slice(0, 200) || msg;
    }
    throw new Error(i18n.t('ai.failed', { msg }));
  }

  let content = '';
  try {
    content = JSON.parse(body).choices?.[0]?.message?.content ?? '';
  } catch {
    throw new Error(i18n.t('ai.badFormat'));
  }
  if (!content) throw new Error(i18n.t('ai.noContent'));

  const raw = extractJson(content);
  const attrs: Record<string, string> = {};
  if (raw.attributes && typeof raw.attributes === 'object') {
    for (const [k, v] of Object.entries(raw.attributes)) {
      if (k && v != null && String(v).trim()) attrs[String(k).trim()] = String(v).trim();
    }
  }
  return {
    name: String(raw.name ?? '').trim(),
    categoryPath: String(raw.categoryPath ?? '').trim(),
    description: String(raw.description ?? '').trim(),
    quantity: Math.max(1, parseInt(raw.quantity, 10) || 1),
    attributes: attrs,
    tags: Array.isArray(raw.tags) ? raw.tags.map((t: any) => String(t).trim()).filter(Boolean).slice(0, 6) : [],
  };
}
