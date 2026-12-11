import { checkFields, checkNew, checkEdit, hashId, totalMinutes, isAdminId, ADMIN_ID } from '../../../src/lib/salon';
import { mergeVisitors, type VisitorPoint } from '../../../src/lib/visitors';

interface StoredEntry {
  idHash: string;
  who: string;
  minutes: number;
  talk: { zh: string; en: string };
  food: { zh: string; en: string };
  talkBy?: { zh: 'human' | 'ai'; en: 'human' | 'ai' };
  foodBy?: { zh: 'human' | 'ai'; en: 'human' | 'ai' };
  audience?: boolean;
  createdAt: string;
}

interface Env {
  SALON_KV: KVNamespace;
  AI: Ai;
  ALLOWED_ORIGINS: string;
  TRANSLATE_MODEL: string;
  ADMIN_KEY?: string;
}

const MONTH_RE = /^\d{4}-\d{2}$/;
const MAX_CHARS = 4000;
const CHUNK_CHARS = 350;

function degenerate(out: string): boolean {
  const s = out.trim();
  if (s.length < 2) return true;
  const punct = (s.match(/[\s,.;:!?、，。；]/g) || []).length;
  if (punct / s.length > 0.5) return true;
  const words = s.split(/\s+/);
  const counts = new Map<string, number>();
  for (let i = 0; i + 3 <= words.length; i++) {
    const g = words.slice(i, i + 3).join(' ');
    const c = (counts.get(g) || 0) + 1;
    counts.set(g, c);
    if (c > 4) return true;
  }
  return false;
}

function corsHeaders(env: Env, origin: string | null): Record<string, string> {
  const allowed = env.ALLOWED_ORIGINS.split(',');
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
    'Access-Control-Max-Age': '86400',
  };
  if (origin && allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(env: Env, origin: string | null, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(env, origin) },
  });
}

const publicView = (e: StoredEntry) => ({
  who: e.who,
  minutes: e.minutes,
  talk: e.talk,
  food: e.food,
  talkBy: e.talkBy ?? { zh: 'human', en: 'human' },
  foodBy: e.foodBy ?? { zh: 'human', en: 'human' },
  audience: e.audience ?? (e.minutes === 0 && !e.talk.zh && !e.talk.en),
});

interface FieldResult {
  zh: string;
  en: string;
  byZh: 'human' | 'ai';
  byEn: 'human' | 'ai';
}

const emptyField = (): FieldResult => ({ zh: '', en: '', byZh: 'human', byEn: 'human' });

// 双语都人工填写 → 不自动翻译；只填一侧 → 另一侧 AI 翻译并标注
async function mergeField(
  env: Env,
  cur: { zh: string; en: string },
  curBy: { zh: 'human' | 'ai'; en: 'human' | 'ai' },
  zh: string,
  en: string,
  kind: 'talk' | 'food',
  required: boolean,
): Promise<FieldResult> {
  if (!required) return emptyField();
  const cz = cur.zh || '';
  const ce = cur.en || '';
  const changedZh = !!zh && zh !== cz;
  const changedEn = !!en && en !== ce;
  let nz = changedZh ? zh : cz;
  let ne = changedEn ? en : ce;
  let nbz: 'human' | 'ai' = changedZh ? 'human' : (curBy.zh ?? 'human');
  let nbe: 'human' | 'ai' = changedEn ? 'human' : (curBy.en ?? 'human');
  if (changedZh && !changedEn && nbe === 'ai' && nz) {
    ne = await translate(env, nz, 'zh', 'en', kind);
  } else if (changedEn && !changedZh && nbz === 'ai' && ne) {
    nz = await translate(env, ne, 'en', 'zh', kind);
  } else if (!nz && ne) {
    nz = await translate(env, ne, 'en', 'zh', kind);
    nbz = 'ai';
  } else if (!ne && nz) {
    ne = await translate(env, nz, 'zh', 'en', kind);
    nbe = 'ai';
  }
  return { zh: nz, en: ne, byZh: nbz, byEn: nbe };
}

async function loadEntries(env: Env, month: string): Promise<StoredEntry[]> {
  const raw = await env.SALON_KV.get(`m:${month}`);
  return raw ? (JSON.parse(raw) as StoredEntry[]) : [];
}

async function translateOnce(
  env: Env,
  text: string,
  from: 'zh' | 'en',
  to: 'zh' | 'en',
  kind: 'talk' | 'food' | 'generic' = 'generic',
): Promise<string> {
  const fromName = from === 'zh' ? 'Chinese' : 'English';
  const toName = to === 'zh' ? 'Chinese' : 'English';
  const domain =
    kind === 'talk'
      ? to === 'en'
        ? ' The text is the title of an astronomy seminar talk: use standard astrophysics terminology, keep it concise and title-like, and do not add explanations. If the source is classical Chinese poetry, render its meaning in fluent English, keeping place and person names in standard pinyin or conventional English.'
        : ' The text is the title of an astronomy seminar talk: use standard Chinese astrophysics terminology, keep it concise and title-like, and do not add explanations. Keep established acronyms such as EMRI or rpTDE unchanged.'
      : kind === 'food'
        ? to === 'en'
          ? ' The text is a food or dish request for a group lunch order: render dish and restaurant names as natural English menu items, keep them short and recognizable, and use official English brand names for chain restaurants (e.g. 萨莉亚 = Saizeriya, 必胜客 = Pizza Hut, 达美乐 = Domino\'s).'
          : ' The text is a food or dish request for a group lunch order: render dish and restaurant names as natural Chinese menu items, keep them short and recognizable, and use conventional Chinese names for chain restaurants (e.g. Saizeriya = 萨莉亚, Pizza Hut = 必胜客, Domino\'s = 达美乐).'
        : '';
  const messages = [
    {
      role: 'system',
      content: `You translate sign-up board entries from ${fromName} to ${toName}.${domain} If the source is a list of items, translate every item exactly once, separated by commas; never repeat items or phrases. Translate fragments as fragments; do not add words. Output only the translation.`,
    },
    { role: 'user', content: text },
  ];
  const extract = (r: unknown): string => {
    const o = r as { response?: string; choices?: { message?: { content?: string } }[] };
    return (o.response ?? o.choices?.[0]?.message?.content ?? '').trim();
  };
  const attempts: Array<[string, Record<string, unknown>]> = [
    [
      env.TRANSLATE_MODEL,
      { max_tokens: 2048, temperature: 0.2, chat_template_kwargs: { enable_thinking: false } },
    ],
    ['@cf/google/gemma-4-26b-a4b-it', { max_tokens: 2048, chat_template_kwargs: { enable_thinking: false } }],
  ];
  for (const [model, extra] of attempts) {
    try {
      const out = extract(await env.AI.run(model as keyof AiModels, { messages, ...extra }));
      if (out && !degenerate(out)) return out;
    } catch {
      // try next model in the chain
    }
  }
  // 主备都失败时留空槽，不挡报名
  return '';
}

async function translate(
  env: Env,
  text: string,
  from: 'zh' | 'en',
  to: 'zh' | 'en',
  kind: 'talk' | 'food' | 'generic' = 'generic',
): Promise<string> {
  if (text.length <= CHUNK_CHARS) return translateOnce(env, text, from, to, kind);
  const items = text.split(/(?<=[、，,;；])/);
  const chunks: string[] = [];
  let cur = '';
  for (const it of items) {
    if (cur && (cur + it).length > CHUNK_CHARS) {
      chunks.push(cur);
      cur = it;
    } else {
      cur += it;
    }
  }
  if (cur) chunks.push(cur);
  const parts: string[] = [];
  for (const c of chunks.slice(0, 8)) {
    parts.push(await translateOnce(env, c, from, to, kind));
  }
  let out = parts.filter(Boolean).join(' ');
  if (chunks.length > 8) out += ' …';
  return out;
}

type FoodItem = [string, number]; // [中文项名, 1=正餐 0=非正餐]

const ITEMIZE_SYS =
  'You normalize group-lunch food requests into discrete menu items. Input: JSON array of strings (Chinese or English). Output ONLY a JSON array of the same length and order, one entry per input: each entry is an array of [name, main] pairs, where name is a short canonical CHINESE menu item name and main is 1 for staple/main dishes (正餐), 0 for drinks, desserts and snacks. Split compounds that have no separator (咖啡汉堡 -> 咖啡 and 汉堡). If a fragment is not a food request at all (e.g. 我都可以, anything is fine, emoticons, stray punctuation), return an empty array for that position. Use conventional Chinese names for chains (Saizeriya=萨莉亚, Pizza Hut=必胜客, Domino\'s=达美乐). Keep every input position; no explanations.';

const CLUSTER_SYS =
  'You group menu options for a group lunch vote. Input: JSON array of Chinese item names. Output ONLY a JSON array of clusters, each cluster an array of input INDICES (0-based) that refer to the same dish or restaurant. Every index must appear exactly once. Put the most canonical name first in each cluster. Do not merge distinct dishes. No explanations.';

async function aiJson<T>(env: Env, system: string, input: unknown): Promise<T | null> {
  try {
    const r = (await env.AI.run(env.TRANSLATE_MODEL as keyof AiModels, {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(input) },
      ],
      max_tokens: 2048,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    })) as { response?: string; choices?: { message?: { content?: string } }[] };
    const out = (r.response ?? r.choices?.[0]?.message?.content ?? '').trim();
    return JSON.parse(out.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as T;
  } catch {
    return null;
  }
}

// 翻译+拆项+正餐判定按原文缓存：新增一条报名只处理新出现的字符串
async function foodItems(env: Env, raw: string[]): Promise<Record<string, FoodItem[]>> {
  const cache =
    ((await env.SALON_KV.get('foodItems', 'json')) as Record<string, FoodItem[]> | null) ?? {};
  const missing = raw.filter((r) => !(r in cache));
  if (!missing.length) return cache;
  const parsed = await aiJson<FoodItem[][]>(env, ITEMIZE_SYS, missing);
  if (!Array.isArray(parsed)) return cache;
  let changed = false;
  missing.forEach((r, k) => {
    const v = parsed[k];
    if (!Array.isArray(v)) return;
    // 空数组也缓存：明确表示"这段不是食物"，免得每次重问
    cache[r] = v.filter((p) => Array.isArray(p) && typeof p[0] === 'string' && p[0]);
    changed = true;
  });
  if (changed) await env.SALON_KV.put('foodItems', JSON.stringify(cache));
  return cache;
}

async function computeTally(env: Env, month: string) {
  const entries = await loadEntries(env, month);
  const adminHash = await hashId(ADMIN_ID);
  const counted = entries.filter((e) => e.idHash !== adminHash);
  const topN = counted.length >= 10 ? 3 : 2;

  // 1) 本地按分隔符切，AI 只处理唯一字符串
  const splitRe = /[、，,;；/]|或者|\bor\b/i;
  const perRaw = counted.map((e) =>
    (e.food.zh || e.food.en || '')
      .split(splitRe)
      .map((s) => s.trim())
      .filter((s) => /\p{L}/u.test(s)),
  );
  const cache = await foodItems(env, [...new Set(perRaw.flat())]);
  const itemsOf = (r: string): FoodItem[] => cache[r] ?? [[r, 1]];

  // 2) 单项票 = clamp(B/n, B/5, B/2)；总和可超/欠 B
  const votes = new Map<string, number>();
  const mainOf = new Map<string, boolean>();
  counted.forEach((e, i) => {
    const items = perRaw[i].flatMap(itemsOf);
    if (!items.length) return;
    const isAud = e.audience ?? (e.minutes === 0 && !e.talk.zh && !e.talk.en);
    const B = isAud ? 5 : 50;
    const share = Math.min(B / 2, Math.max(B / 5, B / items.length));
    for (const [name, main] of items) {
      votes.set(name, (votes.get(name) ?? 0) + share);
      mainOf.set(name, (mainOf.get(name) ?? false) || main === 1);
    }
  });

  // 3) 单语言聚类（输出索引，杜绝漏项/造名），只排正餐
  const names = [...votes.keys()];
  let groups: number[][] = names.map((_, i) => [i]);
  if (names.length > 1) {
    const parsed = await aiJson<number[][]>(env, CLUSTER_SYS, names);
    if (Array.isArray(parsed)) {
      const seen = new Set<number>();
      const valid = parsed.every(
        (g) =>
          Array.isArray(g) &&
          g.length > 0 &&
          g.every(
            (i) => Number.isInteger(i) && i >= 0 && i < names.length && !seen.has(i) && (seen.add(i), true),
          ),
      );
      if (valid && seen.size === names.length) groups = parsed;
    }
  }
  const scored = groups
    .map((g) => ({
      name: names[g[0]],
      main: g.some((i) => mainOf.get(names[i])),
      score: g.reduce((s, i) => s + (votes.get(names[i]) ?? 0), 0),
    }))
    .filter((g) => g.main)
    .sort((a, b) => b.score - a.score);

  return { names: scored.slice(0, topN).map((s) => s.name), headcount: counted.length, topN };
}

// 榜名译名缺失时后台补，不挡统计
async function fillNameEn(env: Env, names: string[]) {
  const tr = ((await env.SALON_KV.get('nameEn', 'json')) as Record<string, string> | null) ?? {};
  const missing = names.filter((n) => !(n in tr));
  if (!missing.length) return;
  const out = await Promise.all(missing.map((n) => translate(env, n, 'zh', 'en', 'food')));
  let changed = false;
  missing.forEach((n, i) => {
    if (out[i]) {
      tr[n] = out[i];
      changed = true;
    }
  });
  if (changed) await env.SALON_KV.put('nameEn', JSON.stringify(tr));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const parts = url.pathname.split('/').filter(Boolean);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
    }

    if (parts[0] === 'health') return json(env, origin, { ok: true });

    if (parts[0] === 'stats' && request.method === 'GET') {
      const list = await env.SALON_KV.list({ prefix: 'm:' });
      const stats: Record<string, { n: number; total: number }> = {};
      for (const key of list.keys) {
        const entries = await loadEntries(env, key.name.slice(2));
        stats[key.name.slice(2)] = { n: entries.length, total: totalMinutes(entries) };
      }
      return json(env, origin, { stats });
    }

    if (parts[0] === 'visitors' && (request.method === 'GET' || request.method === 'POST')) {
      const raw = await env.SALON_KV.get('v:agg');
      const agg: VisitorPoint[] = raw ? JSON.parse(raw) : [];
      if (request.method === 'POST') {
        const cf = (request as Request & { cf?: { city?: string; region?: string; country?: string; latitude?: string; longitude?: string } }).cf;
        const lat = Math.round(Number(cf?.latitude) * 100) / 100;
        const lng = Math.round(Number(cf?.longitude) * 100) / 100;
        if (cf && Number.isFinite(lat) && Number.isFinite(lng)) {
          const city = cf.city || cf.region || cf.country || '';
          const country = cf.country || '';
          const hit = agg.find((p) => p.city === city && p.country === country);
          if (hit) {
            hit.n += 1;
            hit.lat = lat;
            hit.lng = lng;
          } else {
            agg.push({ city, country, lat, lng, n: 1 });
          }
          await env.SALON_KV.put('v:agg', JSON.stringify(agg));
        }
      }
      return json(env, origin, mergeVisitors(agg));
    }

    if (parts[0] === 'salon' && MONTH_RE.test(parts[1] ?? '')) {
      const month = parts[1];

      if (parts[2] === 'tally' && request.method === 'GET') {
        try {
          const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh';
          const dirty = await env.SALON_KV.get(`tallyDirty:${month}`);
          let cached = dirty ? null : ((await env.SALON_KV.get(`tally:${month}`, 'json')) as null | {
            names: string[];
            headcount: number;
            topN: number;
          });
          if (cached && !Array.isArray(cached.names)) cached = null;
          if (!cached) {
            cached = await computeTally(env, month);
            await env.SALON_KV.put(`tally:${month}`, JSON.stringify(cached));
            await env.SALON_KV.delete(`tallyDirty:${month}`);
          }
          const tr = ((await env.SALON_KV.get('nameEn', 'json')) as Record<string, string> | null) ?? {};
          if (cached.names.some((n) => !(n in tr))) ctx.waitUntil(fillNameEn(env, cached.names));
          return json(env, origin, {
            options: cached.names.map((n) => ({
              name: lang === 'zh' ? n : (tr[n] ?? n),
              by: lang === 'zh' ? 'human' : tr[n] ? 'ai' : 'human',
            })),
            headcount: cached.headcount,
            topN: cached.topN,
          });
        } catch {
          return json(env, origin, { options: [], headcount: 0, topN: 2 });
        }
      }

      if (request.method === 'GET') {
        const entries = await loadEntries(env, month);
        return json(env, origin, { entries: entries.map(publicView), total: totalMinutes(entries) });
      }

      if (request.method === 'POST' || request.method === 'PUT') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json(env, origin, { error: 'errBadJson' }, 400);
        }
        const id = String(body.id ?? '').trim();
        const who = String(body.who ?? '');
        const minutes = Number(body.minutes);
        const talkIn = (body.talk ?? {}) as { zh?: string; en?: string };
        const foodIn = (body.food ?? {}) as { zh?: string; en?: string };
        const tz = String(talkIn.zh ?? '').trim();
        const te = String(talkIn.en ?? '').trim();
        const fz = String(foodIn.zh ?? '').trim();
        const fe = String(foodIn.en ?? '').trim();
        if (tz.length + te.length > MAX_CHARS || fz.length + fe.length > MAX_CHARS) {
          return json(env, origin, { error: 'errTooLong' }, 400);
        }

        const entries = await loadEntries(env, month);
        const idHash = await hashId(id);
        const adminHash = await hashId(ADMIN_ID);

        if (request.method === 'POST') {
          const fieldErr = checkFields(id, who, minutes, fz || fe);
          if (fieldErr) return json(env, origin, { error: fieldErr }, 400);
          const audience = minutes === 0 && !isAdminId(id);
          if (audience && (tz || te)) return json(env, origin, { error: 'errAudienceTalk' }, 400);
          if (!audience && !tz && !te) return json(env, origin, { error: 'errTalkEmpty' }, 400);
          const ruleErr = checkNew(entries, idHash, minutes, id);
          if (ruleErr) return json(env, origin, { error: ruleErr }, 409);
          const talkField = await mergeField(env, { zh: '', en: '' }, { zh: 'human', en: 'human' }, tz, te, 'talk', !audience);
          const foodField = await mergeField(env, { zh: '', en: '' }, { zh: 'human', en: 'human' }, fz, fe, 'food', true);
          const entry: StoredEntry = {
            idHash,
            who: who.trim(),
            minutes,
            talk: { zh: talkField.zh, en: talkField.en },
            talkBy: { zh: talkField.byZh, en: talkField.byEn },
            food: { zh: foodField.zh, en: foodField.en },
            foodBy: { zh: foodField.byZh, en: foodField.byEn },
            audience,
            createdAt: new Date().toISOString(),
          };
          entries.push(entry);
          await env.SALON_KV.put(`m:${month}`, JSON.stringify(entries));
          if (idHash !== adminHash) await env.SALON_KV.put(`tallyDirty:${month}`, '1');
          return json(env, origin, { entry: publicView(entry), total: totalMinutes(entries) }, 201);
        }

        const idx = entries.findIndex((e) => e.idHash === idHash);
        if (idx === -1) return json(env, origin, { error: 'errIdUnknown' }, 404);
        const current = entries[idx];
        const nextWho = body.who === undefined ? current.who : String(body.who);
        const nextMinutes = body.minutes === undefined ? current.minutes : Number(body.minutes);
        const fieldErr = checkFields(
          id,
          nextWho,
          nextMinutes,
          fz || fe || current.food.zh || current.food.en,
        );
        if (fieldErr) return json(env, origin, { error: fieldErr }, 400);
        if (nextMinutes > 0 && !tz && !te && !current.talk.zh && !current.talk.en) {
          return json(env, origin, { error: 'errTalkEmpty' }, 400);
        }
        const ruleErr = checkEdit(entries, idHash, nextMinutes, id);
        if (ruleErr) return json(env, origin, { error: ruleErr }, 409);
        const nextAudience = nextMinutes === 0 && !isAdminId(id);
        if (nextAudience && (tz || te)) return json(env, origin, { error: 'errAudienceTalk' }, 400);
        if (!nextAudience && !tz && !te && !current.talk.zh && !current.talk.en) {
          return json(env, origin, { error: 'errTalkEmpty' }, 400);
        }
        const talkField = await mergeField(
          env,
          current.talk,
          current.talkBy ?? { zh: 'human', en: 'human' },
          tz,
          te,
          'talk',
          !nextAudience,
        );
        const foodField = await mergeField(
          env,
          current.food,
          current.foodBy ?? { zh: 'human', en: 'human' },
          fz,
          fe,
          'food',
          true,
        );
        const entry: StoredEntry = {
          ...current,
          who: nextWho.trim(),
          minutes: nextMinutes,
          talk: { zh: talkField.zh, en: talkField.en },
          talkBy: { zh: talkField.byZh, en: talkField.byEn },
          food: { zh: foodField.zh, en: foodField.en },
          foodBy: { zh: foodField.byZh, en: foodField.byEn },
          audience: nextAudience,
        };
        entries[idx] = entry;
        await env.SALON_KV.put(`m:${month}`, JSON.stringify(entries));
        // 只有食物或身份（决定票基数）变了才需要重算；改讲题/分钟数不动榜
        const tallyChanged =
          idHash !== adminHash &&
          (entry.food.zh !== current.food.zh ||
            entry.food.en !== current.food.en ||
            !!entry.audience !== !!current.audience);
        if (tallyChanged) await env.SALON_KV.put(`tallyDirty:${month}`, '1');
        return json(env, origin, { entry: publicView(entry), total: totalMinutes(entries) });
      }
    }

    if (parts[0] === 'admin' && parts[1] === 'translate' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('X-Admin-Key') !== env.ADMIN_KEY) {
        return json(env, origin, { error: 'errAdmin' }, 403);
      }
      const body = (await request.json()) as {
        text: string;
        from: 'zh' | 'en';
        to: 'zh' | 'en';
        kind?: 'talk' | 'food' | 'generic';
      };
      const translation = await translate(
        env,
        String(body.text ?? ''),
        body.from,
        body.to,
        body.kind ?? 'generic',
      );
      return json(env, origin, { translation });
    }

    if (parts[0] === 'admin' && MONTH_RE.test(parts[1] ?? '')) {
      if (!env.ADMIN_KEY || request.headers.get('X-Admin-Key') !== env.ADMIN_KEY) {
        return json(env, origin, { error: 'errAdmin' }, 403);
      }
      const month = parts[1];
      if (request.method === 'GET') {
        const entries = await loadEntries(env, month);
        return json(env, origin, { entries });
      }
      const body = (await request.json()) as {
        action: 'patch' | 'delete';
        idHash: string;
        patch?: Partial<Pick<StoredEntry, 'who' | 'minutes' | 'talk' | 'food'>>;
      };
      const entries = await loadEntries(env, month);
      const idx = entries.findIndex((e) => e.idHash === body.idHash);
      if (idx === -1) return json(env, origin, { error: 'errIdUnknown' }, 404);
      if (body.action === 'delete') {
        entries.splice(idx, 1);
      } else {
        entries[idx] = { ...entries[idx], ...body.patch };
      }
      await env.SALON_KV.put(`m:${month}`, JSON.stringify(entries));
      return json(env, origin, { entries: entries.map(publicView), total: totalMinutes(entries) });
    }

    return json(env, origin, { error: 'errNotFound' }, 404);
  },
};