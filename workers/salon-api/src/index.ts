import { checkFields, checkNew, checkEdit, hashId, totalMinutes, isAdminId, ADMIN_ID, detectLang } from '../../../src/lib/salon';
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

async function computeTally(env: Env, month: string) {
  const entries = await loadEntries(env, month);
  const adminHash = await hashId(ADMIN_ID);
  const counted = entries.filter((e) => e.idHash !== adminHash);
  const topN = counted.length >= 10 ? 3 : 2;

  // 1) Qwen 拆项 + 正餐分类（失败回退正则切分、全部视为正餐）
  const foods = counted
    .map((e, i) => ({ i, text: e.food.zh || e.food.en || '' }))
    .filter((f) => f.text);
  let itemized: { i: number; items: { name: string; main: boolean }[] }[] = [];
  if (foods.length) {
    try {
      const r = (await env.AI.run(env.TRANSLATE_MODEL as keyof AiModels, {
        messages: [
          {
            role: 'system',
            content:
              'You extract discrete menu items from group-lunch food requests. Input: JSON array of {i, text}. Split compound requests (e.g. 咖啡汉堡) into separate items. Classify each item: main=true for staple/main dishes (正餐), main=false for drinks, desserts and snacks. Output ONLY JSON: [{"i": number, "items": [{"name": short item name, "main": boolean}]}]. Keep every input i.',
          },
          { role: 'user', content: JSON.stringify(foods) },
        ],
        max_tokens: 2048,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
      })) as { response?: string; choices?: { message?: { content?: string } }[] };
      const out = (r.response ?? r.choices?.[0]?.message?.content ?? '').trim();
      const parsed = JSON.parse(
        out.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''),
      ) as typeof itemized;
      if (Array.isArray(parsed)) itemized = parsed;
    } catch {
      // fallback below
    }
  }
  const splitRe = /[、，,;；/]|或者|\bor\b/i;
  const perEntry = counted.map((e, i) => {
    const found = itemized.find((x) => x.i === i);
    const items =
      found && Array.isArray(found.items) && found.items.length
        ? found.items
        : (e.food.zh || e.food.en || '')
            .split(splitRe)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((name) => ({ name, main: true }));
    return { e, items };
  });

  // 2) 单项票 = clamp(B/n, B/5, B/2)；总和可超/欠 B
  const votes = new Map<string, number>();
  const mainOf = new Map<string, boolean>();
  for (const { e, items } of perEntry) {
    if (!items.length) continue;
    const isAud = e.audience ?? (e.minutes === 0 && !e.talk.zh && !e.talk.en);
    const B = isAud ? 5 : 50;
    const share = Math.min(B / 2, Math.max(B / 5, B / items.length));
    for (const it of items) {
      votes.set(it.name, (votes.get(it.name) ?? 0) + share);
      mainOf.set(it.name, (mainOf.get(it.name) ?? false) || !!it.main);
    }
  }

  // 3) 同义/跨语言聚类后只排正餐
  const raw = [...votes.keys()];
  let groups: { name: string; members: string[] }[] = raw.map((r) => ({ name: r, members: [r] }));
  if (raw.length > 1) {
    try {
      const r = (await env.AI.run(env.TRANSLATE_MODEL as keyof AiModels, {
        messages: [
          {
            role: 'system',
            content:
              'You normalize menu options for a group lunch vote. Given a JSON array of raw option strings (Chinese and/or English), group strings that refer to the same dish or restaurant into clusters. Output ONLY JSON: [{"name": canonical short name (prefer Chinese if any member is Chinese, else English), "members": [raw strings]}]. Every input string must appear in exactly one cluster. Do not merge distinct dishes.',
          },
          { role: 'user', content: JSON.stringify(raw) },
        ],
        max_tokens: 2048,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
      })) as { response?: string; choices?: { message?: { content?: string } }[] };
      const out = (r.response ?? r.choices?.[0]?.message?.content ?? '').trim();
      const parsed = JSON.parse(
        out.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''),
      ) as { name: string; members: string[] }[];
      const seen = new Set<string>();
      const valid =
        Array.isArray(parsed) &&
        parsed.every(
          (g) =>
            Array.isArray(g.members) &&
            g.members.every((m) => votes.has(m) && !seen.has(m) && (seen.add(m), true)),
        );
      if (valid && seen.size === raw.length) groups = parsed;
    } catch {
      // exact-match groups
    }
  }
  const scored = groups
    .map((g) => ({
      name: g.name,
      main: g.members.some((m) => mainOf.get(m)),
      score: g.members.reduce((s, m) => s + (votes.get(m) ?? 0), 0),
    }))
    .filter((g) => g.main)
    .sort((a, b) => b.score - a.score);

  // 4) 榜名双语：非浏览语言侧 AI 翻译并标注
  const options = [];
  for (const t of scored.slice(0, topN)) {
    if (detectLang(t.name) === 'zh') {
      options.push({
        nameZh: t.name,
        nameEn: await translate(env, t.name, 'zh', 'en', 'food'),
        byZh: 'human',
        byEn: 'ai',
      });
    } else {
      options.push({
        nameEn: t.name,
        nameZh: await translate(env, t.name, 'en', 'zh', 'food'),
        byEn: 'human',
        byZh: 'ai',
      });
    }
  }
  return { options, headcount: counted.length, topN };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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
            options: { nameZh: string; nameEn: string; byZh: string; byEn: string }[];
            headcount: number;
            topN: number;
          });
          if (!cached) {
            cached = await computeTally(env, month);
            await env.SALON_KV.put(`tally:${month}`, JSON.stringify(cached));
            await env.SALON_KV.delete(`tallyDirty:${month}`);
          }
          return json(env, origin, {
            options: cached.options.map((o) => ({
              name: lang === 'zh' ? o.nameZh : o.nameEn,
              by: lang === 'zh' ? o.byZh : o.byEn,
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
          await env.SALON_KV.put(`tallyDirty:${month}`, '1');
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
        await env.SALON_KV.put(`tallyDirty:${month}`, '1');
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