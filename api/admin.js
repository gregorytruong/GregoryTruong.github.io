// POST /api/admin {key, action: 'list' | 'remove' | 'ban' | 'edit', id, name, score}
// For the site owner only: needs the ADMIN_KEY set in Vercel. Wrong keys are slowed down and limited.
const crypto = require('crypto');
const { ready, redis, cleanName, blocked, visitor, send, readBody } = require('./_lib');

const same = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

module.exports = async (req, res) => {
  const ADMIN = process.env.ADMIN_KEY;
  if (!ready() || !ADMIN) return send(res, 503, { error: 'off' });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { error: 'method' }); }
  try {
    const b = await readBody(req);
    // every attempt is counted before the password is even looked at, so guesses sent all at once still hit the limit:
    // after 8 tries in an hour this visitor is refused (the count resets when the right password is used)
    const tries = 'admintry:' + visitor(req);
    const [n] = await redis([['INCR', tries], ['EXPIRE', tries, 3600, 'NX']]);
    if (n > 8) return send(res, 429, { error: 'slow' });
    if (typeof b.key !== 'string' || !same(b.key, ADMIN)) { await new Promise(r => setTimeout(r, 600)); return send(res, 401, { error: 'key' }); }
    await redis([['DEL', tries]]);
    if (b.action === 'list') {
      const flat = await redis([['ZREVRANGE', 'board', 0, 199, 'WITHSCORES']]).then(r => r[0]);
      const ids = []; for (let i = 0; i < flat.length; i += 2) ids.push([flat[i], Math.floor(+flat[i + 1])]);
      const info = ids.length ? await redis(ids.map(([id]) => ['HMGET', 'player:' + id, 'name', 'at'])) : [];
      const [banned] = await redis([['SMEMBERS', 'banned']]);
      return send(res, 200, { rows: ids.map(([id, score], i) => ({ id, score, name: info[i][0], at: +info[i][1] || 0 })), banned });
    }
    if ((b.action === 'remove' || b.action === 'ban') && typeof b.id === 'string' && /^[a-z0-9]{16,40}$/.test(b.id)) {
      const [name] = await redis([['HGET', 'player:' + b.id, 'name']]);
      const cmds = [['ZREM', 'board', b.id], ['DEL', 'player:' + b.id]];
      if (name) cmds.push(['HDEL', 'names', name.toLowerCase()]);
      if (b.action === 'ban') { if (name) cmds.push(['SADD', 'banned', name.toLowerCase()]); cmds.push(['SADD', 'bannedIds', b.id]); }
      await redis(cmds);
      return send(res, 200, { ok: true });
    }
    // correct an entry: the name still has to be a first name (plus an initial) that no one else on the board has
    if (b.action === 'edit' && typeof b.id === 'string' && /^[a-z0-9]{16,40}$/.test(b.id)) {
      const name = cleanName(b.name), score = b.score;
      if (!name) return send(res, 400, { error: 'name' });
      const [banned] = await redis([['SISMEMBER', 'banned', name.toLowerCase()]]);
      if (banned || blocked(name)) return send(res, 400, { error: 'blocked' }); // that driver could never post under it again
      if (!Number.isInteger(score) || score < 1 || score > 1e9) return send(res, 400, { error: 'score' });
      const [old, on, owner] = await redis([['HGET', 'player:' + b.id, 'name'], ['ZSCORE', 'board', b.id], ['HGET', 'names', name.toLowerCase()]]);
      if (!old || on === null) return send(res, 404, { error: 'gone' });
      if (owner && owner !== b.id) return send(res, 409, { error: 'taken' });
      if (!owner) { const [won] = await redis([['HSETNX', 'names', name.toLowerCase(), b.id]]); if (!won) return send(res, 409, { error: 'taken' }); }
      const cmds = [['HSET', 'player:' + b.id, 'name', name], ['ZADD', 'board', score, b.id]];
      if (old.toLowerCase() !== name.toLowerCase()) cmds.push(['HDEL', 'names', old.toLowerCase()]);
      await redis(cmds);
      return send(res, 200, { ok: true });
    }
    return send(res, 400, { error: 'bad' });
  } catch (e) {
    console.error('admin', e && e.message);
    return send(res, 500, { error: 'server' });
  }
};
