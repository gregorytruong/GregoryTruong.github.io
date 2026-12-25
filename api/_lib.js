// Shared helpers for the free-drive leaderboard: the database, the name rules and the visitor hash.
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

// Blocked words, ROT13-encoded so the list doesn't sit in the repo in plain text.
// "a" words are blocked anywhere in a name; "e" words only when they are the whole name (so Analise, Phoebe or Nazir stay fine).
const WORDS = {"a":["shpx","fuvg","phag","avtt","snttbg","sntbg","juber","fyhg","ovgpu","onfgneq","encvfg","encr","crqb","cnrqb","zbyrfg","uvgyre","xxx","ergneq","genaal","qlxr","puvax","tbbx","jrgonpx","ornare","wvmm","pbpx","cravf","intvan","chffl","qvyqb","cbea","obbo","gvggl","gvggvrf","ubeal","fcrez","betnfz","jnax","gjng","nffubyr","qhzonff","wnpxnff","xvyylbh","vaprfg","orfgvny","zvys","uragnv","ahqr","anxrq","frkl","ahgfnpx","onyyfnpx","fpebghz","grfgvpyr","pyvg","oybjwbo","unaqwbo","yrfob","dhrre","avtabt","enturnq","gbjryurnq","tbyyvjbt","penpxre","ubaxl","tevatb","sngnff","yneqnff","fxnax","vapry","cvzc","ubbxre","fgevccre","afsj","cbbc","sneg"],"e":["nff","gvg","gvgf","qvpx","qvx","snt","sntf","avt","wnc","tlc","xlf","qvr","xvyy","qrnq","nqzva","zbqrengbe","zbq","bjare","ahyy","haqrsvarq","nabalzbhf","naba","nany","nahf","phz","tnl","ubzb","crr","frk","ubr","nefr","cevpx","cnxv","qntb","jbc","urro","fnzob","fvzc","gubg","anmv","arteb","fcvp","pbba","xvxr","frzra","qrrm","yvtzn","fhtzn","obsn","wbrznzn","lbznzn","onyyf","ahgf","ohgg","ohggubyr","obbgl","penc","qnza","uryy","cvff","ohz","gheq","jrvare","jvrare","fpuybat","obare","xabo","funt","obyybpxf","ohttre","fynt","gbffre","jnaxre","abapr","zvatr"]};
const rot = s => s.replace(/[a-z]/g, c => String.fromCharCode((c.charCodeAt(0) - 97 + 13) % 26 + 97));
const ANY = WORDS.a.map(rot), EXACT = new Set(WORDS.e.map(rot));

// A first name: 2 to 14 letters, hyphens and apostrophes allowed inside it (Mary-Jane, D'Andre),
// with an optional last initial ("Alex K"). Accents and Vietnamese are fine (Thảo, José). Returns the tidy name or null.
const L = '\\p{Script=Latin}', NAME = new RegExp(`^${L}[${L}'’-]{0,12}${L}( ${L}\\.?)?$`, 'u'); // Latin letters only, so look-alike letters from other alphabets can't sneak a word past the filter
function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  let n = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!NAME.test(n)) return null;
  n = n.replace(/’/g, "'");
  // Capitalise the first letter of each part, leave the rest as typed
  n = n.replace(/(^|[ '-])(\p{L})/gu, (m, p, c) => p + c.toUpperCase());
  return n;
}
// strip accents and everything but letters, so "F-u'ck" or "Fück" are seen as the word underneath
const bare = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z]/g, '');
function blocked(name) {
  const first = bare(name.split(' ')[0]), all = bare(name), squeezed = all.replace(/(.)\1+/g, '$1');
  if (EXACT.has(first) || EXACT.has(first.replace(/(.)\1+/g, '$1'))) return true;
  return ANY.some(w => all.includes(w) || squeezed.includes(w));
}

// A one-way hash of the visitor's address, only used to limit how often one visitor can post
function visitor(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '').split(',')[0].trim() || 'unknown';
  return crypto.createHash('sha256').update('g2-board|' + ip + '|' + (TOKEN || '').slice(0, 12)).digest('hex').slice(0, 24);
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  let s = ''; for await (const c of req) { s += c; if (s.length > 4096) break; }
  try { return JSON.parse(s || '{}'); } catch (e) { return {}; }
}

module.exports = { ready, redis, cleanName, blocked, visitor, send, readBody };
