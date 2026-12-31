// GET  /api/scores[?id=device]                  -> the top 10 (cached briefly), plus where this device stands when an id is given
// POST /api/scores {action: 'start', id}         -> a run ticket, asked for when a drive starts
// POST /api/scores {id, name, score, t, near, ticket} -> puts a finished run on the board (if it beats this device's entry)
const { ready, redis, cleanName, blocked, ticket, checkTicket, visitor, cookieId, keepId, send, readBody } = require('./_lib');

const ID = /^[a-z0-9]{16,40}$/;

async function top(id) {
  const [flat, rank, mine, myName] = await redis([['ZREVRANGE', 'board', 0, 9, 'WITHSCORES'], ['ZREVRANK', 'board', id || '-'], ['ZSCORE', 'board', id || '-'], ['HGET', 'player:' + (id || '-'), 'name']]);
  const ids = []; for (let i = 0; i < flat.length; i += 2) ids.push([flat[i], Math.floor(+flat[i + 1])]);
  const names = ids.length ? await redis(ids.map(([pid]) => ['HGET', 'player:' + pid, 'name'])) : [];
  const rows = ids.map(([pid, score], i) => ({ name: names[i] || '?', score, me: !!id && pid === id }));
  return { rows, you: rank === null || rank === undefined ? null : { rank: rank + 1, score: Math.floor(+mine), name: myName } };
}

async function limit(key, max, secs) {
  const [n] = await redis([['INCR', key], ['EXPIRE', key, secs, 'NX']]);
  return n > max;
}

module.exports = async (req, res) => {
  if (!ready()) return send(res, 503, { error: 'off' });
  try {
    if (req.method === 'GET') {
      const id = typeof req.query?.id === 'string' && ID.test(req.query.id) ? req.query.id : null;
      // the shared top 10 can sit in Vercel's cache for a few seconds, so page views barely touch the database
      return send(res, 200, await top(id), id ? 'no-store' : 'public, max-age=0, s-maxage=10, stale-while-revalidate=30');
    }
    if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return send(res, 405, { error: 'method' }); }
    // only the site's own page may post: another site can send a plain form here, but not JSON without the browser asking first
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '') || req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: 'bad' });

    const b = await readBody(req), who = visitor(req);
    const pageId = typeof b.id === 'string' && ID.test(b.id) ? b.id : null;
    if (!pageId) return send(res, 400, { error: 'bad' });

    if (b.action === 'start') {
      if (await limit('rs:' + who, 120, 3600)) return send(res, 429, { error: 'slow' });
      return send(res, 200, { ticket: ticket(pageId) });
    }

    let name = cleanName(b.name);
    const score = Math.floor(+b.score), t = +b.t, near = Math.floor(+b.near);
    if (!name || blocked(name)) return send(res, 400, { error: 'name' });
    // a run has to be possible: points build with distance (at most ~48 a second at top speed), each near miss is worth
    // at most 750 (150 x a 5x combo), and traffic can't be passed much faster than one car a second
    if (!(score >= 1 && t >= 8 && t <= 7200 && near >= 0 && near <= t * 1.2 + 2 && score <= t * 50 + near * 750 + 100)) return send(res, 400, { error: 'score' });
    // and it has to have really taken that long: the ticket from the start of the drive says when it began
    const tk = checkTicket(b.ticket, pageId), now = Date.now();
    if (!tk || now - tk.start < t * 900 - 3000 || now - tk.start > 6 * 3600e3) return send(res, 400, { error: 'score' });

    if (await limit('rl:' + who, 15, 3600)) return send(res, 429, { error: 'slow' }); // 15 posts an hour per visitor

    // a returning driver's next best is sent without asking, so it goes up under the name on the board now: the owner may have corrected it
    if (b.auto === true) { const [own] = await redis([['HGET', 'player:' + pageId, 'name']]); if (own) name = own; }
    const lname = name.toLowerCase();
    // a page that has forgotten its id gets its old entry back, but only under the name on it: someone else at the same computer starts their own
    const kept = cookieId(req), [keptName] = kept ? await redis([['HGET', 'player:' + kept, 'name']]) : [null];
    const id = keptName && keptName.toLowerCase() === lname ? kept : pageId;
    const [isBanned, idBanned, owner, oldName, keptBanned, pageBanned] = await redis([['SISMEMBER', 'banned', lname], ['SISMEMBER', 'bannedIds', id], ['HGET', 'names', lname], ['HGET', 'player:' + id, 'name'], ['SISMEMBER', 'bannedIds', kept || pageId], ['SISMEMBER', 'bannedIds', pageId]]);
    if (isBanned) return send(res, 400, { error: 'name' });
    if (idBanned || keptBanned || pageBanned) return send(res, 403, { error: 'blocked' });
    if (owner && owner !== id) return send(res, 409, { error: 'taken' });
    // a new player: at most 10 new names a day from one network, so one person can't fill the board with made-up devices
    if (!oldName && await limit('nd:' + who, 10, 86400)) return send(res, 429, { error: 'slow' });
    if (!owner) { // claim the name; if someone else claimed it in the same instant, theirs stands
      const [won] = await redis([['HSETNX', 'names', lname, id]]);
      if (!won) { const [o] = await redis([['HGET', 'names', lname]]); if (o !== id) return send(res, 409, { error: 'taken' }); }
    }
    // each ticket counts once
    const [fresh] = await redis([['SET', 'used:' + tk.sig, 1, 'NX', 'EX', 6 * 3600]]);
    const done = async () => { if (!keptName || kept === id) keepId(res, id); return send(res, 200, { ok: true, name, id, ...(await top(id)) }); };
    if (!fresh) { // the same run again: fine if it is already on the board (the first reply got lost on the way), refused otherwise
      const [mine] = await redis([['ZSCORE', 'board', id]]);
      return oldName && oldName.toLowerCase() === lname && mine !== null && +mine >= score ? done() : send(res, 400, { error: 'score' });
    }

    const cmds = [];
    if (oldName && oldName.toLowerCase() !== lname) cmds.push(['HDEL', 'names', oldName.toLowerCase()]);
    cmds.push(['HSET', 'player:' + id, 'name', name, 'at', now], ['ZADD', 'board', 'GT', score, id]);
    await redis(cmds);
    return done();
  } catch (e) {
    console.error('scores', e && e.message);
    return send(res, 500, { error: 'server' });
  }
};
