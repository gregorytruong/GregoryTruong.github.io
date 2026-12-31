// Shared helpers for the free-drive leaderboard: the database, the name rules, run tickets and the visitor hash.
// The database is Upstash Redis, connected through Vercel, reached over its REST API (no packages needed).
const crypto = require('crypto');

const URL_ = process.env.KV_REST_API_URL, TOKEN = process.env.KV_REST_API_TOKEN;
const ready = () => !!(URL_ && TOKEN);

// run several commands in one round trip; returns each result (or throws)
async function redis(cmds) {
  const r = await fetch(URL_ + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('db ' + r.status);
  const out = await r.json();
  return out.map(x => { if (x.error) throw new Error(x.error); return x.result; });
}

// ---- names ----
// Word lists, ROT13-encoded so they don't sit in the repo in plain text.
//   a:  blocked anywhere in a name
//   e:  blocked as a whole name part (or that part plus an s / es, or the name joined to its initial), so Analise, Phoebe or Nazir stay fine
//   ok: real names that would otherwise trip the "anywhere" list (Siriporn, Pornchai, Shital, Fartun...)
const WORDS = {"a":["shpx","fuvg","phag","avtt","avdd","avoon","avtyrg","artebvq","jvttre","snttbg","sntbg","snttvg","juber","fyhg","ovgpu","ogpu","ovngpu","onfgneq","encvfg","encr","crqb","cnrqb","zbyrfg","uvgyre","uvgye","fvrturvy","xxx","ergneq","genaal","furznyr","qlxr","puvax","tbbx","jrgonpx","ornare","wvtnobb","qnexvr","pbbyvr","fcnm","fcnfgvp","zbatbybvq","cbbsgre","fcvpx","xlxr","wvmm","wvfz","fchax","pbpx","cravf","crahf","intvan","chffl","chffv","chfl","qvyqb","cbea","obbo","gvggl","gvggvrf","ubeal","fcrez","betnfz","jnax","gjng","nffubyr","nffung","nffsnpr","nffjvcr","qhzonff","wnpxnff","qvpxurnq","ovtqvpx","phzfubg","phzqhzc","tnatonat","ohxxnxr","pernzcvr","evzwbo","ohggcyht","dhrrs","fzrtzn","pnzrygbr","wnvyonvg","qbhpur","xabournq","oryyraq","xvyylbh","vaprfg","orfgvny","zvys","uragnv","ahqr","anxrq","frkl","ahgfnpx","onyyfnpx","fpebghz","grfgvpyr","pyvg","oybjwbo","unaqwbo","yrfob","dhrre","avtabt","enturnq","gbjryurnq","tbyyvjbt","penpxre","ubaxl","tevatb","sngnff","yneqnff","fxnax","vapry","cvzc","ubbxre","fgevccre","afsj","cbbc","sneg","cuhpx","sipx","sphx","shkx","piag","fgsh","tgsb"],"e":["nff","gvg","qvpx","qvx","snt","avt","avtn","wnc","tlc","xlf","qvr","xvyy","qrnq","nqzva","zbqrengbe","zbq","bjare","ahyy","haqrsvarq","nabalzbhf","naba","nany","nahf","phz","tnl","ubzb","crr","frk","ubr","nefr","cevpx","cnxv","qntb","jbc","urro","fnzob","fvzc","gubg","anmv","arteb","fcvp","pbba","xvxr","frzra","qrrm","yvtzn","fhtzn","obsn","wbrznzn","lbznzn","onyy","ahg","ohgg","ohggubyr","obbgl","penc","qnza","uryy","cvff","ohz","gheq","jrvare","jvrare","fpuybat","obare","xabo","funt","obyybpx","ohttre","fynt","gbffre","jnaxre","abapr","zvatr","shx","shd","xhag","pag","xbpx","pbx","int","cunt","nqbys","urvy","xyna","ybyv","zbsb"],"ok":["xnabxcbea","fvevcbea","cbeapunv","wvencbea","jnacbea","cbeaguvc","cbeacvzby","cbeacna","cvzcn","cvzcnxn","cvzpunabx","encrr","encrrcng","encrrcna","fuvgny","fuvgnafuh","fuvgvw","snegha","sneghha","wnrtbbx","nffrsn","avtryyn","qvpxfba","qvpxraf","pbpxohea"]};
const rot = s => s.replace(/[a-z]/g, c => String.fromCharCode((c.charCodeAt(0) - 97 + 13) % 26 + 97));
const ANY = WORDS.a.map(rot), EXACT = new Set(WORDS.e.map(rot)), OK = new Set(WORDS.ok.map(rot));

// The letters a name may use, once accents are set aside: plain a-z plus a few that are letters in their own right
// (Vietnamese đ, Nordic ø æ ð þ, ł, œ, ß, Turkish ı). Anything else (full-width or small-capital look-alikes, other alphabets, symbols) is refused.
const FOLD = { 'đ': 'd', 'ð': 'd', 'ø': 'o', 'æ': 'ae', 'œ': 'oe', 'ß': 'ss', 'ł': 'l', 'þ': 'th', 'ı': 'i' };
const LETTERS = /^[a-zđðøæœßłþı]+$/;
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const bare = s => plain(s).replace(/[đðøæœßłþı]/g, c => FOLD[c]).replace(/[^a-z]/g, '');

// A first name: 2 to 14 letters, hyphens and apostrophes allowed inside it (Mary-Jane, D'Andre), with an optional
// last initial ("Alex K"). Accents and Vietnamese are fine (Thảo, Nguyễn, Đức). Returns the tidy name or null.
const SHAPE = /^\p{L}[\p{L}'’-]{0,12}\p{L}( \p{L}\.?)?$/u;
function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  let n = raw.normalize('NFC').replace(/\s+/g, ' ').trim().replace(/’/g, "'");
  if (!SHAPE.test(n)) return null;
  if (!plain(n).split(/[ '.-]+/).filter(Boolean).every(p => LETTERS.test(p))) return null;
  n = n.replace(/(^|[ '-])(\p{L})/gu, (m, p, c) => p + c.toUpperCase());
  if (n === n.toUpperCase() && n.replace(/[^\p{L}]/gu, '').length > 2) n = n.toLowerCase().replace(/(^|[ '-])(\p{L})/gu, (m, p, c) => p + c.toUpperCase()); // ALEX -> Alex
  return n;
}
function blocked(name) {
  const [first, initial = ''] = name.split(' ');
  const firstBare = bare(first);
  if (OK.has(firstBare) && !initial) return false;
  const parts = first.split(/['-]/).map(bare).filter(Boolean);
  const joined = bare(name), squeezed = joined.replace(/(.)\1+/g, '$1');
  const forms = new Set([firstBare, joined, squeezed]);
  for (const p of parts) { forms.add(p); forms.add(p.replace(/(.)\1+/g, '$1')); if (p.endsWith('es')) forms.add(p.slice(0, -2)); if (p.endsWith('s')) forms.add(p.slice(0, -1)); }
  for (const f of forms) if (EXACT.has(f)) return true;
  return ANY.some(w => joined.includes(w) || squeezed.includes(w));
}

// ---- run tickets ----
// When a drive starts the server hands out a ticket signed with the start time; a score is only taken if at least
// that much real time has passed since. This stops a score being posted in one request without driving at all.
const SECRET = 'g2-run|' + (TOKEN || '');
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url').slice(0, 32);
const ticket = id => { const s = id + '.' + Date.now(); return s + '.' + sign(s); };
function checkTicket(tk, id) {
  if (typeof tk !== 'string') return null;
  const m = /^([a-z0-9]{16,40})\.(\d{12,14})\.([\w-]{32})$/.exec(tk); if (!m || m[1] !== id) return null;
  const a = Buffer.from(m[3]), b = Buffer.from(sign(m[1] + '.' + m[2]));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { start: +m[2], sig: m[3] };
}

// ---- visitors ----
// A one-way hash of the visitor's address, only used for rate limits. Vercel sets x-real-ip / x-vercel-forwarded-for itself.
function visitor(req) {
  const h = req.headers, ip = String(h['x-real-ip'] || h['x-vercel-forwarded-for'] || h['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  return crypto.createHash('sha256').update('g2-board|' + ip + '|' + (TOKEN || '').slice(0, 12)).digest('hex').slice(0, 24);
}

// ---- returning drivers ----
// Once a driver is on the board their device keeps its id in a cookie only the server can read. The page's own copy sits in
// localStorage, which some browsers clear after a week or so, and without an id they could never update their own entry.
const COOKIE = 'g2-driver';
function cookieId(req) {
  const m = /(?:^|;\s*)g2-driver=([a-z0-9]{16,40})(?:;|$)/.exec(String((req.headers && req.headers.cookie) || ''));
  return m ? m[1] : null;
}
const keepId = (res, id) => res.setHeader('Set-Cookie', `${COOKIE}=${id}; Path=/api; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict`);

function send(res, status, body, cache) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache || 'no-store');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  let s = ''; for await (const c of req) { s += c; if (s.length > 4096) break; }
  try { return JSON.parse(s || '{}'); } catch (e) { return {}; }
}

module.exports = { ready, redis, cleanName, blocked, ticket, checkTicket, visitor, cookieId, keepId, send, readBody };
