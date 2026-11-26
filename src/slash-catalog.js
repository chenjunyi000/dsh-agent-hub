function validSlashName(value) {
  return typeof value === 'string' && Buffer.byteLength(value.replace(/^\//, '')) <= 160
    && /^\/?[\p{L}\p{N}_.:?-]+$/u.test(value);
}

/** Names and user-invocable aliases from an installed CLI catalog. */
export function slashCommandNames(entries, hidden = []) {
  const names = new Set();
  for (const entry of entries.slice(0, 512)) {
    if (entry?.userInvocable === false) continue;
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (!validSlashName(name) || hidden.includes(name)) continue;
    const aliases = Array.isArray(entry?.aliases) ? entry.aliases.slice(0, 16).filter(validSlashName) : [];
    for (const value of [name, ...aliases]) {
      if (names.size < 512) names.add('/' + value.replace(/^\//, ''));
    }
  }
  return [...names];
}
