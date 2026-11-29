// 每天生成「7 条候选选题 + 3 条热点」，写入 daily/latest.json
// 生成优先级：LLM_API_KEY（自定义大模型）> GITHUB_TOKEN（GitHub Models）> 规则版
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../daily/latest.json');
const DIAG_OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../daily/last-run.json');
const DIAG = [];
const QUERIES = [
  { q: 'AI漫剧', track: 'A' },
  { q: 'AI短剧 成本', track: 'A' },
  { q: '一人公司', track: 'B' },
  { q: '手搓经济', track: 'B' },
  { q: 'AI 创业 副业', track: 'B' }
];
const FEEDS = [
  { url: 'https://36kr.com/feed', name: '36氪' },
  { url: 'https://www.tmtpost.com/rss.xml', name: '钛媒体' }
];
const KEYWORDS = {
  A: ['漫剧', 'AI短剧', 'AI 短剧', '短剧', 'AI剧', '仿真人'],
  B: ['一人公司', 'OPC', '手搓', '独立开发', '副业', '创业']
};
const JUNK = ['更新至', '第几集', '免费看', '在线观看', '大结局', '抢先看', '资源', '下载'];

function bjNow() {
  const now = new Date();
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const date = `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}`;
  const generatedAt = `${date}T${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:00+08:00`;
  return { date, generatedAt };
}

function decode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseItems(xml, fallbackSource) {
  const items = [];
  const blocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  for (const b of blocks) {
    const title = decode((b.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
    const pub = decode((b.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '');
    const source = decode((b.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || '') || fallbackSource || 'Google News';
    if (!title) continue;
    const t = new Date(pub);
    items.push({ title, source, time: isNaN(t.getTime()) ? 0 : t.getTime() });
  }
  return items;
}

async function fetchText(url, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; xuanti-daily/1.0)' }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      if (!text || text.length < 200) throw new Error('返回内容为空');
      return text;
    } catch (e) {
      lastErr = e;
      if (i + 1 < tries) await new Promise((r) => setTimeout(r, 2500));
    }
  }
  throw lastErr;
}

async function fetchFeed(query, track) {
  const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(query) +
    '&hl=zh-CN&gl=CN&ceid=CN:zh-Hans';
  return parseItems(await fetchText(url)).map((it) => ({ ...it, track }));
}

function trackOf(title) {
  for (const k of KEYWORDS.A) if (title.includes(k)) return 'A';
  for (const k of KEYWORDS.B) if (title.includes(k)) return 'B';
  return '';
}

async function fetchGenericFeed(feed) {
  const items = parseItems(await fetchText(feed.url), feed.name);
  return items
    .map((it) => ({ ...it, track: trackOf(it.title) }))
    .filter((it) => it.track);
}

const norm = (s) => s.replace(/\s*-\s*[^-]{1,20}$/, '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 40);
const hash = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.codePointAt(0)) % 100000; return h; };
const pick = (arr, seed) => arr[seed % arr.length];

function cleanHeadline(t) {
  return t
    .replace(/^【[^】]{1,20}】/, '')
    .replace(/\s*[-_|]\s*(新浪|网易|搜狐|腾讯|凤凰|微博|头条|百家号|东方财富).*$/, '')
    .replace(/\s*-\s*[^-]{1,20}$/, '')
    .replace(/[#＃][^#＃]{1,30}[#＃]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function usable(title) {
  const t = cleanHeadline(title);
  if (t.length < 10 || t.length > 52) return '';
  if (JUNK.some((j) => t.includes(j))) return '';
  return t;
}

async function collect() {
  const pool = [];
  const seen = new Set();
  const add = (items) => {
    for (const it of items) {
      const key = norm(it.title);
      if (!key || !it.track || seen.has(key)) continue;
      const headline = usable(it.title);
      if (!headline) continue;
      seen.add(key);
      pool.push({ ...it, headline });
    }
  };
  for (const { q, track } of QUERIES) {
    try { add(await fetchFeed(q, track)); }
    catch (e) { console.error('Google 抓取失败', q, e.message); DIAG.push('google:' + q + ' ' + e.message); }
  }
  for (const f of FEEDS) {
    try { add(await fetchGenericFeed(f)); }
    catch (e) { console.error('抓取失败', f.name, e.message); DIAG.push('feed:' + f.name + ' ' + e.message); }
  }
  console.log(`共抓到 ${pool.length} 条候选`);
  DIAG.push('pool=' + pool.length);
  const cutoff = Date.now() - 96 * 3600 * 1000;
  const fresh = pool.filter((x) => x.time >= cutoff).sort((a, b) => b.time - a.time);
  return (fresh.length >= 10 ? fresh : pool.sort((a, b) => b.time - a.time)).slice(0, 30);
}

const ANGLE = [
  { re: /成本|价格|报价|分钟|万元|毛利|利润|预算/, angle: '成本到底差在哪' },
  { re: /政策|补贴|支持|试点|方案|通知|社区|园区/, angle: '政策里能拿到什么' },
  { re: /平台|规则|新规|整治|下架|分成|付费|留存/, angle: '规则变了谁受影响' },
  { re: /融资|营收|市场|规模|用户|增长|亿/, angle: '数字背后的机会' },
  { re: /工具|模型|上线|发布|开源|智能体/, angle: '工具能替掉哪一步' }
];

function angleOf(text) {
  for (const a of ANGLE) if (a.re.test(text)) return a.angle;
  return '这件事的关键在哪';
}

function ruleBased(pool) {
  const hot = [];
  const need = ['A', 'B', 'A'];
  for (const want of need) {
    const it = pool.find((p) => !hot.includes(p) && p.track === want);
    if (it) hot.push(it);
  }
  const rest = pool.filter((p) => !hot.includes(p));
  const A = rest.filter((p) => p.track === 'A');
  const B = rest.filter((p) => p.track === 'B');
  const picked = [];
  while (picked.length < 7 && (A.length || B.length)) {
    const wantA = picked.filter((p) => p.track === 'A').length < 4 || !B.length;
    const it = wantA ? (A.shift() || B.shift()) : (B.shift() || A.shift());
    if (it) picked.push(it);
  }
  const topics = picked.map((it, idx) => {
    const seed = hash(it.headline + idx);
    const base = 3;
    const scores = {
      market: Math.min(5, base + (/\d/.test(it.headline) ? 1 : 0) + (idx < 3 ? 1 : 0)),
      fit: Math.min(5, base + (it.track === 'A' ? 1 : 0) + (idx % 2)),
      cost: Math.min(5, base + (/成本|价格|工具|开源/.test(it.headline) ? 1 : 0) + (seed % 2)),
      potential: Math.min(5, base + (it.time > Date.now() - 24 * 3600 * 1000 ? 1 : 0) + (idx < 2 ? 1 : 0)),
      durable: Math.min(5, base + (/政策|平台|规则/.test(it.headline) ? 1 : 0))
    };
    return {
      track: it.track,
      format: it.track === 'A' ? 'video' : 'article',
      title: it.headline,
      audience: it.track === 'A' ? '做 AI 漫剧的个人与中小团队' : '想低成本起步的个体创业者',
      scores,
      note: `${angleOf(it.headline)} · 来源：${it.source} · ${new Date(it.time).toISOString().slice(5, 10)}，发布前请人工判断`
    };
  });
  const hotOut = hot.map((it) => ({
    track: it.track,
    source: it.source,
    title: it.headline,
    heat: 4,
    note: angleOf(it.headline)
  }));
  return { hot: hotOut, topics };
}

function buildPrompt(pool) {
  const list = pool.slice(0, 24).map((x, i) => `${i + 1}. [${x.track === 'A' ? 'AI漫剧' : '创业'}] ${x.headline}（${x.source}）`).join('\n');
  const sys = '你是中文内容选题编辑，服务两个赛道：A=AI漫剧/短剧，B=创业/一人公司。你只输出 JSON，不写解释。';
  const user = `以下是我今天抓到的真实头条：\n${list}\n\n基于这些头条，输出 JSON：{"hot":[3条],"topics":[7条]}。\n\n要求：\n1. hot 3 条：至少 1 条 B 赛道；每条含 track(A/B)、source(只能用上面出现的来源名)、title、heat(1-5)、note(一句判断，说清为什么值得做)。\n2. topics 7 条：4 条 A + 3 条 B；每条含 track、format(video/article)、title、audience(具体是谁)、note(说明依据，只引用上面出现的事实)、scores(market/fit/cost/potential/durable，1-5)。\n3. title 必须具体、可拍，不超过 30 个字，不要用「震惊、暴涨、速看、必看」这类词，也不要把新闻原句整段搬过来。\n4. 不许编造上面没有的数字、来源或事件。\n只输出 JSON。`;
  return { sys, user };
}

async function aiGenerate(pool, { base, model, key }) {
  const { sys, user } = buildPrompt(pool);
  const res = await fetch(base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key,
      Accept: 'application/json'
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      temperature: 0.6
    }),
    signal: AbortSignal.timeout(90000)
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch (e) {}
    throw new Error('AI ' + res.status + ' ' + detail);
  }
  const data = await res.json();
  let text = data.choices[0].message.content.trim();
  text = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const parsed = JSON.parse(text);
  const hot = (parsed.hot || []).slice(0, 3).map((h) => ({
    track: h.track === 'B' ? 'B' : 'A',
    source: String(h.source || 'Google News').slice(0, 40),
    title: String(h.title || '').slice(0, 60),
    heat: Math.min(5, Math.max(1, Math.round(Number(h.heat) || 4))),
    note: String(h.note || '').slice(0, 120)
  })).filter((h) => h.title);
  const topics = (parsed.topics || []).slice(0, 7).map((t) => {
    const track = t.track === 'B' ? 'B' : 'A';
    const s = t.scores || {};
    const sc = (v) => Math.min(5, Math.max(1, Math.round(Number(v) || 3)));
    return {
      track,
      format: t.format === 'article' || t.format === 'video' ? t.format : (track === 'A' ? 'video' : 'article'),
      title: String(t.title || '').slice(0, 60),
      audience: String(t.audience || '').slice(0, 60),
      note: String(t.note || '').slice(0, 160),
      scores: { market: sc(s.market), fit: sc(s.fit), cost: sc(s.cost), potential: sc(s.potential), durable: sc(s.durable) }
    };
  }).filter((t) => t.title);
  if (hot.length < 3 || topics.length < 7) throw new Error('AI 返回条数不足');
  return { hot, topics };
}

async function tryAI(pool) {
  if (process.env.LLM_API_KEY) {
    try {
      const r = await aiGenerate(pool, {
        base: process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1',
        model: process.env.LLM_MODEL || 'deepseek-chat',
        key: process.env.LLM_API_KEY
      });
      return { ...r, engine: 'llm' };
    } catch (e) { console.error('自定义模型失败：', e.message); DIAG.push('llm: ' + e.message); }
  }
  if (process.env.GITHUB_TOKEN) {
    const models = [process.env.GH_MODEL || 'openai/gpt-4o-mini', 'openai/gpt-4.1-mini', 'openai/gpt-4o'];
    for (const model of models) {
      try {
        const r = await aiGenerate(pool, { base: 'https://models.github.ai/inference', model, key: process.env.GITHUB_TOKEN });
        return { ...r, engine: 'github-models:' + model };
      } catch (e) { console.error('GitHub Models 失败', model, e.message); DIAG.push(model + ': ' + e.message); }
    }
  }
  return null;
}

async function saveDiag(date, engine, poolCount) {
  try {
    await mkdir(dirname(DIAG_OUT), { recursive: true });
    await writeFile(DIAG_OUT, JSON.stringify({
      date, engine, pool: poolCount, errors: DIAG, at: new Date().toISOString()
    }, null, 2) + '\n', 'utf8');
  } catch (e) { console.error('写诊断失败', e.message); }
}

async function main() {
  const { date, generatedAt } = bjNow();
  let existing = null;
  try { existing = JSON.parse(await readFile(OUT, 'utf8')); } catch (e) { /* 首次运行没有文件 */ }
  const hasToday = existing && existing.date === date && Array.isArray(existing.topics) && existing.topics.length === 7;
  if (!process.env.FORCE && hasToday) {
    console.log(`今天（${date}）已生成过，跳过，保留现有内容`);
    await saveDiag(date, 'skip', 0);
    return;
  }
  const pool = await collect();
  if (pool.length < 10) throw new Error(`只抓到 ${pool.length} 条，不足 10 条，保留上一版`);
  let result = await tryAI(pool);
  let engine = result ? result.engine : 'rss';
  if (!result) {
    if (hasToday && !process.env.ALLOW_RULE_OVERWRITE) {
      console.log('大模型不可用，保留当天已有内容，不覆盖');
      await saveDiag(date, 'kept', pool.length);
      return;
    }
    result = ruleBased(pool);
  }
  const out = { date, generatedAt, mode: 'cloud', engine, hot: result.hot, topics: result.topics };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`已生成 ${date}：${out.hot.length} 热点 / ${out.topics.length} 选题（${engine}）`);
  out.topics.forEach((t) => console.log('- ' + t.title));
  await saveDiag(date, engine, pool.length);
}

main().catch((e) => { console.error(e); process.exit(1); });
