// Gemini AI: majibu ya maandishi na sticker. API key iko kwenye Railway Variables (GEMINI_API_KEY), si kwenye app.
// Model hazijafungwa kwenye msimbo: server inauliza Google orodha ya model zinazopatikana na kuchagua mpya zaidi.
const API = 'https://generativelanguage.googleapis.com/v1beta/models';
const key = () => process.env.GEMINI_API_KEY;
const clean = m => String(m || '').split(key() || '\u0000').join('***').slice(0, 240);

async function call(model, body, ms) {
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(API + '/' + model + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key() },
      body: JSON.stringify(body),
      signal: ac.signal
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(clean((d.error && d.error.message) || ('Gemini ' + r.status))); e.status = r.status; e.model = model; throw e; }
    return d;
  } finally { clearTimeout(tm); }
}
const parts = d => (d && d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [];

// ---- ugunduzi wa model ----
const ver = n => { const m = /gemini-(\d+(?:\.\d+)?)/.exec(n); return m ? parseFloat(m[1]) : 0; };
const BAD = /image|tts|live|audio|embed|aqa|imagen|veo|robot|computer|learn|research|gemma|exp|thinking|vision/i;
const names = ms => ms.filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => String(m.name).replace(/^models\//, '')).filter(n => /^gemini-/.test(n));
function pickText(ms) {
  return names(ms).filter(n => /flash/.test(n) && !BAD.test(n))
    .sort((a, b) => ver(b) - ver(a) || (/lite/.test(a) ? 1 : 0) - (/lite/.test(b) ? 1 : 0) || (/preview/.test(a) ? 1 : 0) - (/preview/.test(b) ? 1 : 0) || a.length - b.length);
}
function pickImage(ms) {
  return names(ms).filter(n => /image/.test(n) && !/live|tts|audio|embed/i.test(n))
    .sort((a, b) => ver(b) - ver(a) || (/preview/.test(a) ? 1 : 0) - (/preview/.test(b) ? 1 : 0) || a.length - b.length);
}
async function listModels() {
  const out = []; let tok = '';
  for (let i = 0; i < 5; i++) {
    const r = await fetch(API + '?pageSize=200' + (tok ? '&pageToken=' + encodeURIComponent(tok) : ''), { headers: { 'x-goog-api-key': key() } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(clean((d.error && d.error.message) || ('Gemini ' + r.status))); e.status = r.status; throw e; }
    (d.models || []).forEach(m => out.push(m));
    tok = d.nextPageToken; if (!tok) break;
  }
  return out;
}
let mc = { t: 0, text: [], image: [] };
async function discover(force) {
  if (!force && mc.t && Date.now() - mc.t < 6 * 3600e3) return mc;
  try { const ms = await listModels(); mc = { t: Date.now(), text: pickText(ms), image: pickImage(ms) }; }
  catch (e) { if (e.status === 400 || e.status === 403) throw e; mc = { t: Date.now() - 5 * 3600e3, text: mc.text, image: mc.image }; } // jaribu tena baada ya saa 1
  return mc;
}
const uniq = a => [...new Set(a.filter(Boolean))];
const textList = d => uniq([process.env.GEMINI_MODEL, ...d.text.slice(0, 3), 'gemini-flash-latest']);
const imageList = d => uniq([process.env.GEMINI_IMAGE_MODEL, ...d.image.slice(0, 3), 'gemini-2.5-flash-image']);
// Jaribu model moja baada ya nyingine; 404 = model haipo, endelea. Ripoti kosa la kwanza (lenye maana zaidi).
async function withModels(listFn, run) {
  for (let pass = 0; pass < 2; pass++) {
    const d = await discover(pass === 1);
    let first = null;
    for (const model of listFn(d)) {
      try { return await run(model); }
      catch (e) { if (e.status !== 404) throw e; first = first || e; }
    }
    if (pass === 1 && first) throw first;
  }
}

async function geminiChat(messages, lang) {
  const sys = 'Wewe ni Gemini, msaidizi rafiki ndani ya app ya mawasiliano SwiftChat. Jibu kwa lugha ambayo mtumiaji anaitumia ' +
    '(Kiswahili au Kiingereza; lugha ya app sasa ni ' + (lang === 'en' ? 'Kiingereza' : 'Kiswahili') + '). Jibu kwa ufupi na kwa lugha rahisi, ' +
    'sentensi chache. Usitoe maelekezo ya kudhuru watu.';
  const d = await withModels(textList, model => {
    const gc = { maxOutputTokens: 1024, temperature: 0.7 };
    if (/2\.5/.test(model)) gc.thinkingConfig = { thinkingBudget: 0 };
    return call(model, {
      systemInstruction: { parts: [{ text: sys }] },
      contents: messages.map(m => ({ role: m.r === 'a' ? 'model' : 'user', parts: [{ text: m.t }] })),
      generationConfig: gc
    }, 40000);
  });
  const text = parts(d).map(p => p.text || '').join('').trim();
  if (!text) { const e = new Error('blocked'); e.code = 'blocked'; throw e; }
  return text.slice(0, 3000);
}

async function geminiSticker(prompt) {
  const p = String(prompt || '').trim().slice(0, 200);
  const text = 'Create a die-cut sticker illustration: ' + p + '. Style: cute, bold clean outlines, vibrant flat colors, ' +
    'single centered subject, thick white border around it, plain solid white background, no text unless it is requested.';
  const d = await withModels(imageList, model => call(model, {
    contents: [{ parts: [{ text }] }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
  }, 60000));
  const img = parts(d).find(x => x.inlineData || x.inline_data);
  const id = img && (img.inlineData || img.inline_data);
  if (!id || !id.data) { const e = new Error('blocked'); e.code = 'blocked'; throw e; }
  return { mime: id.mimeType || id.mime_type || 'image/png', data: id.data };
}

const LANGN = { en: 'English', sw: 'Swahili', fr: 'French', ar: 'Arabic', hi: 'Hindi', zh: 'Chinese (Simplified)', es: 'Spanish', pt: 'Portuguese', de: 'German', ru: 'Russian', tr: 'Turkish', so: 'Somali', rw: 'Kinyarwanda', zu: 'Zulu', am: 'Amharic', yo: 'Yoruba', ha: 'Hausa', it: 'Italian', ja: 'Japanese', ko: 'Korean', id: 'Indonesian' };
async function geminiTranslate(text, to) {
  const lang = LANGN[to];
  if (!lang) { const e = new Error('lugha'); e.code = 'lang'; throw e; }
  const sys = 'You are a translation engine. Translate the user message into ' + lang + '. Output ONLY the translation, with no quotes, notes or explanations. ' +
    'Keep emoji, names, numbers, links and line breaks. If the text is already in ' + lang + ', return it unchanged.';
  const d = await withModels(textList, model => {
    const gc = { maxOutputTokens: 1500, temperature: 0.2 };
    if (/2\.5/.test(model)) gc.thinkingConfig = { thinkingBudget: 0 };
    return call(model, { systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: 'user', parts: [{ text: String(text).slice(0, 2000) }] }], generationConfig: gc }, 30000);
  });
  const out = parts(d).map(p => p.text || '').join('').trim();
  if (!out) { const e = new Error('blocked'); e.code = 'blocked'; throw e; }
  return out.slice(0, 4000);
}

// ---- AI ya Hifadhi (Lovable AI Gateway au endpoint yoyote inayolingana na OpenAI) ----
// Njia rahisi: weka LOVABLE_API_KEY (funguo ya mradi wa Hifadhi kwenye Lovable) kwenye Railway. Inatosha kwa gumzo, tafsiri na sticker.
// Njia nyingine: HIFADHI_AI_URL (mf. https://.../v1/chat/completions) + HIFADHI_AI_KEY (au HIFADHI_API_KEY), na hiari
// HIFADHI_AI_MODEL, HIFADHI_AI_IMAGE_URL, HIFADHI_AI_IMAGE_MODEL.
const LOV = 'https://ai.gateway.lovable.dev/v1';
const hfKey = () => process.env.HIFADHI_AI_KEY || process.env.LOVABLE_API_KEY || (process.env.HIFADHI_AI_URL ? (process.env.HIFADHI_API_KEY || '') : '');
const hfUrl = () => process.env.HIFADHI_AI_URL || (hfKey() ? LOV + '/chat/completions' : '');
const hfOn = () => !!hfUrl();
const isLov = () => /lovable\.dev/i.test(hfUrl());
const hfModel = () => process.env.HIFADHI_AI_MODEL || (isLov() ? 'google/gemini-3.7-flash' : '');
const hfImgUrl = () => process.env.HIFADHI_AI_IMAGE_URL || (isLov() ? LOV + '/images/generations' : '');
const hfImgModel = () => process.env.HIFADHI_AI_IMAGE_MODEL || (isLov() ? 'openai/gpt-image-2' : '');
// ---- Kiini cha pamoja: OpenAI, Hifadhi/Lovable na endpoint yoyote inayolingana na OpenAI ----
const reasoning = m => /^(openai\/)?(gpt-[5-9]|o\d|chat-latest)/i.test(m || '');
async function oaiCall(cfg, url, body, ms) {
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), ms), k = cfg.key;
  try {
    const h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k };
    if (cfg.provider === 'hifadhi') { h['x-api-key'] = k; if (cfg.lov) h['Lovable-API-Key'] = k; }
    if (cfg.org) h['OpenAI-Organization'] = cfg.org;
    const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body), signal: ac.signal });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const m = String((d.error && (d.error.message || d.error)) || d.message || (cfg.provider + ' ' + r.status));
      const e = new Error((k ? m.split(k).join('***') : m).slice(0, 240)); e.status = r.status; e.provider = cfg.provider; throw e;
    }
    return d;
  } finally { clearTimeout(tm); }
}
async function oaiText(cfg, system, messages, max, temp) {
  const body = { messages: [{ role: 'system', content: system }].concat(messages.map(m => ({ role: m.r === 'a' ? 'assistant' : 'user', content: m.t }))) };
  if (cfg.model) body.model = cfg.model;
  // modeli za reasoning (gpt-5/6, o-series) hazikubali temperature na zinatumia max_completion_tokens (inajumuisha "kufikiri")
  if (reasoning(cfg.model)) body.max_completion_tokens = Math.max(max * 3, 2048); else { body.max_tokens = max; body.temperature = temp; }
  const d = await oaiCall(cfg, cfg.url, body, 60000);
  const c = d && d.choices && d.choices[0], t = c && c.message && c.message.content;
  const text = typeof t === 'string' ? t.trim() : (Array.isArray(t) ? t.map(x => x.text || '').join('').trim() : '');
  if (!text) {
    const e = new Error(c && c.finish_reason === 'length' ? 'jibu limekatwa (tokens zimeisha)' : 'blocked');
    if (!(c && c.finish_reason === 'length')) e.code = 'blocked';
    e.provider = cfg.provider; throw e;
  }
  return text;
}
// promptW = maelezo yenye mandharinyuma nyeupe; promptT = yenye mandharinyuma wazi (inajaribiwa kwanza ikiwa cfg.transparent)
async function oaiImage(cfg, promptW, promptT) {
  const url = cfg.imgUrl, model = cfg.imgModel;
  if (!url) { const e = new Error('noimg'); e.code = 'noimg'; throw e; }
  const chatStyle = /chat\/completions\/?$/.test(url), gimg = /gpt-image/i.test(model || '');
  const mkBody = prompt => {
    if (chatStyle) return { messages: [{ role: 'user', content: prompt }], modalities: ['image', 'text'], model };
    const b = { prompt, n: 1, size: '1024x1024' };
    if (model) b.model = model;
    if (!gimg) b.response_format = 'b64_json'; else if (cfg.quality) b.quality = cfg.quality;
    return b;
  };
  let d = null;
  if (cfg.transparent && gimg && !chatStyle) {
    try { d = await oaiCall(cfg, url, Object.assign(mkBody(promptT || promptW), { background: 'transparent', output_format: 'png' }), 120000); }
    catch (e) { if (e.status !== 400 && e.status !== 422) throw e; d = null; }   // mandharinyuma wazi haikubaliki: jaribu kawaida
  }
  if (!d) d = await oaiCall(cfg, url, mkBody(promptW), 120000);
  let b64 = '', link = '';
  if (chatStyle) { const im = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.images; const u = im && im[0] && im[0].image_url && im[0].image_url.url; if (u && /^data:image\//.test(u)) b64 = u.split(',')[1] || ''; else if (u) link = u; }
  else { const b = d && d.data && d.data[0]; if (b && b.b64_json) b64 = b.b64_json; else if (b && b.url) link = b.url; }
  if (b64) return { mime: 'image/png', data: b64 };
  if (link) {
    const r = await fetch(link); if (!r.ok) throw new Error('picha');
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 8 * 1024 * 1024) throw new Error('picha kubwa');
    return { mime: r.headers.get('content-type') || 'image/png', data: buf.toString('base64') };
  }
  const e = new Error('blocked'); e.code = 'blocked'; throw e;
}
// Hifadhi / Lovable
const cfgHf = () => ({ provider: 'hifadhi', key: hfKey(), url: hfUrl(), model: hfModel(), imgUrl: hfImgUrl(), imgModel: hfImgModel(), lov: isLov(), transparent: false });
const hfText = (s, m, x, t) => oaiText(cfgHf(), s, m, x, t);
const hfImage = p => oaiImage(cfgHf(), p, p);
// OpenAI (api.openai.com). Weka OPENAI_API_KEY kwenye Railway. Hiari: OPENAI_MODEL, OPENAI_IMAGE_MODEL, OPENAI_IMAGE_QUALITY,
// OPENAI_TRANSPARENT=0 (zima mandharinyuma wazi ya sticker), OPENAI_BASE_URL, OPENAI_ORG.
const OAI = 'https://api.openai.com/v1';
const oaKey = () => process.env.OPENAI_API_KEY || '';
const oaOn = () => !!oaKey();
const oaBase = () => (process.env.OPENAI_BASE_URL || OAI).replace(/\/+$/, '');
const oaModel = () => process.env.OPENAI_MODEL || 'gpt-6.1-terra';
const oaImgModel = () => process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2';
const cfgOa = () => ({ provider: 'openai', key: oaKey(), url: oaBase() + '/chat/completions', model: oaModel(), imgUrl: oaBase() + '/images/generations', imgModel: oaImgModel(), transparent: process.env.OPENAI_TRANSPARENT !== '0', quality: process.env.OPENAI_IMAGE_QUALITY || 'medium', org: process.env.OPENAI_ORG || '' });

// ---- kuchagua mtoa AI: AI_PROVIDER = auto (default: OpenAI, Hifadhi, Gemini) au orodha mf. "openai,gemini" ----
const gOn = () => !!key();
function order() {
  const p = (process.env.AI_PROVIDER || 'auto').toLowerCase().split(/[\s,>]+/).filter(Boolean);
  const on = { openai: oaOn(), hifadhi: hfOn(), gemini: gOn() };
  const list = (!p.length || (p.length === 1 && p[0] === 'auto')) ? ['openai', 'hifadhi', 'gemini'] : p.filter(x => x in on);
  return list.filter(x => on[x]);
}
const available = () => order().length > 0;
async function viaProviders(fns) {
  let first = null;
  for (const p of order()) {
    try { return await fns[p](); }
    catch (e) { if (e.code === 'blocked' || e.code === 'lang') throw e; first = first || e; }
  }
  throw first || new Error('AI haijawekwa');
}

const chatSys = lang => 'Wewe ni msaidizi rafiki ndani ya app ya mawasiliano SwiftChat. Jibu kwa lugha ambayo mtumiaji anaitumia (Kiswahili au Kiingereza; lugha ya app sasa ni ' + (lang === 'en' ? 'Kiingereza' : 'Kiswahili') + '). Jibu kwa ufupi na kwa lugha rahisi, sentensi chache. Usitoe maelekezo ya kudhuru watu.';
const trSys = lang => 'You are a translation engine. Translate the user message into ' + lang + '. Output ONLY the translation, with no quotes, notes or explanations. Keep emoji, names, numbers, links and line breaks. If the text is already in ' + lang + ', return it unchanged.';
const stickerText = (p, tr) => 'Create a die-cut sticker illustration: ' + p + '. Style: cute, bold clean outlines, vibrant flat colors, single centered subject, thick white border around it, ' + (tr ? 'fully transparent background' : 'plain solid white background') + ', no text unless it is requested.';
const chat = (messages, lang) => viaProviders({
  openai: async () => (await oaiText(cfgOa(), chatSys(lang), messages, 1024, 0.7)).slice(0, 3000),
  hifadhi: async () => (await hfText(chatSys(lang), messages, 1024, 0.7)).slice(0, 3000),
  gemini: () => geminiChat(messages, lang)
});
const translate = (text, to) => {
  if (!LANGN[to]) { const e = new Error('lugha'); e.code = 'lang'; return Promise.reject(e); }
  const run = cfgFn => async () => (await oaiText(cfgFn(), trSys(LANGN[to]), [{ r: 'u', t: String(text).slice(0, 2000) }], 1500, 0.2)).slice(0, 4000);
  return viaProviders({ openai: run(cfgOa), hifadhi: run(cfgHf), gemini: () => geminiTranslate(text, to) });
};
const sticker = prompt => {
  const p = String(prompt || '').trim().slice(0, 200);
  return viaProviders({ openai: () => oaiImage(cfgOa(), stickerText(p, false), stickerText(p, true)), hifadhi: () => hfImage(stickerText(p, false)), gemini: () => geminiSticker(prompt) });
};

function hint(e) {
  const s = e && e.status, m = (e && e.message) || '';
  if (e && e.code === 'noimg') return 'AI ya Hifadhi haijawekwa kutengeneza picha (weka HIFADHI_AI_IMAGE_URL).';
  if (e && e.provider === 'openai') return s === 401 ? 'Funguo ya OpenAI si sahihi (angalia OPENAI_API_KEY).' : s === 403 ? 'Akaunti ya OpenAI haina ruhusa ya modeli hii (picha mara nyingi zinahitaji uthibitisho wa organization kwenye OpenAI).' : s === 404 ? 'Modeli ya OpenAI haipatikani (angalia OPENAI_MODEL / OPENAI_IMAGE_MODEL).' : s === 429 ? 'Kikomo au credits za OpenAI zimeisha. Angalia billing.' : s === 400 ? 'OpenAI imekataa ombi (angalia jina la modeli).' : 'OpenAI haipatikani kwa sasa, jaribu tena.';
  if (e && e.provider === 'hifadhi') return s === 402 ? 'Credits za AI ya Hifadhi zimeisha.' : s === 401 || s === 403 ? 'Funguo ya AI ya Hifadhi haina ruhusa.' : s === 404 ? 'Anwani ya AI ya Hifadhi (HIFADHI_AI_URL) si sahihi.' : s === 429 ? 'Kikomo cha AI ya Hifadhi kimefikiwa. Jaribu tena baadaye.' : 'AI ya Hifadhi haipatikani kwa sasa, jaribu tena.';
  if (e && e.name === 'AbortError') return 'AI imechelewa kujibu, jaribu tena.';
  if (s === 400 && /api key/i.test(m)) return 'API key si sahihi. Angalia GEMINI_API_KEY kwenye Railway.';
  if (s === 400 && /location|region/i.test(m)) return 'Gemini haipatikani kwenye eneo la server hii.';
  if (s === 400) return 'Gemini imekataa ombi.';
  if (s === 401 || s === 403) return 'API key haina ruhusa, au Generative Language API haijawashwa kwenye project ya key.';
  if (s === 404) return 'Hakuna model ya Gemini inayopatikana kwenye key hii. Weka GEMINI_MODEL sahihi.';
  if (s === 429) return 'Kikomo cha Gemini (quota) kimefikiwa. Jaribu tena baadaye, au angalia billing ya key.';
  return 'Gemini haipatikani kwa sasa, jaribu tena.';
}
async function diag() {
  const out = { key: gOn(), providers: order(), oa: { key: oaOn(), model: oaModel(), imgModel: oaImgModel() }, hf: { url: hfOn(), image: !!hfImgUrl(), model: hfModel(), lovable: isLov() } };
  if (gOn()) {
    try {
      const d = await discover(true);
      out.textModels = textList(d).slice(0, 3); out.imageModels = imageList(d).slice(0, 2);
      let used = '';
      await withModels(textList, async model => { const r = await call(model, { contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK' }] }], generationConfig: { maxOutputTokens: 16 } }, 15000); used = model; return r; });
      out.textModel = used; out.text = { ok: true };
    } catch (e) { out.text = { ok: false, status: e.status || 0, detail: e.message, hint: hint(e) }; }
  }
  if (oaOn()) {
    try { await oaiText(cfgOa(), 'Reply with the single word OK', [{ r: 'u', t: 'Reply with the single word OK' }], 16, 0); out.oa.ok = true; }
    catch (e) { out.oa.ok = false; out.oa.status = e.status || 0; out.oa.detail = e.message; out.oa.hint = hint(e); }
  }
  if (hfOn()) {
    try { await hfText('Reply with the single word OK', [{ r: 'u', t: 'Reply with the single word OK' }], 16, 0); out.hf.ok = true; }
    catch (e) { out.hf.ok = false; out.hf.status = e.status || 0; out.hf.detail = e.message; out.hf.hint = hint(e); }
  }
  return out;
}
module.exports = { chat, sticker, translate, hint, diag, available, pickText, pickImage };
