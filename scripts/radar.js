#!/usr/bin/env node
/* Radar de ofertas Amazon — revisa fuentes públicas de ofertas, filtra Amazon (tecnología, relojes, zapatos),
   le pide a Gemini (gratis) que califique cada oferta y avisa por Telegram las excepcionales y las relámpago.
   Corre solo en GitHub Actions cada 10 minutos y publica los datos para la página web (docs/).
   Variables de entorno: GEMINI_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (opcionales: sin ellas sigue funcionando con reglas). */
'use strict';
const fs = require('fs'), path = require('path');
const RAIZ = path.join(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(RAIZ, 'config.json'), 'utf8'));
const F_VISTOS = path.join(RAIZ, 'estado', 'vistos.json'), F_HIST = path.join(RAIZ, 'estado', 'historial-precios.json');
const F_OFERTAS = path.join(RAIZ, 'docs', 'data', 'ofertas.json'), F_ESTADO = path.join(RAIZ, 'docs', 'data', 'estado.json');
const PRUEBA = process.env.RADAR_PRUEBA === '1'; // usa los RSS de prueba/ y no llama a internet
const leer = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const escribir = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(f + '.tmp', f); };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const dormir = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- RSS ---------------- */
const entidades = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const sinHtml = s => entidades(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const etiqueta = (x, t) => { const m = x.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'i')); return m ? m[1] : ''; };
function parsearRSS(xml, fuente) {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return items.map(x => {
    const titulo = sinHtml(etiqueta(x, 'title')); const enlace = entidades(etiqueta(x, 'link')).trim() || ((x.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || '');
    const htmlDesc = entidades(etiqueta(x, 'content:encoded') || etiqueta(x, 'description') || etiqueta(x, 'summary') || etiqueta(x, 'content'));
    const img = (htmlDesc.match(/<img[^>]+src="([^"]+)"/i) || x.match(/<media:(?:content|thumbnail)[^>]+url="([^"]+)"/i) || x.match(/<enclosure[^>]+url="([^"]+)"/i) || [])[1] || '';
    const amazon = (htmlDesc.match(/https?:\/\/(?:www\.)?amazon\.com\/[^"'\s<>]+/i) || [])[0] || '';
    const guid = sinHtml(etiqueta(x, 'guid')) || enlace || titulo;
    return { id: guid.replace(/[?#].*$/, '').slice(0, 300), titulo, enlace, texto: sinHtml(htmlDesc).slice(0, 1200), img, amazon, fecha: sinHtml(etiqueta(x, 'pubDate') || etiqueta(x, 'updated') || etiqueta(x, 'published')), fuente };
  }).filter(i => i.titulo);
}
async function traer(url, intentos = 3) {
  let ult;
  for (let i = 0; i < intentos; i++) {
    try { const c = new AbortController(); const t = setTimeout(() => c.abort(), 20000);
      const r = await fetch(url, { signal: c.signal, headers: { 'user-agent': 'Mozilla/5.0 (RadarOfertas personal; RSS reader)', accept: 'application/rss+xml, application/xml, text/xml, */*' } }); clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status); return await r.text(); }
    catch (e) { ult = e; await dormir(1500 * (i + 1)); }
  }
  throw ult;
}

/* ---------------- reglas (funcionan aunque Gemini no responda) ---------------- */
const num = s => { const n = parseFloat(String(s).replace(/,/g, '')); return isFinite(n) ? n : null; };
function precios(o) {
  const t = o.titulo + ' ' + o.texto; const L = [...t.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g)].map(m => num(m[1])).filter(x => x != null && x > 0);
  const precio = (o.titulo.match(/\$\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/) || [])[1]; const p = precio ? num(precio) : (L[0] || null);
  const antesM = t.match(/(?:list(?: price)?|reg(?:ular)?\.?|was|orig(?:inal)?\.?|msrp|retail|typically)\s*:?\s*\$\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i);
  let antes = antesM ? num(antesM[1]) : null; if (!antes && p) { const mayores = L.filter(x => x > p * 1.15 && x < p * 12); if (mayores.length) antes = Math.max(...mayores); }
  const pctM = t.match(/(\d{1,2})\s?%\s?off/i); let pct = pctM ? +pctM[1] : (p && antes ? Math.round((1 - p / antes) * 100) : null);
  return { precio: p, precioAntes: antes && antes > (p || 0) ? antes : null, descuento: pct };
}
const RELAMPAGO = /lightning deal|lightning|limited[- ]time deal|deal of the day|today only|ends (?:today|tonight|soon)|prime (?:big deal|exclusive)|flash sale|rel[aá]mpago|while supplies last/i;
function categoria(o) {
  const t = (o.titulo + ' ' + o.texto).toLowerCase(); let mejor = null, n = 0;
  for (const [k, c] of Object.entries(CFG.intereses)) { if (!c.activo) continue; const h = c.palabras.filter(p => new RegExp('\\b' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(t)).length; if (h > n) { n = h; mejor = k; } }
  return mejor || 'otro';
}
const esAmazon = o => /amazon/i.test(o.titulo + ' ' + o.texto + ' ' + o.amazon + ' ' + o.enlace);
const excluida = o => CFG.excluir.some(p => (o.titulo + ' ' + o.texto).toLowerCase().includes(p.toLowerCase()));

/* ---------------- Gemini (capa gratuita) ---------------- */
async function gemini(ofertas) {
  const key = process.env.GEMINI_API_KEY; if (!key || !ofertas.length || PRUEBA && !process.env.GEMINI_SIMULADO) return null;
  if (process.env.GEMINI_SIMULADO) return JSON.parse(fs.readFileSync(process.env.GEMINI_SIMULADO, 'utf8'));
  const intereses = Object.entries(CFG.intereses).filter(([, c]) => c.activo).map(([k, c]) => `${k} (${c.nombre})`).join(', ');
  const instr = `Eres un analista experto en ofertas de Amazon Estados Unidos. Te doy una lista de ofertas publicadas por la comunidad (pueden tener errores o ser ofertas mediocres).
Para cada oferta devuelve un objeto JSON con estos campos:
- i: el número de la oferta que te di
- categoria: una de [${Object.keys(CFG.intereses).join(', ')}, otro]. Intereses del usuario: ${intereses}. "relojes" incluye smartwatches; "zapatos" incluye tenis, botas y sandalias.
- producto: nombre corto y claro del producto en español (máximo 70 caracteres, conserva marca y modelo)
- precio: precio de oferta en USD (número) o null
- precioAntes: precio normal o de lista en USD (número) o null
- descuento: porcentaje de descuento entero o null
- relampago: true si es una oferta relámpago (Lightning Deal), de tiempo limitado o "solo hoy"
- tipo: uno de [relampago, minimo_historico, cupon, liquidacion, oferta]
- vendeAmazon: true si lo vende o despacha Amazon o se compra en amazon.com
- puntaje: 0 a 100, qué tan EXCEPCIONAL es la oferta para un comprador (100 = precio de error o mínimo histórico de una marca reconocida; 70 = muy buena; 40 = normal; 10 = mala o engañosa). Penaliza marcas desconocidas, precios de lista inflados, reacondicionados y accesorios baratos.
- motivo: una frase en español (máximo 160 caracteres) explicando por qué vale o no la pena.
Responde SOLO con un arreglo JSON.`;
  const lista = ofertas.map((o, i) => `#${i} | ${o.titulo} | ${o.texto.slice(0, 500)}`).join('\n');
  const body = { contents: [{ role: 'user', parts: [{ text: instr + '\n\nOFERTAS:\n' + lista }] }], generationConfig: { temperature: 0.2, responseMimeType: 'application/json' } };
  for (const modelo of CFG.gemini.modelos) {
    for (let intento = 0; intento < 2; intento++) {
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) });
        const j = await r.json().catch(() => ({}));
        if (r.status === 429) { log(`Gemini ${modelo}: cuota agotada por ahora`); await dormir(20000); continue; }
        if (!r.ok) { log(`Gemini ${modelo}: ${r.status} ${(j.error && j.error.message || '').slice(0, 150)}`); break; }
        const txt = (((j.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '';
        const arr = JSON.parse(txt.replace(/^```(?:json)?|```$/g, '').trim()); if (Array.isArray(arr)) { log(`Gemini ${modelo}: ${arr.length} ofertas calificadas`); return { modelo, arr }; }
      } catch (e) { log(`Gemini ${modelo}: ${e.message}`); }
    }
  }
  return null;
}

/* ---------------- Telegram ---------------- */
const escH = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usd = n => n == null ? '' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
async function telegram(metodo, datos) {
  const t = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID; if (!t || !chat || PRUEBA) { if (PRUEBA) log('[prueba] Telegram', metodo, (datos.caption || datos.text || '').split('\n')[0]); return PRUEBA; }
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://api.telegram.org/bot${t}/${metodo}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ chat_id: chat, parse_mode: 'HTML' }, datos)) }).catch(e => ({ ok: false, status: 0, json: async () => ({ description: e.message }) }));
    if (r.ok) return true; const j = await r.json().catch(() => ({}));
    if (r.status === 429) { await dormir(((j.parameters || {}).retry_after || 3) * 1000); continue; }
    if (metodo === 'sendPhoto') return telegram('sendMessage', { text: datos.caption, disable_web_page_preview: false });
    log('Telegram:', r.status, j.description); return false;
  }
  return false;
}
function textoAviso(o) {
  const cat = (CFG.intereses[o.categoria] || {}).nombre || 'Otra';
  const enc = o.relampago ? '⚡ OFERTA RELÁMPAGO' : o.minimo ? '📉 PRECIO MÁS BAJO VISTO' : o.deseo ? '🎯 LISTA DE DESEOS' : '🔥 OFERTA EXCEPCIONAL';
  return `<b>${enc}</b> · ${escH(cat)}\n<b>${escH(o.producto || o.titulo)}</b>\n` +
    `💲 <b>${usd(o.precio)}</b>${o.precioAntes ? ` <s>${usd(o.precioAntes)}</s>` : ''}${o.descuento ? ` · <b>-${o.descuento}%</b>` : ''}${o.puntaje != null ? ` · puntaje ${o.puntaje}/100` : ''}\n` +
    (o.motivo ? `🧠 ${escH(o.motivo)}\n` : '') + `🔗 ${escH(o.amazon || o.enlace)}`;
}

/* ---------------- principal ---------------- */
(async () => {
  const t0 = Date.now(); const vistos = leer(F_VISTOS, {}); const hist = leer(F_HIST, {}); const previas = leer(F_OFERTAS, { ofertas: [] }).ofertas || [];
  const estado = { ultimaRevision: new Date().toISOString(), fuentes: [], gemini: null, nuevas: 0, avisos: 0, errores: [] };
  /* 1. fuentes */
  let todas = [];
  for (const f of CFG.fuentes) {
    try { const xml = PRUEBA ? fs.readFileSync(path.join(RAIZ, 'prueba', (f.prueba || 'muestra.xml')), 'utf8') : await traer(f.url); const L = parsearRSS(xml, f.nombre); todas = todas.concat(L); estado.fuentes.push({ nombre: f.nombre, ok: true, items: L.length }); }
    catch (e) { estado.fuentes.push({ nombre: f.nombre, ok: false, error: e.message }); log('Fuente con error:', f.nombre, e.message); }
    if (PRUEBA) break;
  }
  const unicas = new Map(); todas.forEach(o => { if (!unicas.has(o.id)) unicas.set(o.id, o); });
  /* 2. nuevas de Amazon */
  let nuevas = [...unicas.values()].filter(o => !vistos[o.id]).filter(o => !CFG.alarma.soloAmazon || esAmazon(o)).filter(o => !excluida(o));
  [...unicas.values()].forEach(o => { if (!vistos[o.id]) vistos[o.id] = Date.now(); });
  nuevas.forEach(o => Object.assign(o, precios(o), { categoria: categoria(o), relampago: RELAMPAGO.test(o.titulo + ' ' + o.texto), visto: new Date().toISOString() }));
  estado.nuevas = nuevas.length; log(`${unicas.size} ofertas en las fuentes · ${nuevas.length} nuevas de Amazon`);
  /* 3. Gemini califica por lotes */
  const lote = CFG.gemini.maxOfertasPorLlamada || 40;
  for (let i = 0; i < nuevas.length; i += lote) {
    const parte = nuevas.slice(i, i + lote); const g = await gemini(parte); if (!g) continue; estado.gemini = g.modelo;
    g.arr.forEach(x => { const o = parte[+x.i]; if (!o) return;
      if (x.categoria && (CFG.intereses[x.categoria] || x.categoria === 'otro')) o.categoria = x.categoria;
      ['producto', 'motivo', 'tipo'].forEach(k => { if (x[k]) o[k] = String(x[k]).slice(0, 200); });
      ['precio', 'precioAntes', 'descuento', 'puntaje'].forEach(k => { const v = num(x[k]); if (v != null && v >= 0) o[k] = k === 'descuento' || k === 'puntaje' ? Math.round(v) : v; });
      if (x.relampago === true) o.relampago = true; if (x.vendeAmazon === false && CFG.alarma.soloAmazon) o.noAmazon = true; o.ia = true; });
    if (i + lote < nuevas.length) await dormir(7000);
  }
  if (!estado.gemini) estado.gemini = process.env.GEMINI_API_KEY ? 'sin respuesta (se usaron reglas)' : 'sin clave (se usaron reglas)';
  nuevas = nuevas.filter(o => !o.noAmazon);
  /* 4. historial de precios y decisión de alarma */
  const clave = o => (o.producto || o.titulo).toLowerCase().replace(/\$[\d.,]+/g, '').replace(/[^a-z0-9áéíóúñ ]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 8).join(' ');
  const A = CFG.alarma; const avisos = [];
  for (const o of nuevas) {
    const k = clave(o); const h = hist[k];
    if (o.precio) { if (h && h.min && o.precio < h.min * 0.97) o.minimo = true; hist[k] = { min: Math.min(o.precio, (h && h.min) || Infinity), ult: o.precio, fecha: o.visto.slice(0, 10), veces: ((h && h.veces) || 0) + 1 }; }
    const c = CFG.intereses[o.categoria]; const deseo = (CFG.listaDeseos || []).find(d => (o.titulo + ' ' + (o.producto || '')).toLowerCase().includes(d.buscar.toLowerCase()) && o.precio && o.precio <= d.precioMaximoUSD);
    if (deseo) o.deseo = deseo.buscar;
    let alerta = false; const barato = o.precio != null && o.precio < A.precioMinimoUSD;
    if (deseo) alerta = true;
    else if (c && c.activo && !barato) {
      const d = o.descuento || 0; const s = o.puntaje;
      if (o.relampago && d >= A.relampagoDescuentoMinimo && (s == null || s >= A.puntajeMinimoGemini - 15)) alerta = true;
      else if (d >= c.descuentoMinimo && (s == null || s >= A.puntajeMinimoGemini)) alerta = true;
      else if (s != null && s >= 90) alerta = true;
      else if (o.minimo && d >= c.descuentoMinimo - 10 && (s == null || s >= A.puntajeMinimoGemini - 10)) alerta = true;
    }
    o.excepcional = alerta; if (alerta) avisos.push(o);
  }
  /* 5. Telegram */
  avisos.sort((a, b) => (b.relampago - a.relampago) || ((b.puntaje || 0) - (a.puntaje || 0)) || ((b.descuento || 0) - (a.descuento || 0)));
  const enviar = avisos.slice(0, A.maxAvisosPorRevision);
  for (const o of enviar) { const cap = textoAviso(o); const ok = o.img ? await telegram('sendPhoto', { photo: o.img, caption: cap.slice(0, 1020) }) : await telegram('sendMessage', { text: cap }); if (ok) { o.avisado = true; estado.avisos++; } await dormir(400); }
  if (avisos.length > enviar.length) await telegram('sendMessage', { text: `…y ${avisos.length - enviar.length} ofertas excepcionales más. Véalas en la página del radar.` });
  /* 6. guardar */
  const limite = Date.now() - (CFG.guardarDias || 14) * 864e5;
  const limpia = o => ({ id: o.id, titulo: o.titulo, producto: o.producto || '', categoria: o.categoria, precio: o.precio, precioAntes: o.precioAntes, descuento: o.descuento, puntaje: o.puntaje ?? null, motivo: o.motivo || '', tipo: o.tipo || (o.relampago ? 'relampago' : 'oferta'), relampago: !!o.relampago, minimo: !!o.minimo, deseo: o.deseo || '', excepcional: !!o.excepcional, avisado: !!o.avisado, img: o.img, enlace: o.enlace, amazon: o.amazon, fuente: o.fuente, visto: o.visto, ia: !!o.ia });
  const lista = nuevas.map(limpia).concat(previas).filter(o => Date.parse(o.visto) > limite).slice(0, 800);
  escribir(F_OFERTAS, { actualizado: estado.ultimaRevision, ofertas: lista });
  Object.keys(vistos).forEach(k => { if (vistos[k] < Date.now() - 30 * 864e5) delete vistos[k]; }); escribir(F_VISTOS, vistos); escribir(F_HIST, hist);
  estado.duracionSeg = Math.round((Date.now() - t0) / 1000); estado.total = lista.length; estado.intereses = Object.fromEntries(Object.entries(CFG.intereses).map(([k, c]) => [k, { nombre: c.nombre, activo: c.activo, descuentoMinimo: c.descuentoMinimo }]));
  estado.alarma = A; estado.listaDeseos = CFG.listaDeseos;
  const prevE = leer(F_ESTADO, {}); estado.historialAvisos = [{ t: estado.ultimaRevision, nuevas: estado.nuevas, avisos: estado.avisos }].concat(prevE.historialAvisos || []).slice(0, 144);
  escribir(F_ESTADO, estado); log(`Listo: ${nuevas.length} nuevas · ${avisos.length} excepcionales · ${estado.avisos} avisos enviados · Gemini: ${estado.gemini}`);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
#!/usr/bin/env node
/* Radar de ofertas Amazon — revisa fuentes públicas de ofertas, filtra Amazon (tecnología, relojes, zapatos),
   le pide a Gemini (gratis) que califique cada oferta y avisa por Telegram las excepcionales y las relámpago.
   Corre solo en GitHub Actions cada 10 minutos y publica los datos para la página web (docs/).
   Variables de entorno: GEMINI_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (opcionales: sin ellas sigue funcionando con reglas). */
'use strict';
const fs = require('fs'), path = require('path');
const RAIZ = path.join(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(RAIZ, 'config.json'), 'utf8'));
const F_VISTOS = path.join(RAIZ, 'estado', 'vistos.json'), F_HIST = path.join(RAIZ, 'estado', 'historial-precios.json');
const F_OFERTAS = path.join(RAIZ, 'docs', 'data', 'ofertas.json'), F_ESTADO = path.join(RAIZ, 'docs', 'data', 'estado.json');
const PRUEBA = process.env.RADAR_PRUEBA === '1'; // usa los RSS de prueba/ y no llama a internet
const leer = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const escribir = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(f + '.tmp', f); };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const dormir = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- RSS ---------------- */
const entidades = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const sinHtml = s => entidades(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const etiqueta = (x, t) => { const m = x.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'i')); return m ? m[1] : ''; };
function parsearRSS(xml, fuente) {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return items.map(x => {
    const titulo = sinHtml(etiqueta(x, 'title')); const enlace = entidades(etiqueta(x, 'link')).trim() || ((x.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || '');
    const htmlDesc = entidades(etiqueta(x, 'content:encoded') || etiqueta(x, 'description') || etiqueta(x, 'summary') || etiqueta(x, 'content'));
    const img = (htmlDesc.match(/<img[^>]+src="([^"]+)"/i) || x.match(/<media:(?:content|thumbnail)[^>]+url="([^"]+)"/i) || x.match(/<enclosure[^>]+url="([^"]+)"/i) || [])[1] || '';
    const amazon = (htmlDesc.match(/https?:\/\/(?:www\.)?amazon\.com\/[^"'\s<>]+/i) || [])[0] || '';
    const guid = sinHtml(etiqueta(x, 'guid')) || enlace || titulo;
    return { id: guid.replace(/[?#].*$/, '').slice(0, 300), titulo, enlace, texto: sinHtml(htmlDesc).slice(0, 1200), img, amazon, fecha: sinHtml(etiqueta(x, 'pubDate') || etiqueta(x, 'updated') || etiqueta(x, 'published')), fuente };
  }).filter(i => i.titulo);
}
async function traer(url, intentos = 3) {
  let ult;
  for (let i = 0; i < intentos; i++) {
    try { const c = new AbortController(); const t = setTimeout(() => c.abort(), 20000);
      const r = await fetch(url, { signal: c.signal, headers: { 'user-agent': 'Mozilla/5.0 (RadarOfertas personal; RSS reader)', accept: 'application/rss+xml, application/xml, text/xml, */*' } }); clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status); return await r.text(); }
    catch (e) { ult = e; await dormir(1500 * (i + 1)); }
  }
  throw ult;
}

/* ---------------- reglas (funcionan aunque Gemini no responda) ---------------- */
const num = s => { const n = parseFloat(String(s).replace(/,/g, '')); return isFinite(n) ? n : null; };
function precios(o) {
  const t = o.titulo + ' ' + o.texto; const L = [...t.matchAll(/\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g)].map(m => num(m[1])).filter(x => x != null && x > 0);
  const precio = (o.titulo.match(/\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/) || [])[1]; const p = precio ? num(precio) : (L[0] || null);
  const antesM = t.match(/(?:list(?: price)?|reg(?:ular)?\.?|was|orig(?:inal)?\.?|msrp|retail|typically)\s*:?\s*\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i);
  let antes = antesM ? num(antesM[1]) : null; if (!antes && p) { const mayores = L.filter(x => x > p * 1.15 && x < p * 12); if (mayores.length) antes = Math.max(...mayores); }
  const pctM = t.match(/(\d{1,2})\s?%\s?off/i); let pct = pctM ? +pctM[1] : (p && antes ? Math.round((1 - p / antes) * 100) : null);
  return { precio: p, precioAntes: antes && antes > (p || 0) ? antes : null, descuento: pct };
}
const RELAMPAGO = /lightning deal|lightning|limited[- ]time deal|deal of the day|today only|ends (?:today|tonight|soon)|prime (?:big deal|exclusive)|flash sale|rel[aá]mpago|while supplies last/i;
function categoria(o) {
  const t = (o.titulo + ' ' + o.texto).toLowerCase(); let mejor = null, n = 0;
  for (const [k, c] of Object.entries(CFG.intereses)) { if (!c.activo) continue; const h = c.palabras.filter(p => new RegExp('\\b' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(t)).length; if (h > n) { n = h; mejor = k; } }
  return mejor || 'otro';
}
const esAmazon = o => /amazon/i.test(o.titulo + ' ' + o.texto + ' ' + o.amazon + ' ' + o.enlace);
const excluida = o => CFG.excluir.some(p => (o.titulo + ' ' + o.texto).toLowerCase().includes(p.toLowerCase()));

/* ---------------- Gemini (capa gratuita) ---------------- */
async function gemini(ofertas) {
  const key = process.env.GEMINI_API_KEY; if (!key || !ofertas.length || PRUEBA && !process.env.GEMINI_SIMULADO) return null;
  if (process.env.GEMINI_SIMULADO) return JSON.parse(fs.readFileSync(process.env.GEMINI_SIMULADO, 'utf8'));
  const intereses = Object.entries(CFG.intereses).filter(([, c]) => c.activo).map(([k, c]) => `${k} (${c.nombre})`).join(', ');
  const instr = `Eres un analista experto en ofertas de Amazon Estados Unidos. Te doy una lista de ofertas publicadas por la comunidad (pueden tener errores o ser ofertas mediocres).
Para cada oferta devuelve un objeto JSON con estos campos:
- i: el número de la oferta que te di
- categoria: una de [${Object.keys(CFG.intereses).join(', ')}, otro]. Intereses del usuario: ${intereses}. "relojes" incluye smartwatches; "zapatos" incluye tenis, botas y sandalias.
- producto: nombre corto y claro del producto en español (máximo 70 caracteres, conserva marca y modelo)
- precio: precio de oferta en USD (número) o null
- precioAntes: precio normal o de lista en USD (número) o null
- descuento: porcentaje de descuento entero o null
- relampago: true si es una oferta relámpago (Lightning Deal), de tiempo limitado o "solo hoy"
- tipo: uno de [relampago, minimo_historico, cupon, liquidacion, oferta]
- vendeAmazon: true si lo vende o despacha Amazon o se compra en amazon.com
- puntaje: 0 a 100, qué tan EXCEPCIONAL es la oferta para un comprador (100 = precio de error o mínimo histórico de una marca reconocida; 70 = muy buena; 40 = normal; 10 = mala o engañosa). Penaliza marcas desconocidas, precios de lista inflados, reacondicionados y accesorios baratos.
- motivo: una frase en español (máximo 160 caracteres) explicando por qué vale o no la pena.
Responde SOLO con un arreglo JSON.`;
  const lista = ofertas.map((o, i) => `#${i} | ${o.titulo} | ${o.texto.slice(0, 500)}`).join('\n');
  const body = { contents: [{ role: 'user', parts: [{ text: instr + '\n\nOFERTAS:\n' + lista }] }], generationConfig: { temperature: 0.2, responseMimeType: 'application/json' } };
  for (const modelo of CFG.gemini.modelos) {
    for (let intento = 0; intento < 2; intento++) {
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) });
        const j = await r.json().catch(() => ({}));
        if (r.status === 429) { log(`Gemini ${modelo}: cuota agotada por ahora`); await dormir(20000); continue; }
        if (!r.ok) { log(`Gemini ${modelo}: ${r.status} ${(j.error && j.error.message || '').slice(0, 150)}`); break; }
        const txt = (((j.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '';
        const arr = JSON.parse(txt.replace(/^```(?:json)?|```$/g, '').trim()); if (Array.isArray(arr)) { log(`Gemini ${modelo}: ${arr.length} ofertas calificadas`); return { modelo, arr }; }
      } catch (e) { log(`Gemini ${modelo}: ${e.message}`); }
    }
  }
  return null;
}

/* ---------------- Telegram ---------------- */
const escH = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usd = n => n == null ? '' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
async function telegram(metodo, datos) {
  const t = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID; if (!t || !chat || PRUEBA) { if (PRUEBA) log('[prueba] Telegram', metodo, (datos.caption || datos.text || '').split('\n')[0]); return PRUEBA; }
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://api.telegram.org/bot${t}/${metodo}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ chat_id: chat, parse_mode: 'HTML' }, datos)) }).catch(e => ({ ok: false, status: 0, json: async () => ({ description: e.message }) }));
    if (r.ok) return true; const j = await r.json().catch(() => ({}));
    if (r.status === 429) { await dormir(((j.parameters || {}).retry_after || 3) * 1000); continue; }
    if (metodo === 'sendPhoto') return telegram('sendMessage', { text: datos.caption, disable_web_page_preview: false });
    log('Telegram:', r.status, j.description); return false;
  }
  return false;
}
function textoAviso(o) {
  const cat = (CFG.intereses[o.categoria] || {}).nombre || 'Otra';
  const enc = o.relampago ? '⚡ OFERTA RELÁMPAGO' : o.minimo ? '📉 PRECIO MÁS BAJO VISTO' : o.deseo ? '🎯 LISTA DE DESEOS' : '🔥 OFERTA EXCEPCIONAL';
  return `<b>${enc}</b> · ${escH(cat)}\n<b>${escH(o.producto || o.titulo)}</b>\n` +
    `💲 <b>${usd(o.precio)}</b>${o.precioAntes ? ` <s>${usd(o.precioAntes)}</s>` : ''}${o.descuento ? ` · <b>-${o.descuento}%</b>` : ''}${o.puntaje != null ? ` · puntaje ${o.puntaje}/100` : ''}\n` +
    (o.motivo ? `🧠 ${escH(o.motivo)}\n` : '') + `🔗 ${escH(o.amazon || o.enlace)}`;
}

/* ---------------- principal ---------------- */
(async () => {
  const t0 = Date.now(); const vistos = leer(F_VISTOS, {}); const hist = leer(F_HIST, {}); const previas = leer(F_OFERTAS, { ofertas: [] }).ofertas || [];
  const estado = { ultimaRevision: new Date().toISOString(), fuentes: [], gemini: null, nuevas: 0, avisos: 0, errores: [] };
  /* 1. fuentes */
  let todas = [];
  for (const f of CFG.fuentes) {
    try { const xml = PRUEBA ? fs.readFileSync(path.join(RAIZ, 'prueba', (f.prueba || 'muestra.xml')), 'utf8') : await traer(f.url); const L = parsearRSS(xml, f.nombre); todas = todas.concat(L); estado.fuentes.push({ nombre: f.nombre, ok: true, items: L.length }); }
    catch (e) { estado.fuentes.push({ nombre: f.nombre, ok: false, error: e.message }); log('Fuente con error:', f.nombre, e.message); }
    if (PRUEBA) break;
  }
  const unicas = new Map(); todas.forEach(o => { if (!unicas.has(o.id)) unicas.set(o.id, o); });
  /* 2. nuevas de Amazon */
  let nuevas = [...unicas.values()].filter(o => !vistos[o.id]).filter(o => !CFG.alarma.soloAmazon || esAmazon(o)).filter(o => !excluida(o));
  [...unicas.values()].forEach(o => { if (!vistos[o.id]) vistos[o.id] = Date.now(); });
  nuevas.forEach(o => Object.assign(o, precios(o), { categoria: categoria(o), relampago: RELAMPAGO.test(o.titulo + ' ' + o.texto), visto: new Date().toISOString() }));
  estado.nuevas = nuevas.length; log(`${unicas.size} ofertas en las fuentes · ${nuevas.length} nuevas de Amazon`);
  /* 3. Gemini califica por lotes */
  const lote = CFG.gemini.maxOfertasPorLlamada || 40;
  for (let i = 0; i < nuevas.length; i += lote) {
    const parte = nuevas.slice(i, i + lote); const g = await gemini(parte); if (!g) continue; estado.gemini = g.modelo;
    g.arr.forEach(x => { const o = parte[+x.i]; if (!o) return;
      if (x.categoria && (CFG.intereses[x.categoria] || x.categoria === 'otro')) o.categoria = x.categoria;
      ['producto', 'motivo', 'tipo'].forEach(k => { if (x[k]) o[k] = String(x[k]).slice(0, 200); });
      ['precio', 'precioAntes', 'descuento', 'puntaje'].forEach(k => { const v = num(x[k]); if (v != null && v >= 0) o[k] = k === 'descuento' || k === 'puntaje' ? Math.round(v) : v; });
      if (x.relampago === true) o.relampago = true; if (x.vendeAmazon === false && CFG.alarma.soloAmazon) o.noAmazon = true; o.ia = true; });
    if (i + lote < nuevas.length) await dormir(7000);
  }
  if (!estado.gemini) estado.gemini = process.env.GEMINI_API_KEY ? 'sin respuesta (se usaron reglas)' : 'sin clave (se usaron reglas)';
  nuevas = nuevas.filter(o => !o.noAmazon);
  /* 4. historial de precios y decisión de alarma */
  const clave = o => (o.producto || o.titulo).toLowerCase().replace(/\$[\d.,]+/g, '').replace(/[^a-z0-9áéíóúñ ]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 8).join(' ');
  const A = CFG.alarma; const avisos = [];
  for (const o of nuevas) {
    const k = clave(o); const h = hist[k];
    if (o.precio) { if (h && h.min && o.precio < h.min * 0.97) o.minimo = true; hist[k] = { min: Math.min(o.precio, (h && h.min) || Infinity), ult: o.precio, fecha: o.visto.slice(0, 10), veces: ((h && h.veces) || 0) + 1 }; }
    const c = CFG.intereses[o.categoria]; const deseo = (CFG.listaDeseos || []).find(d => (o.titulo + ' ' + (o.producto || '')).toLowerCase().includes(d.buscar.toLowerCase()) && o.precio && o.precio <= d.precioMaximoUSD);
    if (deseo) o.deseo = deseo.buscar;
    let alerta = false; const barato = o.precio != null && o.precio < A.precioMinimoUSD;
    if (deseo) alerta = true;
    else if (c && c.activo && !barato) {
      const d = o.descuento || 0; const s = o.puntaje;
      if (o.relampago && d >= A.relampagoDescuentoMinimo && (s == null || s >= A.puntajeMinimoGemini - 15)) alerta = true;
      else if (d >= c.descuentoMinimo && (s == null || s >= A.puntajeMinimoGemini)) alerta = true;
      else if (s != null && s >= 90) alerta = true;
      else if (o.minimo && d >= c.descuentoMinimo - 10 && (s == null || s >= A.puntajeMinimoGemini - 10)) alerta = true;
    }
    o.excepcional = alerta; if (alerta) avisos.push(o);
  }
  /* 5. Telegram */
  avisos.sort((a, b) => (b.relampago - a.relampago) || ((b.puntaje || 0) - (a.puntaje || 0)) || ((b.descuento || 0) - (a.descuento || 0)));
  const enviar = avisos.slice(0, A.maxAvisosPorRevision);
  for (const o of enviar) { const cap = textoAviso(o); const ok = o.img ? await telegram('sendPhoto', { photo: o.img, caption: cap.slice(0, 1020) }) : await telegram('sendMessage', { text: cap }); if (ok) { o.avisado = true; estado.avisos++; } await dormir(400); }
  if (avisos.length > enviar.length) await telegram('sendMessage', { text: `…y ${avisos.length - enviar.length} ofertas excepcionales más. Véalas en la página del radar.` });
  /* 6. guardar */
  const limite = Date.now() - (CFG.guardarDias || 14) * 864e5;
  const limpia = o => ({ id: o.id, titulo: o.titulo, producto: o.producto || '', categoria: o.categoria, precio: o.precio, precioAntes: o.precioAntes, descuento: o.descuento, puntaje: o.puntaje ?? null, motivo: o.motivo || '', tipo: o.tipo || (o.relampago ? 'relampago' : 'oferta'), relampago: !!o.relampago, minimo: !!o.minimo, deseo: o.deseo || '', excepcional: !!o.excepcional, avisado: !!o.avisado, img: o.img, enlace: o.enlace, amazon: o.amazon, fuente: o.fuente, visto: o.visto, ia: !!o.ia });
  const lista = nuevas.map(limpia).concat(previas).filter(o => Date.parse(o.visto) > limite).slice(0, 800);
  escribir(F_OFERTAS, { actualizado: estado.ultimaRevision, ofertas: lista });
  Object.keys(vistos).forEach(k => { if (vistos[k] < Date.now() - 30 * 864e5) delete vistos[k]; }); escribir(F_VISTOS, vistos); escribir(F_HIST, hist);
  estado.duracionSeg = Math.round((Date.now() - t0) / 1000); estado.total = lista.length; estado.intereses = Object.fromEntries(Object.entries(CFG.intereses).map(([k, c]) => [k, { nombre: c.nombre, activo: c.activo, descuentoMinimo: c.descuentoMinimo }]));
  estado.alarma = A; estado.listaDeseos = CFG.listaDeseos;
  const prevE = leer(F_ESTADO, {}); estado.historialAvisos = [{ t: estado.ultimaRevision, nuevas: estado.nuevas, avisos: estado.avisos }].concat(prevE.historialAvisos || []).slice(0, 144);
  escribir(F_ESTADO, estado); log(`Listo: ${nuevas.length} nuevas · ${avisos.length} excepcionales · ${estado.avisos} avisos enviados · Gemini: ${estado.gemini}`);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
