// GET  /api/scores[?id=device]  -> the top 10, plus where this device stands
// POST /api/scores {id, name, score, t, near} -> puts a run on the board (if it beats this device's entry)
const { ready, redis, cleanName, blocked, visitor, send, readBody } = require('./_lib');

const ID = /^[a-z0-9]{16,40}$/;

async function top(id) {
  const [flat, rank, mine] = await redis([['ZREVRANGE', 'board', 0, 9, 'WITHSCORES'], ['ZREVRANK', 'board', id || '-'], ['ZSCORE', 'board', id || '-']]);
  const ids = []; for (let i = 0; i < flat.length; i += 2) ids.push([flat[i], Math.floor(+flat[i + 1])]);
  const names = ids.length ? await redis(ids.map(([pid]) => ['HGET', 'player:' + pid, 'name'])) : [];
  const rows = ids.map(([pid, score], i) => ({ name: names[i] || '?', score, me: pid === id }));
  return { rows, you: rank === null || rank === undefined ? null : { rank: rank + 1, score: Math.floor(+mine) } };
}

module.exports = async (req, res) => {
  if (!ready()) return send(res, 503, { error: 'off' });
  try {
    if (req.method === 'GET') {
      const id = typeof req.query?.id === 'string' && ID.test(req.query.id) ? req.query.id : null;
      res.setHeader('Vary', 'Accept-Encoding');
      return send(res, 200, await top(id));
    }
    if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return send(res, 405, { error: 'method' }); }

    const b = await readBody(req);
    const id = typeof b.id === 'string' && ID.test(b.id) ? b.id : null;
    const name = cleanName(b.name);
    const score = Math.floor(+b.score), t = +b.t, near = Math.floor(+b.near);
    if (!id) return send(res, 400, { error: 'bad' });
    if (!name || blocked(name)) return send(res, 400, { error: 'name' });
    // a run has to be possible: points build with distance (at most ~48 a second at top speed)
    // and each near miss is worth at most 750 (150 x a 5x combo); traffic can't be passed faster than ~2 cars a second
    if (!(score >= 1 && t >= 8 && t <= 7200 && near >= 0 && near <= t * 2 && score <= t * 50 + near * 750 + 100)) return send(res, 400, { error: 'score' });

    // one visitor can post at most 15 times an hour
    const key = 'rl:' + visitor(req);
    const [count] = await redis([['INCR', key], ['EXPIRE', key, 3600, 'NX']]);
    if (count > 15) return send(res, 429, { error: 'slow' });

    const lname = name.toLowerCase();
    const [isBanned, idBanned, owner, oldName] = await redis([['SISMEMBER', 'banned', lname], ['SISMEMBER', 'bannedIds', id], ['HGET', 'names', lname], ['HGET', 'player:' + id, 'name']]);
    if (isBanned) return send(res, 400, { error: 'name' });
    if (idBanned) return send(res, 403, { error: 'blocked' });
    if (owner && owner !== id) return send(res, 409, { error: 'taken' });

    const cmds = [];
    if (oldName && oldName.toLowerCase() !== lname) cmds.push(['HDEL', 'names', oldName.toLowerCase()]);
    cmds.push(['HSET', 'names', lname, id], ['HSET', 'player:' + id, 'name', name, 'at', Date.now()], ['ZADD', 'board', 'GT', score, id]);
    await redis(cmds);
    return send(res, 200, { ok: true, name, ...(await top(id)) });
  } catch (e) {
    console.error('scores', e && e.message);
    return send(res, 500, { error: 'server' });
  }
};
