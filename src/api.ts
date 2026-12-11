import type { Blob, ChangedFile, RepoState, ViewSettings } from '../shared/types.ts';

async function get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const qs = new URLSearchParams(params).toString();
  return parse<T>(await fetch(qs ? `${path}?${qs}` : path));
}

async function parse<T>(res: Response): Promise<T> {
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  return body as T;
}

export const api = {
  state: (fetchPr = false) => get<RepoState>('/api/state', fetchPr ? { fetch: '1' } : {}),
  files: (from: string, to: string) => get<ChangedFile[]>('/api/files', { from, to }),
  blob: (rev: string, path: string, repo?: string) =>
    get<Blob>('/api/blob', repo ? { rev, path, repo } : { rev, path }),
  tree: (rev: string) => get<string[]>('/api/tree', { rev }),
  settings: () => get<ViewSettings>('/api/settings'),
  saveSettings: async (patch: Partial<ViewSettings>) =>
    parse<ViewSettings>(
      await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      }),
    ),
};
