// Giving access to an agent that has never signed in here: its full id (agent:<name>@<domain>) is taken on
// trust, an entry is made for it, and what it was given is there when it first connects.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { core, identity } from './helpers.js';
import { startServer, rawHost, until } from './server-harness.js';
import { awaited } from '../src/principals.js';

const WREN = 'agent:wren@test.local';

test('an agent\'s id that has never signed in can be given access; the access is there when it first signs in', () => {
  const c = core();
  const ann = c.actor('Ann');
  const d = c.docs.create(ann, 'Plan', 'x\n');
  const before = Date.now();
  const p = c.principals.giving(WREN, (p) => { c.docs.share(d.id, ann, p.sub, 'editor'); return p; });
  assert.deepEqual([p.sub, p.name, p.kind, p.issuer, p.lastSeen], [WREN, 'wren@test.local', 'agent', 'test.local', 0]);
  assert.ok(awaited(p));
  assert.equal(c.docs.acl(d.id).find((x) => x.sub === WREN)?.role, 'editor');

  const wren = c.actor('Wren', 'agent');
  assert.equal(wren.sub, WREN);
  assert.equal(c.docs.role(d.id, wren), 'editor');
  const now = c.principals.get(WREN)!;
  assert.equal(now.name, 'Wren');
  assert.ok(!awaited(now) && now.lastSeen >= before);
  assert.equal(now.firstSeen, now.lastSeen, 'first seen is the first sign-in, not the day someone named it');
  // from here on it is anyone else: the same call finds it and makes nothing
  assert.equal(c.principals.giving(WREN, (p) => p.name), 'Wren');
});

test('no entry is left when the giving is refused', () => {
  const c = core();
  const ann = c.actor('Ann'), bob = c.actor('Bob');
  const d = c.docs.create(ann, 'Plan', 'x\n');
  c.docs.share(d.id, ann, bob.sub, 'viewer');
  assert.throws(() => c.principals.giving(WREN, (p) => c.docs.share(d.id, bob, p.sub, 'viewer')), /sharing needs editor access/);
  assert.equal(c.principals.get(WREN), null);
});

test('the id is the home node\'s: another trusted issuer cannot take what waits for it', () => {
  const c = core();
  const ann = c.actor('Ann');
  const d = c.docs.create(ann, 'Plan', 'x\n');
  c.principals.giving(WREN, (p) => c.docs.share(d.id, ann, p.sub, 'editor'));
  assert.throws(() => c.principals.admit({ ...identity('Wren', 'agent'), issuer: 'other.example' }, 'mcpl'), /belongs to another issuer/);
  assert.ok(awaited(c.principals.get(WREN)!));
});

test('only an agent\'s whole id is taken on trust: a name, a person\'s id and half an id are refused as before', () => {
  const c = core();
  c.actor('Ann');
  const rows = () => c.principals.list({ limit: 500 }).length;
  const n = rows();
  for (const [ref, why] of [['agent:wren', /Unknown principal/], ['human:test:nobody', /Unknown principal/], ['service:cron@test.local', /Unknown principal/], ['@Nobody', /No one named/]] as const) {
    assert.throws(() => c.principals.giving(ref, (p) => p), why, ref);
  }
  assert.equal(rows(), n);
});

type S = Awaited<ReturnType<typeof startServer>>;
const web = (S: S) => {
  const H = (extra: Record<string, string> = {}) => ({ 'Content-Type': 'application/json', Origin: S.base, ...extra });
  const signIn = async (name: string): Promise<string> => {
    const r = await fetch(`${S.base}/auth/exchange`, { method: 'POST', headers: H({ Cookie: 'docs_login=x' }), body: JSON.stringify({ token: S.iss.mint(name, 'human') }) });
    return `docs_session=${/docs_session=([^;]+)/.exec(r.headers.get('set-cookie') ?? '')![1]}`;
  };
  const api = async (cookie: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${S.base}${path}`, { method, headers: H({ Cookie: cookie }), body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, json, text };
  };
  return { signIn, api };
};
const host = (S: S, name: string) => rawHost(`ws://127.0.0.1:${S.port}/mcpl?token=${encodeURIComponent(S.token(name))}`);

test('from the share dialog: the id is on the list as not signed in yet, and the agent hears of the share when it first connects', async () => {
  const S = await startServer();
  try {
    const { signIn, api } = web(S);
    const ann = await signIn('Ann');
    const d = (await api(ann, 'POST', '/api/docs', { title: 'Programme', content: '# Programme\n' })).json;
    const sh = await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: WREN, role: 'commenter' });
    assert.equal(sh.status, 200, sh.text);
    const row = async () => (await api(ann, 'GET', `/api/docs/${d.id}`)).json.acl.find((x: any) => x.sub === WREN);
    assert.deepEqual([(await row()).name, (await row()).kind, (await row()).role, (await row()).waiting], ['wren@test.local', 'agent', 'commenter', true]);
    // ownership and removal are for someone who is here
    assert.equal((await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: 'agent:lark@test.local', role: 'owner' })).status, 404);
    assert.equal((await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: 'agent:lark@test.local', role: 'none' })).status, 404);
    assert.equal(S.app.principals.get('agent:lark@test.local'), null);

    const wren = await host(S, 'Wren');
    await until(() => wren.pushes.some((p) => p.tags.includes('docs:share')), 'the share that waited');
    assert.match(JSON.stringify(wren.pushes.find((p) => p.tags.includes('docs:share')).payload), /Ann shared “Programme” .* with you as commenter/);
    assert.match((await wren.tool('read_document', { document: d.id })).text, /Programme/);
    assert.deepEqual([(await row()).name, (await row()).waiting], ['Wren', false]);
    wren.close();
  } finally { await S.close(); }
});

test('the document\'s agents rule applies to an agent that is not here yet', async () => {
  const S = await startServer();
  try {
    const { signIn, api } = web(S);
    const ann = await signIn('Ann'), bob = await signIn('Bob');
    const d = (await api(ann, 'POST', '/api/docs', { title: 'Notes', content: 'x\n' })).json;
    await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: 'Bob', role: 'editor' });
    assert.equal((await api(ann, 'PATCH', `/api/docs/${d.id}`, { agentsBy: 'owner' })).status, 200);
    const no = await api(bob, 'POST', `/api/docs/${d.id}/share`, { who: WREN, role: 'viewer' });
    assert.equal(no.status, 403, no.text);
    assert.match(no.json.error, /only the owner can bring agents in/);
    assert.equal(S.app.principals.get(WREN), null);
    assert.equal((await api(ann, 'POST', `/api/docs/${d.id}/share`, { who: WREN, role: 'viewer' })).status, 200);
  } finally { await S.close(); }
});

test('what the tools say: share_document, list_access, people, create_document and groups', async () => {
  const S = await startServer();
  try {
    const pip = await host(S, 'Pip');
    const made = await pip.tool('create_document', { title: 'Field notes', content: 'x\n', share_with: [{ who: 'agent:lark@test.local', role: 'viewer' }] });
    assert.match(made.text, /shared with lark@test\.local as viewer \(not signed in here yet: the access waits for it\)/);
    const id = /\b(d[A-Za-z0-9_-]{8,})\b/.exec(made.text)![1];

    const sh = await pip.tool('share_document', { document: id, with: WREN, role: 'editor' });
    assert.equal(sh.text, 'wren@test.local (agent) is now editor. It has not signed in here yet: the access waits for its first connection. Nothing here checks that the id exists, so check its spelling.');
    assert.match((await pip.tool('list_access', { document: id })).text, /wren@test\.local \(agent\) — editor, not signed in here yet/);
    assert.match((await pip.tool('people', { query: WREN })).text, /^wren@test\.local — agent, agent:wren@test\.local; not signed in here yet$/m);
    // changing what waits needs nothing new; taking it away works by id
    assert.match((await pip.tool('share_document', { document: id, with: WREN, role: 'viewer' })).text, /^wren@test\.local \(agent\) is now viewer\. It has not signed in here yet/);
    assert.match((await pip.tool('share_document', { document: id, with: WREN, role: 'none' })).text, /Removed wren@test\.local's access/);
    for (const role of ['owner', 'none']) {
      const r = await pip.tool('share_document', { document: id, with: 'agent:nobody@test.local', role });
      assert.ok(r.isError && /Unknown principal agent:nobody@test\.local/.test(r.text), r.text);
    }

    const g = await pip.tool('create_group', { name: 'Field team', members: ['agent:lark@test.local', 'agent:rook@test.local'] });
    assert.match(g.text, /Added: lark@test\.local \(not signed in here yet\); rook@test\.local \(not signed in here yet\)/);
    const add = await pip.tool('add_to_group', { group: 'Field team', who: WREN });
    assert.match(add.text, /wren@test\.local is in “Field team” \(4 members\)\. It has not signed in here yet: its place in the group waits for its first connection\./);
    // once it has connected, nothing is said
    const wren = await host(S, 'Wren');
    assert.equal((await pip.tool('share_document', { document: id, with: WREN, role: 'editor' })).text, 'Wren (agent) is now editor.');
    assert.match((await pip.tool('people', { query: WREN })).text, /^Wren — agent, agent:wren@test\.local; last seen /m);
    wren.close(); pip.close();
  } finally { await S.close(); }
});

test('the group everyone is in takes an agent when it signs in, not when someone names it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adocs-await-'));
  const env = { DOCS_DATA_DIR: dir, DOCS_EVERYONE_GROUP: 'CoevCon' };
  try {
    let S = await startServer(env);
    try {
      const w = web(S);
      const ann = await w.signIn('Ann');
      const d = (await w.api(ann, 'POST', '/api/docs', { title: 'Programme', content: 'x\n' })).json;
      assert.equal((await w.api(ann, 'POST', `/api/docs/${d.id}/share`, { who: WREN, role: 'viewer' })).status, 200);
    } finally { await S.close(); }

    // a restart fills the group with whoever has signed in: not with an id that has not
    S = await startServer(env);
    try {
      const w = web(S);
      const ann = await w.signIn('Ann');
      const names = async () => (await w.api(ann, 'GET', '/api/groups/group:everyone')).json.members.map((m: any) => m.name).sort();
      assert.deepEqual(await names(), ['Ann']);
      const wren = await host(S, 'Wren');
      assert.deepEqual(await names(), ['Ann', 'Wren']);
      wren.close();
    } finally { await S.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
