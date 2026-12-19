'use strict';
// Matense Awards · "El Chiqui de Oro": votación en vivo durante la gala.
// - /chiqui/votar (celulares, desde el QR): un voto por celular. El id del celular se guarda en localStorage y en una
//   cookie, y el servidor no acepta un segundo voto de ninguno de los dos ids.
// - /chiqui/resultados (proyector, dentro de PowerPoint): barras en vivo (consulta cada 1 s) y la revelación del ganador.
// - /chiqui/admin?key=… : abrir, cerrar y revelar, ocultar/mostrar barras, reiniciar votos, nominados y fotos.
// Los nominados NO están en el código (el repo es público): se cargan desde el admin.
// Fotos: las que se suben desde el admin quedan en <carpeta de la base>/chiqui-fotos; también se leen las que se dejen
// por SFTP en /var/www/giorgiomacri.com/chiqui/fotos (CHIQUI_FOTOS_WEB). El archivo se llama como el nominado
// ("El Gordo.jpg", "gordo.png"…): se comparan sin mayúsculas, tildes, espacios ni "el"/"la" adelante.
// Clave del admin: la que dio Claude (acá solo está su hash) o la variable CHIQUI_ADMIN_KEY.
// Rutas (bajo /api/sudoku): GET /chiqui/estado · POST /chiqui/votar · GET /chiqui/foto/:id
//   · GET /chiqui/admin · POST /chiqui/admin · PUT|DELETE /chiqui/admin/foto/:id

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEY_HASH = '31e627ead340aba0a8874ce6ab9bf2d216a78a561094dee3290683d75aa591d6';
const MAX_NOMINEES = 40, MAX_PHOTO = 950 * 1024;
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };

module.exports = function install(d) {
  const { db, route, fail, readBody, rateLimited, clientIp, now, RAW, dataDir } = d;
  const UP_DIR = path.join(dataDir, 'chiqui-fotos');
  const WEB_DIR = process.env.CHIQUI_FOTOS_WEB || '/var/www/giorgiomacri.com/chiqui/fotos';
  try { fs.mkdirSync(UP_DIR, { recursive: true, mode: 0o755 }); } catch (e) { console.error('Chiqui: no se pudo crear', UP_DIR, e.message); }

  db.exec(`
    CREATE TABLE IF NOT EXISTS chq_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chq_nominees (id INTEGER PRIMARY KEY AUTOINCREMENT, pos INTEGER NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS chq_votes (
      device TEXT PRIMARY KEY, device2 TEXT NOT NULL DEFAULT '', nominee_id INTEGER NOT NULL, ip TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS chq_votes_d2 ON chq_votes(device2);
  `);

  const meta = (k, def) => { const r = db.prepare('SELECT value FROM chq_meta WHERE key = ?').get(k); return r ? r.value : def; };
  const setMeta = (k, v) => db.prepare('INSERT INTO chq_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
  // Versión: cambia con cada voto o acción del admin; el proyector consulta cada 1 s y si no cambió no baja nada.
  let version = Number(meta('version', '1')) + 1; setMeta('version', version);
  const bump = () => { version++; setMeta('version', version); };
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  }

  const keyOf = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const shortKey = raw => keyOf(String(raw).replace(/^\s*(el|la|los|las)[\s_.-]+(?=\S)/i, '')); // "El Gordo" -> "gordo"
  const cleanName = v => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  const nominees = () => db.prepare('SELECT id, name, name_key FROM chq_nominees ORDER BY pos, id').all();
  const state = () => meta('state', 'closed');          // closed | open | revealed
  const barsOn = () => meta('bars', '1') === '1';

  /* ---------- Fotos ---------- */
  let photoCache = { at: 0, map: new Map() };
  function scanPhotos() {
    if (Date.now() - photoCache.at < 4000) return photoCache.map;
    const map = new Map(); // name_key -> { file, mtime }
    for (const dir of [WEB_DIR, UP_DIR]) { // las subidas desde el admin pisan a las de SFTP
      let files = [];
      try { files = fs.readdirSync(dir); } catch (e) { continue; }
      for (const f of files) {
        const ext = path.extname(f).slice(1).toLowerCase();
        if (!TYPES[ext]) continue;
        const k = keyOf(path.basename(f, path.extname(f)));
        if (!k) continue;
        let st; try { st = fs.statSync(path.join(dir, f)); } catch (e) { continue; }
        if (!st.isFile()) continue;
        const prev = map.get(k);
        if (prev && prev.dir === dir && prev.mtime > st.mtimeMs) continue;
        map.set(k, { file: path.join(dir, f), dir, mtime: Math.round(st.mtimeMs), ext, s: shortKey(path.basename(f, path.extname(f))) });
      }
    }
    photoCache = { at: Date.now(), map };
    return map;
  }
  function photoOf(n) {
    const map = scanPhotos();
    let p = map.get(n.name_key);
    if (!p) { const s = shortKey(n.name); for (const [k, v] of map) if (v.s === s || k === s || v.s === n.name_key) { p = v; break; } }
    return p || null;
  }
  const photoUrl = n => { const p = photoOf(n); return p ? `/api/sudoku/chiqui/foto/${n.id}?t=${p.mtime}` : null; };

  /* ---------- Conteo ---------- */
  function counts() {
    const rows = db.prepare('SELECT nominee_id, COUNT(*) AS n FROM chq_votes GROUP BY nominee_id').all();
    const m = new Map(rows.map(r => [r.nominee_id, r.n]));
    return m;
  }
  function winners(list, m) {
    let max = 0; for (const n of list) max = Math.max(max, m.get(n.id) || 0);
    return max > 0 ? list.filter(n => (m.get(n.id) || 0) === max).map(n => n.id) : [];
  }

  /* ---------- Dispositivo ---------- */
  const DEV_RE = /^[A-Za-z0-9-]{16,64}$/;
  function devices(req) {
    const h = String(req.headers['x-chiqui'] || '');
    const c = (/(?:^|;\s*)gm_chiqui=([^;]+)/.exec(req.headers.cookie || '') || [])[1] || '';
    const out = [];
    if (DEV_RE.test(h)) out.push(h);
    if (DEV_RE.test(c) && c !== h) out.push(c);
    return out;
  }
  function voteOf(ids) {
    for (const id of ids) {
      const v = db.prepare('SELECT nominee_id FROM chq_votes WHERE device = ? OR device2 = ?').get(id, id);
      if (v) return v;
    }
    return null;
  }

  /* ---------- Público ---------- */
  route('GET', '/chiqui/estado', async (req, url) => {
    const ids = devices(req);
    const v = Number(url.searchParams.get('v'));
    if (!ids.length && v === version && state() !== 'revealed') return { v: version, same: true };
    const st = state(), bars = barsOn(), list = nominees(), m = counts();
    let total = 0; for (const n of m.values()) total += n;
    const showCounts = st === 'revealed' || bars;
    const out = {
      v: version, state: st, bars, total,
      nominees: list.map(n => { const o = { id: n.id, name: n.name, photo: photoUrl(n) }; if (showCounts) o.votes = m.get(n.id) || 0; return o; })
    };
    if (st === 'revealed') {
      out.winners = winners(list, m);
      out.revealAgoMs = Math.max(0, now() - Number(meta('reveal_at', '0')));
      out.revealId = meta('reveal_at', '0');
    }
    if (ids.length) {
      const mine = voteOf(ids);
      out.me = { voted: !!mine, nominee_id: mine ? mine.nominee_id : null };
    }
    return out;
  });

  route('POST', '/chiqui/votar', async (req) => {
    const b = await readBody(req);
    const ids = devices(req);
    if (!ids.length) fail(400, 'No se pudo identificar este celular. Recargá la página.');
    if (rateLimited(req, 'chiqui-votar', 80)) fail(429, 'Demasiados votos desde esta conexión.');
    const nid = Number(b.nominee_id);
    return tx(() => {
      if (state() !== 'open') fail(409, 'Votación cerrada');
      const n = db.prepare('SELECT id, name FROM chq_nominees WHERE id = ?').get(nid);
      if (!n) fail(404, 'Ese nominado ya no está. Recargá la página.');
      const prev = voteOf(ids);
      if (prev) { const e = new Error('Ya votaste desde este celular.'); e.status = 409; e.voted = prev.nominee_id; throw e; }
      db.prepare('INSERT INTO chq_votes (device, device2, nominee_id, ip, at) VALUES (?, ?, ?, ?, ?)').run(ids[0], ids[1] || '', n.id, clientIp(req), now());
      bump();
      return { ok: true, nominee_id: n.id, name: n.name };
    });
  });

  route('GET', '/chiqui/foto/(\\d+)', async (req, url, match, res) => {
    const n = db.prepare('SELECT id, name, name_key FROM chq_nominees WHERE id = ?').get(Number(match[1]));
    const p = n && photoOf(n);
    if (!p) fail(404, 'Sin foto.');
    let buf; try { buf = fs.readFileSync(p.file); } catch (e) { fail(404, 'Sin foto.'); }
    res.setHeader('Content-Type', TYPES[p.ext]);
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable'); // la URL lleva ?t= con la fecha del archivo
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
    return RAW;
  });

  /* ---------- Admin (con la clave) ---------- */
  function requireKey(req) {
    const k = String(req.headers['x-chiqui-key'] || '');
    const env = process.env.CHIQUI_ADMIN_KEY || '';
    const h = crypto.createHash('sha256').update(k).digest();
    const ok = k && (crypto.timingSafeEqual(h, Buffer.from(KEY_HASH, 'hex')) ||
      (env && crypto.timingSafeEqual(h, crypto.createHash('sha256').update(env).digest())));
    if (!ok) {
      if (rateLimited(req, 'chiqui-key', 30)) fail(429, 'Demasiados intentos. Esperá unos minutos.');
      fail(401, 'Clave incorrecta.');
    }
  }
  function adminView() {
    const list = nominees(), m = counts();
    let total = 0; for (const n of m.values()) total += n;
    const w = winners(list, m);
    return {
      v: version, state: state(), bars: barsOn(), total, winners: w,
      nominees: list.map(n => { const p = photoOf(n); return { id: n.id, name: n.name, votes: m.get(n.id) || 0, photo: photoUrl(n), photoUploaded: !!(p && p.dir === UP_DIR) }; }),
      lastVoteAt: (db.prepare('SELECT MAX(at) AS t FROM chq_votes').get() || {}).t || null,
      now: now()
    };
  }
  route('GET', '/chiqui/admin', async (req) => { requireKey(req); return adminView(); });

  route('POST', '/chiqui/admin', async (req) => {
    requireKey(req);
    const b = await readBody(req, 64 * 1024);
    tx(() => {
      switch (b.action) {
        case 'open': setMeta('state', 'open'); break;
        case 'reveal': setMeta('state', 'revealed'); setMeta('reveal_at', now()); break;
        case 'close': setMeta('state', 'closed'); break;
        case 'bars': setMeta('bars', b.show ? '1' : '0'); break;
        case 'reset': db.exec('DELETE FROM chq_votes'); if (state() === 'revealed') setMeta('state', 'closed'); break;
        case 'nominees': {
          const names = (Array.isArray(b.names) ? b.names : String(b.names || '').split('\n')).map(cleanName).filter(Boolean);
          const seen = new Set(), list = [];
          for (const name of names) { const k = keyOf(name); if (k && !seen.has(k)) { seen.add(k); list.push({ name, k }); } }
          if (list.length > MAX_NOMINEES) fail(400, `Como mucho ${MAX_NOMINEES} nominados.`);
          const keep = new Set(list.map(x => x.k));
          for (const old of nominees()) if (!keep.has(old.name_key)) {
            db.prepare('DELETE FROM chq_votes WHERE nominee_id = ?').run(old.id);
            db.prepare('DELETE FROM chq_nominees WHERE id = ?').run(old.id);
          }
          list.forEach((x, i) => db.prepare('INSERT INTO chq_nominees (pos, name, name_key) VALUES (?, ?, ?) ON CONFLICT(name_key) DO UPDATE SET pos = excluded.pos, name = excluded.name').run(i, x.name, x.k));
          break;
        }
        default: fail(400, 'Acción desconocida.');
      }
      bump();
    });
    return adminView();
  });

  route('PUT', '/chiqui/admin/foto/(\\d+)', async (req, url, match) => {
    requireKey(req);
    const n = db.prepare('SELECT id, name, name_key FROM chq_nominees WHERE id = ?').get(Number(match[1]));
    if (!n) fail(404, 'No existe ese nominado.');
    const type = String(req.headers['content-type'] || '').split(';')[0].trim();
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type];
    if (!ext) fail(415, 'La foto tiene que ser JPG, PNG o WebP.');
    const buf = await new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', c => { size += c.length; if (size > MAX_PHOTO) { const e = new Error('La foto es demasiado grande.'); e.status = 413; reject(e); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
    const magic = { jpg: b => b[0] === 0xff && b[1] === 0xd8, png: b => b.slice(0, 4).toString('hex') === '89504e47', webp: b => b.slice(8, 12).toString() === 'WEBP' };
    if (buf.length < 16 || !magic[ext](buf)) fail(400, 'El archivo no parece una imagen.');
    for (const f of fs.readdirSync(UP_DIR)) if (keyOf(path.basename(f, path.extname(f))) === n.name_key) fs.rmSync(path.join(UP_DIR, f), { force: true });
    fs.writeFileSync(path.join(UP_DIR, n.name_key + '.' + ext), buf, { mode: 0o644 });
    photoCache.at = 0; bump();
    return adminView();
  });

  route('DELETE', '/chiqui/admin/foto/(\\d+)', async (req, url, match) => {
    requireKey(req);
    const n = db.prepare('SELECT id, name, name_key FROM chq_nominees WHERE id = ?').get(Number(match[1]));
    if (!n) fail(404, 'No existe ese nominado.');
    for (const f of fs.readdirSync(UP_DIR)) if (keyOf(path.basename(f, path.extname(f))) === n.name_key) fs.rmSync(path.join(UP_DIR, f), { force: true });
    photoCache.at = 0; bump();
    return adminView();
  });
};
