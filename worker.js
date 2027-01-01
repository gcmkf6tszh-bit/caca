import { expandScheduleRows } from "./schedule-parser.mjs";
const CHANNEL_ID = "-1001683046425";
const MAX_AUTH_AGE_SECONDS = 24 * 60 * 60;
const FUTURE_CLOCK_TOLERANCE_SECONDS = 60;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type, x-telegram-init-data, cache-control",
      "vary": "Origin"
    }
  });
}

async function hmacSha256(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
}
function toHex(bytes) { return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""); }
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function verifyTelegramInitData(initData, botToken) {
  if (!initData || initData.length > 8192) return { ok: false, reason: "missing_or_oversized_init_data" };
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return { ok: false, reason: "invalid_hash" };
  params.delete("hash");
  const entries = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = entries.map(([key, value]) => key + "=" + value).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await hmacSha256(encoder.encode("WebAppData"), encoder.encode(botToken));
  const calculatedHash = toHex(await hmacSha256(secretKey, encoder.encode(dataCheckString)));
  if (!safeEqual(calculatedHash, receivedHash.toLowerCase())) return { ok: false, reason: "signature_mismatch" };
  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(authDate) || authDate > now + FUTURE_CLOCK_TOLERANCE_SECONDS || now - authDate > MAX_AUTH_AGE_SECONDS) {
    return { ok: false, reason: "auth_date_expired" };
  }
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return { ok: false, reason: "invalid_user" }; }
  if (!user || !Number.isSafeInteger(user.id)) return { ok: false, reason: "invalid_user" };
  return { ok: true, user, authDate };
}
async function checkChannelMembership(userId, botToken) {
  const response = await fetch("https://api.telegram.org/bot" + botToken + "/getChatMember", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: CHANNEL_ID, user_id: userId }),
    signal: AbortSignal.timeout(8000)
  });
  let result;
  try { result = await response.json(); } catch { throw new Error("telegram_invalid_response_http_" + response.status); }
  if (!response.ok) throw new Error("telegram_http_" + response.status);
  if (!result.ok || !result.result) throw new Error("telegram_api_" + (Number.isInteger(result.error_code) ? result.error_code : "unknown"));
  return result.result;
}

async function getChannelMember(userId, botToken) {
  const response = await fetch("https://api.telegram.org/bot" + botToken + "/getChatMember", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: CHANNEL_ID, user_id: userId })
  });
  let result;
  try { result = await response.json(); } catch { throw new Error("telegram_invalid_response_http_" + response.status); }
  if (!response.ok) throw new Error("telegram_http_" + response.status);
  if (!result.ok || !result.result) throw new Error("telegram_api_" + (Number.isInteger(result.error_code) ? result.error_code : "unknown"));
  return result.result;
}

async function authenticate(initData, env) {
  if (!env.BOT_TOKEN) return { response: json({ error: "server_not_configured", diagnostic: "server_not_configured" }, 503) };
  let verified;
  try { verified = await verifyTelegramInitData(initData, env.BOT_TOKEN); }
  catch { return { response: json({ error: "auth_verification_failed" }, 500) }; }
  if (!verified.ok) return { response: json({ error: "unauthorized", reason: verified.reason }, 401) };
  let channelMember;
  try {
    channelMember = await checkChannelMembership(verified.user.id, env.BOT_TOKEN);
    const isMember = ["creator", "administrator", "member"].includes(channelMember.status) ||
      (channelMember.status === "restricted" && channelMember.is_member === true);
    if (!isMember) return { response: json({ error: "channel_subscription_required" }, 403) };
  } catch (error) {
    const diagnostic = typeof error?.message === "string" && /^telegram_(?:http_\d+|api_\d+|invalid_response_http_\d+)$/.test(error.message)
      ? error.message : "telegram_request_failed";
    return { response: json({ error: "membership_check_unavailable", diagnostic }, 502) };
  }
  return { user: verified.user, member: channelMember };
}
async function withTimeout(promise, timeoutMs, code){
 let timer;
 try{
  return await Promise.race([
   promise,
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(code)),timeoutMs);})
  ]);
 }finally{if(timer!==undefined)clearTimeout(timer);}
}
async function ensureProfile(db, user) {
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(`INSERT INTO profiles (telegram_id, username, first_name, last_name, photo_url, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name,
    last_name=excluded.last_name, photo_url=excluded.photo_url, updated_at=excluded.updated_at`)
    .bind(String(user.id), user.username || null, user.first_name || "", user.last_name || "", user.photo_url || null, now, now).run();
}
async function requireDb(env) {
  if (!env.DB) return json({ error: "database_not_configured", diagnostic: "D1 binding DB is missing" }, 503);
  return null;
}
async function ensurePhotoTables(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    author_telegram_id TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    object_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'published',
    created_at INTEGER NOT NULL,
    FOREIGN KEY(author_telegram_id) REFERENCES profiles(telegram_id)
  )`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_photos_created ON photos(status, created_at DESC)").run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS photo_likes (
    photo_id TEXT NOT NULL,
    telegram_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(photo_id, telegram_id),
    FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE,
    FOREIGN KEY(telegram_id) REFERENCES profiles(telegram_id)
  )`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_photo_likes_photo ON photo_likes(photo_id)").run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS photo_reactions (
    photo_id TEXT NOT NULL,
    telegram_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(photo_id, telegram_id),
    FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE,
    FOREIGN KEY(telegram_id) REFERENCES profiles(telegram_id)
  )`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_photo_reactions_photo ON photo_reactions(photo_id)").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS app_migrations (key TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)").run();
  const reactionMigration = await db.prepare("SELECT key FROM app_migrations WHERE key=?").bind("photo_reactions_from_photo_likes_v1").first();
  if (!reactionMigration) {
    await db.prepare("INSERT OR IGNORE INTO photo_reactions (photo_id, telegram_id, emoji, created_at) SELECT photo_id, telegram_id, '❤️', created_at FROM photo_likes").run();
    await db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)").bind("photo_reactions_from_photo_likes_v1", Math.floor(Date.now()/1000)).run();
  }
}
async function extractPdfText(buffer, expectedGroup = "") {
 const bytes=new Uint8Array(buffer);let raw="";
 for(let i=0;i<bytes.length;i+=32768)raw+=String.fromCharCode(...bytes.subarray(i,i+32768));
 if(!raw.startsWith("%PDF-"))throw new Error("unsupported_page");
 const objects=[...raw.matchAll(/(\d+)\s+\d+\s+obj([\s\S]*?)endobj/g)].map(m=>m[2]),maps=[];
 const parseCMap = body => {
  if(!body.includes("begincmap"))return;
  const map=new Map();
  for(const b of body.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
   for(const p of b[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi))
    map.set(parseInt(p[1],16),String.fromCharCode(...(p[2].match(/.{4}/g)||[]).map(x=>parseInt(x,16))));
  for(const b of body.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)){
   for(const p of b[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi)){
    const first=parseInt(p[1],16),last=parseInt(p[2],16),base=parseInt(p[3],16);
    if(last-first<4096)for(let n=first;n<=last;n++)map.set(n,String.fromCharCode(base+n-first));
   }
   for(const p of b[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*\[([\s\S]*?)\]/gi)){
    const first=parseInt(p[1],16),last=parseInt(p[2],16),vals=[...p[3].matchAll(/<([0-9a-f]+)>/gi)];
    for(let n=first;n<=last&&n-first<vals.length;n++){
     const hex=vals[n-first][1];map.set(n,String.fromCharCode(...(hex.match(/.{4}/g)||[]).map(x=>parseInt(x,16))));
    }
   }
  }
  if(map.size)maps.push(map);
 };
 for(const body of objects){
  parseCMap(body);
  const p=body.indexOf("stream");if(p<0)continue;
  const dict=body.slice(0,p);if(!dict.includes("/FlateDecode"))continue;
  let stream=body.slice(p+6).replace(/^\r?\n/,"");const end=stream.indexOf("endstream");if(end<0)continue;
  const data=stream.slice(0,end).replace(/[\r\n]+$/,"");
  try{
   const input=Uint8Array.from(data,c=>c.charCodeAt(0)),ds=new DecompressionStream("deflate");
   const ab=await new Response(new Blob([input]).stream().pipeThrough(ds)).arrayBuffer(),a=new Uint8Array(ab);
   let decoded="";for(let i=0;i<a.length;i+=32768)decoded+=String.fromCharCode(...a.subarray(i,i+32768));
   parseCMap(decoded);
  }catch{}
 }
 const decode=(hex,map)=>{const s=hex.replace(/\s/g,"");let out="";for(let i=0;i<s.length;){let ok=false;for(const n of [4,2,1]){const p=s.slice(i,i+n*2);if(p.length!==n*2)continue;const c=parseInt(p,16);if(map?.has(c)){out+=map.get(c);i+=n*2;ok=true;break;}}if(!ok){const c=parseInt(s.slice(i,i+2),16);out+=c>=32&&c<127?String.fromCharCode(c):" ";i+=2;}}return out;};
 const normalize=value=>String(value||"").toLocaleUpperCase("ru").replace(/[ABCEHIKMOPTXY]/g,ch=>({A:"А",B:"В",C:"С",E:"Е",H:"Н",I:"И",K:"К",M:"М",O:"О",P:"Р",T:"Т",X:"Х",Y:"У"}[ch]||ch)).replace(/[.\s-]+/g,"");
 const wanted=normalize(expectedGroup),chunks=[];
 for(const body of objects){
  const p=body.indexOf("stream");if(p<0)continue;
  const dict=body.slice(0,p);let stream=body.slice(p+6).replace(/^\r?\n/,"");const end=stream.indexOf("endstream");if(end<0)continue;
  let data=stream.slice(0,end).replace(/[\r\n]+$/,"");
  if(dict.includes("/FlateDecode")){
   try{const input=Uint8Array.from(data,c=>c.charCodeAt(0)),ds=new DecompressionStream("deflate"),ab=await new Response(new Blob([input]).stream().pipeThrough(ds)).arrayBuffer(),a=new Uint8Array(ab);data="";for(let i=0;i<a.length;i+=32768)data+=String.fromCharCode(...a.subarray(i,i+32768));}catch{continue;}
  }
  if(!/\bBT\b/.test(data))continue;
  const mapsToTry=maps.length?maps:[null];let candidates=[];
  for(const map of mapsToTry){
   let out="";
   for(const m of data.matchAll(/<([0-9a-f\s]+)>\s*Tj|\[((?:[\s\S])*?)\]\s*TJ|\(([^)]*)\)\s*Tj/gi)){
    if(m[1])out+=decode(m[1],map)+" ";
    else if(m[2])for(const x of m[2].matchAll(/<([0-9a-f\s]+)>/gi))out+=decode(x[1],map);
    else if(m[3])out+=m[3]+" ";
   }
   const normalized=out.replace(/\s+/g," ").trim();
   if(normalized&&!candidates.includes(normalized))candidates.push(normalized);
  }
  const matching=wanted?candidates.filter(x=>normalize(x).includes(wanted)):[];
  // PDF exports from TSPK can mix several embedded fonts inside one page stream.
  // A single CMap may decode only part of that stream, so keep every decoding
  // candidate when none contains the requested group instead of discarding all
  // but the first two font interpretations.
  const chosen=matching.length?matching:candidates;
  if(chosen.length)chunks.push(...chosen);
 }
 const text=chunks.join("\n").slice(0,100000);if(!text.trim())throw new Error("pdf_text_unavailable");return text;
}

async function extractXlsxRows(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("unsupported_page");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = Math.max(0, bytes.length - 65557); i <= bytes.length - 22; i++) {
    if (view.getUint32(i, true) === 0x06054b50) eocd = i;
  }
  if (eocd < 0) throw new Error("unsupported_page");
  const count = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder("utf-8");
  const entries = new Map();
  let cursor = centralOffset;
  for (let i = 0; i < count && cursor + 46 <= bytes.length; i++) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    entries.set(name, { method, compressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  async function readEntry(name) {
    const entry = entries.get(name);
    if (!entry) return null;
    const p = entry.localOffset;
    if (p + 30 > bytes.length || view.getUint32(p, true) !== 0x04034b50) return null;
    const nameLength = view.getUint16(p + 26, true);
    const extraLength = view.getUint16(p + 28, true);
    const start = p + 30 + nameLength + extraLength;
    const end = start + entry.compressedSize;
    if (end > bytes.length) return null;
    const data = bytes.slice(start, end);
    if (entry.method === 0) return decoder.decode(data);
    if (entry.method !== 8) return null;
    try {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return await new Response(stream).text();
    } catch { return null; }
  }
  const xmlText = value => String(value || "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
  const sharedXml = await readEntry("xl/sharedStrings.xml");
  const shared = sharedXml ? [...sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m => [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => xmlText(x[1])).join("")) : [];
  const sheetNames = [...entries.keys()].filter(name => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)).sort();
  if (!sheetNames.length) throw new Error("unsupported_page");
  const output = [];
  for (const sheetName of sheetNames) {
    const xml = await readEntry(sheetName);
    if (!xml) continue;
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1], body = cellMatch[2];
        const ref = attrs.match(/\br="([A-Z]+)\d+"/i);
        if (!ref) continue;
        let column = 0;
        for (const ch of ref[1].toUpperCase()) column = column * 26 + ch.charCodeAt(0) - 64;
        column--;
        const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || "";
        const value = (body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/) || [])[1];
        let text = "";
        if (type === "s" && value !== undefined) text = shared[Number(value)] || "";
        else if (type === "inlineStr") text = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => xmlText(x[1])).join("");
        else if (value !== undefined) text = xmlText(value);
        else text = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => xmlText(x[1])).join("");
        cells[column] = String(text).trim();
      }
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (cells.some(Boolean)) output.push(cells);
      if (output.length >= 1200) return output;
    }
  }
  if (!output.length) throw new Error("spreadsheet_unreadable");
  return output;
}

async function readResponseBytes(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error("schedule_page_too_large");
    return bytes;
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("schedule_page_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function fetchScheduleSource(url, options = {}, attempts = 3, timeoutMs = 18000) {
  const retryable = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, { ...options, cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
      if (retryable.has(response.status) && attempt < attempts - 1) {
        try { await response.body?.cancel(); } catch {}
        const retryAfter = Number(response.headers.get("retry-after"));
        await new Promise(resolve => setTimeout(resolve, Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(8000, retryAfter * 1000) : Math.min(5000, 650 * 2 ** attempt)));
        continue;
      }
      const bytes = await readResponseBytes(response, 8 * 1024 * 1024);
      return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      lastError = error;
      if (error?.message === "schedule_page_too_large") throw error;
      if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, Math.min(5000, 650 * 2 ** attempt)));
    }
  }
  throw lastError || new Error("schedule_site_unavailable");
}

async function inspectSchedulePage(rawUrl, group, depth = 0, visited = new Set(), requestedDate = "") {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error("invalid_schedule_url"); }
  // Track the entry page as well as linked documents so institution-specific
  // PDF handling can verify which official timetable route led to the file.
  visited.add(parsed.toString());
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port && parsed.port !== "443") throw new Error("unsafe_schedule_url");
  const host = parsed.hostname.toLowerCase();
  const siteHost = value => String(value || "").toLowerCase().replace(/^www\./, "");
  const tspkSp3Route = siteHost(host) === "tspk-mo.ru" &&
    [...visited].some(value => {
      try { const u = new URL(value); return siteHost(u.hostname) === "tspk-mo.ru" && /^\/student\/timetable\/3\//i.test(u.pathname); }
      catch { return false; }
    });
  if (visited.size > 24) throw new Error("schedule_search_limit");
  // No institution-specific URL assumptions: discover timetable pages from the
  // submitted URL and, when a copied deep link is missing, its parent page.
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || !host.includes(".")) throw new Error("unsafe_schedule_url");
  let response;
  try {
    for (let hop = 0; hop < 4; hop++) {
      const freshUrl = new URL(parsed.toString());
      freshUrl.searchParams.set("_cabot_refresh", String(Date.now()));
      response = await fetchScheduleSource(freshUrl.toString(), { headers: { "accept": "text/html,application/xhtml+xml,application/pdf,application/octet-stream,*/*", "cache-control": "no-cache", "pragma": "no-cache" }, redirect: "manual" }, 2, 9000);
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      if (!location || hop === 3) throw new Error("schedule_redirect_not_supported");
      const next = new URL(location, parsed);
      if (next.protocol !== "https:" || siteHost(next.hostname) !== siteHost(host) || next.username || next.password || next.port && next.port !== "443") throw new Error("schedule_redirect_not_supported");
      parsed = next;
    }
  } catch (error) {
    if (error?.message === "schedule_redirect_not_supported") throw error;
    throw new Error("schedule_site_unavailable");
  }
  if (!response?.ok) {
    if (response?.status === 404 && depth < 3) {
      const parent = new URL(parsed.toString());
      const parts = parent.pathname.split("/").filter(Boolean);
      if (parts.length) {
        parts.pop();
        parent.pathname = "/" + (parts.length ? parts.join("/") + "/" : "");
        parent.search = "";
        parent.hash = "";
        if (!visited.has(parent.toString())) {
          visited.add(parent.toString());
          try {
            return await inspectSchedulePage(parent.toString(), group, depth + 1, visited, requestedDate);
          } catch {}
        }
        // If a deep link is broken, also search from the site's root instead
        // of stopping at a failed parent URL.
        const root = new URL(parsed.origin + "/");
        if (!visited.has(root.toString())) {
          visited.add(root.toString());
          try {
            return await inspectSchedulePage(root.toString(), group, depth + 1, visited, requestedDate);
          } catch {}
        }
      }
    }
    throw new Error("schedule_site_unavailable");
  }
  const type = response.headers.get("content-type") || "";
  const length = Number(response.headers.get("content-length") || 0);
  if (length > 5 * 1024 * 1024) throw new Error("schedule_page_too_large");
  if (type.includes("application/pdf") || parsed.pathname.toLowerCase().endsWith(".pdf")) {
    let pdfText;
    try {
      const pdfBytes = await readResponseBytes(response, 5 * 1024 * 1024);
      pdfText = await extractPdfText(pdfBytes, group);
    } catch (error) {
      if (error?.message === "pdf_text_unavailable" || error?.message === "schedule_page_too_large") throw error;
      throw new Error("unsupported_page");
    }
    const norm = value => String(value || "").toLocaleUpperCase("ru").replace(/[ABCEHIKMOPTXY]/g,ch=>({A:"А",B:"В",C:"С",E:"Е",H:"Н",I:"И",K:"К",M:"М",O:"О",P:"Р",T:"Т",X:"Х",Y:"У"}[ch]||ch)).replace(/[.\s-]+/g,"");
    // Never return a PDF timetable for a group that is not actually present.
    // The old SP #3 exception exposed unrelated groups when text extraction failed.
    if (!norm(pdfText).includes(norm(group))) throw new Error("group_not_found");
    return { rows: pdfText.split(/\n+/).map(x=>x.trim()).filter(Boolean).slice(0,1200), tableRows: [], links: [], excerpt: pdfText.slice(0,5000), pdfText, documentUrl: parsed.toString() };
  }
  if (type.includes("spreadsheetml") || /\.xlsx$/i.test(parsed.pathname)) {
    let workbookRows;
    try {
      const workbookBytes = await readResponseBytes(response, 5 * 1024 * 1024);
      workbookRows = await extractXlsxRows(workbookBytes);
    } catch (error) {
      if (error?.message === "spreadsheet_unreadable" || error?.message === "schedule_page_too_large") throw error;
      throw new Error("unsupported_page");
    }
    const normalize = value => String(value || "").toLocaleUpperCase("ru")
      .replace(/[ABCEHIKMOPTXY]/g, ch => ({A:"А",B:"В",C:"С",E:"Е",H:"Н",I:"И",K:"К",M:"М",O:"О",P:"Р",T:"Т",X:"Х",Y:"У"}[ch] || ch))
      .replace(/[.\s-]+/g, "");
    const wanted = normalize(group);
    const found = workbookRows.some(row => row.some(cell => {
      const value = normalize(cell);
      return value === wanted || (wanted.length >= 3 && value.includes(wanted));
    }));
    if (!found) throw new Error("group_not_found");
    const textRows = workbookRows.map(row => row.filter(Boolean).join(" | ")).filter(Boolean);
    return { rows: textRows.slice(0, 1200), tableRows: workbookRows.slice(0, 900), links: [], excerpt: textRows.join("\\n").slice(0, 5000) };
  }
  if (!type.includes("text/html") && !type.includes("application/xhtml+xml")) throw new Error("unsupported_page");
  if (length > 2 * 1024 * 1024) throw new Error("schedule_page_too_large");
  const htmlBytes = await readResponseBytes(response, 2 * 1024 * 1024);
  const boundedHtmlResponse = new Response(htmlBytes, { headers: response.headers });
  const rows = [], rawTableRows = [], links = [];
  let activeRow = null, currentCell = null, currentCells = [], bodyText = "", activeAnchor = null, currentTableId = 0;
  const transformed = new HTMLRewriter()
    .on("table", {
      element() { currentTableId++; }
    })
    .on("tr", {
      element(el) {
        activeRow = "";
        currentCells = [];
        el.onEndTag(() => {
          if (activeRow && activeRow.trim()) rows.push(activeRow.replace(/\s+/g, " ").trim());
          if (currentCells.length) rawTableRows.push({ tableId: currentTableId, cells: currentCells });
          activeRow = null; currentCell = null; currentCells = [];
        });
      },
      text(chunk) { if (activeRow !== null && activeRow.length < 1500) activeRow += chunk.text; }
    })
    .on("td, th", {
      element(el) {
        currentCell = {
          text: "",
          rowspan: Math.max(1, Math.min(100, Number(el.getAttribute("rowspan")) || 1)),
          colspan: Math.max(1, Math.min(50, Number(el.getAttribute("colspan")) || 1))
        };
        el.onEndTag(() => { if (currentCell !== null) currentCells.push(currentCell); currentCell = null; });
      },
      text(chunk) { if (currentCell !== null && currentCell.text.length < 800) currentCell.text += chunk.text; }
    })
    .on("body", { text(chunk) { if (bodyText.length < 120000) bodyText += chunk.text; } })
    .on("a", {
      element(el) {
        const href = el.getAttribute("href");
        if (!href || links.length >= 80) return;
        try {
          const u = new URL(href, parsed);
          if (u.protocol === "https:" && siteHost(u.hostname) === siteHost(host) && !u.username && !u.password && (!u.port || u.port === "443")) {
            const item = { url: u.toString(), text: [el.getAttribute("title"), el.getAttribute("aria-label")].filter(Boolean).join(" ") };
            links.push(item);
            activeAnchor = item;
            el.onEndTag(() => { if (activeAnchor === item) activeAnchor = null; });
          }
        } catch {}
      },
      text(chunk) {
        if (activeAnchor && activeAnchor.text.length < 180) activeAnchor.text += " " + chunk.text;
      }
    })
    .transform(boundedHtmlResponse);
  await transformed.text();
  const tableRows = expandScheduleRows(rawTableRows);
  const normalizeGroup = value => String(value || "").toLocaleUpperCase("ru")
    .replace(/[ABCEHIKMOPTXY]/g, ch => ({A:"А",B:"В",C:"С",E:"Е",H:"Н",I:"И",K:"К",M:"М",O:"О",P:"Р",T:"Т",X:"Х",Y:"У"}[ch] || ch))
    .replace(/[.\s-]+/g, "");
  const normalizedGroup = normalizeGroup(group);
  const matchedIndexes = rows.map((row, i) => normalizeGroup(row).includes(normalizedGroup) ? i : -1).filter(i => i >= 0);
  const bodyLines = bodyText.split(/\n|\r|(?<=\s{2,})/).map(x => x.trim()).filter(Boolean);
  const bodyMatches = bodyLines.map((line, i) => normalizeGroup(line).includes(normalizedGroup) ? i : -1).filter(i => i >= 0);
  let resultRows = [], resultTableRows = [];
  const tableMatch = !normalizedGroup
    ? (tableRows.length ? 0 : -1)
    : tableRows.findIndex(cells => cells.some(cell => {
        const rawCell = String(cell || "");
        const normalizedCell = normalizeGroup(rawCell);
        if (normalizedCell === normalizedGroup || (normalizedGroup.length >= 3 && normalizedCell.includes(normalizedGroup))) return true;
        const parts = rawCell.split("/");
        const base = normalizeGroup(parts[0]);
        return parts.slice(1).some(part => {
          const suffix = normalizeGroup(part);
          if (/^\d{1,2}$/.test(suffix)) return base.replace(/\d$/, suffix) === normalizedGroup;
          return suffix === normalizedGroup;
        });
      }));
  if (tableMatch >= 0) {
    // Keep the full set of dated timetable tables; the browser selects only
    // the requested group's subject and adjacent classroom columns.
    resultTableRows = tableRows.slice(0, 900);
  }
  if (matchedIndexes.length) {
    const indexes = new Set();
    for (const i of matchedIndexes) for (let j = Math.max(0, i - 2); j <= Math.min(rows.length - 1, i + 12); j++) indexes.add(j);
    resultRows = [...indexes].sort((a,b)=>a-b).map(i=>rows[i]).slice(0,40);
  } else if (bodyMatches.length) {
    const i = bodyMatches[0]; resultRows = bodyLines.slice(Math.max(0,i-3),i+14);
  }
  // TSPK SP #3 pages are dated PDF indexes; always inspect their linked timetable file.
  if ((!resultRows.length && !resultTableRows.length || tspkSp3Route) && depth < 4) {
    const keyword = /распис|групп|schedule|учеб|занят|колледж|вуз|timetable|lesson|class|\.pdf(?:$|[?#])|\.xlsx?(?:$|[?#])|понедельник|вторник|среда|четверг|пятниц|суббот|воскресень/i;
    const fileLink = /\.pdf(?:$|[?#])|\.xlsx?(?:$|[?#])|\.docx?(?:$|[?#])|\.odt(?:$|[?#])|\.csv(?:$|[?#])/i;
    const genericDownload = /скачать|открыть|документ|файл|загрузить|download|open|document/i;
    const candidates = links
      .map(x => {
        const target = new URL(x.url);
        const file = fileLink.test(target.pathname + " " + target.search);
        const dateParts=requestedDate?requestedDate.split("-").reverse():[];
        const dateText=dateParts.length?dateParts.join("."):"";
        const dateCompact=dateParts.length?dateParts.map(x=>String(Number(x))).join("."):"";
        const dateShort=dateParts.length?[dateParts[0],dateParts[1],dateParts[2].slice(-2)].join("."):"";
        const dateShortCompact=dateParts.length?[String(Number(dateParts[0])),String(Number(dateParts[1])),dateParts[2].slice(-2)].join("."):"";
        const linkText=x.text+" "+target.pathname+" "+target.search;
        const dateMatch=!!dateText&&[dateText,dateCompact,dateShort,dateShortCompact].some(value=>linkText.includes(value));
        const score = (keyword.test(x.text) ? 3 : 0) + (keyword.test(target.pathname + " " + target.search) ? 4 : 0) + (file ? 6 : 0) + (genericDownload.test(x.text) ? 2 : 0) + (dateMatch ? 50 : 0);
        return { ...x, score, file, dateMatch };
      })
      // At deeper levels also follow document/download links even when the
      // site uses an opaque filename and a generic "Download" anchor.
      .filter(x => x.score > 0 || depth === 0)
      .sort((a,b) => b.score - a.score)
      .slice(0, 12);
    if (tspkSp3Route && requestedDate) {
      const datedCandidates = candidates.filter(candidate => candidate.dateMatch);
      if (datedCandidates.length) candidates.splice(0, candidates.length, ...datedCandidates);
      else throw new Error("tspk_schedule_date_not_published");
    }
    const failures = [];
    for (const candidate of candidates) {
      if (visited.has(candidate.url)) continue;
      if (visited.size >= 24) break;
      visited.add(candidate.url);
      try {
        const nested = await inspectSchedulePage(candidate.url, group, depth + 1, visited, requestedDate);
        return { ...nested, links: links.filter(x=>x.text.trim()).slice(0,12) };
      } catch (error) {
        failures.push(error?.message || "unknown_schedule_error");
      }
    }
    // Preserve a useful failure reason from linked files/pages instead of
    // flattening every parse/fetch problem into a misleading group_not_found.
    const meaningful = failures.find(x => x !== "group_not_found");
    if (meaningful) throw new Error(meaningful);
    if (tspkSp3Route) throw new Error("tspk_timetable_document_not_found");
  }
  if (!resultRows.length && !resultTableRows.length && !tspkSp3Route) throw new Error("group_not_found");
  return { rows: resultRows, tableRows: resultTableRows, links: links.filter(x=>x.text.trim()).slice(0,12), excerpt: bodyText.slice(0,5000) };
}


const TSPK_TIMETABLE_BASE = "https://www.tspk-mo.ru/student/timetable/3/";
function tspkRouteForDate(dateValue) {
  const match = String(dateValue || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error("invalid_schedule_date");
  const weekday = new Date(Date.UTC(Number(match[1]), Number(match[2])-1, Number(match[3]))).getUTCDay();
  if (weekday < 1 || weekday > 6) throw new Error("tspk_no_weekend_schedule");
  return TSPK_TIMETABLE_BASE + weekday;
}
async function discoverTspkDocumentUrl(route, requestedDate = "") {
  let response;
  try {
    response = await fetchScheduleSource(route, { headers: { "accept": "text/html,application/xhtml+xml" } }, 2, 8000);
  } catch { throw new Error("schedule_site_unavailable"); }
  if (!response.ok) throw new Error("schedule_site_unavailable");
  const html = await response.text();
  if (html.length > 2 * 1024 * 1024) throw new Error("schedule_page_too_large");
  const candidates = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const hrefMatch = match[1].match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    try {
      const target = new URL(hrefMatch[1].replace(/&amp;/g, "&"), route);
      if (target.protocol !== "https:" || target.hostname.replace(/^www\./i, "").toLowerCase() !== "tspk-mo.ru") continue;
      if (!/\.pdf(?:$|[?#])/i.test(target.pathname + target.search)) continue;
      const label = match[2].replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
      const dateParts = requestedDate ? requestedDate.split("-").reverse() : [];
      const dateFormats = dateParts.length ? [
        dateParts.join("."),
        dateParts.map((part,index)=>index===2?part.slice(-2):String(Number(part))).join("."),
        [String(Number(dateParts[0])),String(Number(dateParts[1])),dateParts[2].slice(-2)].join(".")
      ] : [];
      const dateMatch = !requestedDate || dateFormats.some(value => (target.href + " " + label).includes(value));
      candidates.push({ url: target.toString(), label, dateMatch });
    } catch {}
  }
  if (!candidates.length) throw new Error("tspk_timetable_document_not_found");
  if (requestedDate) {
    const exact = candidates.find(item => item.dateMatch);
    if (!exact) throw new Error("tspk_schedule_date_not_published");
    return exact;
  }
  return candidates[0];
}
async function inspectTspkForDate(dateValue, allowLatest = false) {
  const route = tspkRouteForDate(dateValue);
  let document;
  try { document = await discoverTspkDocumentUrl(route, allowLatest ? "" : dateValue); }
  catch (error) {
    if (allowLatest && error?.message === "tspk_schedule_date_not_published") {
      document = await discoverTspkDocumentUrl(route, "");
    } else throw error;
  }

  // Resolve the timetable document once and extract its text for every TSPK
  // endpoint. Previously the groups endpoint received only the document URL,
  // then attempted to parse a missing pdfText field and silently returned [].
  const parsedUrl = new URL(document.url);
  if (parsedUrl.protocol !== "https:" ||
      parsedUrl.hostname.replace(/^www\./i, "").toLowerCase() !== "tspk-mo.ru") {
    throw new Error("invalid_tspk_document_url");
  }
  let response;
  try {
    response = await fetchScheduleSource(parsedUrl.toString(), {
      headers: { "accept": "application/pdf,application/octet-stream" }
    }, 2, 8000);
  } catch {
    throw new Error("schedule_site_unavailable");
  }
  if (!response.ok) throw new Error("schedule_site_unavailable");
  const bytes = await readResponseBytes(response, 5 * 1024 * 1024);
  const pdfText = await extractPdfText(bytes);
  if (!pdfText.trim()) throw new Error("pdf_text_unavailable");
  return { documentUrl: document.url, documentLabel: document.label, pdfText, pdfBytes: bytes };
}
function parseTspkGroups(pdfText) {
  const matches = String(pdfText || "").match(/(?:\d{2,6}-[А-ЯЁA-Z]{1,5}|[А-ЯЁA-Z]{1,5}-\d{2,3})/giu) || [];
  const groups = new Map();
  for (const raw of matches) {
    const value = raw.toLocaleUpperCase("ru").replace(/\s+/g, "");
    if (!groups.has(value)) groups.set(value, value);
  }
  return [...groups.values()].sort((a,b)=>a.localeCompare(b,"ru",{numeric:true}));
}
function parseTspkTeachers(pdfText) {
  const matches = String(pdfText || "").match(/[А-ЯЁ][а-яё-]+(?:\s+[А-ЯЁ][а-яё-]+)?\s+[А-ЯЁ]\.\s*[А-ЯЁ]\.?/gu) || [];
  const teachers = new Map();
  for (const raw of matches) {
    const name = raw.replace(/\s+/g," ").replace(/\s*\.\s*/g,". ").trim();
    const key = name.toLocaleLowerCase("ru").replace(/ё/g,"е").replace(/[.]/g,"").replace(/\s+/g," ").trim();
    if (!key) continue;
    const item = teachers.get(key) || { name, count: 0 };
    item.count++;
    teachers.set(key,item);
  }
  return [...teachers.values()].sort((a,b)=>a.name.localeCompare(b.name,"ru"));
}
const PPPK_SCHEDULE_PAGE = "https://www.perm-ppk.ru/student/schedule_and_timetables_of_the_educational_process/schedule_of_extramural/";
async function discoverPppkDocument(dateValue, campusValue) {
  const match = String(dateValue || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error("invalid_schedule_date");
  const campus = campusValue === "khab" ? "khab" : "bel";
  const day = String(Number(match[3]));
  const month = Number(match[2]);
  const fullMonths = ["","января","февраля","марта","апреля","мая","июня","июля","августа","сентября","октября","ноября","декабря"];
  const shortMonths = ["","янв","фев","мар","апр","мая","июн","июл","авг","сен","окт","ноя","дек"];
  const filename = campus === "khab"
    ? day + " " + shortMonths[month] + " " + match[1].slice(-2) + " Хаб.pdf"
    : day + " " + fullMonths[month] + ".docx";
  // Habarovskaya PDFs are linked directly from the schedule page; Belinskogo DOCX files are stored under the year folder.
  const target = campus === "khab"
    ? new URL(encodeURIComponent(filename), PPPK_SCHEDULE_PAGE)
    : new URL(match[1] + "/" + encodeURIComponent(filename), PPPK_SCHEDULE_PAGE);
  return { url: target.toString(), label: filename, type: campus === "khab" ? "pdf" : "docx" };
}
async function inspectPppkForDate(dateValue, campusValue) {
  const document = await discoverPppkDocument(dateValue, campusValue);
  return { ...document, date: dateValue, campus: campusValue === "khab" ? "khab" : "bel" };
}
async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS" && path.startsWith("/api/")) {
    return new Response(null, { status: 204, headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type, x-telegram-init-data, cache-control",
      "access-control-max-age": "86400", "vary": "Origin"
    }});
  }
  if (path === "/api/health" && request.method === "GET") {
    return json({ ok: true, service: "cabot-api", stage: "telegram-auth-and-community-api" });
  }
  if (path === "/api/auth" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const auth = await authenticate(body?.initData, env);
    if (auth.response) return auth.response;
    const isAdmin = ["creator", "administrator"].includes(auth.member.status);
    const isOwner = auth.member.status === "creator";
    let maintenanceEnabled = false;
    if (env.DB) {
      try {
        await withTimeout(ensureProfile(env.DB, auth.user), 3500, "profile_sync_timeout");
        maintenanceEnabled = await withTimeout((async()=>{
          await env.DB.prepare("CREATE TABLE IF NOT EXISTS app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL)").run();
          const maintenance = await env.DB.prepare("SELECT setting_value FROM app_settings WHERE setting_key='maintenance_mode'").first();
          return maintenance?.setting_value === "on";
        })(), 3500, "settings_check_timeout");
      } catch (error) {
        const diagnostic = error?.message === "profile_sync_timeout" || error?.message === "settings_check_timeout"
          ? error.message : "database_unavailable";
        return json({ error: "auth_backend_unavailable", diagnostic }, 503);
      }
      if (maintenanceEnabled && !isOwner) return json({ error: "maintenance_mode" }, 503);
    }
    return json({ ok: true, user: {
      id: auth.user.id, first_name: auth.user.first_name || "", last_name: auth.user.last_name || "",
      username: auth.user.username || null, photo_url: auth.user.photo_url || null, isAdmin, isOwner, maintenanceMode: isOwner ? maintenanceEnabled : undefined
    }});
  }
  if (path === "/api/admin/register-webhook" && request.method === "POST") {
    if (!env.WEBHOOK_SECRET) return json({ error: "server_not_configured", diagnostic: "webhook_secret_missing" }, 503);
    const auth = await authenticate(request.headers.get("x-telegram-init-data"), env);
    if (auth.response) return auth.response;
    let member;
    try { member = await getChannelMember(auth.user.id, env.BOT_TOKEN); }
    catch (error) {
      const diagnostic = typeof error?.message === "string" && /^telegram_(?:http_\d+|api_\d+|invalid_response_http_\d+)$/.test(error.message)
        ? error.message : "telegram_request_failed";
      return json({ error: "admin_check_failed", diagnostic }, 502);
    }
    if (!["creator", "administrator"].includes(member.status)) {
      return json({ error: "channel_admin_required" }, 403);
    }
    const webhookResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/setWebhook", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://cabot-ip.gcmkf6tszh.workers.dev/telegram/webhook",
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message"],
        drop_pending_updates: false
      })
    });
    let webhookResult;
    try { webhookResult = await webhookResponse.json(); }
    catch { return json({ error: "webhook_registration_failed", diagnostic: "telegram_invalid_response_http_" + webhookResponse.status }, 502); }
    if (!webhookResponse.ok || !webhookResult.ok) {
      return json({ error: "webhook_registration_failed", diagnostic: "telegram_api_" + (Number.isInteger(webhookResult.error_code) ? webhookResult.error_code : webhookResponse.status) }, 502);
    }
    return json({ ok: true, webhook: "registered" });
  }
  const publicPhotoImageMatch = path.match(/^\/api\/photos\/([a-f0-9-]+)\/image$/i);
  if (publicPhotoImageMatch && request.method === "GET") {
    if (!env.DB || !env.BOT_TOKEN) return json({ error: "photo_service_not_configured" }, 503);
    const row = await env.DB.prepare("SELECT object_key FROM photos WHERE id=? AND status='published'").bind(publicPhotoImageMatch[1]).first();
    if (!row?.object_key) return json({ error: "photo_not_found" }, 404);
    try {
      const infoResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getFile?file_id=" + encodeURIComponent(row.object_key));
      const info = await infoResponse.json();
      if (!infoResponse.ok || !info.ok || !info.result?.file_path) return json({ error: "telegram_file_unavailable" }, 502);
      const fileResponse = await fetch("https://api.telegram.org/file/bot" + env.BOT_TOKEN + "/" + info.result.file_path);
      if (!fileResponse.ok) return json({ error: "telegram_file_download_failed" }, 502);
      return new Response(fileResponse.body, { headers: {
        "content-type": fileResponse.headers.get("content-type") || "image/jpeg",
        "cache-control": "public, max-age=3600",
        "access-control-allow-origin": "*"
      }});
    } catch { return json({ error: "telegram_file_request_failed" }, 502); }
  }
  if (path === "/telegram/webhook" && request.method === "POST") {
    if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return json({ error: "webhook_forbidden" }, 403);
    }
    if (!env.DB) return json({ error: "database_not_configured" }, 503);
    let update;
    try { update = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    let webhookStage = "update_parse";
    try {
    webhookStage = "message_check";
    const incoming = update.message;
    if (incoming?.chat?.type === "private" && incoming.from?.id && Array.isArray(incoming.photo) && incoming.photo.length) {
      webhookStage = "profile_lookup";
      const senderId = String(incoming.from.id);
      const reply = async (text) => fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: senderId, text })
      });
      // Automatically create/update the sender profile so Telegram DM photos
      // can be published to the website feed without a prior website login.
      await ensureProfile(env.DB, incoming.from);
      await ensurePhotoTables(env.DB);
      console.warn("cabot_photo_storage_config", { botTokenPresent: Boolean(env.BOT_TOKEN), photoStorageChatIdPresent: Boolean(env.PHOTO_STORAGE_CHAT_ID) });
      if (!env.BOT_TOKEN) {
        await reply("Бот временно недоступен. Попробуй позже.");
        return json({ ok: true, storage_unavailable: true });
      }
      webhookStage = "rate_limit_lookup";
      const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE author_telegram_id=? AND created_at>?").bind(senderId, Math.floor(Date.now()/1000)-60).first();
      if (Number(recent?.n || 0) >= 3) {
        await reply("Можно отправить не больше трёх фото в минуту. Попробуй чуть позже.");
        return json({ ok: true, rate_limited: true });
      }
      const largest = incoming.photo[incoming.photo.length - 1];
      if (!largest?.file_id || Number(largest.file_size || 0) > 8 * 1024 * 1024) {
        await reply("Не удалось принять фото: размер должен быть не больше 8 МБ.");
        return json({ ok: true, invalid_photo: true });
      }
      webhookStage = "telegram_send_photo";
      const caption = String(incoming.caption || "").trim().slice(0, 240);
      try {
        const telegramResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendPhoto", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: env.PHOTO_STORAGE_CHAT_ID || "-1005675575698", photo: largest.file_id, caption: caption || undefined })
        });
        const telegramResult = await telegramResponse.json();
        const savedSizes = telegramResult.result?.photo || [];
        const storedFileId = savedSizes.length ? savedSizes[savedSizes.length - 1].file_id : "";
        if (!telegramResponse.ok || !telegramResult.ok || !storedFileId) {
          const telegramError = typeof telegramResult.description === "string"
            ? telegramResult.description.slice(0, 180)
            : "missing_photo_file_id";
          throw new Error("telegram_send_photo_failed_http_" + telegramResponse.status + ": " + telegramError);
        }
        webhookStage = "d1_insert_photo";
        const id = crypto.randomUUID();
        await env.DB.prepare("INSERT INTO photos (id, author_telegram_id, caption, object_key, status, created_at) VALUES (?, ?, ?, ?, 'published', ?)").bind(id, senderId, caption, storedFileId, Math.floor(Date.now()/1000)).run();
        webhookStage = "send_success_reply";
        await reply("Фото опубликовано в ленте Cabot.");
        return json({ ok: true, photo_pending: true });
      } catch (error) {
        console.error("cabot_photo_storage_failed", { stage: webhookStage, error: String(error?.message || error).slice(0, 300) });
        await reply("Не получилось сохранить фото. Попробуй отправить его ещё раз позже.");
        return json({ ok: true, photo_storage_failed: true });
      }
    }
    return json({ ok: true, ignored: true });
    } catch (error) {
      console.error("cabot_webhook_failed", { stage: webhookStage, error: String(error?.message || error).slice(0, 300) });
      return json({ ok: true, processing_error: true });
    }

  }
  if (!path.startsWith("/api/")) return json({ error: "not_found" }, 404);

  if (path === "/api/pppk/schedule/document" && request.method === "GET") {
    const requestedDate = url.searchParams.get("date") || "";
    const campus = url.searchParams.get("campus") === "khab" ? "khab" : "bel";
    try {
      const document = await inspectPppkForDate(requestedDate, campus);
      return json({ ok: true, ...document, checkedAt: new Date().toISOString() });
    } catch (error) {
      const code = String(error?.message || "pppk_schedule_unavailable");
      const statuses = { invalid_schedule_date:400, pppk_schedule_date_not_published:404, pppk_schedule_site_unavailable:502, pppk_schedule_page_too_large:413 };
      return json({ error: code }, statuses[code] || 422);
    }
  }
  if (path === "/api/pppk/schedule/file" && request.method === "GET") {
    const requestedDate = url.searchParams.get("date") || "";
    const campus = url.searchParams.get("campus") === "khab" ? "khab" : "bel";
    try {
      const document = await inspectPppkForDate(requestedDate, campus);
      const target = new URL(document.url);
      if (target.protocol !== "https:" || target.hostname.replace(/^www\./i,"").toLowerCase() !== "perm-ppk.ru") return json({ error: "invalid_pppk_document_url" }, 422);
      const response = await fetchScheduleSource(target.toString(), { headers: { "accept": "application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,*/*", "referer": PPPK_SCHEDULE_PAGE } }, 2, 12000);
      if (!response.ok) return response.status === 404 || response.status === 410 ? json({ error: "pppk_schedule_date_not_published" }, 404) : json({ error: "pppk_document_unavailable" }, 502);
      const bytes = await readResponseBytes(response, 8 * 1024 * 1024);
      if (document.type === "pdf" && String.fromCharCode(...bytes.slice(0,5)) !== "%PDF-") return json({ error: "pppk_document_invalid" }, 422);
      if (document.type === "docx" && (bytes[0] !== 0x50 || bytes[1] !== 0x4b)) return json({ error: "pppk_document_invalid" }, 422);
      return new Response(bytes, { headers: { "content-type": document.type === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, cache-control", "vary": "Origin" } });
    } catch (error) {
      const code = String(error?.message || "pppk_schedule_unavailable");
      const statuses = { invalid_schedule_date:400, pppk_schedule_date_not_published:404, pppk_schedule_site_unavailable:502, pppk_schedule_page_too_large:413 };
      return json({ error: code }, statuses[code] || 422);
    }
  }
  if (path === "/api/tspk/schedule/groups" && request.method === "GET") {
    const requestedDate = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("date") || "") ? url.searchParams.get("date") : new Date().toISOString().slice(0,10);
    try {
      let inspected;
      try { inspected = await inspectTspkForDate(requestedDate, true); }
      catch (error) {
        if (error?.message !== "tspk_no_weekend_schedule") throw error;
        const fallback = new Date(requestedDate + "T12:00:00Z");
        fallback.setUTCDate(fallback.getUTCDate() + (fallback.getUTCDay() === 0 ? -1 : 1));
        inspected = await inspectTspkForDate(fallback.toISOString().slice(0,10), true);
      }
      const groups = parseTspkGroups(inspected.pdfText || "");
      const dateMatch = String(inspected.documentLabel || "").match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/) || String(inspected.documentUrl || "").match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/) || String(inspected.pdfText || "").match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
      const latestDate = dateMatch ? [dateMatch[3].length===2 ? "20"+dateMatch[3] : dateMatch[3],dateMatch[2].padStart(2,"0"),dateMatch[1].padStart(2,"0")].join("-") : null;
      return json({ ok: true, groups, latestDate, documentUrl: inspected.documentUrl, documentLabel: inspected.documentLabel, checkedAt: new Date().toISOString() });
    } catch (error) {
      const code = String(error?.message || "tspk_schedule_unavailable");
      const statuses = { tspk_schedule_date_not_published:404, tspk_no_weekend_schedule:422, schedule_site_unavailable:502, unsupported_page:422, pdf_text_unavailable:422, schedule_page_too_large:413 };
      return json({ error: code }, statuses[code] || 422);
    }
  }
  if (path === "/api/tspk/schedule/teachers" && request.method === "GET") {
    const requestedDate = url.searchParams.get("date") || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) return json({ error: "invalid_schedule_date" }, 400);
    try {
      const inspected = await inspectTspkForDate(requestedDate, false);
      const teachers = parseTspkTeachers(inspected.pdfText || "");
      if (!teachers.length) return json({ error: "tspk_teachers_not_found" }, 422);
      return json({ ok: true, teachers, date: requestedDate, documentUrl: inspected.documentUrl || null });
    } catch (error) {
      const code = String(error?.message || "tspk_schedule_unavailable");
      const statuses = { tspk_schedule_date_not_published:404, tspk_no_weekend_schedule:422, schedule_site_unavailable:502, unsupported_page:422, pdf_text_unavailable:422, schedule_page_too_large:413 };
      return json({ error: code }, statuses[code] || 422);
    }
  }
  if (path === "/api/tspk/schedule/pdf" && request.method === "GET") {
    const requestedDate = url.searchParams.get("date") || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) return json({ error: "invalid_schedule_date" }, 400);
    try {
      const inspected = await inspectTspkForDate(requestedDate, false);
      const documentUrl = new URL(inspected.documentUrl || "");
      if (documentUrl.protocol !== "https:" || documentUrl.hostname.replace(/^www\./i,"").toLowerCase() !== "tspk-mo.ru") return json({ error: "invalid_tspk_document_url" }, 422);
      const bytes = inspected.pdfBytes;
      if (!(bytes instanceof Uint8Array) || bytes.length < 5 || String.fromCharCode(...bytes.slice(0,5)) !== "%PDF-") return json({ error: "tspk_document_invalid" }, 422);
      return new Response(bytes, { headers: { "content-type": "application/pdf", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, cache-control", "vary": "Origin" } });
    } catch (error) {
      const code = String(error?.message || "tspk_schedule_unavailable");
      const statuses = { tspk_schedule_date_not_published:404, tspk_no_weekend_schedule:422, schedule_site_unavailable:502, unsupported_page:422, pdf_text_unavailable:422, schedule_page_too_large:413 };
      return json({ error: code }, statuses[code] || 422);
    }
  }
  if (path === "/api/schedule/teachers" && request.method === "GET") {
    const sources = [
      { id: "pkris", label: "ПКРиС", url: "https://berpt.ru/spo/spo-2/558-raspisanie-zanyatij" },
      { id: "pssz", label: "ПССЗ", url: "https://berpt.ru/spo/prepodavatelskij-sostav/raspisanie-uchebnykh-zanyatij" }
    ];
    const requestedDate = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("date") || "") ? url.searchParams.get("date") : "";
    const cachedSections = new Map();
    if (env.DB) {
      try {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS schedule_teacher_cache (cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
        // Keep a last-known-good timetable per source, not only per exact day.
        // The published page usually contains several dates; cached rows can still
        // supply the teacher directory when today's upstream page is temporarily down.
        for (const source of sources) {
          const cached = await env.DB.prepare("SELECT cache_key, payload, updated_at FROM schedule_teacher_cache WHERE cache_key LIKE ? ORDER BY updated_at DESC LIMIT 1")
            .bind(source.id + "|%").first();
          if (!cached) continue;
          try {
            const payload = JSON.parse(cached.payload);
            if (payload && payload.ok === true && Array.isArray(payload.tableRows) && payload.tableRows.length) {
              cachedSections.set(source.id, { ...payload, stale: true, cacheSavedAt: Number(cached.updated_at) || 0, cachedForDate: String(cached.cache_key).slice(source.id.length + 1) });
            }
          } catch {}
        }
      } catch (error) {
        console.error("schedule_teacher_cache_read_failed", { error: String(error?.message || error).slice(0, 220) });
      }
    }
    const results = await Promise.all(sources.map(async source => {
      try {
        const inspected = await inspectSchedulePage(source.url, "", 0, new Set(), requestedDate);
        const payload = { id: source.id, label: source.label, tableRows: inspected.tableRows || [], rows: inspected.rows || [], pdfText: inspected.pdfText || null, documentUrl: inspected.documentUrl || null, ok: true };
        if (env.DB && payload.tableRows.length) {
          try {
            await env.DB.prepare("INSERT INTO schedule_teacher_cache (cache_key, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at")
              .bind(source.id + "|" + requestedDate, JSON.stringify(payload), Math.floor(Date.now() / 1000)).run();
          } catch (cacheError) {
            console.error("schedule_teacher_cache_write_failed", { section: source.id, error: String(cacheError?.message || cacheError).slice(0, 220) });
          }
        }
        return payload;
      } catch (error) {
        const cached = cachedSections.get(source.id);
        if (cached) {
          console.warn("schedule_teacher_cache_fallback", { section: source.id, upstreamError: String(error?.message || "schedule_site_unavailable").slice(0, 140) });
          return { ...cached, id: source.id, label: source.label, ok: true, stale: true };
        }
        return { id: source.id, label: source.label, ok: false, error: String(error?.message || "schedule_site_unavailable") };
      }
    }));
    return json({ sections: results, checkedAt: new Date().toISOString(), cacheFallback: results.some(section => section.stale) });
  }
  if (path === "/api/schedule/groups" && request.method === "GET") {
    const sources = [
      { id: "pkris", label: "ПКРиС", url: "https://berpt.ru/spo/spo-2/558-raspisanie-zanyatij" },
      { id: "pssz", label: "ПССЗ", url: "https://berpt.ru/spo/prepodavatelskij-sostav/raspisanie-uchebnykh-zanyatij" }
    ];
    const normalize = value => String(value || "").toLocaleUpperCase("ru")
      .replace(/[ABCEHIKMOPTXY]/g, ch => ({A:"А",B:"В",C:"С",E:"Е",H:"Н",I:"И",K:"К",M:"М",O:"О",P:"Р",T:"Т",X:"Х",Y:"У"}[ch] || ch))
      .replace(/[.\s\-—–]+/g, "");
    const groupCode = value => /^[А-ЯЁA-Z]{2,6}\d{2,4}$/.test(normalize(value));
    // Keep the last successfully parsed group lists in D1. BPT occasionally
    // has transient origin failures; one failed section must not blank both
    // selectors when a previously verified list is available.
    const cachedSections = new Map();
    try {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS schedule_group_cache (section_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
      const cached = await env.DB.prepare("SELECT section_id, payload FROM schedule_group_cache").all();
      for (const row of cached.results || []) {
        try {
          const value = JSON.parse(row.payload);
          if (value && Array.isArray(value.groups) && value.groups.length) cachedSections.set(row.section_id, value);
        } catch {}
      }
    } catch (error) {
      console.error("schedule_group_cache_read_failed", { error: String(error?.message || error).slice(0, 250) });
    }
    const inspectedSections = await Promise.all(sources.map(async source => {
      try {
        return { source, inspected: await inspectSchedulePage(source.url, "", 0, new Set(), "") };
      } catch (error) {
        return { source, error };
      }
    }));
    const sections = [];
    for (const result of inspectedSections) {
      const { source, inspected, error } = result;
      let parsedSection = null;
      if (!error) {
        // Keep a full verified source-page snapshot so a later request for a
        // different group/date can still work when the institution site is down.
        if (env.DB && Array.isArray(inspected.tableRows) && inspected.tableRows.length) {
          try {
            const pagePayload = {
              url: source.url,
              rows: inspected.rows || [],
              tableRows: inspected.tableRows || [],
              links: inspected.links || [],
              excerpt: inspected.excerpt || "",
              pdfText: inspected.pdfText || null,
              documentUrl: inspected.documentUrl || null
            };
            const serialized = JSON.stringify(pagePayload);
            if (serialized.length <= 900000) {
              await env.DB.prepare("CREATE TABLE IF NOT EXISTS schedule_source_page_cache (source_url TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
              await env.DB.prepare("INSERT INTO schedule_source_page_cache (source_url, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(source_url) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at")
                .bind(source.url, serialized, Math.floor(Date.now() / 1000)).run();
            }
          } catch (cacheError) {
            console.error("schedule_source_page_cache_write_failed", { section: source.id, error: String(cacheError?.message || cacheError).slice(0, 220) });
          }
        }
        const groups = new Map(), dates = [];
        for (const row of (inspected.tableRows || [])) {
          const cells = Array.isArray(row) ? row.map(value => String(value || "").trim()) : [];
          for (const raw of cells) {
            const value = raw.replace(/\s+/g, " ").trim();
            if (!value || !/[-—–]/.test(value)) continue;
            const parts = value.split("/");
            const base = parts[0].trim();
            if (!groupCode(base)) continue;
            const add = candidate => {
              const canonical = candidate.toLocaleUpperCase("ru").replace(/\s*[—–-]\s*/g, "-").replace(/\s+/g, "");
              const key = normalize(canonical);
              if (groupCode(canonical) && !groups.has(key)) groups.set(key, canonical);
            };
            add(base);
            for (const partRaw of parts.slice(1)) {
              const part = partRaw.trim();
              if (groupCode(part)) add(part);
              else if (/^\d{1,2}$/.test(part)) add(base.replace(/\d$/, part));
            }
          }
          const rowText = cells.join(" ");
          const match = rowText.match(/(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{2,4})|(\d{4})-(\d{2})-(\d{2})/);
          if (match) {
            let year = Number(match[3] || match[4]);
            if (year < 100) year += 2000;
            const day = Number(match[1] || match[6]), month = Number(match[2] || match[5]);
            if (year && month >= 1 && month <= 12 && day >= 1 && day <= 31) dates.push([year, String(month).padStart(2,"0"), String(day).padStart(2,"0")].join("-"));
          }
        }
        const sortedGroups = [...groups.values()].sort((a,b) => a.localeCompare(b, "ru", {numeric:true}));
        if (sortedGroups.length) {
          parsedSection = { id: source.id, label: source.label, url: source.url, groups: sortedGroups, latestDate: dates.sort().slice(-1)[0] || null };
          try {
            await env.DB.prepare("INSERT INTO schedule_group_cache (section_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(section_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at")
              .bind(source.id, JSON.stringify(parsedSection), Math.floor(Date.now()/1000)).run();
          } catch (cacheError) {
            console.error("schedule_group_cache_write_failed", { section: source.id, error: String(cacheError?.message || cacheError).slice(0, 250) });
          }
        }
      }
      if (parsedSection) {
        sections.push({ ...parsedSection, stale: false });
        continue;
      }
      const cached = cachedSections.get(source.id);
      if (cached) {
        sections.push({ ...cached, stale: true });
        console.warn("schedule_group_cache_fallback", { section: source.id, upstreamError: String(error?.message || "bpt_groups_not_found").slice(0, 160) });
        continue;
      }
      const code = String(error?.message || "bpt_groups_not_found");
      // A failure in one BPT department must not discard a valid list from
      // the other department. Keep an explicit unavailable entry so the UI
      // can disable only that department while the working one stays usable.
      sections.push({ id: source.id, label: source.label, url: source.url, groups: [], latestDate: null, stale: false, unavailable: true, error: code });
    }
    const usableSections = sections.filter(section => Array.isArray(section.groups) && section.groups.length > 0);
    if (!usableSections.length) {
      const firstError = sections.find(section => section.error)?.error || "bpt_groups_not_found";
      const statuses = { schedule_site_unavailable:502, unsupported_page:422, schedule_page_too_large:413, schedule_search_limit:422 };
      return json({ error: firstError, sections, checkedAt: new Date().toISOString() }, statuses[firstError] || 422);
    }
    return json({ sections, checkedAt: new Date().toISOString(), cacheFallback: sections.some(section => section.stale), partial: sections.some(section => section.unavailable) });
  }
  if (path === "/api/schedule/lookup" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const sourceUrl = typeof body.url === "string" ? body.url.trim().slice(0, 1500) : "";
    const group = typeof body.group === "string" ? body.group.trim().slice(0, 100) : "";
    const requestedDate = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : "";
    if (!sourceUrl || !group) return json({ error: "url_and_group_required" }, 400);
    const allowedScheduleUrls = new Set([
      "https://berpt.ru/spo/spo-2/558-raspisanie-zanyatij",
      "https://berpt.ru/spo/prepodavatelskij-sostav/raspisanie-uchebnykh-zanyatij"
    ]);
    if (!allowedScheduleUrls.has(sourceUrl.replace(/\/$/, ""))) return json({ error: "invalid_schedule_url" }, 400);
    const sectionId = sourceUrl.includes("/prepodavatelskij-sostav/") ? "pssz" : "pkris";
    const normalizedGroup = group.toLocaleUpperCase("ru").replace(/ё/g, "е").replace(/[.\s\-—–]+/g, "");
    const cacheKey = sourceUrl.replace(/\/$/, "") + "|" + normalizedGroup + "|" + (requestedDate || "latest");
    let cachedSchedule = null, cachedSourcePage = null;
    if (env.DB) {
      try {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS schedule_source_page_cache (source_url TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
        const sourceRow = await env.DB.prepare("SELECT payload, updated_at FROM schedule_source_page_cache WHERE source_url=?").bind(sourceUrl).first();
        if (sourceRow) {
          const payload = JSON.parse(sourceRow.payload);
          if (payload && payload.url === sourceUrl && Array.isArray(payload.tableRows) && payload.tableRows.length) {
            cachedSourcePage = { payload, updatedAt: Number(sourceRow.updated_at) || 0 };
          }
        }
      } catch (cacheError) {
        console.error("schedule_source_page_cache_read_failed", { section: sectionId, error: String(cacheError?.message || cacheError).slice(0, 220) });
      }
      try {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS schedule_result_cache (cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
        const cachedRow = await env.DB.prepare("SELECT payload, updated_at FROM schedule_result_cache WHERE cache_key=?").bind(cacheKey).first();
        if (cachedRow) {
          const payload = JSON.parse(cachedRow.payload);
          if (payload && payload.ok === true && payload.group === group && payload.url === sourceUrl &&
              Array.isArray(payload.tableRows) && payload.tableRows.length) {
            cachedSchedule = { payload, updatedAt: Number(cachedRow.updated_at) || 0 };
          }
        }
      } catch (cacheError) {
        console.error("schedule_result_cache_read_failed", { section: sectionId, error: String(cacheError?.message || cacheError).slice(0, 250) });
      }
    }
    // Serve a verified D1 snapshot immediately on normal selection. The
    // explicit refresh button bypasses this path and checks the official source.
    if (body.forceRefresh !== true && cachedSchedule) {
      const now = Math.floor(Date.now() / 1000);
      return json({
        ...cachedSchedule.payload, cacheFallback: true,
        cacheSavedAt: cachedSchedule.updatedAt ? new Date(cachedSchedule.updatedAt * 1000).toISOString() : null,
        cacheAgeSeconds: cachedSchedule.updatedAt ? Math.max(0, now - cachedSchedule.updatedAt) : null,
        warning: "Мгновенно показана последняя проверенная копия. Нажми «Обновить», чтобы проверить официальный источник."
      });
    }
    if (body.forceRefresh !== true && cachedSourcePage) {
      const normalizedCell = value => String(value || "").toLocaleUpperCase("ru").replace(/ё/g, "е").replace(/[ABCEHIKMOPTXY]/g, ch => ({A:"А",B:"В",C:"С",E:"Е",H:"Н",I:"И",K:"К",M:"М",O:"О",P:"Р",T:"Т",X:"Х",Y:"У"}[ch] || ch)).replace(/[.\s\-—–]+/g, "");
      const wanted = normalizedCell(group);
      const hasGroup = cachedSourcePage.payload.tableRows.some(row => Array.isArray(row) && row.some(cell =>
        String(cell || "").split(/[|,;\s\/]+/).some(token => normalizedCell(token) === wanted)
      ));
      if (hasGroup) {
        const now = Math.floor(Date.now() / 1000);
        return json({
          ok: true, url: sourceUrl, group,
          rows: cachedSourcePage.payload.rows || [],
          tableRows: cachedSourcePage.payload.tableRows,
          links: cachedSourcePage.payload.links || [],
          excerpt: cachedSourcePage.payload.excerpt || "",
          pdfText: cachedSourcePage.payload.pdfText || null,
          documentUrl: cachedSourcePage.payload.documentUrl || null,
          cacheFallback: true,
          cacheSavedAt: cachedSourcePage.updatedAt ? new Date(cachedSourcePage.updatedAt * 1000).toISOString() : null,
          cacheAgeSeconds: cachedSourcePage.updatedAt ? Math.max(0, now - cachedSourcePage.updatedAt) : null,
          warning: "Мгновенно показана последняя сохранённая официальная таблица. Нажми «Обновить», чтобы проверить источник."
        });
      }
    }
    let inspected = null, lastError = null;
    for (let attempt = 0; attempt < 1; attempt++) {
      try {
        inspected = await inspectSchedulePage(sourceUrl, group, 0, new Set(), requestedDate);
        break;
      } catch (error) {
        lastError = error;
        if (String(error?.message || "") !== "schedule_site_unavailable" || attempt === 1) break;
        await new Promise(resolve => setTimeout(resolve, 450 * (attempt + 1)));
      }
    }
    if (inspected) {
      const payload = {
        ok: true, url: sourceUrl, group, rows: inspected.rows || [], tableRows: inspected.tableRows || [],
        links: inspected.links || [], excerpt: inspected.excerpt || "", pdfText: inspected.pdfText || null,
        documentUrl: inspected.documentUrl || null
      };
      if (env.DB && payload.tableRows.length) {
        try {
          const serialized = JSON.stringify(payload);
          if (serialized.length <= 900000) {
            await env.DB.prepare("INSERT INTO schedule_result_cache (cache_key, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at")
              .bind(cacheKey, serialized, Math.floor(Date.now() / 1000)).run();
          }
        } catch (cacheError) {
          console.error("schedule_result_cache_write_failed", { section: sectionId, error: String(cacheError?.message || cacheError).slice(0, 250) });
        }
      }
      return json({ ...payload, cacheFallback: false, checkedAt: new Date().toISOString() });
    }
    const code = String(lastError?.message || "schedule_site_unavailable");
    // Treat transient upstream/network failures uniformly. A forced refresh must
    // still return the last verified timetable when the publisher is offline.
    const upstreamUnavailable = code === "schedule_site_unavailable" ||
      /^(?:fetch failed|network error|network request failed|timeout|timed out|operation was aborted)$/i.test(code) ||
      /^(?:upstream_http_|schedule_source_http_|telegram_http_)?5\d\d$/i.test(code);
    if (upstreamUnavailable && cachedSchedule) {
      const now = Math.floor(Date.now() / 1000);
      return json({
        ...cachedSchedule.payload, cacheFallback: true,
        cacheSavedAt: cachedSchedule.updatedAt ? new Date(cachedSchedule.updatedAt * 1000).toISOString() : null,
        cacheAgeSeconds: cachedSchedule.updatedAt ? Math.max(0, now - cachedSchedule.updatedAt) : null,
        warning: "Источник БПТ временно недоступен; показана ранее проверенная копия расписания."
      });
    }
    if (upstreamUnavailable && cachedSourcePage) {
      const normalizedCell = value => String(value || "").toLocaleUpperCase("ru").replace(/ё/g, "е").replace(/[ABCEHIKMOPTXY]/g, ch => ({A:"А",B:"В",C:"С",E:"Е",H:"Н",I:"И",K:"К",M:"М",O:"О",P:"Р",T:"Т",X:"Х",Y:"У"}[ch] || ch)).replace(/[.\s\-—–]+/g, "");
      const wanted = normalizedCell(group);
      const hasGroup = cachedSourcePage.payload.tableRows.some(row => Array.isArray(row) && row.some(cell =>
        String(cell || "").split(/[\/|,;\s]+/).some(token => normalizedCell(token) === wanted)
      ));
      if (hasGroup) {
        const now = Math.floor(Date.now() / 1000);
        return json({
          ok: true, url: sourceUrl, group,
          rows: cachedSourcePage.payload.rows || [],
          tableRows: cachedSourcePage.payload.tableRows,
          links: cachedSourcePage.payload.links || [],
          excerpt: cachedSourcePage.payload.excerpt || "",
          pdfText: cachedSourcePage.payload.pdfText || null,
          documentUrl: cachedSourcePage.payload.documentUrl || null,
          cacheFallback: true,
          cacheSavedAt: cachedSourcePage.updatedAt ? new Date(cachedSourcePage.updatedAt * 1000).toISOString() : null,
          cacheAgeSeconds: cachedSourcePage.updatedAt ? Math.max(0, now - cachedSourcePage.updatedAt) : null,
          warning: "Сайт БПТ временно недоступен; показана последняя сохранённая копия официальной таблицы."
        });
      }
    }
    const statuses = { invalid_schedule_url:400, unsafe_schedule_url:400, schedule_redirect_not_supported:422, unsupported_page:422, pdf_text_unavailable:422, spreadsheet_unreadable:422, schedule_search_limit:422, group_not_found:404, tspk_schedule_date_not_published:404, schedule_page_too_large:413, schedule_site_unavailable:502 };
    return json({ error: code }, statuses[code] || 422);
  }
  const dbError = await requireDb(env);
  if (dbError) return dbError;
  // Telegram Mini Apps may block cross-origin preflight requests in embedded WebViews.
  // Read the signed initData from a cloned JSON body as a fallback to the legacy header.
  const scheduleAuthBody = path === "/api/schedule" && request.method === "POST"
    ? await request.clone().json().catch(() => null)
    : null;
  const auth = await authenticate(request.headers.get("x-telegram-init-data") || scheduleAuthBody?.initData, env);
  if (auth.response) return auth.response;
  const user = auth.user;
  const uid = String(user.id);

  if (path === "/api/schedule" && request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (path === "/api/schedule" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const sourceUrl = typeof body.url === "string" ? body.url.trim().slice(0, 1500) : "";
    const group = typeof body.group === "string" ? body.group.trim().slice(0, 100) : "";
    const requestedDate = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : "";
    if (!sourceUrl || !group) return json({ error: "url_and_group_required" }, 400);
    const allowedScheduleUrls = new Set([
      "https://berpt.ru/spo/spo-2/558-raspisanie-zanyatij",
      "https://berpt.ru/spo/prepodavatelskij-sostav/raspisanie-uchebnykh-zanyatij"
    ]);
    if (!allowedScheduleUrls.has(sourceUrl.replace(/\/$/, ""))) return json({ error: "invalid_schedule_url" }, 400);
    let inspected;
    try { inspected = await inspectSchedulePage(sourceUrl, group, 0, new Set(), requestedDate); }
    catch (error) {
      const code = String(error?.message || "schedule_site_unavailable");
      const statuses = { invalid_schedule_url:400, unsafe_schedule_url:400, schedule_redirect_not_supported:422, unsupported_page:422, pdf_text_unavailable:422, spreadsheet_unreadable:422, schedule_search_limit:422, group_not_found:404, tspk_schedule_date_not_published:404, schedule_page_too_large:413, schedule_site_unavailable:502 };
      return json({ error: code }, statuses[code] || 422);
    }
    // Persisting the preferred group is optional. A D1 write failure must never
    // turn a successfully fetched official timetable into a browser-level
    // "Load failed" network error.
    let preferenceSaved = true;
    try {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS participant_schedules (telegram_id TEXT PRIMARY KEY, source_url TEXT NOT NULL, group_name TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
      await env.DB.prepare("INSERT INTO participant_schedules (telegram_id, source_url, group_name, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(telegram_id) DO UPDATE SET source_url=excluded.source_url, group_name=excluded.group_name, updated_at=excluded.updated_at").bind(uid, sourceUrl, group, Math.floor(Date.now()/1000)).run();
    } catch (error) {
      preferenceSaved = false;
      console.error("schedule_preference_save_failed", { error: String(error?.message || error).slice(0, 300) });
    }
    return json({ ok: true, preferenceSaved, url: sourceUrl, group, rows: inspected.rows, tableRows: inspected.tableRows, links: inspected.links, excerpt: inspected.excerpt, pdfText: inspected.pdfText || null, documentUrl: inspected.documentUrl || null });
  }
  if (path === "/api/schedule" && request.method === "GET") {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS participant_schedules (telegram_id TEXT PRIMARY KEY, source_url TEXT NOT NULL, group_name TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
    const saved = await env.DB.prepare("SELECT source_url, group_name FROM participant_schedules WHERE telegram_id=?").bind(uid).first();
    if (!saved) return json({ error: "schedule_not_connected" }, 404);
    try {
      const inspected = await inspectSchedulePage(saved.source_url, saved.group_name);
      return json({ url: saved.source_url, group: saved.group_name, rows: inspected.rows, tableRows: inspected.tableRows, links: inspected.links, excerpt: inspected.excerpt, pdfText: inspected.pdfText || null });
    } catch (error) { return json({ error: String(error?.message || "schedule_site_unavailable") }, 422); }
  }
  if (path === "/api/schedule" && request.method === "DELETE") {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS participant_schedules (telegram_id TEXT PRIMARY KEY, source_url TEXT NOT NULL, group_name TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
    await env.DB.prepare("DELETE FROM participant_schedules WHERE telegram_id=?").bind(uid).run();
    return json({ ok: true });
  }
  await ensureProfile(env.DB, user);

  if (path === "/api/admin/photos/pending" && request.method === "GET") {
    if (auth.member.status !== "creator") return json({ error: "owner_required" }, 403);
    const rows = await env.DB.prepare("SELECT ph.id, ph.author_telegram_id, ph.caption, ph.object_key, ph.created_at, p.username, p.first_name, p.last_name, p.display_name FROM photos ph LEFT JOIN profiles p ON p.telegram_id=ph.author_telegram_id WHERE ph.status='pending' ORDER BY ph.created_at ASC LIMIT 100").all();
    return json({ pending: rows.results || [] });
  }
  const adminPhotoImageMatch = path.match(/^\/api\/admin\/photos\/([a-f0-9-]+)\/image$/i);
  if (adminPhotoImageMatch && request.method === "GET") {
    if (auth.member.status !== "creator") return json({ error: "owner_required" }, 403);
    const row = await env.DB.prepare("SELECT object_key FROM photos WHERE id=? AND status='pending'").bind(adminPhotoImageMatch[1]).first();
    if (!row?.object_key || !env.BOT_TOKEN) return json({ error: "photo_not_found" }, 404);
    try {
      const infoResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getFile?file_id=" + encodeURIComponent(row.object_key));
      const info = await infoResponse.json();
      if (!infoResponse.ok || !info.ok || !info.result?.file_path) return json({ error: "telegram_file_unavailable" }, 502);
      const fileResponse = await fetch("https://api.telegram.org/file/bot" + env.BOT_TOKEN + "/" + info.result.file_path);
      if (!fileResponse.ok) return json({ error: "telegram_file_download_failed" }, 502);
      return new Response(fileResponse.body, { headers: { "content-type": fileResponse.headers.get("content-type") || "image/jpeg", "cache-control": "private, no-store", "access-control-allow-origin": "*" }});
    } catch { return json({ error: "telegram_file_request_failed" }, 502); }
  }
  const photoDecisionMatch = path.match(/^\/api\/admin\/photos\/([a-f0-9-]+)\/decision$/i);
  if (photoDecisionMatch && request.method === "POST") {
    if (auth.member.status !== "creator") return json({ error: "owner_required" }, 403);
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    if (!["published", "rejected"].includes(body?.decision)) return json({ error: "invalid_decision" }, 400);
    const result = await env.DB.prepare("UPDATE photos SET status=? WHERE id=? AND status='pending'").bind(body.decision, photoDecisionMatch[1]).run();
    if (!result.meta?.changes) return json({ error: "pending_photo_not_found" }, 404);
    return json({ ok: true, status: body.decision });
  }
  if (path === "/api/admin/maintenance" && request.method === "POST") {
    if (auth.member.status !== "creator") return json({ error: "owner_required" }, 403);
    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    if (typeof body?.enabled !== "boolean") return json({ error: "invalid_enabled" }, 400);
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL)").run();
    await env.DB.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('maintenance_mode', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value").bind(body.enabled ? "on" : "off").run();
    return json({ ok: true, enabled: body.enabled });
  }

  if (path === "/api/game/leaderboard" && request.method === "DELETE") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch (error) { return json({ error: "admin_check_failed" }, 502); }
    if (!["creator", "administrator"].includes(member.status)) return json({ error: "admin_required" }, 403);
    await env.DB.prepare("DELETE FROM game_records").run();
    return json({ ok: true, reset: true });
  }
  if (path === "/api/game/leaderboard" && request.method === "GET") {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS game_records (
      telegram_id TEXT PRIMARY KEY,
      best_score INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (telegram_id) REFERENCES profiles(telegram_id)
    )`).run();
    const rows = await env.DB.prepare(`SELECT gr.telegram_id, gr.best_score,
      COALESCE(NULLIF(p.display_name,''), NULLIF(p.username,''), NULLIF(trim(p.first_name || ' ' || p.last_name),''), 'Игрок') AS name
      FROM game_records gr JOIN profiles p ON p.telegram_id=gr.telegram_id
      ORDER BY gr.best_score DESC, gr.updated_at ASC LIMIT 3`).all();
    const personal = await env.DB.prepare("SELECT best_score FROM game_records WHERE telegram_id=?").bind(uid).first();
    return json({ leaderboard: rows.results || [], personal_best: personal?.best_score ?? 0 });
  }
  if (path === "/api/game/leaderboard" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const bestScore = Number(body?.score);
    if (!Number.isSafeInteger(bestScore) || bestScore < 0 || bestScore > 10000000) return json({ error: "invalid_score" }, 400);
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS game_records (
      telegram_id TEXT PRIMARY KEY,
      best_score INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (telegram_id) REFERENCES profiles(telegram_id)
    )`).run();
    await env.DB.prepare(`INSERT INTO game_records (telegram_id, best_score, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(telegram_id) DO UPDATE SET
      best_score=MAX(game_records.best_score, excluded.best_score),
      updated_at=CASE WHEN excluded.best_score > game_records.best_score THEN excluded.updated_at ELSE game_records.updated_at END`)
      .bind(uid, bestScore, now).run();
    return json({ ok: true });
  }

  const lovedPostDeleteMatch = path.match(/^\/api\/loved\/posts\/([a-zA-Z0-9-]+)$/);
  if (lovedPostDeleteMatch && request.method === "DELETE") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch (error) { return json({ error: "admin_check_failed", diagnostic: String(error?.message || "unknown").slice(0,120) }, 502); }
    if (member.status !== "creator") return json({ error: "owner_required", telegram_status: member.status || "unknown" }, 403);
    const postId = lovedPostDeleteMatch[1];
    const post = await env.DB.prepare("SELECT id FROM loved_posts WHERE id=? AND status='published'").bind(postId).first();
    if (!post) return json({ error: "loved_post_not_found" }, 404);
    await env.DB.prepare("DELETE FROM loved_replies WHERE post_id=?").bind(postId).run();
    await env.DB.prepare("UPDATE loved_posts SET status='deleted' WHERE id=?").bind(postId).run();
    return json({ ok: true, id: postId });
  }
  if (path === "/api/loved/posts" && request.method === "GET") {
    const rows = await env.DB.prepare("SELECT lp.id, lp.text, lp.visibility, lp.created_at, CASE WHEN lp.visibility='anonymous' THEN 'Анонимно' ELSE COALESCE(NULLIF(p.display_name,''), NULLIF(p.username,''), NULLIF(trim(p.first_name || ' ' || p.last_name),''), 'Участник') END AS author_label FROM loved_posts lp LEFT JOIN profiles p ON p.telegram_id=lp.author_telegram_id WHERE lp.status='published' ORDER BY lp.created_at DESC LIMIT 100").all();
    const posts = [];
    for (const post of (rows.results || [])) {
      const replies = await env.DB.prepare("SELECT lr.id, lr.text, lr.visibility, lr.created_at, CASE WHEN lr.visibility='anonymous' THEN 'Анонимно' ELSE COALESCE(NULLIF(rp.display_name,''), NULLIF(rp.username,''), NULLIF(trim(rp.first_name || ' ' || rp.last_name),''), 'Участник') END AS author_label FROM loved_replies lr LEFT JOIN profiles rp ON rp.telegram_id=lr.author_telegram_id WHERE lr.post_id=? AND lr.status='published' ORDER BY lr.created_at ASC").bind(post.id).all();
      posts.push({ ...post, replies: replies.results || [] });
    }
    return json({ posts });
  }
  if (path === "/api/loved/posts" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const visibility = body.visibility === "open" ? "open" : body.visibility === "anonymous" ? "anonymous" : "";
    if (!text || text.length > 1000 || !visibility) return json({ error: "invalid_post" }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO loved_posts (id, author_telegram_id, text, visibility, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, uid, text, visibility, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, id }, 201);
  }
  const lovedReplyMatch = path.split("/");
  if (lovedReplyMatch.length === 6 && lovedReplyMatch[1] === "api" && lovedReplyMatch[2] === "loved" && lovedReplyMatch[3] === "posts" && lovedReplyMatch[5] === "replies" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const visibility = body.visibility === "open" ? "open" : body.visibility === "anonymous" ? "anonymous" : "";
    if (!text || text.length > 1000 || !visibility) return json({ error: "invalid_reply" }, 400);
    const postId = lovedReplyMatch[4];
    const exists = await env.DB.prepare("SELECT id FROM loved_posts WHERE id=? AND status='published'").bind(postId).first();
    if (!exists) return json({ error: "post_not_found" }, 404);
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM loved_replies WHERE author_telegram_id=? AND created_at>?").bind(uid, Math.floor(Date.now()/1000)-60).first();
    if (Number(recent?.n || 0) >= 5) return json({ error: "rate_limited" }, 429);
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO loved_replies (id, post_id, author_telegram_id, text, visibility, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)").bind(id, postId, uid, text, visibility, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, id, status: "pending" }, 201);
  }
  if (path === "/api/admin/loved/pending" && request.method === "GET") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch (error) { return json({ error: "admin_check_failed", diagnostic: String(error?.message || "unknown").slice(0,120) }, 502); }
    if (member.status !== "creator") return json({ error: "owner_required" }, 403);
    let rows;
    try {
      rows = await env.DB.prepare("SELECT lr.id, lr.text AS reply_text, lr.visibility AS reply_visibility, lr.created_at, lp.id AS post_id, lp.text AS post_text, lp.visibility AS post_visibility, COALESCE(NULLIF(rp.display_name,''), NULLIF(rp.username,''), NULLIF(trim(rp.first_name || ' ' || rp.last_name),''), 'Участник') AS reply_author, rp.username AS reply_username, lr.author_telegram_id, COALESCE(NULLIF(pp.display_name,''), NULLIF(pp.username,''), NULLIF(trim(pp.first_name || ' ' || pp.last_name),''), 'Участник') AS post_author, lp.author_telegram_id AS post_author_telegram_id FROM loved_replies lr JOIN loved_posts lp ON lp.id=lr.post_id LEFT JOIN profiles rp ON rp.telegram_id=lr.author_telegram_id LEFT JOIN profiles pp ON pp.telegram_id=lp.author_telegram_id WHERE lr.status='pending' AND lp.status='published' ORDER BY lr.created_at ASC LIMIT 100").all();
    } catch (error) {
      const diagnostic = String(error?.message || "unknown").slice(0, 180);
      return json({ error: "pending_query_failed: " + diagnostic, diagnostic }, 500);
    }
    return json({ pending: rows.results || [] });
  }
  const lovedDecisionParts = path.split("/");
  if (lovedDecisionParts.length === 7 && lovedDecisionParts[1] === "api" && lovedDecisionParts[2] === "admin" && lovedDecisionParts[3] === "loved" && lovedDecisionParts[4] === "replies" && lovedDecisionParts[6] === "decision" && request.method === "POST") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch (error) { return json({ error: "admin_check_failed", diagnostic: String(error?.message || "unknown").slice(0,120) }, 502); }
    if (member.status !== "creator") return json({ error: "owner_required" }, 403);
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    if (!["published", "rejected"].includes(body?.decision)) return json({ error: "invalid_decision" }, 400);
    const replyId = lovedDecisionParts[5];
    const result = await env.DB.prepare("UPDATE loved_replies SET status=?, reviewed_at=? WHERE id=? AND status='pending'").bind(body.decision, Math.floor(Date.now()/1000), replyId).run();
    if (!result.meta?.changes) return json({ error: "pending_reply_not_found" }, 404);
    return json({ ok: true, status: body.decision });
  }
  if (path === "/api/presence" && request.method === "POST") {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS profile_presence (telegram_id TEXT PRIMARY KEY, last_seen_at INTEGER NOT NULL)").run();
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO profile_presence (telegram_id, last_seen_at) VALUES (?, ?) ON CONFLICT(telegram_id) DO UPDATE SET last_seen_at=excluded.last_seen_at").bind(uid, now).run();
    return json({ ok: true, last_seen_at: now });
  }
  if (path === "/api/members" && request.method === "GET") {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS profile_follows (follower_telegram_id TEXT NOT NULL, followed_telegram_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (follower_telegram_id, followed_telegram_id))").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS profile_presence (telegram_id TEXT PRIMARY KEY, last_seen_at INTEGER NOT NULL)").run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS game_records (
      telegram_id TEXT PRIMARY KEY,
      best_score INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (telegram_id) REFERENCES profiles(telegram_id)
    )`).run();
    const onlineCutoff = Math.floor(Date.now() / 1000) - 300;
    const rows = await env.DB.prepare(`SELECT p.telegram_id, p.username, p.first_name, p.last_name, p.display_name, p.photo_url,
      COALESCE(game.best_score, 0) AS best_score,
      COUNT(DISTINCT followers.follower_telegram_id) AS followers_count,
      COUNT(DISTINCT following.followed_telegram_id) AS following_count,
      MAX(CASE WHEN mine.follower_telegram_id IS NULL THEN 0 ELSE 1 END) AS is_following,
      CASE WHEN COALESCE(presence.last_seen_at, 0) >= ${onlineCutoff} THEN 1 ELSE 0 END AS is_online
      FROM profiles p
      LEFT JOIN game_records game ON game.telegram_id=p.telegram_id
      LEFT JOIN profile_follows followers ON followers.followed_telegram_id=p.telegram_id
      LEFT JOIN profile_follows following ON following.follower_telegram_id=p.telegram_id
      LEFT JOIN profile_follows mine ON mine.followed_telegram_id=p.telegram_id AND mine.follower_telegram_id=?
      LEFT JOIN profile_presence presence ON presence.telegram_id=p.telegram_id
      GROUP BY p.telegram_id ORDER BY p.created_at ASC LIMIT 500`).bind(uid).all();
    return json({ members: rows.results || [] });
  }
  const followMatch = path.match(/^\/api\/profiles\/(\d+)\/follow$/);
  if (followMatch && request.method === "POST") {
    const targetId = followMatch[1];
    if (targetId === uid) return json({ error: "cannot_follow_self" }, 400);
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS profile_follows (follower_telegram_id TEXT NOT NULL, followed_telegram_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (follower_telegram_id, followed_telegram_id))").run();
    const target = await env.DB.prepare("SELECT telegram_id FROM profiles WHERE telegram_id=?").bind(targetId).first();
    if (!target) return json({ error: "profile_not_found" }, 404);
    const prior = await env.DB.prepare("SELECT follower_telegram_id FROM profile_follows WHERE follower_telegram_id=? AND followed_telegram_id=?").bind(uid,targetId).first();
    if (prior) await env.DB.prepare("DELETE FROM profile_follows WHERE follower_telegram_id=? AND followed_telegram_id=?").bind(uid,targetId).run();
    else await env.DB.prepare("INSERT INTO profile_follows (follower_telegram_id, followed_telegram_id, created_at) VALUES (?,?,?)").bind(uid,targetId,Math.floor(Date.now()/1000)).run();
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM profile_follows WHERE followed_telegram_id=?").bind(targetId).first();
    return json({ ok: true, following: !prior, followers_count: Number(count?.count || 0) });
  }
  if (path === "/api/profile" && request.method === "GET") {
    const row = await env.DB.prepare("SELECT telegram_id, username, first_name, last_name, display_name, photo_url FROM profiles WHERE telegram_id=?").bind(uid).first();
    return json({ profile: row });
  }
  if (path === "/api/profile" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const displayName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 40) : "";
    await env.DB.prepare("UPDATE profiles SET display_name=?, updated_at=? WHERE telegram_id=?").bind(displayName || null, Math.floor(Date.now()/1000), uid).run();
    return json({ ok: true, displayName: displayName || null });
  }
  if (path === "/api/profile/appearance" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const avatar = body && typeof body.avatar === "object" ? body.avatar : {};
    const color = /^#[0-9a-f]{6}$/i.test(String(avatar.color || "")) ? String(avatar.color) : "#dce3d3";
    const pattern = ["none","dots","diagonal","grid","waves","stars","rings","stripes","checkers","honeycomb","snow","aurora","crosses","petals","marble","bubbles","galaxy","mosaic","orbit","sparkles"].includes(avatar.pattern) ? avatar.pattern : "none";
    const strength = Math.max(5, Math.min(80, Number(avatar.strength) || 35));
    const theme = body.theme === "dark" ? "dark" : "light";
    const moods = Array.isArray(body.moods) ? body.moods.filter(x => ["sunny","normal","tired","bad","calm","inspired","energetic","dreamy"].includes(x)).slice(0,8) : [];
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS profile_appearance (telegram_id TEXT PRIMARY KEY, appearance_json TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
    const appearance = JSON.stringify({ avatar: { color, pattern, strength }, theme, moods });
    await env.DB.prepare("INSERT INTO profile_appearance (telegram_id, appearance_json, updated_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET appearance_json=excluded.appearance_json, updated_at=excluded.updated_at").bind(uid, appearance, Math.floor(Date.now()/1000)).run();
    return json({ ok: true });
  }
  const publicProfileMatch = path.match(/^\/api\/profiles\/(\d+)$/);
  if (publicProfileMatch && request.method === "GET") {
    const profile = await env.DB.prepare(`SELECT telegram_id, username, first_name, last_name, display_name, photo_url FROM profiles WHERE telegram_id=?`).bind(publicProfileMatch[1]).first();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS profile_appearance (telegram_id TEXT PRIMARY KEY, appearance_json TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
    const appearanceRow = await env.DB.prepare("SELECT appearance_json FROM profile_appearance WHERE telegram_id=?").bind(publicProfileMatch[1]).first();
    let appearance = null; try { appearance = appearanceRow?.appearance_json ? JSON.parse(appearanceRow.appearance_json) : null; } catch {}
    if (!profile) return json({ error: "profile_not_found" }, 404);
    const targetId = publicProfileMatch[1];
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS profile_follows (follower_telegram_id TEXT NOT NULL, followed_telegram_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (follower_telegram_id, followed_telegram_id))").run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS game_records (
      telegram_id TEXT PRIMARY KEY,
      best_score INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (telegram_id) REFERENCES profiles(telegram_id)
    )`).run();
    await ensurePhotoTables(env.DB);
    const [photoCount, bestScore, maxPostLikes, followersCount] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS count FROM photos WHERE author_telegram_id=? AND status='published'").bind(targetId).first(),
      env.DB.prepare("SELECT best_score FROM game_records WHERE telegram_id=?").bind(targetId).first(),
      env.DB.prepare("SELECT COALESCE(MAX(like_count),0) AS count FROM (SELECT COUNT(*) AS like_count FROM photo_reactions l JOIN photos ph ON ph.id=l.photo_id WHERE ph.author_telegram_id=? AND ph.status='published' AND l.emoji='❤️' GROUP BY ph.id)").bind(targetId).first(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM profile_follows WHERE followed_telegram_id=?").bind(targetId).first()
    ]);
    const stats = {
      best_score: Number(bestScore?.best_score || 0),
      max_post_likes: Number(maxPostLikes?.count || 0),
      photo_count: Number(photoCount?.count || 0),
      followers_count: Number(followersCount?.count || 0)
    };
    return json({ profile: { ...profile, appearance, photo_count: stats.photo_count, stats } });
  }
  if (path === "/api/photos" && request.method === "GET") {
    await ensurePhotoTables(env.DB);
    const rows = await env.DB.prepare(`SELECT ph.id, ph.author_telegram_id, ph.caption, ph.created_at, p.username, p.first_name, p.last_name, p.display_name, p.photo_url, SUM(CASE WHEN r.emoji='❤️' THEN 1 ELSE 0 END) AS likes, MAX(CASE WHEN mine.emoji='❤️' THEN 1 ELSE 0 END) AS liked FROM photos ph JOIN profiles p ON p.telegram_id=ph.author_telegram_id LEFT JOIN photo_reactions r ON r.photo_id=ph.id LEFT JOIN photo_reactions mine ON mine.photo_id=ph.id AND mine.telegram_id=? WHERE ph.status='published' GROUP BY ph.id ORDER BY ph.created_at DESC LIMIT 100`).bind(uid).all();
    const photos=rows.results||[];
    if(photos.length){
      const ids=photos.map(p=>p.id),marks=ids.map(()=>"?").join(",");
      const reactions=await env.DB.prepare(`SELECT photo_id,emoji,COUNT(*) AS count,MAX(CASE WHEN telegram_id=? THEN 1 ELSE 0 END) AS mine FROM photo_reactions WHERE photo_id IN (${marks}) GROUP BY photo_id,emoji`).bind(uid,...ids).all();
      const byPhoto=new Map();
      for(const row of reactions.results||[]){if(!byPhoto.has(row.photo_id))byPhoto.set(row.photo_id,[]);byPhoto.get(row.photo_id).push({emoji:row.emoji,count:Number(row.count||0),mine:Number(row.mine)===1});}
      for(const photo of photos)photo.reactions=byPhoto.get(photo.id)||[];
    }
    return json({ photos });
  }
  if (path === "/api/photos" && request.method === "POST") {
    if (!env.BOT_TOKEN || !env.PHOTO_STORAGE_CHAT_ID) return json({ error: "telegram_photo_storage_not_configured" }, 503);
    let form; try { form = await request.formData(); } catch { return json({ error: "invalid_form" }, 400); }
    const file = form.get("photo"); const caption = String(form.get("caption") || "").trim().slice(0, 240);
    if (!file || typeof file.arrayBuffer !== "function") return json({ error: "photo_required" }, 400);
    if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.type)) return json({ error: "unsupported_image_type" }, 415);
    if (!file.size || file.size > 8 * 1024 * 1024) return json({ error: "photo_too_large" }, 413);
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE author_telegram_id=? AND created_at>?").bind(uid, Math.floor(Date.now()/1000)-60).first();
    if (Number(recent?.n || 0) >= 3) return json({ error: "rate_limited" }, 429);
    const telegramForm = new FormData();
    telegramForm.append("chat_id", env.PHOTO_STORAGE_CHAT_ID);
    telegramForm.append("photo", file, file.name || "cabot-photo");
    if (caption) telegramForm.append("caption", caption);
    let telegramResult;
    try {
      const telegramResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendPhoto", { method: "POST", body: telegramForm });
      telegramResult = await telegramResponse.json();
      if (!telegramResponse.ok || !telegramResult.ok) return json({ error: "telegram_photo_upload_failed", telegram_code: Number(telegramResult?.error_code) || telegramResponse.status }, 502);
    } catch { return json({ error: "telegram_photo_upload_unavailable" }, 502); }
    const photoSizes = telegramResult.result?.photo || [];
    const storedFileId = photoSizes.length ? photoSizes[photoSizes.length - 1].file_id : "";
    if (!storedFileId) return json({ error: "telegram_photo_id_missing" }, 502);
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO photos (id, author_telegram_id, caption, object_key, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, uid, caption, storedFileId, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, id }, 201);
  }
  const photoReportMatch = path.match(/^\/api\/photos\/([a-f0-9-]+)\/report$/i);
  if (photoReportMatch && request.method === "POST") {
    const photoId = photoReportMatch[1];
    const photo = await env.DB.prepare("SELECT id, author_telegram_id FROM photos WHERE id=? AND status='published'").bind(photoId).first();
    if (!photo) return json({ error: "photo_not_found" }, 404);
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS photo_reports (photo_id TEXT NOT NULL, reporter_telegram_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(photo_id, reporter_telegram_id), FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE)").run();
    const existing = await env.DB.prepare("SELECT photo_id FROM photo_reports WHERE photo_id=? AND reporter_telegram_id=?").bind(photoId, uid).first();
    if (existing) return json({ ok: true, already_reported: true });
    await env.DB.prepare("INSERT INTO photo_reports (photo_id, reporter_telegram_id, created_at) VALUES (?, ?, ?)").bind(photoId, uid, Math.floor(Date.now()/1000)).run();
    await env.DB.prepare("UPDATE photos SET status='pending' WHERE id=? AND status='published'").bind(photoId).run();
    return json({ ok: true, reported: true });
  }
  const photoReactionMatch = path.match(/^\/api\/photos\/([a-f0-9-]+)\/reactions$/i);
  if (photoReactionMatch && request.method === "POST") {
    await ensurePhotoTables(env.DB);
    const photoId=photoReactionMatch[1];
    const exists=await env.DB.prepare("SELECT id FROM photos WHERE id=? AND status='published'").bind(photoId).first();
    if(!exists)return json({error:"photo_not_found"},404);
    let body;try{body=await request.json();}catch{return json({error:"invalid_json"},400);}
    const allowed=["❤️","😂","😮","😢","🔥","👏"];
    if(!allowed.includes(body?.emoji))return json({error:"invalid_reaction"},400);
    const prior=await env.DB.prepare("SELECT emoji FROM photo_reactions WHERE photo_id=? AND telegram_id=?").bind(photoId,uid).first();
    if(prior?.emoji===body.emoji)await env.DB.prepare("DELETE FROM photo_reactions WHERE photo_id=? AND telegram_id=?").bind(photoId,uid).run();
    else await env.DB.prepare("INSERT INTO photo_reactions (photo_id,telegram_id,emoji,created_at) VALUES (?,?,?,?) ON CONFLICT(photo_id,telegram_id) DO UPDATE SET emoji=excluded.emoji,created_at=excluded.created_at").bind(photoId,uid,body.emoji,Math.floor(Date.now()/1000)).run();
    const rows=await env.DB.prepare("SELECT emoji,COUNT(*) AS count,MAX(CASE WHEN telegram_id=? THEN 1 ELSE 0 END) AS mine FROM photo_reactions WHERE photo_id=? GROUP BY emoji").bind(uid,photoId).all();
    return json({ok:true,reactions:(rows.results||[]).map(row=>({emoji:row.emoji,count:Number(row.count||0),mine:Number(row.mine)===1}))});
  }
  const photoLikeMatch = path.match(/^\/api\/photos\/([a-f0-9-]+)\/like$/i);
  if (photoLikeMatch && request.method === "POST") {
    await ensurePhotoTables(env.DB);
    const photoId = photoLikeMatch[1];
    const exists = await env.DB.prepare("SELECT id FROM photos WHERE id=? AND status='published'").bind(photoId).first();
    if (!exists) return json({ error: "photo_not_found" }, 404);
    const prior = await env.DB.prepare("SELECT emoji FROM photo_reactions WHERE photo_id=? AND telegram_id=?").bind(photoId, uid).first();
    if (prior?.emoji === "❤️") await env.DB.prepare("DELETE FROM photo_reactions WHERE photo_id=? AND telegram_id=?").bind(photoId, uid).run();
    else await env.DB.prepare("INSERT INTO photo_reactions (photo_id,telegram_id,emoji,created_at) VALUES (?,?,?,?) ON CONFLICT(photo_id,telegram_id) DO UPDATE SET emoji=excluded.emoji,created_at=excluded.created_at").bind(photoId, uid, "❤️", Math.floor(Date.now()/1000)).run();
    const count = await env.DB.prepare("SELECT COUNT(*) AS likes FROM photo_reactions WHERE photo_id=? AND emoji='❤️'").bind(photoId).first();
    return json({ ok: true, liked: prior?.emoji !== "❤️", likes: Number(count?.likes || 0) });
  }
  const ownerPhotoDeleteMatch = path.match(/^\/api\/admin\/photos\/([a-f0-9-]+)\/delete$/i);
  if (ownerPhotoDeleteMatch && request.method === "DELETE") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch (error) { return json({ error: "admin_check_failed", diagnostic: String(error?.message || "unknown").slice(0,120) }, 502); }
    if (member.status !== "creator") return json({ error: "owner_required", telegram_status: member.status || "unknown" }, 403);
    const photoId = ownerPhotoDeleteMatch[1];
    const photo = await env.DB.prepare("SELECT id FROM photos WHERE id=? AND status IN ('published','pending')").bind(photoId).first();
    if (!photo) return json({ error: "photo_not_found" }, 404);
    await env.DB.prepare("UPDATE photos SET status='deleted' WHERE id=?").bind(photoId).run();
    return json({ ok: true, id: photoId });
  }
  const photoDeleteMatch = path.match(/^\/api\/photos\/([a-f0-9-]+)$/i);
  if (photoDeleteMatch && request.method === "DELETE") {
    const row = await env.DB.prepare("SELECT object_key FROM photos WHERE id=? AND author_telegram_id=?").bind(photoDeleteMatch[1], uid).first();
    if (!row) return json({ error: "photo_not_found_or_not_owner" }, 404);
    await env.DB.prepare("UPDATE photos SET status='deleted' WHERE id=?").bind(photoDeleteMatch[1]).run();
    return json({ ok: true });
  }
  const questionDeleteMatch = path.match(/^\/api\/questions\/([a-zA-Z0-9-]+)$/);
  if (questionDeleteMatch && request.method === "DELETE") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch (error) { return json({ error: "admin_check_failed", diagnostic: String(error?.message || "unknown").slice(0,120) }, 502); }
    if (member.status !== "creator") return json({ error: "owner_required", telegram_status: member.status || "unknown" }, 403);
    const questionId = questionDeleteMatch[1];
    const question = await env.DB.prepare("SELECT id FROM questions WHERE id=? AND status='published'").bind(questionId).first();
    if (!question) return json({ error: "question_not_found" }, 404);
    await env.DB.prepare("DELETE FROM question_replies WHERE question_id=?").bind(questionId).run();
    await env.DB.prepare("UPDATE questions SET status='deleted' WHERE id=?").bind(questionId).run();
    return json({ ok: true, id: questionId });
  }
  if (path === "/api/questions" && request.method === "GET") {
    const rows = await env.DB.prepare("SELECT id, text, created_at FROM questions WHERE status='published' ORDER BY created_at DESC LIMIT 100").all();
    const questions = [];
    for (const q of (rows.results || [])) {
      const replies = await env.DB.prepare("SELECT id, text, created_at FROM question_replies WHERE question_id=? ORDER BY created_at ASC").bind(q.id).all();
      questions.push({ ...q, replies: replies.results || [] });
    }
    return json({ questions });
  }
  if (path === "/api/questions" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > 500) return json({ error: "invalid_question" }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO questions (id, author_telegram_id, text, created_at) VALUES (?, ?, ?, ?)").bind(id, uid, text, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, id }, 201);
  }
  const replyMatch = path.match(/^\/api\/questions\/([a-zA-Z0-9-]+)\/replies$/);
  if (replyMatch && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > 500) return json({ error: "invalid_reply" }, 400);
    const exists = await env.DB.prepare("SELECT id FROM questions WHERE id=? AND status='published'").bind(replyMatch[1]).first();
    if (!exists) return json({ error: "question_not_found" }, 404);
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO question_replies (id, question_id, author_telegram_id, text, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, replyMatch[1], uid, text, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, id }, 201);
  }
  if (path === "/api/ideas" && request.method === "GET") {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS idea_likes (idea_id TEXT NOT NULL, telegram_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (idea_id, telegram_id))").run();
    const rows = await env.DB.prepare("SELECT i.id, i.text, i.created_at, COALESCE(NULLIF(p.display_name,''),NULLIF(p.username,''),NULLIF(trim(p.first_name || ' ' || p.last_name),''),'Участник') AS author, p.username, COUNT(DISTINCT l.telegram_id) AS likes, MAX(CASE WHEN mine.telegram_id IS NULL THEN 0 ELSE 1 END) AS liked FROM ideas i LEFT JOIN profiles p ON p.telegram_id=i.author_telegram_id LEFT JOIN idea_likes l ON l.idea_id=i.id LEFT JOIN idea_likes mine ON mine.idea_id=i.id AND mine.telegram_id=? WHERE i.status='published' GROUP BY i.id ORDER BY i.created_at DESC LIMIT 200").bind(uid).all();
    const ideas = (rows.results || []).map(row => {
      let title = row.text || "", description = "";
      try {
        const parsed = JSON.parse(row.text || "");
        if (parsed && typeof parsed === "object" && typeof parsed.title === "string") {
          title = parsed.title;
          description = typeof parsed.description === "string" ? parsed.description : "";
        }
      } catch {}
      return { ...row, title, description };
    });
    return json({ ideas });
  }
  const ideaLikeMatch = path.match(/^\/api\/ideas\/([a-zA-Z0-9-]+)\/like$/);
  if (ideaLikeMatch && request.method === "POST") {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS idea_likes (idea_id TEXT NOT NULL, telegram_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (idea_id, telegram_id))").run();
    const ideaId=ideaLikeMatch[1], idea=await env.DB.prepare("SELECT id FROM ideas WHERE id=? AND status='published'").bind(ideaId).first();if(!idea)return json({error:"idea_not_found"},404);
    const prior=await env.DB.prepare("SELECT telegram_id FROM idea_likes WHERE idea_id=? AND telegram_id=?").bind(ideaId,uid).first();if(prior)await env.DB.prepare("DELETE FROM idea_likes WHERE idea_id=? AND telegram_id=?").bind(ideaId,uid).run();else await env.DB.prepare("INSERT INTO idea_likes (idea_id,telegram_id,created_at) VALUES (?,?,?)").bind(ideaId,uid,Math.floor(Date.now()/1000)).run();
    const count=await env.DB.prepare("SELECT COUNT(*) AS likes FROM idea_likes WHERE idea_id=?").bind(ideaId).first();return json({ok:true,liked:!prior,likes:count?.likes||0});
  }
  const ideaDeleteMatch = path.match(/^\/api\/ideas\/([a-zA-Z0-9-]+)$/);
  if (ideaDeleteMatch && request.method === "DELETE") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch (error) { return json({ error: "admin_check_failed", diagnostic: String(error?.message || "unknown").slice(0,120) }, 502); }
    if (member.status !== "creator") return json({ error: "owner_required", telegram_status: member.status || "unknown" }, 403);
    const ideaId = ideaDeleteMatch[1];
    const idea = await env.DB.prepare("SELECT id FROM ideas WHERE id=? AND status='published'").bind(ideaId).first();
    if (!idea) return json({ error: "idea_not_found" }, 404);
    await env.DB.prepare("DELETE FROM idea_likes WHERE idea_id=?").bind(ideaId).run();
    await env.DB.prepare("UPDATE ideas SET status='deleted' WHERE id=?").bind(ideaId).run();
    return json({ ok: true, id: ideaId });
  }
  if (path === "/api/ideas" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (title.length < 3 || title.length > 90 || description.length < 10 || description.length > 2500) {
      return json({ error: "invalid_idea", message: "title_3_90_description_10_2500" }, 400);
    }
    const text = JSON.stringify({ title, description });
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO ideas (id, author_telegram_id, text, status, created_at) VALUES (?, ?, ?, 'published', ?)").bind(id, uid, text, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, id }, 201);
  }
  if (path === "/api/poll" && request.method === "GET") {
    const poll = await env.DB.prepare("SELECT id, title, description FROM polls WHERE active=1 ORDER BY created_at DESC LIMIT 1").first();
    if (!poll) return json({ poll: null });
    const options = await env.DB.prepare("SELECT o.id, o.text, COUNT(v.telegram_id) AS votes FROM poll_options o LEFT JOIN poll_votes v ON v.option_id=o.id WHERE o.poll_id=? GROUP BY o.id ORDER BY o.sort_order").bind(poll.id).all();
    const myVote = await env.DB.prepare("SELECT option_id FROM poll_votes WHERE poll_id=? AND telegram_id=?").bind(poll.id, uid).first();
    return json({ poll: { ...poll, options: options.results || [], myVote: myVote?.option_id || null } });
  }
  if (path === "/api/poll" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch { return json({ error: "admin_check_failed" }, 502); }
    if (!["creator", "administrator"].includes(member.status)) return json({ error: "channel_admin_required" }, 403);
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 180) : "";
    const description = typeof body.description === "string" ? body.description.trim().slice(0, 300) : "";
    const options = Array.isArray(body.options) ? body.options.map(x => String(x).trim()).filter(Boolean).slice(0, 8) : [];
    if (title.length < 3 || options.length < 2 || options.some(x => x.length > 100)) return json({ error: "invalid_poll" }, 400);
    const now = Math.floor(Date.now()/1000), pollId = crypto.randomUUID();
    const statements = [
      env.DB.prepare("UPDATE polls SET active=0 WHERE active=1"),
      env.DB.prepare("INSERT INTO polls (id, title, description, active, created_at) VALUES (?, ?, ?, 1, ?)").bind(pollId, title, description, now),
      ...options.map((option, index) => env.DB.prepare("INSERT INTO poll_options (id, poll_id, text, sort_order) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), pollId, option, index))
    ];
    await env.DB.batch(statements);
    return json({ ok: true, pollId });
  }
  if (path === "/api/poll/voters" && request.method === "GET") {
    let member;
    try { member = await getChannelMember(user.id, env.BOT_TOKEN); }
    catch { return json({ error: "admin_check_failed" }, 502); }
    if (!["creator", "administrator"].includes(member.status)) return json({ error: "channel_admin_required" }, 403);
    const pollId = url.searchParams.get("pollId");
    if (!pollId) return json({ error: "poll_id_required" }, 400);
    const rows = await env.DB.prepare(`SELECT o.id AS option_id, o.text AS option_text, p.telegram_id, p.username, p.first_name, p.last_name, p.display_name
      FROM poll_options o LEFT JOIN poll_votes v ON v.option_id=o.id LEFT JOIN profiles p ON p.telegram_id=v.telegram_id
      WHERE o.poll_id=? ORDER BY o.sort_order, v.created_at`).bind(pollId).all();
    return json({ voters: rows.results || [] });
  }
  if (path === "/api/poll/vote" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    if (typeof body.pollId !== "string" || typeof body.optionId !== "string") return json({ error: "invalid_vote" }, 400);
    const option = await env.DB.prepare("SELECT id FROM poll_options WHERE id=? AND poll_id=?").bind(body.optionId, body.pollId).first();
    if (!option) return json({ error: "option_not_found" }, 404);
    try {
      await env.DB.prepare("INSERT INTO poll_votes (poll_id, option_id, telegram_id, created_at) VALUES (?, ?, ?, ?)").bind(body.pollId, body.optionId, uid, Math.floor(Date.now()/1000)).run();
    } catch { return json({ error: "already_voted" }, 409); }
    return json({ ok: true });
  }
  if (path === "/api/events" && request.method === "GET") {
    const rows = await env.DB.prepare("SELECT e.id, e.title, e.description, e.starts_at, e.location, COUNT(i.telegram_id) AS interested FROM events e LEFT JOIN event_interests i ON i.event_id=e.id WHERE e.status='published' GROUP BY e.id ORDER BY e.starts_at ASC LIMIT 50").all();
    return json({ events: rows.results || [] });
  }
  const interestMatch = path.match(/^\/api\/events\/([a-zA-Z0-9-]+)\/interest$/);
  if (interestMatch && request.method === "POST") {
    const existing = await env.DB.prepare("SELECT event_id FROM event_interests WHERE event_id=? AND telegram_id=?").bind(interestMatch[1], uid).first();
    if (existing) await env.DB.prepare("DELETE FROM event_interests WHERE event_id=? AND telegram_id=?").bind(interestMatch[1], uid).run();
    else await env.DB.prepare("INSERT INTO event_interests (event_id, telegram_id, created_at) VALUES (?, ?, ?)").bind(interestMatch[1], uid, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, interested: !existing });
  }
  if (path === "/api/chat/messages" && request.method === "GET") {
    const before = Math.max(0, Number(url.searchParams.get("before")) || Math.floor(Date.now()/1000) + 1);
    const rows = await env.DB.prepare("SELECT m.id, m.text, m.created_at, p.display_name, p.username, p.first_name, p.photo_url FROM chat_messages m JOIN profiles p ON p.telegram_id=m.author_telegram_id WHERE m.created_at < ? ORDER BY m.created_at DESC LIMIT 50").bind(before).all();
    return json({ messages: (rows.results || []).reverse() });
  }
  if (path === "/api/chat/messages" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > 1000) return json({ error: "invalid_message" }, 400);
    const recent = await env.DB.prepare("SELECT COUNT(*) AS count FROM chat_messages WHERE author_telegram_id=? AND created_at > ?").bind(uid, Math.floor(Date.now()/1000)-10).first();
    if ((recent?.count || 0) >= 3) return json({ error: "rate_limited" }, 429);
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO chat_messages (id, author_telegram_id, text, created_at) VALUES (?, ?, ?, ?)").bind(id, uid, text, Math.floor(Date.now()/1000)).run();
    return json({ ok: true, id }, 201);
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname === "/telegram/webhook") return handleApi(request, env);
    // Serve the frontend and timetable APIs from one origin so preview deployments exercise the full Worker.
    const assetResponse = await env.ASSETS.fetch(request);
    const contentType = assetResponse.headers.get("content-type") || "";
    if (contentType.includes("text/html")) {
      const headers = new Headers(assetResponse.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
      headers.set("Pragma", "no-cache");
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers
      });
    }
    return assetResponse;
  }
};
