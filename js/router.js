// Hash router. Route shape: #/<division|all>/<screen>[/<id>[/<role>]]
export function parseRoute() {
  const hash = location.hash.replace(/^#\/?/, '');
  const parts = hash.split('/').filter(Boolean);
  const division = ['all', 'chicks', 'feed', 'meds'].includes(parts[0]) ? parts[0] : 'all';
  const screen = parts[1] || 'home';
  return { division, screen, id: parts[2] || null, extra: parts[3] || null };
}
export function navigate(division, screen) {
  location.hash = `#/${division}/${screen}`;
}
