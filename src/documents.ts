// Documents: metadata + access control in SQLite, live content in Yjs.
//
// Content is one Y.Text ("body") holding markdown. Docs run with gc disabled so
// any earlier state can be rendered from a snapshot — that is what lets each
// agent be shown "what changed since you last looked", with attribution.

import { EventEmitter } from 'node:events';
import { randomBytes, randomInt } from 'node:crypto';
import * as Y from 'yjs';
import { diffChars, diffLines } from 'diff';
import type { DB } from './db.js';
import { Fault } from './auth.js';
import { isGuest, type Actor, type Principals } from './principals.js';
import { MAX_CELLS, MAX_CELL_CHARS, MAX_CHART_CHARS, MAX_COLS, MAX_ROWS, SHEET, SHEET_MAPS, bookText, diffStores, initBook, liveStore, parseTsv, readBook, restoreStore, setBlock, type SheetMap, type Store } from './sheet.js';

export type Role = 'viewer' | 'commenter' | 'editor' | 'owner';
/** Retired: every document is 'restricted' (v12); kept as a type for old clients. */
export type GeneralAccess = 'restricted' | 'viewer' | 'commenter' | 'editor';
/** Who may bring agents into a document: share it with one (or with a group that has one), mention,
 *  assign, reply to or ping one. */
export type AgentsBy = 'owner' | 'editors' | 'everyone';
export const AGENTS_BY: AgentsBy[] = ['owner', 'editors', 'everyone'];
const STRICT: Record<AgentsBy, number> = { owner: 3, editors: 2, everyone: 1 };
const RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
export const atLeast = (role: Role | null, min: Role) => !!role && RANK[role] >= RANK[min];

export interface DocMeta {
  id: string;
  /** '' = a section: a node with no name, reachable only through the nodes that mount it. */
  title: string;
  type: string;
  ownerSub: string;
  generalAccess: GeneralAccess;
  agentsBy: AgentsBy;
  createdAt: number;
  updatedAt: number;
  rev: number;
}

/** anyone: no sign-in; members: any Archipelago sign-in (legacy, no longer offered); group: members of one group. */
export type LinkAudience = 'anyone' | 'members' | 'group';
export interface ShareLink {
  id: string; docId: string; key: string; role: Role; audience: LinkAudience; label: string | null;
  /** For a group link: the group it is for, and its name. */
  groupSub: string | null; groupName: string | null;
  createdBy: string; createdAt: number; expiresAt: number | null; revokedAt: number | null;
  /** How many people (or agents) have opened it. */
  holders: number; active: boolean;
}
type LinkRow = { id: string; doc_id: string; key: string; role: Role; audience: LinkAudience; group_sub: string | null; label: string | null; created_by: string; created_at: number; expires_at: number | null; revoked_at: number | null };

/** Transaction origin carried on every change so listeners know who did it. */
export interface ChangeOrigin {
  sub: string;
  via: 'web' | 'mcpl' | 'http' | 'system';
  /** Browser connection id, so the room doesn't echo an update to its sender. */
  conn?: string;
  /** Names a server-side edit in the history (an accepted suggestion, a restore). */
  label?: string;
}

export interface DocChange {
  docId: string;
  origin: ChangeOrigin;
  added: number;
  removed: number;
  /** Ranges [from, to) in the post-change text that were inserted or touched. */
  ranges: [number, number][];
  /** Inserted text (for gate pattern matching), truncated. */
  inserted: string;
}

type DocRow = { id: string; title: string; type: string; owner_sub: string; general_access: GeneralAccess; agents_by: AgentsBy; created_at: number; updated_at: number; rev: number; deleted_at: number | null };
const meta = (r: DocRow): DocMeta => ({ id: r.id, title: r.title, type: r.type ?? 'markdown', ownerSub: r.owner_sub, generalAccess: r.general_access, agentsBy: r.agents_by ?? 'editors', createdAt: r.created_at, updatedAt: r.updated_at, rev: r.rev });
/** 'files' is a file collection: the node's content is its files (see files.ts). 'sheet' is a spreadsheet: its content is its cells (see sheet.ts). */
export const NODE_TYPES = ['markdown', 'html', 'latex', 'text', 'files', 'sheet'];
/** Types whose content is not one text: a document is made as one of these and stays one. */
const FIXED_TYPES: Record<string, string> = { files: 'File collection', sheet: 'Spreadsheet' };
const SHEET_KEY = /^[0-9A-Za-z:]{1,64}$/;

/**
 * Run `fn` with the document's records cut at these snapshots. Yjs joins the
 * successive values of a map entry into one record once they are all
 * overwritten; a snapshot falling inside such a record can only be read after
 * it is cut there (Y.Text does this itself when it renders a snapshot). The
 * records are joined again when the transaction ends, so the reading happens inside.
 */
export function atSnapshots<T>(doc: Y.Doc, snaps: Y.Snapshot[], fn: () => T): T {
  let out!: T;
  doc.transact((txn) => {
    for (const snap of snaps) {
      snap.sv.forEach((clock, client) => { if (clock < Y.getState(doc.store, client)) Y.getItemCleanStart(txn, Y.createID(client, clock)); });
      Y.iterateDeletedStructs(txn, snap.ds, () => { /* walking them cuts them */ });
    }
    out = fn();
  }, 'snapshot-read');
  return out;
}

/** A spreadsheet as it was at a snapshot. */
export function sheetStoreAt(doc: Y.Doc, snap: Y.Snapshot): Store {
  const maps = atSnapshots(doc, [snap], () => Object.fromEntries(SHEET_MAPS.map((m) => [m, Y.typeMapGetAllSnapshot(doc.getMap(m), snap) as Record<string, unknown>]))) as Record<SheetMap, Record<string, unknown>>;
  return { get: (m, k) => maps[m][k], entries: (m) => Object.entries(maps[m]) };
}
/** How deep access may be derived through parents. */
const DERIVE_DEPTH = 12;

const COMPACT_EVERY = 400;
export const MAX_DOC_CHARS = 2_000_000;
const MAX_UPDATE_BYTES = 4 * 1024 * 1024;

type Part = { value: string; added?: boolean; removed?: boolean };

/** Character diff, bounded in time; falls back to keeping the common prefix and suffix. */
export function minimalParts(prev: string, next: string): Part[] {
  const parts = (prev.length + next.length > 40_000 ? diffLines(prev, next, { timeout: 250 }) : diffChars(prev, next, { timeout: 250 })) as Part[] | undefined;
  if (parts) return parts;
  let p = 0;
  while (p < prev.length && p < next.length && prev[p] === next[p]) p++;
  let q = 0;
  while (q < prev.length - p && q < next.length - p && prev[prev.length - 1 - q] === next[next.length - 1 - q]) q++;
  const out: Part[] = [];
  if (p) out.push({ value: prev.slice(0, p) });
  if (prev.length - p - q > 0) out.push({ value: prev.slice(p, prev.length - q), removed: true });
  if (next.length - p - q > 0) out.push({ value: next.slice(p, next.length - q), added: true });
  if (q) out.push({ value: prev.slice(prev.length - q) });
  return out;
}

function applyParts(text: Y.Text, from: number, parts: Part[]) {
  let pos = from;
  for (const p of parts) {
    if (p.added) { text.insert(pos, p.value); pos += p.value.length; }
    else if (p.removed) text.delete(pos, p.value.length);
    else pos += p.value.length;
  }
}

/** Yjs's DeleteSet (not exported as a type). */
export type DeleteSet = ReturnType<typeof Y.createDeleteSet>;

export class Documents extends EventEmitter {
  private live = new Map<string, Y.Doc>();
  /** A spreadsheet's text (what search reads), kept until its next change. */
  private sheetText = new Map<string, string>();
  /** Each loaded document's own text as it stands, read once however many ask; and as it stood before the change in hand. */
  private bodies = new Map<string, string>();
  private bodiesBefore = new Map<string, string | null>();
  private lastUsed = new Map<string, number>();
  private pins = new Map<string, number>();
  private failed = new Set<string>();
  /** `${docId}\0${client}` → sub cache (authoritative copy in yclients). */
  private clientOwner = new Map<string, string>();
  /** Parents of a node (mounts and tree placements); set by Nodes. Access derives through them. */
  private parents: ((id: string) => string[]) | null = null;
  setParents(fn: (id: string) => string[]) { this.parents = fn; }

  constructor(private db: DB, private principals: Principals, private opts: { defaultAccess: GeneralAccess; everyoneGroup?: string | null }) {
    super();
    this.setMaxListeners(100);
  }

  // ------------------------------------------------------------------ metadata

  get(id: string): DocMeta | null {
    const r = this.db.prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL').get(id) as DocRow | undefined;
    return r ? meta(r) : null;
  }

  /**
   * Role from ownership, a grant, or general access (members only) — never
   * from a link. Sharing power (granting access, making links) comes only
   * from this, so access that arrived through a link can't be turned into
   * access that outlives it.
   */
  baseRole(docId: string, actor: Pick<Actor, 'sub' | 'admin'>): Role | null {
    const d = this.get(docId);
    if (!d || isGuest(actor.sub)) return null;
    // Admins administer people, not documents: they read only what is shared with them, like anyone.
    if (d.ownerSub === actor.sub) return 'owner';
    let best: Role | null = null;
    const acl = (this.db.prepare('SELECT role FROM doc_acl WHERE doc_id = ? AND sub = ?').get(docId, actor.sub) as { role: Role } | undefined)?.role ?? null;
    if (acl) best = acl;
    // Shares made to a group the actor belongs to count as the actor's own (resolved now, so membership changes apply at once).
    for (const g of this.db.prepare('SELECT a.role FROM doc_acl a JOIN group_members m ON m.group_sub = a.sub WHERE a.doc_id = ? AND m.sub = ?').all(docId, actor.sub) as { role: Role }[]) {
      if (g.role !== 'owner' && (!best || RANK[g.role] > RANK[best])) best = g.role;
    }
    if (d.generalAccess !== 'restricted' && (!best || RANK[d.generalAccess as Role] > RANK[best])) best = d.generalAccess as Role;
    return best;
  }

  /**
   * The actor's role on a document, or null: the best of their base role and
   * any active share link they have opened. Admins are owners everywhere.
   */
  role(docId: string, actor: Pick<Actor, 'sub' | 'admin'>): Role | null {
    return this.roleIn(docId, actor, new Set(), 0);
  }

  /**
   * Own role, links, and — failing those — access derived through a parent
   * that mounts or places this node (capped at editor; never owner). Derived
   * access is what makes sections openable at all.
   */
  private roleIn(docId: string, actor: Pick<Actor, 'sub' | 'admin'>, seen: Set<string>, depth: number): Role | null {
    const base = this.baseRole(docId, actor);
    if (base === 'owner') return base;
    let best: Role | null = base;
    const held = this.db.prepare(`SELECT l.* FROM link_holders h JOIN doc_links l ON l.id = h.link_id
        WHERE h.sub = ? AND h.doc_id = ? AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > ?)`).all(actor.sub, docId, Date.now()) as LinkRow[];
    for (const l of held) if ((!best || RANK[l.role] > RANK[best]) && this.linkBacked(l) && this.linkFor(l, actor.sub)) best = l.role;
    if (best === 'editor' || !this.parents || depth >= DERIVE_DEPTH) return best;
    seen.add(docId);
    for (const p of this.parents(docId)) {
      if (seen.has(p)) continue;
      const r = this.roleIn(p, actor, seen, depth + 1);
      const capped: Role | null = r === 'owner' ? 'editor' : r;
      if (capped && (!best || RANK[capped] > RANK[best])) best = capped;
      if (best === 'editor') break;
    }
    return best;
  }

  /** Is the actor's access to this node derived only (no role of its own)? */
  derivedOnly(docId: string, actor: Pick<Actor, 'sub' | 'admin'>): boolean {
    if (this.baseRole(docId, actor)) return false;
    const held = this.db.prepare(`SELECT l.* FROM link_holders h JOIN doc_links l ON l.id = h.link_id
        WHERE h.sub = ? AND h.doc_id = ? AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > ?)`).all(actor.sub, docId, Date.now()) as LinkRow[];
    return !held.some((l) => this.linkBacked(l) && this.linkFor(l, actor.sub)) && !!this.role(docId, actor);
  }

  /**
   * A link works only while whoever made it could still make it: an owner for
   * "anyone" links, an editor for "members" links (by base role, and not
   * blocked). Removing someone's access therefore also ends their links.
   * Transferring ownership doesn't: the "anyone" links pass to the new owner.
   */
  private linkBacked(l: Pick<LinkRow, 'doc_id' | 'created_by' | 'audience' | 'group_sub'>): boolean {
    if (l.audience === 'group' && (!l.group_sub || !this.db.prepare('SELECT 1 FROM groups WHERE sub = ?').get(l.group_sub))) return false; // the group is gone
    const p = this.principals.get(l.created_by);
    const standing = p ? this.principals.standing(p.sub, [], p.issuer) : null;
    if (!standing) return false;
    return atLeast(this.baseRole(l.doc_id, { sub: p!.sub, admin: standing.admin }), l.audience === 'anyone' ? 'owner' : 'editor');
  }

  /** A group link counts for its holder only while they are in the group. */
  private linkFor(l: Pick<LinkRow, 'audience' | 'group_sub'>, sub: string): boolean {
    return l.audience !== 'group' || (!!l.group_sub && this.inGroup(l.group_sub, sub));
  }
  private inGroup(groupSub: string, sub: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM group_members WHERE group_sub = ? AND sub = ?').get(groupSub, sub);
  }

  /** Throws 404 for no access (absent and inaccessible look the same), 403 for too little. */
  require(docId: string, actor: Pick<Actor, 'sub' | 'admin'>, min: Role): { doc: DocMeta; role: Role } {
    const doc = this.get(docId);
    const role = doc ? this.role(docId, actor) : null;
    if (!doc || !role) throw new Fault(404, `No document ${docId} (or you have no access to it).`);
    if (!atLeast(role, min)) throw new Fault(403, `You are a ${role} on “${doc.title}”; this needs ${min} access.`);
    return { doc, role };
  }

  create(actor: Actor, title: string, content = '', type = 'markdown'): DocMeta {
    if (isGuest(actor.sub)) throw new Fault(403, 'Sign in with Archipelago to create documents.');
    return this.createNode(actor, { title: title.trim().slice(0, 300) || 'Untitled document', content, type });
  }

  /** Any node: a document (named) or a section (title ''). Sections are owned by their parent's owner. */
  createNode(actor: Actor, p: { title: string; content?: string; type?: string; owner?: string; /** Called with the new node's id before its content goes in (a split says which mounts the content brings). */ vouch?: (id: string) => void; /** Names the edit that puts the content in, when it is not its author writing (a split). */ label?: string }): DocMeta {
    if (isGuest(actor.sub)) throw new Fault(403, 'Sign in with Archipelago to create documents.');
    const type = p.type ?? 'markdown';
    if (!NODE_TYPES.includes(type)) throw new Fault(400, `type must be one of ${NODE_TYPES.join(', ')}.`);
    // A spreadsheet's first rows, given as text (tabs or commas between cells, one row per line): checked before the document exists.
    const rows = type === SHEET && p.content?.trim() ? parseTsv(p.content, /\t/.test(p.content) ? '\t' : ',') : [];
    if (rows.length > MAX_ROWS || rows.some((r) => r.length > MAX_COLS)) throw new Fault(413, `A sheet holds at most ${MAX_ROWS.toLocaleString('en')} rows and ${MAX_COLS.toLocaleString('en')} columns.`);
    if (rows.some((r) => r.some((v) => v.length > MAX_CELL_CHARS))) throw new Fault(413, `A cell holds at most ${MAX_CELL_CHARS.toLocaleString('en')} characters.`);
    const id = `d${randomBytes(6).toString('base64url').replace(/[-_]/g, 'x')}`;
    const now = Date.now();
    const clean = p.title.trim().slice(0, 300);
    const access: GeneralAccess = 'restricted'; // "everyone signed in" is retired (v12)
    this.db.prepare(`INSERT INTO documents (id, title, type, owner_sub, general_access, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, clean, type, p.owner ?? actor.sub, access, now, now);
    if (type === SHEET) {
      // A new spreadsheet has one sheet.
      this.editSheet(id, actor, (doc) => { initBook(doc); if (rows.length) { const book = readBook(liveStore(doc)); setBlock(doc, book, book.sheets[0].id, 0, 0, rows); } });
    } else if (p.content && type !== 'files') { p.vouch?.(id); this.edit(id, p.label ? { sub: actor.sub, via: actor.via, label: p.label } : actor, (text) => text.insert(0, p.content!)); }
    this.emit('meta', { docId: id, kind: 'created', by: actor.sub });
    return this.get(id)!;
  }

  /** Rename. An empty title makes the node a section (nameless, reachable only through its parents). */
  rename(docId: string, actor: Actor, title: string): DocMeta {
    this.require(docId, actor, 'editor');
    const clean = title.trim().slice(0, 300);
    const was = this.get(docId)!.title;
    if (!clean && was !== '' && !this.parents?.(docId).length) throw new Fault(400, 'Title cannot be empty: a nameless node must be mounted somewhere, or nobody could find it.');
    this.db.prepare('UPDATE documents SET title = ?, updated_at = ? WHERE id = ?').run(clean, Date.now(), docId);
    this.emit('meta', { docId, kind: 'renamed', by: actor.sub, section: clean === '', wasSection: was === '' });
    return this.get(docId)!;
  }

  setType(docId: string, actor: Actor, type: string): DocMeta {
    this.require(docId, actor, 'editor');
    if (!NODE_TYPES.includes(type)) throw new Fault(400, `type must be one of ${NODE_TYPES.join(', ')}.`);
    // A collection or a spreadsheet is made as one: its content is not a text, and a page's text has no place in it.
    const was = this.get(docId)!.type;
    if (was !== type && (FIXED_TYPES[was] || FIXED_TYPES[type])) throw new Fault(400, FIXED_TYPES[was] ? `A ${FIXED_TYPES[was].toLowerCase()} stays a ${FIXED_TYPES[was].toLowerCase()}.` : `A ${FIXED_TYPES[type].toLowerCase()} is made as one (New document ▸ ${FIXED_TYPES[type]}); a document cannot become one.`);
    this.db.prepare('UPDATE documents SET type = ?, updated_at = ? WHERE id = ?').run(type, Date.now(), docId);
    this.emit('meta', { docId, kind: 'retyped', by: actor.sub });
    return this.get(docId)!;
  }

  remove(docId: string, actor: Actor): void {
    this.require(docId, actor, 'owner');
    this.db.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').run(Date.now(), docId);
    this.emit('meta', { docId, kind: 'deleted', by: actor.sub });
    const doc = this.live.get(docId);
    if (doc) { doc.destroy(); this.live.delete(docId); }
    this.sheetText.delete(docId);
    this.bodies.delete(docId); this.bodiesBefore.delete(docId);
  }

  /**
   * Documents the actor can open. `reached` adds what they open through a parent (a space's pages,
   * what a document mounts): searching always does, browsing does not, since those live in their
   * space's panel and would otherwise flood everyone's list. Roles below stay the only authority.
   */
  list(actor: Actor, opts: { query?: string; filter?: 'all' | 'owned' | 'shared'; limit?: number; sections?: boolean; reached?: boolean } = {}): (DocMeta & { role: Role })[] {
    const q = opts.query ? `%${opts.query.replace(/[%_]/g, '')}%` : '%';
    const reached = opts.reached ?? !!opts.query;
    const given = `d.owner_sub = @sub OR (@guest = 0 AND d.general_access != 'restricted')
             OR EXISTS (SELECT 1 FROM doc_acl a WHERE a.doc_id = d.id AND a.sub = @sub)
             OR EXISTS (SELECT 1 FROM doc_acl a JOIN group_members m ON m.group_sub = a.sub WHERE a.doc_id = d.id AND m.sub = @sub)
             OR EXISTS (SELECT 1 FROM link_holders h JOIN doc_links l ON l.id = h.link_id
                        WHERE h.doc_id = d.id AND h.sub = @sub AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > @now)
                          AND (l.audience != 'group' OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_sub = l.group_sub AND gm.sub = @sub)))`;
    const rows = this.db.prepare(`
      ${reached ? `WITH RECURSIVE reach(id) AS (
        SELECT d.id FROM documents d WHERE d.deleted_at IS NULL AND (${given})
        UNION SELECT m.child_id FROM mounts m JOIN reach r ON m.parent_id = r.id
        UNION SELECT p.child_id FROM placements p JOIN reach r ON p.parent_id = r.id
      )` : ''}
      SELECT d.* FROM documents d
      WHERE d.deleted_at IS NULL AND d.title LIKE @q ${opts.sections ? '' : "AND d.title != ''"}
        AND ${reached ? 'd.id IN (SELECT id FROM reach)' : `(${given})`}
      ORDER BY d.updated_at DESC LIMIT @limit
    `).all({ q, sub: actor.sub, guest: isGuest(actor.sub) ? 1 : 0, now: Date.now(), limit: Math.min(opts.limit ?? 100, 500) }) as DocRow[];
    return rows.map(meta)
      .map((d) => ({ ...d, role: this.role(d.id, actor)! }))
      .filter((d) => d.role && (opts.filter === 'owned' ? d.ownerSub === actor.sub : opts.filter === 'shared' ? d.ownerSub !== actor.sub : true));
  }

  /**
   * The people this actor has been put together with: owners and shared-with principals of
   * documents they can open (which includes every page of a space they are in), and the
   * authors of comments there. A public service has no directory; this is who you may name.
   */
  collaborators(actor: Actor): Set<string> {
    const ids = this.list(actor, { limit: 500, sections: true }).map((d) => d.id);
    const out = new Set<string>([actor.sub]);
    // Groups you own or belong to, and everyone in them.
    for (const r of this.db.prepare(`SELECT g.sub AS s FROM groups g WHERE g.owner_sub = ? OR EXISTS (SELECT 1 FROM group_members m WHERE m.group_sub = g.sub AND m.sub = ?)
      UNION SELECT m2.sub AS s FROM group_members m2 WHERE m2.group_sub IN (SELECT g.sub FROM groups g WHERE g.owner_sub = ? OR EXISTS (SELECT 1 FROM group_members m WHERE m.group_sub = g.sub AND m.sub = ?))`).all(actor.sub, actor.sub, actor.sub, actor.sub) as { s: string }[]) out.add(r.s);
    if (!ids.length) return out;
    const marks = ids.map(() => '?').join(',');
    for (const r of this.db.prepare(`SELECT owner_sub AS s FROM documents WHERE id IN (${marks})
      UNION SELECT sub AS s FROM doc_acl WHERE doc_id IN (${marks})
      UNION SELECT m.sub AS s FROM doc_acl a JOIN group_members m ON m.group_sub = a.sub WHERE a.doc_id IN (${marks})
      UNION SELECT author_sub AS s FROM comments WHERE doc_id IN (${marks})`).all(...ids, ...ids, ...ids, ...ids) as { s: string }[]) out.add(r.s);
    return out;
  }

  /** Full-text search over live content of accessible documents. */
  search(actor: Actor, query: string, limit = 20): { doc: DocMeta; line: number; snippet: string }[] {
    const needle = query.toLowerCase();
    if (!needle.trim()) return [];
    const out: { doc: DocMeta; line: number; snippet: string }[] = [];
    for (const d of this.list(actor, { limit: 500, reached: true, sections: true })) {
      const text = this.text(d.id);
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && out.length < limit; i++) {
        if (lines[i].toLowerCase().includes(needle)) out.push({ doc: d, line: i + 1, snippet: lines[i].trim().slice(0, 240) });
      }
      if (d.title.toLowerCase().includes(needle) && !out.some((o) => o.doc.id === d.id)) out.push({ doc: d, line: 0, snippet: `(title) ${d.title}` });
      if (out.length >= limit) break;
    }
    return out;
  }

  // ------------------------------------------------------------------ sharing

  acl(docId: string): { sub: string; role: Role; grantedBy: string; grantedAt: number }[] {
    return (this.db.prepare('SELECT sub, role, granted_by, granted_at FROM doc_acl WHERE doc_id = ? ORDER BY granted_at').all(docId) as any[])
      .map((r) => ({ sub: r.sub, role: r.role, grantedBy: r.granted_by, grantedAt: r.granted_at }));
  }

  share(docId: string, actor: Actor, granteeSub: string, role: Role | 'none'): void {
    if (isGuest(actor.sub)) throw new Fault(403, 'Sign in with Archipelago to share documents.');
    if (isGuest(granteeSub)) throw new Fault(400, 'Guests can only be given access through a share link.');
    const { doc, role: current } = this.require(docId, actor, 'viewer');
    const mine = this.baseRole(docId, actor);
    if (!atLeast(mine, 'editor')) {
      throw new Fault(403, atLeast(current, 'editor') ? 'Sharing needs editor access given to you directly; access through a link does not include sharing.' : `You are a ${current} on “${doc.title}”; sharing needs editor access.`);
    }
    if (granteeSub === actor.sub && mine !== 'owner') throw new Fault(403, 'You cannot change your own access. Ask an owner.');
    if (granteeSub === doc.ownerSub) throw new Fault(400, 'The owner always has owner access.');
    if (granteeSub.startsWith('group:') && role === 'owner') throw new Fault(400, 'A group cannot own a document; make a person the owner.');
    if (role !== 'none' && !['viewer', 'commenter', 'editor', 'owner'].includes(role)) throw new Fault(400, 'role must be viewer, commenter, editor, owner or none');
    if (role !== 'none' && this.involvesAgents(granteeSub)) {
      const why = this.agentBarrier(docId, actor);
      if (why) throw new Fault(403, why);
    }
    // Editors may share up to editor; only owners grant ownership or remove people.
    if (mine !== 'owner' && (role === 'owner' || role === 'none')) throw new Fault(403, 'Only an owner can grant ownership or remove access.');
    if (role === 'owner') {
      // Transfer: the new owner becomes owner_sub; the previous owner keeps editor access.
      this.db.transaction(() => {
        this.db.prepare('UPDATE documents SET owner_sub = ? WHERE id = ?').run(granteeSub, docId);
        this.db.prepare('DELETE FROM doc_acl WHERE doc_id = ? AND sub = ?').run(docId, granteeSub);
        this.db.prepare(`INSERT OR REPLACE INTO doc_acl (doc_id, sub, role, granted_by, granted_at) VALUES (?, ?, 'editor', ?, ?)`).run(docId, doc.ownerSub, actor.sub, Date.now());
        // Their "anyone" links go with the document, as the new owner's: only an owner can back one (see linkBacked).
        this.db.prepare(`UPDATE doc_links SET created_by = ? WHERE doc_id = ? AND created_by = ? AND audience = 'anyone' AND revoked_at IS NULL`).run(granteeSub, docId, doc.ownerSub);
      })();
    } else if (role === 'none') {
      this.db.prepare('DELETE FROM doc_acl WHERE doc_id = ? AND sub = ?').run(docId, granteeSub);
    } else {
      this.db.prepare(`INSERT INTO doc_acl (doc_id, sub, role, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(doc_id, sub) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, granted_at = excluded.granted_at`)
        .run(docId, granteeSub, role, actor.sub, Date.now());
    }
    this.emit('share', { docId, sub: granteeSub, role, by: actor.sub });
    // Everyone in a group hears about a share made to it.
    if (granteeSub.startsWith('group:')) {
      for (const m of this.db.prepare('SELECT sub FROM group_members WHERE group_sub = ?').all(granteeSub) as { sub: string }[]) if (m.sub !== actor.sub) this.emit('share', { docId, sub: m.sub, role, by: actor.sub });
    }
  }

  /** Retired: only 'restricted' remains (what every document now is). */
  setGeneralAccess(docId: string, actor: Actor, access: GeneralAccess): void {
    this.require(docId, actor, 'owner');
    if (access !== 'restricted') throw new Fault(400, 'Access for everyone signed in has been retired. Share with people or groups, or make a link.');
  }

  // ------------------------------------------------------------------ agents

  /**
   * Would addressing `sub` on this document bring an agent in? The document's own owner never counts
   * (an agent that owns a document chose who may reach it there).
   */
  bringsAgentIn(docId: string, sub: string): boolean {
    return sub !== this.get(docId)?.ownerSub && this.involvesAgents(sub);
  }

  /** Is this principal an agent (or service), or a group with one in it? */
  involvesAgents(sub: string): boolean {
    const agentish = (s: string) => { const k = this.principals.get(s)?.kind; return k === 'agent' || k === 'service'; };
    // The instance's own group takes in every agent that signs in, so it counts as having one before any has.
    if (sub === this.opts.everyoneGroup) return true;
    if (sub.startsWith('group:')) return (this.db.prepare('SELECT sub FROM group_members WHERE group_sub = ?').all(sub) as { sub: string }[]).some((m) => agentish(m.sub));
    return agentish(sub);
  }

  /** The setting that applies: a section follows the strictest of the documents it sits in. */
  agentsBy(docId: string, seen = new Set<string>(), depth = 0): AgentsBy {
    const d = this.get(docId);
    if (!d) return 'owner';
    let by = d.agentsBy;
    if (d.title === '' && this.parents && depth < DERIVE_DEPTH) {
      seen.add(docId);
      for (const p of this.parents(docId)) {
        if (seen.has(p)) continue;
        const pb = this.agentsBy(p, seen, depth + 1);
        if (STRICT[pb] > STRICT[by]) by = pb;
      }
    }
    return by;
  }

  /** Why this actor may not bring agents into the document, or null if they may. */
  agentBarrier(docId: string, actor: Pick<Actor, 'sub' | 'admin'>): string | null {
    // Guests are people through a link: their role counts like anyone's (they still can't share or ping,
    // and each agent's own `guests` setting decides whether what they write wakes it).
    const by = this.agentsBy(docId);
    const role = this.role(docId, actor);
    if (by === 'everyone' ? !!role : by === 'editors' ? atLeast(role, 'editor') : role === 'owner') return null;
    const title = this.get(docId)?.title || 'this section';
    return `On “${title}”, only ${by === 'owner' ? 'the owner' : 'the owner and editors'} can bring agents in (share with them, mention, assign or ping them).`;
  }

  /** Owners choose who may bring agents in. */
  setAgentsBy(docId: string, actor: Actor, by: AgentsBy): void {
    this.require(docId, actor, 'owner');
    if (!AGENTS_BY.includes(by)) throw new Fault(400, 'agents must be owner, editors or everyone');
    this.db.prepare('UPDATE documents SET agents_by = ? WHERE id = ?').run(by, docId);
    this.emit('meta', { docId, kind: 'agents', by: actor.sub });
  }

  // ------------------------------------------------------------------ share links

  /**
   * Create a share link. "anyone" links work without signing in (visitors
   * become guests) and only owners make them; "members" links need an
   * Archipelago sign-in and editors may make them, as they may share.
   */
  createLink(docId: string, actor: Actor, opts: { role: Role; audience: LinkAudience; groupSub?: string | null; label?: string | null; expiresInDays?: number | null }): ShareLink {
    if (isGuest(actor.sub)) throw new Fault(403, 'Sign in with Archipelago to make share links.');
    if (!['viewer', 'commenter', 'editor'].includes(opts.role)) throw new Fault(400, 'A link can grant viewer, commenter or editor.');
    if (!['anyone', 'members', 'group'].includes(opts.audience)) throw new Fault(400, 'who must be anyone, group or members.');
    const { doc, role } = this.require(docId, actor, 'viewer');
    let groupSub: string | null = null;
    if (opts.audience === 'group') {
      groupSub = String(opts.groupSub ?? '').trim();
      if (!/^group:[A-Za-z0-9]+$/.test(groupSub) || !this.db.prepare('SELECT 1 FROM groups WHERE sub = ?').get(groupSub)) throw new Fault(400, 'A group link needs the group it is for (its id, like group:…).');
      if (!this.inGroup(groupSub, actor.sub)) throw new Fault(403, 'You can make links only for groups you belong to.');
      if (this.involvesAgents(groupSub)) { const why = this.agentBarrier(docId, actor); if (why) throw new Fault(403, why); }
    }
    const need: Role = opts.audience === 'anyone' ? 'owner' : 'editor';
    if (!atLeast(this.baseRole(docId, actor), need)) {
      throw new Fault(403, need === 'owner' ? 'Only an owner can make links that work without signing in.'
        : atLeast(role, 'editor') ? 'Making links needs editor access given to you directly; access through a link does not include sharing.'
        : `You are a ${role} on “${doc.title}”; making links needs editor access.`);
    }
    const days = opts.expiresInDays ?? null;
    if (days !== null && (!Number.isFinite(days) || days < 1 / 24 || days > 365)) throw new Fault(400, 'Expiry must be between 1 hour and 365 days, or never.');
    const active = (this.db.prepare(`SELECT count(*) AS n FROM doc_links WHERE doc_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`).get(docId, Date.now()) as { n: number }).n;
    if (active >= 50) throw new Fault(409, 'This document already has 50 active links. Revoke some first.');
    const id = `l${randomBytes(6).toString('base64url').replace(/[-_]/g, 'x')}`;
    const key = randomBytes(18).toString('base64url');
    const now = Date.now();
    const label = (opts.label ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) || null;
    this.db.prepare(`INSERT INTO doc_links (id, doc_id, key, role, audience, group_sub, label, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, doc.id, key, opts.role, opts.audience, groupSub, label, actor.sub, now, days === null ? null : now + Math.round(days * 86400_000));
    this.emit('share', { docId, sub: null, role: `link:${opts.role}`, by: actor.sub });
    return this.linkById(id)!;
  }

  /** Links the actor may see: all of them for owners, their own for others. Revoked and expired ones are left out. */
  links(docId: string, actor: Actor): ShareLink[] {
    const { role } = this.require(docId, actor, 'viewer');
    if (isGuest(actor.sub)) return [];
    const rows = this.db.prepare(`SELECT * FROM doc_links WHERE doc_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at`).all(docId, Date.now()) as LinkRow[];
    return rows.filter((r) => role === 'owner' || r.created_by === actor.sub).map((r) => this.linkView(r));
  }

  /** Whether the document has an active "anyone with the link" link (for the share button). */
  hasPublicLink(docId: string): boolean {
    const rows = this.db.prepare(`SELECT * FROM doc_links WHERE doc_id = ? AND audience = 'anyone' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`).all(docId, Date.now()) as LinkRow[];
    return rows.some((r) => this.linkBacked(r));
  }

  /** Links that expired in (since, now]: their holders' access just ended. */
  expiredBetween(since: number, now = Date.now()): string[] {
    return (this.db.prepare('SELECT DISTINCT doc_id FROM doc_links WHERE revoked_at IS NULL AND expires_at > ? AND expires_at <= ?').all(since, now) as { doc_id: string }[]).map((r) => r.doc_id);
  }

  /** Revoke a link (owners, or whoever made it). Everyone who came in through it loses that access at once. */
  revokeLink(ref: string, actor: Actor): ShareLink {
    const r = this.linkRow(ref);
    if (!r || r.revoked_at) throw new Fault(404, 'No such link (or it was already revoked).');
    const { role } = this.require(r.doc_id, actor, 'viewer');
    if (role !== 'owner' && r.created_by !== actor.sub) throw new Fault(403, 'Only an owner or the person who made a link can revoke it.');
    this.db.prepare('UPDATE doc_links SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(Date.now(), actor.sub, r.id);
    this.emit('share', { docId: r.doc_id, sub: null, role: 'link-revoked', by: actor.sub });
    return this.linkView({ ...r, revoked_at: Date.now() });
  }

  /** What a link leads to, for a visitor who hasn't opened it yet. Titles are shown for "anyone" links only. */
  peekLink(key: string): { active: boolean; audience?: LinkAudience; role?: Role; title?: string; docId?: string; groupName?: string } {
    const r = this.db.prepare('SELECT * FROM doc_links WHERE key = ?').get(String(key)) as LinkRow | undefined;
    if (!r || !this.linkActive(r) || !this.get(r.doc_id)) return { active: false };
    return { active: true, audience: r.audience, role: r.role, ...(r.audience === 'anyone' ? { title: this.get(r.doc_id)!.title, docId: r.doc_id } : {}),
      ...(r.audience === 'group' && r.group_sub ? { groupName: this.principals.get(r.group_sub)?.name ?? 'a group' } : {}) };
  }

  /**
   * Open a link: the actor holds it from now on, so the document stays
   * reachable at its normal address for as long as the link is active.
   */
  redeemLink(key: string, actor: Pick<Actor, 'sub' | 'admin'>): { doc: DocMeta; role: Role; link: ShareLink } {
    const r = this.db.prepare('SELECT * FROM doc_links WHERE key = ?').get(String(key)) as LinkRow | undefined;
    const doc = r ? this.get(r.doc_id) : null;
    if (!r || !doc || !this.linkActive(r)) throw new Fault(404, 'This link no longer works. It may have expired or been turned off; ask whoever sent it for a new one.');
    if (r.audience !== 'anyone' && isGuest(actor.sub)) throw new Fault(401, 'Sign in with Archipelago to open this link.');
    if (r.audience === 'group' && !this.linkFor(r, actor.sub)) throw new Fault(403, `This link is for members of “${this.principals.get(r.group_sub ?? '')?.name ?? 'a group'}”. Ask whoever sent it to add you to the group, or to share the document with you.`);
    const now = Date.now();
    this.db.prepare(`INSERT INTO link_holders (link_id, sub, doc_id, first_at, last_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(link_id, sub) DO UPDATE SET last_at = excluded.last_at`).run(r.id, actor.sub, r.doc_id, now, now);
    return { doc, role: this.role(r.doc_id, actor)!, link: this.linkView(r) };
  }

  /** A link by id, key, or full URL. */
  linkById(ref: string): ShareLink | null {
    const r = this.linkRow(ref);
    return r ? this.linkView(r) : null;
  }

  private linkRow(ref: string): LinkRow | null {
    const s = String(ref ?? '').trim();
    if (!s || s.length > 2048) return null;
    let key: string | null = null;
    if (s.includes('/l/')) {
      try { key = /^\/l\/([A-Za-z0-9_-]{20,40})\/?$/.exec(new URL(s, 'http://x').pathname)?.[1] ?? null; } catch { key = null; }
    }
    return (key ? this.db.prepare('SELECT * FROM doc_links WHERE key = ?').get(key)
      : this.db.prepare('SELECT * FROM doc_links WHERE id = ? OR key = ?').get(s, s)) as LinkRow | undefined ?? null;
  }

  private linkActive(r: LinkRow) { return !r.revoked_at && (!r.expires_at || r.expires_at > Date.now()) && this.linkBacked(r); }

  private linkView(r: LinkRow): ShareLink {
    const holders = (this.db.prepare('SELECT count(*) AS n FROM link_holders WHERE link_id = ?').get(r.id) as { n: number }).n;
    return { id: r.id, docId: r.doc_id, key: r.key, role: r.role, audience: r.audience, label: r.label, createdBy: r.created_by, createdAt: r.created_at,
      groupSub: r.group_sub ?? null, groupName: r.group_sub ? this.principals.get(r.group_sub)?.name ?? null : null,
      expiresAt: r.expires_at, revokedAt: r.revoked_at, holders, active: this.linkActive(r) };
  }

  // ------------------------------------------------------------------ content

  /** The live Y.Doc for a document, loaded on first use. */
  ydoc(docId: string): Y.Doc {
    let doc = this.live.get(docId);
    this.lastUsed.set(docId, Date.now());
    if (doc) return doc;
    if (!this.get(docId)) throw new Fault(404, `No document ${docId}.`);
    doc = new Y.Doc({ gc: false });
    const state = this.db.prepare('SELECT data, upto_id FROM doc_state WHERE doc_id = ?').get(docId) as { data: Buffer; upto_id: number } | undefined;
    if (state) Y.applyUpdate(doc, state.data, 'load');
    const updates = this.db.prepare('SELECT data FROM doc_updates WHERE doc_id = ? AND id > ? ORDER BY id').all(docId, state?.upto_id ?? 0) as { data: Buffer }[];
    for (const u of updates) Y.applyUpdate(doc, u.data, 'load');
    this.wire(docId, doc);
    this.live.set(docId, doc);
    try { this.emit('loaded', { docId }); } catch (e) { console.error(`[documents] ${docId}: loaded listener failed:`, e); }
    return doc;
  }

  isSheet(docId: string): boolean { return this.get(docId)?.type === SHEET; }

  /** The document's own text (a spreadsheet's is empty). Kept until the next change, so the listeners of one change share one reading. */
  body(docId: string): string {
    let text = this.bodies.get(docId);
    if (text === undefined) this.bodies.set(docId, text = this.ydoc(docId).getText('body').toString());
    return text;
  }

  /**
   * The document's own text as it was just before the change now being reported (for telling what a change
   * brought in); null when that is not known, which a caller must take as "nothing new".
   */
  bodyBefore(docId: string): string | null { return this.bodiesBefore.get(docId) ?? null; }

  /** A document's text. A spreadsheet's is its cells as typed, a line per row (see bookText). */
  text(docId: string): string {
    const doc = this.ydoc(docId);
    if (!this.isSheet(docId)) return this.body(docId);
    let text = this.sheetText.get(docId);
    if (text === undefined) this.sheetText.set(docId, text = bookText(readBook(liveStore(doc))));
    return text;
  }

  /** Keep a document loaded while something (a browser room) holds it. */
  pin(docId: string) { this.pins.set(docId, (this.pins.get(docId) ?? 0) + 1); }
  unpin(docId: string) { const n = (this.pins.get(docId) ?? 1) - 1; if (n > 0) this.pins.set(docId, n); else this.pins.delete(docId); }

  /** Unload documents nobody has touched for `idleMs` (gc is off, so loaded docs carry full history). */
  sweep(idleMs = 10 * 60_000) {
    const now = Date.now();
    for (const docId of [...this.live.keys()]) {
      if (this.pins.has(docId) || now - (this.lastUsed.get(docId) ?? 0) < idleMs) continue;
      this.unload(docId);
    }
  }

  private wire(docId: string, doc: Y.Doc) {
    const insertUpdate = this.db.prepare('INSERT INTO doc_updates (doc_id, data, sub, created_at) VALUES (?, ?, ?, ?)');
    const bump = this.db.prepare('UPDATE documents SET rev = rev + 1, updated_at = ? WHERE id = ?');
    const insertDeletion = this.db.prepare('INSERT INTO doc_deletions (doc_id, client, clock, len, sub, at) VALUES (?, ?, ?, ?, ?, ?)');
    const activity = this.db.prepare(`INSERT INTO doc_activity (doc_id, sub, minute, added, removed) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(doc_id, sub, minute) DO UPDATE SET added = added + excluded.added, removed = removed + excluded.removed`);
    let sinceCompact = 0;
    // Nothing may throw out of a Yjs listener: a throw leaves Yjs's cleanup
    // queue wedged and every later update silently unpersisted. A persistence
    // failure instead marks the document failed; it is unloaded after the
    // transaction so the next load (and every client's resync) starts from disk.
    const guard = (what: string, fn: () => void) => {
      try { fn(); } catch (e) {
        console.error(`[documents] ${docId}: ${what} failed:`, (e as Error).message);
        this.failed.add(docId);
      }
    };

    // Before a change lands: the history closes a stretch of editing here, with the state before it.
    doc.on('beforeTransaction', (txn: Y.Transaction) => {
      // Read the text now if nobody has since it last changed: the body's observer below keeps it as "the text before".
      try { this.body(docId); } catch { /* being unloaded */ }
      const o = txn.origin as ChangeOrigin | undefined;
      if (!o || typeof o !== 'object' || !o.sub) return;
      try { this.emit('beforeChange', { docId, origin: o }); } catch (e) { console.error(`[documents] ${docId}: beforeChange listener failed:`, e); }
    });

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      this.sheetText.delete(docId); // (the body's own text is dropped where it changes: in its observer)
      if (origin === 'load' || this.failed.has(docId)) return;
      const o = origin as ChangeOrigin | undefined;
      guard('persist', () => {
        const now = Date.now();
        insertUpdate.run(docId, Buffer.from(update), o?.sub ?? null, now);
        bump.run(now, docId);
        if (++sinceCompact >= COMPACT_EVERY) { sinceCompact = 0; this.compact(docId, doc); }
      });
      if (this.failed.has(docId)) return;
      guard('broadcast', () => this.emit('update', { docId, update, origin: o }));
      this.failed.delete(docId); // a listener's failure is not a persistence failure
    });

    // Yjs records who inserted an item (client id) but not who deleted it.
    // The transaction's delete set holds only items newly deleted by it.
    doc.on('afterTransaction', (txn: Y.Transaction) => {
      const o = txn.origin as ChangeOrigin | undefined;
      if (!o || typeof o !== 'object' || !o.sub || txn.deleteSet.clients.size === 0) return;
      guard('deletion log', () => {
        const now = Date.now();
        for (const [client, items] of txn.deleteSet.clients) for (const it of items) insertDeletion.run(docId, client, it.clock, it.len, o.sub, now);
      });
    });

    doc.getText('body').observe((event, txn) => {
      // The text changed: what was read before this transaction is the text before, and whoever asks next reads it afresh.
      // (Kept here and not when the transaction starts: a listener may start a transaction of its own before the others have run.)
      this.bodiesBefore.set(docId, this.bodies.get(docId) ?? null);
      this.bodies.delete(docId);
      const o = txn.origin as ChangeOrigin | undefined;
      if (!o || typeof o !== 'object' || !o.sub) return;
      let pos = 0, added = 0, removed = 0, inserted = '';
      const ranges: [number, number][] = [];
      for (const op of event.delta) {
        if (op.retain) pos += op.retain;
        else if (typeof op.insert === 'string') {
          ranges.push([pos, pos + op.insert.length]);
          added += op.insert.length;
          if (inserted.length < 4000) inserted += op.insert.slice(0, 4000 - inserted.length);
          pos += op.insert.length;
        } else if (op.delete) { ranges.push([pos, pos]); removed += op.delete; }
      }
      guard('activity', () => activity.run(docId, o.sub, Math.floor(Date.now() / 60_000), added, removed));
      const change: DocChange = { docId, origin: o, added, removed, ranges, inserted };
      try { this.emit('change', change); } catch (e) { console.error(`[documents] ${docId}: change listener failed:`, e); }
    });

    // A spreadsheet changes by entries of its maps: one change per transaction, counted in characters typed and removed.
    if (this.isSheet(docId)) {
      doc.on('afterTransaction', () => { this.sheetText.delete(docId); }); // before the change is announced below
      let pending: { added: number; removed: number; inserted: string } | null = null;
      for (const name of SHEET_MAPS) {
        const map = doc.getMap(name);
        map.observe((event, txn) => {
          const o = txn.origin as ChangeOrigin | undefined;
          if (!o || typeof o !== 'object' || !o.sub) return;
          pending ??= { added: 0, removed: 0, inserted: '' };
          for (const [key, c] of event.changes.keys) {
            const now = c.action === 'delete' ? '' : String(map.get(key) ?? ''), was = c.action === 'add' ? '' : String(c.oldValue ?? '');
            // Rows and columns count as one each; cells by what they hold.
            pending.added += name === 'cells' ? now.length : now ? 1 : 0;
            pending.removed += name === 'cells' ? was.length : was ? 1 : 0;
            if (name === 'cells' && now && pending.inserted.length < 4000) pending.inserted += `${now.slice(0, 4000 - pending.inserted.length)}\n`;
          }
        });
      }
      doc.on('afterTransaction', (txn: Y.Transaction) => {
        const p = pending;
        if (!p) return;
        pending = null;
        const o = txn.origin as ChangeOrigin;
        guard('activity', () => activity.run(docId, o.sub, Math.floor(Date.now() / 60_000), p.added, p.removed));
        const change: DocChange = { docId, origin: o, added: p.added, removed: p.removed, ranges: [], inserted: p.inserted };
        try { this.emit('change', change); } catch (e) { console.error(`[documents] ${docId}: change listener failed:`, e); }
      });
    }
  }

  /** After a transaction: if persistence failed, drop the in-memory copy and tell rooms to resync. */
  private settle(docId: string) {
    if (!this.failed.has(docId)) return;
    this.failed.delete(docId);
    this.unload(docId);
    this.emit('failed', { docId });
    throw new Fault(503, 'The change could not be saved; please retry.');
  }

  private compact(docId: string, doc: Y.Doc) {
    const upto = (this.db.prepare('SELECT max(id) AS m FROM doc_updates WHERE doc_id = ?').get(docId) as { m: number | null }).m;
    if (!upto) return;
    const state = Buffer.from(Y.encodeStateAsUpdate(doc));
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO doc_state (doc_id, data, upto_id) VALUES (?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET data = excluded.data, upto_id = excluded.upto_id`).run(docId, state, upto);
      this.db.prepare('DELETE FROM doc_updates WHERE doc_id = ? AND id <= ?').run(docId, upto);
    })();
  }

  // ------------------------------------------------------------------ attribution

  /** Owner of a Yjs client id within one document. */
  ownerOfClient(docId: string, client: number): string | null {
    const k = `${docId}\0${client}`;
    const cached = this.clientOwner.get(k);
    if (cached) return cached;
    const r = this.db.prepare('SELECT sub FROM yclients WHERE doc_id = ? AND client = ?').get(docId, client) as { sub: string } | undefined;
    if (r) this.clientOwner.set(k, r.sub);
    return r?.sub ?? null;
  }

  private claimClient(docId: string, client: number, sub: string, serverSide = false) {
    this.db.prepare('INSERT OR IGNORE INTO yclients (doc_id, client, sub, server_side, first_seen) VALUES (?, ?, ?, ?, ?)').run(docId, client, sub, serverSide ? 1 : 0, Date.now());
    this.clientOwner.delete(`${docId}\0${client}`);
  }

  /** The Yjs client id this service uses when editing `docId` on `sub`'s behalf. */
  serverClientFor(docId: string, sub: string): number {
    const r = this.db.prepare('SELECT client FROM yclients WHERE doc_id = ? AND sub = ? AND server_side = 1').get(docId, sub) as { client: number } | undefined;
    if (r) return r.client;
    const known = this.live.has(docId) ? Y.decodeStateVector(Y.encodeStateVector(this.ydoc(docId))) : new Map<number, number>();
    for (;;) {
      const client = randomInt(1, 2 ** 31);
      if (!this.ownerOfClient(docId, client) && !known.has(client)) { this.claimClient(docId, client, sub, true); return client; }
    }
  }

  /** Who deleted the item with this id (null if unknown). */
  deleterOf(docId: string, client: number, clock: number): string | null {
    const r = this.db.prepare(`SELECT sub FROM doc_deletions WHERE doc_id = ? AND client = ? AND clock <= ? AND clock + len > ? ORDER BY at LIMIT 1`)
      .get(docId, client, clock, clock) as { sub: string } | undefined;
    return r?.sub ?? null;
  }

  /**
   * Apply an update from a browser, after checking it completely:
   *
   * - every new struct comes from a client id owned by the sender in this
   *   document (claimed on first use) — content under someone else's id would
   *   forge authorship;
   * - only plain text under the root "body" (no embeds, formats, nested or
   *   other root types): agents and anchors index the text by characters;
   *   in a spreadsheet, only strings and numbers as entries of its maps;
   * - nothing would be left pending: no gaps, no references to unknown items,
   *   no deletions of items that don't exist yet. A parked deletion would fire
   *   later inside someone else's transaction and be attributed to them.
   */
  applyClientUpdate(docId: string, update: Uint8Array, origin: ChangeOrigin): void {
    if (update.byteLength > MAX_UPDATE_BYTES) throw new Fault(413, 'Update too large.');
    const doc = this.ydoc(docId);
    const decoded = Y.decodeUpdate(update);
    const known = Y.decodeStateVector(Y.encodeStateVector(doc));
    const reach = new Map(known); // state after this update, per client
    const claims: number[] = [];
    let adds = 0;
    const sheet = this.isSheet(docId);
    const fresh: Y.Item[] = [];
    for (const s of decoded.structs) {
      const { client, clock } = s.id;
      if (s instanceof Y.Skip) throw new Fault(400, 'Update has gaps.');
      const have = reach.get(client) ?? 0;
      if (clock > have) throw new Fault(400, 'Update depends on content this server does not have.');
      reach.set(client, Math.max(have, clock + s.length));
      if (clock + s.length <= (known.get(client) ?? 0)) continue; // already known: a no-op re-send
      const owner = this.ownerOfClient(docId, client);
      if (owner === null) claims.push(client);
      else if (owner !== origin.sub) throw new Fault(403, 'Update carries content attributed to another principal.');
      if (s instanceof Y.Item && sheet) fresh.push(s);
      else if (s instanceof Y.Item) {
        const content = s.content;
        if (!(content instanceof Y.ContentString) && !(content instanceof Y.ContentDeleted)) throw new Fault(400, 'Only plain text is accepted.');
        if (content instanceof Y.ContentString) adds += content.str.length;
        // Decoded items name their root type by string; anything else is a nested type.
        const parent = s.parent as unknown;
        if (s.parentSub !== null || (parent !== null && parent !== 'body')) throw new Fault(400, 'Only plain text is accepted.');
      }
    }
    // References: every origin must exist after this update.
    const exists = (id: Y.ID | null) => !id || id.clock < (reach.get(id.client) ?? 0);
    for (const s of decoded.structs) {
      if (s instanceof Y.Item && (!exists(s.origin) || !exists(s.rightOrigin))) throw new Fault(400, 'Update references unknown content.');
    }
    for (const [client, items] of decoded.ds.clients) {
      for (const it of items) if (it.clock + it.len > (reach.get(client) ?? 0)) throw new Fault(400, 'Update deletes content that does not exist.');
    }
    if (adds && doc.getText('body').length + adds > MAX_DOC_CHARS) throw new Fault(413, `Documents are limited to ${MAX_DOC_CHARS.toLocaleString('en')} characters.`);
    if (fresh.length) this.checkSheetItems(doc, fresh);
    for (const c of claims) this.claimClient(docId, c, origin.sub);
    Y.applyUpdate(doc, update, origin);
    // Backstop: nothing may be left pending (it would fire inside a later transaction).
    if (doc.store.pendingStructs || doc.store.pendingDs) {
      doc.store.pendingStructs = null;
      doc.store.pendingDs = null;
      this.failed.add(docId);
    }
    this.settle(docId);
  }

  /**
   * A spreadsheet's new items: each must be one string or number set under a
   * key of one of its maps. An item that overwrites an entry names it only by
   * the item it follows, in the document or in this same update.
   */
  private checkSheetItems(doc: Y.Doc, fresh: Y.Item[]) {
    const refuse = (): never => { throw new Fault(400, 'Only cell values are accepted in a spreadsheet.'); };
    const byClient = new Map<number, Y.Item[]>();
    for (const s of fresh) { let list = byClient.get(s.id.client); if (!list) byClient.set(s.id.client, list = []); list.push(s); }
    for (const list of byClient.values()) list.sort((x, y) => x.id.clock - y.id.clock);
    /** The item of this update that holds `id` (its client's items are in clock order). */
    const inUpdate = (id: Y.ID): Y.Item | null => {
      const list = byClient.get(id.client);
      if (!list) return null;
      let lo = 0, hi = list.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1, x = list[mid];
        if (id.clock < x.id.clock) hi = mid - 1; else if (id.clock >= x.id.clock + x.length) lo = mid + 1; else return x;
      }
      return null;
    };
    type Place = { map: string; key: string };
    const SEEKING: Place = { map: '', key: '' };
    const placed = new Map<Y.Item, Place>();
    const place = (s: Y.Item, depth = 0): Place => {
      const done = placed.get(s);
      if (done === SEEKING || depth > 1000) return refuse(); // items naming each other, or a chain no editor produces
      if (done) return done;
      placed.set(s, SEEKING);
      let at: Place;
      const parent = s.parent as unknown;
      if (typeof parent === 'string') at = { map: parent, key: s.parentSub ?? '' };
      else if (parent !== null) return refuse(); // a nested type
      else {
        const prev = s.origin ?? s.rightOrigin;
        if (!prev) return refuse();
        const here = inUpdate(prev);
        if (here) at = place(here, depth + 1);
        else {
          let item: unknown;
          try { item = Y.getItem(doc.store, prev); } catch { return refuse(); }
          const type = item instanceof Y.Item ? item.parent as Y.AbstractType<unknown> : null;
          if (!(item instanceof Y.Item) || !type || type._item !== null) return refuse();
          at = { map: Y.findRootTypeKey(type), key: item.parentSub ?? '' };
        }
      }
      placed.set(s, at);
      return at;
    };
    const cells = doc.getMap('cells');
    const added = new Set<string>();
    for (const s of fresh) {
      const { map, key } = place(s);
      if (!(SHEET_MAPS as readonly string[]).includes(map) || !SHEET_KEY.test(key)) refuse();
      const content = s.content;
      if (content instanceof Y.ContentDeleted) continue;
      // One record may hold several successive values of its entry (a client that keeps overwritten values sends them joined).
      const values: unknown[] = content instanceof Y.ContentAny && content.arr.length ? content.arr : [undefined];
      // A width is a number; everything else is text: what was typed, a number format, a name, an order key.
      const longest = map === 'cells' ? MAX_CELL_CHARS : map === 'charts' ? MAX_CHART_CHARS : map === 'fmt' ? 60 : 200;
      for (const v of values) if (map === 'widths' ? !(typeof v === 'number' && v > 0 && v < 10_000) : !(typeof v === 'string' && v.length <= longest)) refuse();
      if (map === 'cells' && !cells.has(key)) added.add(key);
    }
    // Only cells that were empty count toward the limit: at the limit, what is there can still be edited.
    if (added.size && cells.size + added.size > MAX_CELLS) throw new Fault(413, `A spreadsheet holds at most ${MAX_CELLS.toLocaleString('en')} filled cells.`);
  }

  /**
   * True if applying `update` would change nothing: every struct is already
   * known and every deletion already applied. A read-only client's sync step 2
   * normally looks like this (it echoes the delete set it was given).
   */
  isNoopUpdate(docId: string, update: Uint8Array): boolean {
    const doc = this.ydoc(docId);
    const d = Y.decodeUpdate(update);
    const known = Y.decodeStateVector(Y.encodeStateVector(doc));
    for (const s of d.structs) if (s.id.clock + s.length > (known.get(s.id.client) ?? 0)) return false;
    const mine = Y.createDeleteSetFromStructStore(doc.store);
    for (const [client, items] of d.ds.clients) {
      const have = mine.clients.get(client) ?? [];
      for (const it of items) {
        let covered = 0;
        for (const h of have) {
          const lo = Math.max(h.clock, it.clock), hi = Math.min(h.clock + h.len, it.clock + it.len);
          if (hi > lo) covered += hi - lo;
        }
        if (covered < it.len) return false;
      }
    }
    return true;
  }

  /**
   * Edit on an actor's behalf with the actor's own Yjs client id, so authorship
   * is the actor's (not the server's) everywhere: cursors, history, agent diffs.
   * Returns the transaction's delete set and the client id used.
   */
  edit(docId: string, actor: Pick<Actor, 'sub'> & { via?: ChangeOrigin['via']; label?: string }, fn: (text: Y.Text) => void): { client: number; deleteSet: DeleteSet } {
    const type = this.get(docId)?.type;
    if (type === 'files') throw new Fault(400, 'A file collection has no text to edit: change its files (attach_file, move_file, remove_file).');
    if (type === SHEET) throw new Fault(400, 'A spreadsheet has no text to edit: change its cells (edit_sheet).');
    return this.transactAs(docId, actor, (doc) => fn(doc.getText('body')));
  }

  /** Change a spreadsheet on an actor's behalf (see sheet.ts for what `fn` may call). */
  editSheet(docId: string, actor: Pick<Actor, 'sub'> & { via?: ChangeOrigin['via']; label?: string }, fn: (doc: Y.Doc) => void): { client: number; deleteSet: DeleteSet } {
    if (!this.isSheet(docId)) throw new Fault(400, 'That is not a spreadsheet.');
    return this.transactAs(docId, actor, fn);
  }

  private transactAs(docId: string, actor: Pick<Actor, 'sub'> & { via?: ChangeOrigin['via']; label?: string }, fn: (doc: Y.Doc) => void): { client: number; deleteSet: DeleteSet } {
    const doc = this.ydoc(docId);
    const client = this.serverClientFor(docId, actor.sub);
    const saved = doc.clientID;
    let ds: DeleteSet = Y.createDeleteSet();
    doc.clientID = client;
    try {
      doc.transact((txn) => {
        fn(doc);
        ds = txn.deleteSet;
      }, { sub: actor.sub, via: actor.via ?? 'mcpl', ...(actor.label ? { label: actor.label } : {}) } satisfies ChangeOrigin);
    } finally {
      doc.clientID = saved;
    }
    this.settle(docId);
    return { client, deleteSet: ds };
  }

  /**
   * Replace [from, to) with `next` using a minimal character diff, so text that
   * didn't change keeps its identity (comment anchors, others' cursors, and
   * attribution all survive a large replacement). The diff is time-bounded;
   * past the bound only the common prefix and suffix are kept.
   */
  static replaceMinimal(text: Y.Text, from: number, to: number, next: string, current?: string) {
    const prev = (current ?? text.toString()).slice(from, to);
    if (prev === next) return;
    applyParts(text, from, minimalParts(prev, next));
  }

  /** Apply the same replacement at many positions (descending), computing the diff once. */
  static replaceEach(text: Y.Text, positions: number[], oldText: string, next: string) {
    const parts = minimalParts(oldText, next);
    for (const at of [...positions].sort((a, b) => b - a)) applyParts(text, at, parts);
  }

  // ------------------------------------------------------------------ snapshots

  snapshot(docId: string): Y.Snapshot {
    return Y.snapshot(this.ydoc(docId));
  }

  textAt(docId: string, snap: Y.Snapshot): string {
    if (this.isSheet(docId)) return bookText(readBook(sheetStoreAt(this.ydoc(docId), snap)));
    const delta = this.ydoc(docId).getText('body').toDelta(snap) as { insert: unknown }[];
    return delta.map((d) => (typeof d.insert === 'string' ? d.insert : '')).join('');
  }

  /** Whether the document is, right now, what it was at a snapshot (for a spreadsheet: every stored entry, formats and widths included). */
  isAt(docId: string, snap: Y.Snapshot): boolean {
    if (!this.isSheet(docId)) return this.textAt(docId, snap) === this.text(docId);
    const doc = this.ydoc(docId);
    return diffStores(liveStore(doc), sheetStoreAt(doc, snap)).length === 0;
  }

  /** Make the document what it was at a snapshot, as one labelled edit by `actor` (history is kept). */
  restoreTo(docId: string, actor: Pick<Actor, 'sub'> & { via?: ChangeOrigin['via'] }, snap: Y.Snapshot, label: string) {
    if (this.isSheet(docId)) return this.editSheet(docId, { sub: actor.sub, via: actor.via, label }, (doc) => { restoreStore(doc, sheetStoreAt(doc, snap)); });
    const target = this.textAt(docId, snap);
    return this.edit(docId, { sub: actor.sub, via: actor.via, label }, (t) => Documents.replaceMinimal(t, 0, t.length, target));
  }

  /**
   * Fold an actor's own transaction into a baseline snapshot: the result shows
   * the baseline plus exactly what the actor just did. Diffing it against now
   * shows everyone else's changes and none of the actor's own.
   */
  static foldOwnEdit(base: Y.Snapshot, doc: Y.Doc, client: number, deleteSet: DeleteSet): Y.Snapshot {
    const sv = new Map(base.sv);
    sv.set(client, Y.getState(doc.store, client));
    return Y.createSnapshot(Y.mergeDeleteSets([base.ds, deleteSet]), sv);
  }

  /**
   * Undo what changed in a spreadsheet between two snapshots, keeping everything since:
   * each entry that changed goes back to what it was. Refused if any of them was changed again later.
   */
  undoSheetChange(docId: string, actor: Pick<Actor, 'sub'> & { via?: ChangeOrigin['via'] }, before: Y.Snapshot, after: Y.Snapshot, label: string) {
    const doc = this.ydoc(docId);
    const changes = diffStores(sheetStoreAt(doc, before), sheetStoreAt(doc, after));
    if (!changes.length) throw new Fault(409, 'That change left the sheet as it was; there is nothing to undo.');
    const live = liveStore(doc);
    if (changes.every((c) => live.get(c.map, c.key) === c.before)) throw new Fault(409, 'That change is no longer in the document.');
    if (changes.some((c) => live.get(c.map, c.key) !== c.after)) throw new Fault(409, 'Later edits changed the same cells, so this change can’t be undone on its own. Restore an earlier state instead, or undo it by hand.');
    // Taking back rows, columns or sheets this change added would take with them whatever was put into them since.
    const gone = new Set(changes.filter((c) => c.before === undefined && (c.map === 'rows' || c.map === 'cols' || c.map === 'sheets')).map((c) => `${c.map}/${c.key}`));
    if (gone.size) {
      const own = new Set(changes.filter((c) => c.map === 'cells').map((c) => c.key));
      for (const [key] of live.entries('cells')) {
        const [sheet, row, col] = key.split(':');
        if (!own.has(key) && (gone.has(`sheets/${sheet}`) || gone.has(`rows/${sheet}:${row}`) || gone.has(`cols/${sheet}:${col}`))) throw new Fault(409, 'Later edits put content into rows, columns or a sheet that this change added, so it can’t be undone on its own. Restore an earlier state instead, or undo it by hand.');
      }
    }
    return this.editSheet(docId, { sub: actor.sub, via: actor.via, label }, (d) => {
      for (const c of changes) { const m = d.getMap(c.map); if (c.before === undefined) m.delete(c.key); else m.set(c.key, c.before); }
    });
  }

  /** Named versions (Google-Docs "name current version"). */
  saveVersion(docId: string, actor: Actor, name: string): { id: string; rev: number } {
    const { doc } = this.require(docId, actor, 'editor');
    const id = `v${randomBytes(5).toString('hex')}`;
    this.db.prepare('INSERT INTO versions (id, doc_id, name, snapshot, rev, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, docId, name.trim().slice(0, 200) || `Version at rev ${doc.rev}`, Buffer.from(Y.encodeSnapshot(this.snapshot(docId))), doc.rev, actor.sub, Date.now());
    return { id, rev: doc.rev };
  }

  versions(docId: string): { id: string; name: string; rev: number; createdBy: string; createdAt: number }[] {
    return (this.db.prepare('SELECT id, name, rev, created_by, created_at FROM versions WHERE doc_id = ? ORDER BY created_at DESC').all(docId) as any[])
      .map((r) => ({ id: r.id, name: r.name, rev: r.rev, createdBy: r.created_by, createdAt: r.created_at }));
  }

  versionSnapshot(docId: string, versionId: string): Y.Snapshot {
    const r = this.db.prepare('SELECT snapshot FROM versions WHERE doc_id = ? AND id = ?').get(docId, versionId) as { snapshot: Buffer } | undefined;
    if (!r) throw new Fault(404, 'No such version.');
    return Y.decodeSnapshot(r.snapshot);
  }

  /** Restore a version by editing the live text toward it (history is kept). */
  restoreVersion(docId: string, actor: Actor, versionId: string) {
    this.require(docId, actor, 'editor');
    const snap = this.versionSnapshot(docId, versionId);
    const name = (this.db.prepare('SELECT name FROM versions WHERE id = ?').get(versionId) as { name: string } | undefined)?.name ?? versionId;
    this.restoreTo(docId, actor, snap, `Restored version “${name.slice(0, 80)}”`);
  }

  activity(docId: string, sinceMs = 0): { sub: string; minute: number; added: number; removed: number }[] {
    return this.db.prepare('SELECT sub, minute, added, removed FROM doc_activity WHERE doc_id = ? AND minute >= ? ORDER BY minute DESC LIMIT 500')
      .all(docId, Math.floor(sinceMs / 60_000)) as any[];
  }

  unload(docId: string) {
    const doc = this.live.get(docId);
    if (doc) { doc.destroy(); this.live.delete(docId); }
    this.sheetText.delete(docId);
    this.bodies.delete(docId); this.bodiesBefore.delete(docId);
    this.lastUsed.delete(docId);
    if (doc) this.emit('unloaded', { docId });
  }
}
