// Only abbreviate the display name. Matching always uses the complete room name.
const roomLabel = (name: string, limit: number) => {
  if (name.length <= limit) return name;
  const half = limit / 2;
  // Keep distinguishing suffixes and avoid splitting UTF-16 surrogate pairs.
  const prefix = name.slice(0, half).replace(/[\uD800-\uDBFF]$/u, "");
  const suffix = name.slice(1 - half).replace(/^[\uDC00-\uDFFF]/u, "");
  return prefix + "…" + suffix;
};

// Sorted extremes share the common prefix of the group. Keep a little context
// before the difference so a shorter name or a split surrogate remains readable.
const distinctiveStart = (names: readonly string[]) => {
  if (names.length < 2) return 0;
  const first = names[0] ?? "";
  const last = names.at(-1) ?? "";
  let offset = 0;
  while (offset < first.length && first[offset] === last[offset]) offset++;
  return Math.max(0, offset - 8);
};

// Reserve literal labels too: a user-supplied room can look like a generated choice.
const makeDistinctLabel = (reserved: Set<string>, limit: number) => {
  let position = 0;
  return (name: string, offset: number) => {
    const suffix = "…" + name.slice(-8).replace(/^[\uDC00-\uDFFF]/u, "");
    let label: string;
    do {
      const marker = `${++position}. …`;
      const fragment = name
        .slice(offset, offset + limit - marker.length - suffix.length)
        .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
      label = marker + fragment + suffix;
    } while (reserved.has(label));
    reserved.add(label);
    return label;
  };
};

// Compare names across the whole configuration so labels remain stable across pages.
export const roomLabels = (channels: readonly string[], limit: 56 | 100) => {
  const labels = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const channel of channels) {
    if (labels.has(channel)) continue;
    const label = roomLabel(channel, limit);
    labels.set(channel, label);
    const group = groups.get(label);
    if (group) group.push(channel);
    else groups.set(label, [channel]);
  }
  const distinctLabel = makeDistinctLabel(new Set(labels.values()), limit);
  for (const key of Array.from(groups.keys()).sort()) {
    const names = groups.get(key) ?? [];
    if (names.length < 2) continue;
    names.sort();
    const offset = distinctiveStart(names.filter((name) => name !== key));
    for (const name of names) {
      if (name !== key) labels.set(name, distinctLabel(name, offset));
    }
  }
  return (channel: string) => labels.get(channel) ?? roomLabel(channel, limit);
};
