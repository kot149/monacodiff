export interface DirNode<T> {
  name: string;
  path: string;
  dirs: Map<string, DirNode<T>>;
  files: T[];
}

export function buildTree<T>(items: T[], pathOf: (item: T) => string): DirNode<T> {
  const root: DirNode<T> = { name: '', path: '', dirs: new Map(), files: [] };
  for (const item of items) {
    const parts = pathOf(item).split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let child = node.dirs.get(part);
      if (!child) {
        child = { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] };
        node.dirs.set(part, child);
      }
      node = child;
    }
    node.files.push(item);
  }
  return root;
}

/** Joins directories that only contain one subdirectory, like VS Code's compact folders. */
export function compact<T>(node: DirNode<T>): DirNode<T> {
  let n = node;
  while (n.files.length === 0 && n.dirs.size === 1) {
    const only = [...n.dirs.values()][0];
    n = { ...only, name: `${n.name}/${only.name}` };
  }
  return n;
}

export function sortedDirs<T>(node: DirNode<T>): DirNode<T>[] {
  return [...node.dirs.values()].map(compact).toSorted((a, b) => a.name.localeCompare(b.name));
}

export function basename(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

export function isTestPath(path: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__)\//i.test(path) ||
    /[._](?:test|spec)\.[^/]+$/i.test(path) ||
    /(?:^|\/)test_[^/]+\.py$/i.test(path)
  );
}

export const STATUS_TITLE: Record<string, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Unmerged',
};
