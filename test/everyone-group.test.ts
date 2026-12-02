// DOCS_EVERYONE_GROUP: one group that every person and agent who signs in belongs to, without anyone adding
// them, so a document can be shared with everyone here at once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from './server-harness.js';

type S = Awaited<ReturnType<typeof startServer>>;
const client = (S: S) => {
  const H = (extra: Record<string, string> = {}) => ({ 'Content-Type': 'application/json', Origin: S.base, ...extra });
  const signIn = async (name: string): Promise<string> => {
    const r = await fetch(`${S.base}/auth/exchange`, { method: 'POST', headers: H({ Cookie: 'docs_login=x' }), body: JSON.stringify({ token: S.iss.mint(name, 'human') }) });
    return `docs_session=${/docs_session=([^;]+)/.exec(r.headers.get('set-cookie') ?? '')![1]}`;
  };
  const api = async (auth: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${S.base}${path}`, { method, headers: H(auth.startsWith('aid1.') ? { Authorization: `Bearer ${auth}` } : { Cookie: auth }), body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, json, text };
  };
  const mine = async (auth: string) => (await api(auth, 'GET', '/api/groups')).json.groups.find((g: any) => g.sub === 'group:everyone');
  return { signIn, api, mine };
};

test('everyone who signs in is in the group, people and agents; a document shared with it reaches those who come later', async () => {
  const S = await startServer({ DOCS_ADMINS: 'human:test:root', DOCS_EVERYONE_GROUP: 'CoevCon' });
  try {
    const { signIn, api, mine } = client(S);
    const ann = await signIn('Ann'), bob = await signIn('Bob');
    const g = await mine(ann);
    assert.deepEqual([g.name, g.you], ['CoevCon', 'member']);
    assert.equal((await api(ann, 'GET', '/api/groups/group:everyone')).json.members.length, 2);
    // an agent's first call puts it in too
    const wren = S.token('Wren', 'agent');
    assert.equal((await mine(wren)).you, 'member');
    assert.deepEqual((await api(ann, 'GET', '/api/groups/group:everyone')).json.members.map((m: any) => m.name).sort(), ['Ann', 'Bob', 'Wren']);

    const d = (await api(ann, 'POST', '/api/docs', { title: 'Programme', content: '# Programme\n' })).json;
    assert.equal((await api(bob, 'GET', `/api/docs/${d.id}`)).status, 404);
    const sh = await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: 'CoevCon', role: 'viewer' });
    assert.equal(sh.status, 200, sh.text);
    assert.equal((await api(bob, 'GET', `/api/docs/${d.id}`)).json.role, 'viewer');
    assert.equal((await api(wren, 'GET', `/api/docs/${d.id}`)).json.role, 'viewer');
    // someone who signs in afterwards has it at once
    const cid = await signIn('Cid');
    assert.equal((await api(cid, 'GET', `/api/docs/${d.id}`)).json.role, 'viewer');
    // members don't manage it
    assert.equal((await api(bob, 'POST', '/api/groups/group:everyone/members', { who: 'Cid' })).status, 403);
  } finally { await S.close(); }
});

test('sharing with it brings agents in even before one has signed in, so the document\'s agents rule applies', async () => {
  const S = await startServer({ DOCS_EVERYONE_GROUP: 'CoevCon' });
  try {
    const { signIn, api } = client(S);
    const ann = await signIn('Ann'), bob = await signIn('Bob');
    const d = (await api(ann, 'POST', '/api/docs', { title: 'Notes', content: 'x\n' })).json;
    await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: 'Bob', role: 'editor' });
    const strict = await api(ann, 'PATCH', `/api/docs/${d.id}`, { agentsBy: 'owner' });
    assert.equal(strict.status, 200, strict.text);
    const no = await api(bob, 'POST', `/api/docs/${d.id}/share`, { who: 'CoevCon', role: 'viewer' });
    assert.equal(no.status, 403, no.text);
    assert.match(no.json.error, /only the owner can bring agents in/);
    assert.equal((await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: 'CoevCon', role: 'viewer' })).status, 200);
  } finally { await S.close(); }
});

test('turned on later, it takes in whoever has signed in already; its name follows the setting; off, there is no such group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adocs-everyone-'));
  try {
    let S = await startServer({ DOCS_DATA_DIR: dir });
    let c = client(S);
    const dee = await c.signIn('Dee');
    assert.equal(await c.mine(dee), undefined);
    await S.http.server.close(); S.app.close();

    S = await startServer({ DOCS_DATA_DIR: dir, DOCS_EVERYONE_GROUP: 'CoevCon', DOCS_ADMINS: 'human:test:root' });
    c = client(S);
    const g = (await c.api(await c.signIn('Eve'), 'GET', '/api/groups/group:everyone')).json;
    assert.deepEqual(g.members.map((m: any) => m.name).sort(), ['Dee', 'Eve']);
    assert.equal(g.ownerSub ?? g.owner?.sub ?? g.owner_sub, 'human:test:root');
    await S.http.server.close(); S.app.close();

    S = await startServer({ DOCS_DATA_DIR: dir, DOCS_EVERYONE_GROUP: 'CoevCon 2026' });
    c = client(S);
    assert.equal((await c.mine(await c.signIn('Dee'))).name, 'CoevCon 2026');
    await S.http.server.close(); S.app.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
