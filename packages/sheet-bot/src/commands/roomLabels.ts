// Only abbreviate the display name. Matching always uses the complete room name.
const roomLabel = (name: string, limit: number) => {
  if (name.length <= limit) return name;
  const half = limit / 2;
  // Keep distinguishing suffixes and avoid splitting UTF-16 surrogate pairs.
  const prefix = name.slice(0, half).replace(/[\uD800-\uDBFF]$/u, "");
  const suffix = name.slice(1 - half).replace(/^[\uDC00-\uDFFF]/u, "");
  return prefix + "…" + suffix;
};

const groupNames = (names: readonly string[], key: (name: string) => string) => {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const value = key(name);
    const group = groups.get(value);
    if (group) group.push(name);
    else groups.set(value, [name]);
  }
  return groups;
};

// The sorted extremes give the common prefix. Each subgroup starts beyond
// its parent's split, so even deeply nested names need no recursion or rescans.
const splitPositions = (names: readonly string[]) => {
  const positions = new Map(names.map((name) => [name, Array<number>()] as const));
  const pending = [{ group: names, from: 0 }];
  while (pending.length) {
    const { group, from } = pending.pop()!;
    if (group.length < 2) continue;
    const first = group[0]!;
    const last = group[group.length - 1]!;
    let offset = from;
    while (offset < first.length && first[offset] === last[offset]) offset++;
    const branches = groupNames(group, (name) => name.charAt(offset));
    for (const name of group) positions.get(name)!.push(offset);
    for (const branch of branches.values())
      if (branch.length > 1) pending.push({ group: branch, from: offset + 1 });
  }
  return positions;
};

const fragment = (name: string, start: number, length: number) =>
  name.slice(start, start + length).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");

// Show context around each split. If the budget cannot fit them all, sample
// across the path, retaining the first and last split and a unique number.
const roomDetail = (name: string, offsets: readonly number[], budget: number) => {
  const start = Math.max(0, (offsets[0] ?? 0) - 8);
  // Allow at least nine UTF-16 units per fragment plus one separator.
  const count = Math.min(offsets.length, Math.floor((budget + 1) / 10));
  if (count < 2 || (offsets.at(-1) ?? 0) + 8 <= start + budget)
    return fragment(name, start, budget);
  const width = Math.floor((budget + 1) / count) - 1;
  const context = Math.min(8, Math.floor(width / 3));
  return Array.from({ length: count }, (_, i) => {
    const index = Math.round((i * (offsets.length - 1)) / (count - 1));
    return fragment(name, Math.max(0, offsets[index]! - context), width);
  }).join("…");
};

// Reserve literal labels too: a user-supplied room can look like a generated choice.
const makeDistinctLabel = (reserved: Set<string>, limit: number) => {
  let position = 0;
  return (name: string, offsets: readonly number[]) => {
    const suffix = "…" + name.slice(-8).replace(/^[\uDC00-\uDFFF]/u, "");
    let label: string;
    do {
      const marker = `${++position}. …`;
      const detail = roomDetail(name, offsets, limit - marker.length - suffix.length);
      label = marker + detail + suffix;
    } while (reserved.has(label));
    reserved.add(label);
    return label;
  };
};

// Compare names across the whole configuration so labels remain stable across pages.
export const roomLabels = (channels: readonly string[], limit: 56 | 100) => {
  const unique = [...new Set(channels)];
  const labels = new Map(unique.map((name) => [name, roomLabel(name, limit)] as const));
  const groups = groupNames(unique, (name) => labels.get(name)!);
  const distinctLabel = makeDistinctLabel(new Set(labels.values()), limit);
  for (const key of Array.from(groups.keys()).sort()) {
    const names = groups.get(key) ?? [];
    if (names.length < 2) continue;
    const long = names.filter((name) => name !== key).sort();
    for (const [name, offsets] of splitPositions(long))
      labels.set(name, distinctLabel(name, offsets));
  }
  return (channel: string) => labels.get(channel) ?? roomLabel(channel, limit);
};
