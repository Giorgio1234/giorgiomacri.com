// El Chiqui de Oro: utilidades compartidas
const chiquiApi = '/api/sudoku/chiqui';
function chiquiEsc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// Texto para títulos en Pricedown: las palabras con Ñ van con otra fuente (Pricedown no tiene Ñ)
function chiquiGta(t) { return chiquiEsc(t).split(/(\s+)/).map(w => /[ñÑ]/.test(w) ? '<span class="nn">' + w + '</span>' : w).join(''); }
function chiquiInitials(name) {
  const w = String(name).replace(/^(el|la)\s+/i, '').trim().split(/\s+/);
  return ((w[0] || '?')[0] + (w[1] ? w[1][0] : (w[0] || '')[1] || '')).toUpperCase();
}
// Foto del nominado (o sus iniciales). size: tamaño de las iniciales en px
function chiquiPhoto(n, size) {
  return '<div class="ph"><span class="ini" style="font-size:' + size + 'px">' + chiquiEsc(chiquiInitials(n.name)) + '</span>' +
    (n.photo ? '<img src="' + chiquiEsc(n.photo) + '" alt="" loading="eager" decoding="async" onerror="this.remove()">' : '') + '</div>';
}
async function chiquiFetch(path, opts = {}, timeoutMs = 6000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(chiquiApi + path, Object.assign({ cache: 'no-store', credentials: 'same-origin', signal: ctl.signal }, opts));
    let data = {}; try { data = await r.json(); } catch (e) {}
    if (!r.ok) { const e = new Error(data.error || 'Error ' + r.status); e.status = r.status; throw e; }
    return data;
  } finally { clearTimeout(t); }
}
