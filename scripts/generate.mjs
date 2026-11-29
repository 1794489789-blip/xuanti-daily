// 每天生成「7 条候选选题 + 3 条热点」，写入 daily/latest.json
// 数据来源：Google News RSS + 36氪/钛媒体 RSS（真实标题与来源）；若配置了 LLM_API_KEY，则用大模型加工成选题
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../daily/latest.json');
const QUERIES = [
  { q: 'AI漫剧', track: 'A' },
  { q: 'AI短剧 成本', track: 'A' },
  { q: '一人公司', track: 'B' },
  { q: '手搓经济', track: 'B' },
  { q: 'AI 创业 副业', track: 'B' }
];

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

const FEEDS = [
  { url: 'https://36kr.com/feed', name: '36氪' },
  { url: 'https://www.tmtpost.com/rss.xml', name: '钛媒体' }
];
const KEYWORDS = {
  A: ['漫剧', 'AI短剧', 'AI 短剧', '短剧', 'AI剧', '仿真人'],
  B: ['一人公司', 'OPC', '手搓', '独立开发', '副业', '创业']
};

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

async function collect() {
  const pool = [];
  const seen = new Set();
  const add = (items) => {
    for (const it of items) {
      const key = norm(it.title);
      if (!key || !it.track || seen.has(key)) continue;
      seen.add(key);
      pool.push({ ...it, headline: it.title.replace(/\s+-\s+[^-]{1,24}$/, '').trim() });
    }
  };
  for (const { q, track } of QUERIES) {
    try { add(await fetchFeed(q, track)); }
    catch (e) { console.error('Google 抓取失败', q, e.message); }
  }
  for (const f of FEEDS) {
    try { add(await fetchGenericFeed(f)); }
    catch (e) { console.error('抓取失败', f.name, e.message); }
  }
  console.log(`共抓到 ${pool.length} 条候选`);
  const cutoff = Date.now() - 96 * 3600 * 1000;
  const fresh = pool.filter((x) => x.time >= cutoff).sort((a, b) => b.time - a.time);
  return (fresh.length >= 10 ? fresh : pool.sort((a, b) => b.time - a.time)).slice(0, 30);
}

function ruleBased(pool) {
  const hot = [];
  for (const it of pool) {
    if (hot.length >= 3) break;
    if (hot.some((h) => h.track === it.track) && pool.filter((p) => p.track !== it.track).length) {
      // 尽量让 3 条热点覆盖两条赛道
      const hasOther = hot.some((h) => h.track !== it.track);
      if (!hasOther && hot.length === 2) continue;
    }
    hot.push(it);
  }
  const rest = pool.filter((p) => !hot.includes(p));
  const A = rest.filter((p) => p.track === 'A');
  const B = rest.filter((p) => p.track === 'B');
  const tpl = {
    A: ['拆解｜{t}', '从业者视角：{t}', '{t}：成本、周期、变现拆一遍', '{t}，普通人能抄哪一步'],
    B: ['一个人能做吗？{t}', '拆解｜{t}', '{t}，普通人能抄哪一步', '把「{t}」拆成可执行的三步']
  };
  const picked = [];
  let i = 0;
  while (picked.length < 7 && (A.length || B.length)) {
    const src = i % 2 === 0 ? A : B;
    const fallback = i % 2 === 0 ? B : A;
    const it = src.shift() || fallback.shift();
    if (it) picked.push(it);
    i++;
  }
  const topics = picked.map((it) => {
    const seed = hash(it.headline);
    const scores = {
      market: 3 + (seed % 3),
      fit: 3 + ((seed >> 2) % 3),
      cost: 3 + ((seed >> 3) % 3),
      potential: 3 + ((seed >> 4) % 3),
      durable: 3 + ((seed >> 5) % 2)
    };
    return {
      track: it.track,
      format: it.track === 'A' ? 'video' : 'article',
      title: pick(tpl[it.track], seed).replace('{t}', it.headline),
      audience: it.track === 'A' ? '想做 AI 漫剧的个人与中小团队' : '想低成本起步的个体创业者',
      scores,
      note: `自动生成 · 来源：${it.source} · ${new Date(it.time).toISOString().slice(0, 10)}，发布前请人工判断`
    };
  });
  const hotOut = hot.map((it) => ({
    track: it.track,
    source: it.source,
    title: it.headline,
    heat: 4,
    note: '自动抓取的热点，建议先判断能不能复制'
  }));
  return { hot: hotOut, topics };
}

async function llmBased(pool) {
  const base = (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '');
  const model = process.env.LLM_MODEL || 'deepseek-chat';
  const list = pool.slice(0, 24).map((x, i) => `${i + 1}. [${x.track === 'A' ? 'AI漫剧' : '创业'}] ${x.headline}（${x.source}）`).join('\n');
  const sys = '你是中文内容选题编辑，服务两个赛道：A=AI漫剧，B=创业/一人公司。只输出 JSON，不要解释。';
  const user = `以下是我今天抓到的真实头条：\n${list}\n\n请基于这些头条，输出 JSON：{"hot":[3条],"topics":[7条]}。\nhot 每条含 track(A/B)、source(网页来源)、title、heat(1-5)、note(一句话判断，别夸大)。\n一起要 7 条 topics，A/B 都要有；每条含 track、format(video/article)、title(具体可拍)、audience、note(说明依据并且只引用上面出现的来源)、scores(market/fit/cost/potential/durable，1-5)。\n不要编造上面没有的数据和来源，不要用「震惊/暴涨」这类夸张词。`;
  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.LLM_API_KEY },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      response_format: { type: 'json_object' },
      temperature: 0.7
    }),
    signal: AbortSignal.timeout(90000)
  });
  if (!res.ok) throw new Error('LLM ' + res.status);
  const data = await res.json();
  const parsed = JSON.parse(data.choices[0].message.content);
  const hot = (parsed.hot || []).slice(0, 3).map((h) => ({
    track: h.track === 'B' ? 'B' : 'A',
    source: String(h.source || 'Google News').slice(0, 40),
    title: String(h.title || '').slice(0, 120),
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
      title: String(t.title || '').slice(0, 120),
      audience: String(t.audience || '').slice(0, 60),
      note: String(t.note || '').slice(0, 160),
      scores: { market: sc(s.market), fit: sc(s.fit), cost: sc(s.cost), potential: sc(s.potential), durable: sc(s.durable) }
    };
  }).filter((t) => t.title);
  if (hot.length < 3 || topics.length < 7) throw new Error('LLM 返回条数不足');
  return { hot, topics };
}

async function main() {
  const { date, generatedAt } = bjNow();
  if (!process.env.FORCE) {
    try {
      const cur = JSON.parse(await readFile(OUT, 'utf8'));
      if (cur.date === date && cur.topics && cur.topics.length === 7) {
        console.log(`今天（${date}）已生成过，跳过，保留现有内容`);
        return;
      }
    } catch (e) { /* 文件不存在时继续生成 */ }
  }
  const pool = await collect();
  if (pool.length < 10) throw new Error(`只抓到 ${pool.length} 条，不足 10 条，保留上一版`);
  let result;
  let engine = 'rss';
  if (process.env.LLM_API_KEY) {
    try { result = await llmBased(pool); engine = 'llm'; }
    catch (e) { console.error('大模型生成失败，改用规则版：', e.message); }
  }
  if (!result) result = ruleBased(pool);
  const out = { date, generatedAt, mode: 'cloud', engine, hot: result.hot, topics: result.topics };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`已生成 ${date}：${out.hot.length} 热点 / ${out.topics.length} 选题（${engine}）`);
  out.hot.forEach((h) => console.log('- ' + h.title));
}

main().catch((e) => { console.error(e); process.exit(1); });
