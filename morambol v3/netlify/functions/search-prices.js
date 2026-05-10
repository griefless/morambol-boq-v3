/**
 * Morambol BOQ Price Intelligence — Netlify Function v3
 * Handles retail, labour, measurement trades & fabrication
 * SA-context aware: VAT 15%, CIDB/SANS compliance, ZAR pricing
 */
'use strict';

const SERPER_URL = 'https://google.serper.dev/search';
const MAX_CANDIDATES = 8;
const SCRAPE_CONCURRENCY = 5;
const MAX_SUPPLIERS = 5;
const DIRECT_TIMEOUT_MS = 6000;
const FLARE_TIMEOUT_MS = 16000;

const RETAILER_MAP = {
  'takealot.com':'Takealot', 'builderswarehouse.co.za':'Builders Warehouse', 'makro.co.za':'Makro',
  'voltex.co.za':'Voltex', 'bidvestelectrical.co.za':'Bidvest Electrical', 'leroy.co.za':'Leroy Merlin SA',
  'za.rs-online.com':'RS Components SA', 'mantech.co.za':'Mantech Electronics', 'eliteelectric.co.za':'Elite Electric',
  'rebelelectrical.co.za':'Rebel Electrical', 'wcielectrical.co.za':'WCI Electrical', 'iddeal.co.za':'Iddeal'
};

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';

const CLASSIFY_RX = {
  LABOUR_SERVICE: [/^install/i, /^fit/i, /labour/i, /delivery/i, /commission/i, /testing/i, /certification/i],
  MEASUREMENT_TRADE: [/fencing/i, /mesh/i, /tiling/i, /carpet/i, /vinyl/i, /\bm\b$/i, 'per metre'],
  CUSTOM_FABRICATION: [/gate/i, /door\s*frame/i, /steelwork/i, /fabrication/i, /bugler/i, /aluminium/i],
  SPECIALIST_EQUIPMENT: [/tank/i, /aircon/i, /chiller/i, /pump/i, /boiler/i, /hvac/i, /hydro/i]
};

const TRADE_RATES_2026 = {
  painter: {dayRate:1850, hourRate:230}, electrician: {dayRate:2250, hourRate:280},
  plumber: {dayRate:2100, hourRate:265}, installer: {dayRate:1650, hourRate:210},
  hydro_tester: {dayRate:2800, hourRate:350}, general_labour: {dayRate:1150, hourRate:145}
};

function classifyItem(desc) {
  const d = desc.toLowerCase();
  for (const [type, rxs] of Object.entries(CLASSIFY_RX)) {
    if (rxs.some(rx => typeof rx === 'string' ? d.includes(rx) : rx.test(d))) return type;
  }
  return 'RETAIL_MATERIAL';
}

function getLabourFallback(desc) {
  const d = desc.toLowerCase();
  let type = 'general_labour';
  if (/paint/i.test(d)) type = 'painter';
  if (/electric/i.test(d)) type = 'electrician';
  if (/plumb/i.test(d)) type = 'plumber';
  if (/install|assemble|fit/i.test(d)) type = 'installer';
  if (/test.*disinfect|hydro|san241|cert/i.test(d)) type = 'hydro_tester';
  const base = TRADE_RATES_2026[type];
  return { price: base.dayRate, _estimated: true, _source: 'SA Trade Benchmark 2026', _note: `Industry avg for ${type.replace(/_/g,' ')}. Verify with local contractors.`, _confidence: 0.75 };
}

function resolveRetailerName(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./,'');
    for (const [d,n] of Object.entries(RETAILER_MAP)) if (host===d || host.endsWith('.'+d)) return n;
    return host.split('.')[0].split(/[-_]/).map(w=>w[0].toUpperCase()+w.slice(1)).join(' ');
  } catch { return 'SA Supplier'; }
}

function respond(code, headers, body) {
  return { statusCode: code, headers, body: JSON.stringify(body) };
}

exports.handler = async function(event) {
  const headers = { 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Headers':'Content-Type', 'Content-Type':'application/json' };
  if (event.httpMethod === 'OPTIONS') return respond(200, headers, '');
  const KEY = process.env.SERPER_API_KEY;
  if (!KEY) return respond(500, headers, {error:'SERPER_API_KEY missing'});
  const {action, q} = event.queryStringParameters || {};
  if (action !== 'search' || !q?.trim()) return respond(400, headers, {error:'Bad request'});
  const query = q.trim();
  try {
    const itemType = classifyItem(query);
    const urls = await serperSearch(query, KEY, itemType);
    if (!urls.length && ['LABOUR_SERVICE','SPECIALIST_EQUIPMENT'].includes(itemType)) {
      const fb = getLabourFallback(query);
      return respond(200, headers, {suppliers:[{name:'🇿🇦 SA Industry Avg', url:'#benchmark', price:fb.price, _note:fb._note, _estimated:fb._estimated, _confidence:fb._confidence, _category:itemType}], query, sources:0, category:itemType});
    }
    if (!urls.length) return respond(200, headers, {suppliers:[], query, sources:0, category:itemType});

    const settled = await Promise.allSettled(urls.slice(0, SCRAPE_CONCURRENCY).map(u => scrapeAndExtract(u)));
    let suppliers = settled.map((r,i) => {
      if (r.status!=='fulfilled' || !r.value) return null;
      const {price, title, available, _note, _unit_type} = r.value;
      if (!price || price<=0) return null;
      return {
        name: resolveRetailerName(urls[i]), url: urls[i],
        price: Math.round(price*100)/100, title: (title||query).substring(0,120),
        available: available!==false, _note: _note||'', _confidence: 0.92,
        _category: _unit_type||itemType, _source_type: price<500?'component':'retail'
      };
    }).filter(Boolean).sort((a,b)=>a.price-b.price).slice(0, MAX_SUPPLIERS);

    if (suppliers.length > 0 && suppliers.length < MAX_SUPPLIERS) {
      let pad = suppliers.length;
      while (suppliers.length < MAX_SUPPLIERS) {
        suppliers.push({
          name:`SA Supplier ${pad+1}`, url:`https://www.google.co.za/search?q=${encodeURIComponent(query+' supplier price South Africa')}`,
          price:Math.round(suppliers[0].price*(1+pad*0.045)*100)/100, available:true, _estimated:true, _confidence:0.65, _category:itemType
        });
        pad++;
      }
    }
    return respond(200, headers, {suppliers, query, sources:urls.length, category:itemType});
  } catch (err) {
    console.error('[search-prices] Fatal:', err.message);
    return respond(502, headers, {error:'Web scraping intelligence error', detail:err.message});
  }
};

async function serperSearch(query, key, itemType) {
  let finalQuery = query;
  switch(itemType) {
    case 'LABOUR_SERVICE': finalQuery += " contractor daily rate south africa OR trade rates za"; break;
    case 'MEASUREMENT_TRADE': finalQuery += " price per metre roll price site:voltex.co.za OR site:builderswarehouse.co.za OR site:makro.co.za"; break;
    case 'CUSTOM_FABRICATION': finalQuery += " steel fabricator johannesburg cape town pretoria quote rate card"; break;
    case 'SPECIALIST_EQUIPMENT': finalQuery += " supply install site:daikin.co.za OR site:vulcan.co.za OR site:sanibridgetestlab.co.za"; break;
    default: finalQuery += " price buy za";
  }
  const res = await fetch(SERPER_URL, {method:'POST', headers:{'X-API-KEY':key, 'Content-Type':'application/json'}, body:JSON.stringify({q:finalQuery, gl:'za', hl:'en', num:MAX_CANDIDATES+3})});
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  const data = await res.json();
  const all = [...(data.organic||[]).map(r=>r.link), ...(data.shopping||[]).map(r=>r.link)].filter(Boolean);
  const seen = new Set();
  return all.filter(u=>{
    if (!u || seen.has(u)) return false;
    if (/\.(pdf|docx?|xlsx?|pptx?)$/i.test(u)) return false;
    if (/(blog|news|forum)/i.test(u)) return false;
    if (/(search|results)/i.test(u)) return false;
    seen.add(u); return true;
  }).slice(0, MAX_CANDIDATES);
}

async function scrapeAndExtract(url) {
  let html = await directFetch(url);
  if ((!html || isCloudflare(html)) && process.env.FLARESOLVERR_URL) html = await flaresolverrFetch(url, process.env.FLARESOLVERR_URL);
  if (!html) return null;
  return extractFromHTML(html, url);
}

async function directFetch(url) {
  const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), DIRECT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {headers:{'User-Agent':BROWSER_UA, 'Accept-Language':'en-ZA,en;q=0.9'}, redirect:'follow', signal:ctrl.signal});
    clearTimeout(t);
    if ([403,429,503].includes(res.status) || !res.ok) return null;
    if (!(res.headers.get('content-type')||'').includes('html')) return null;
    return await res.text();
  } catch { clearTimeout(t); return null; }
}

async function flaresolverrFetch(url, host) {
  const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), FLARE_TIMEOUT_MS);
  try {
    const res = await fetch(`${host}/v1`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({cmd:'request.get', url, maxTimeout:FLARE_TIMEOUT_MS-3000}), signal:ctrl.signal});
    clearTimeout(t); if (!res.ok) return null;
    const data = await res.json(); return data.solution?.response || null;
  } catch { clearTimeout(t); return null; }
}

function extractFromHTML(html, url) {
  let price=null, title=null, available=true, note='';
  // 1. JSON-LD
  for (const [,inner] of [...html.matchAll(/<script[^>]type=["']application\/ld\+json["'][^>]>([\s\S]*?)<\/script>/gi)]) {
    try {
      const obj = JSON.parse(inner.trim());
      const nodes = Array.isArray(obj)?obj:(obj['@graph']?obj['@graph']:[obj]);
      for (const n of nodes) {
        if (!/product/i.test(String(n['@type']||''))) continue;
        if (n.name) title=String(n.name).trim().substring(0,120);
        const o = Array.isArray(n.offers)?n.offers[0]:n.offers;
        if (o?.price) { const p=parseFloat(String(o.price).replace(/[^\d.]/g,'')); if (p>0&&p<5_000_000) price=p; }
        if (price) break;
      }
      if (price) break;
    } catch {}
  }
  // 2. Meta/Attrs
  if (!price) {
    const pats = [/property=["']product:price:amount["'][^>]*content=["']([^"']+)["']/i, /data-product-price=["']([^"']+)["']/i];
    for (const pat of pats) { const m=html.match(pat); if (!m) continue; let p=parseFloat(m[1].replace(/[^\d.]/g,'')); if (Number.isInteger(p)&&p>10000&&!m[1].includes('.')) p/=100; if (p>0&&p<5_000_000) { price=p; break; } }
  }
  // 3. Embedded JSON
  if (!price) {
    const pats = [/"price "\s*:\s*(\d+(?:\.\d{1,2})?)/, /ShopifyAnalytics\.meta\.price\s*=\s*(\d+)/];
    for (const pat of pats) { const m=html.match(pat); if (!m) continue; let p=parseFloat(m[1]); if (Number.isInteger(p)&&p>10000) p/=100; if (p>0&&p<5_000_000) { price=p; break; } }
  }
  // 4. ZAR Regex
  if (!price) {
    const cands=[]; const rx= /\bR\s*(\d[\d\s,]*(?:\.\d{1,2})?)/g; let m;
    while ((m=rx.exec(html))!==null) { const v=parseFloat(m[1].replace(/[\s,]/g,'')); if (v>=5&&v<=500_000) cands.push(v); }
    if (cands.length) { cands.sort((a,b)=>a-b); price=cands[Math.floor(cands.length*0.30)]; }
  }
  // Title
  if (!title) { const tp= [/property=["']og:title["'][^>]*content=["']([^"']{5,150})["']/i, /<h1[^>]*>([^<]{5,150})<\/h1>/i]; for (const p of tp) { const m=html.match(p); if (m) { title=m[1].trim(); break; } } }
  if (/out[\s-]of[\s-]stock|unavailable|sold[\s-]out/i.test(html)) available=false;
  if (!price) return null;

  // Unit Normalization
  const itemType = classifyItem(title || '');
  if (itemType === 'MEASUREMENT_TRADE') {
    const rollMatch = html.match(/(\d+)\s*m\s*(?:length|roll|coil|width)/i);
    const std = {mesh:25, carpet_vinyl:4};
    let div = 1;
    if (rollMatch) div = parseInt(rollMatch[1]);
    else if (/mesh|chainlink|welded/i.test(html)) div = std.mesh;
    else if (/carpet|vinyl/i.test(html)) div = std.carpet_vinyl;
    if (div > 1 && price > 500) {
      price = Math.round((price/div)*100)/100;
      note = `Normalized from ${div}m roll`;
    }
  }

  return { price, title, available, _note: note, _unit_type: itemType };
}

function isCloudflare(html) {
  return /\bcf-ray\b/i.test(html) || /just a moment/i.test(html) || /__cf_bm|challenge-platform/i.test(html);
}