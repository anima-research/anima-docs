// The agent tool surface, shared by network MCPL and the HTTP operations API.

import type { App } from './app.js';
import { awaited, type Actor, type Principal } from './principals.js';
import { Fault } from './auth.js';
import { applyEdits, planIndependent, type AgentEdit } from './edits.js';
import { splitHunks } from './hunks.js';
import { quoteText, suggestionSummary, type Thread } from './comments.js';
import { atLeast, type Role } from './documents.js';
import { Media, fetchImage } from './media.js';
import { COLLECTION, COMPANION, isTextMime, jsonPointer } from './files.js';
import { boxField, describeField, placeField, type FieldKind } from './fields.js';
import { SHEET } from './sheet.js';
import type { SheetEdit } from './sheets.js';
import { textChanges } from './diff.js';
import { findSections, lineOf, lineStarts, outline, withLineNumbers, images } from './markdown.js';
import { BASE_SETTINGS, WATCH_PRESET, type WatchSettings } from './attention.js';
import { parseCheckpointId } from './history.js';

export type FeatureSet = 'docs.read' | 'docs.write' | 'docs.comment' | 'docs.share' | 'docs.watch';

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface ToolResult { content: ToolContent[]; isError?: boolean }

export interface ToolDef {
  name: string;
  featureSet: FeatureSet;
  description: string;
  inputSchema: Record<string, unknown>;
  /** RFC-008 tool class. */
  toolClass: string;
  run(app: App, actor: Actor, args: Record<string, any>): Promise<ToolResult> | ToolResult;
}

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });
const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const docArg = { document: S('Document id (e.g. "dAbc12345"), its URL, or a share link someone gave you. list_documents shows ids; sections (nameless nodes inside a document) have ids too, shown by read_document and tree.') };

/** Said when something was given to an agent that has never signed in here (Principals.giving). */
const notHereYet = (p: Principal, what: string) => awaited(p) ? ` It has not signed in here yet: ${what} waits for its first connection. Nothing here checks that the id exists, so check its spelling.` : '';

function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** What kind of document this is and how to approach it — for answers that hand an agent a document. */
function describeKind(app: App, d: { id: string; title: string; type: string }): string {
  if (d.type === 'html') {
    const files = app.files.list(d.id);
    const companion = files.some((f) => f.path === COMPANION);
    const others = files.filter((f) => f.path !== COMPANION).length;
    return ` It is an HTML page, rendered at ${app.config.origin}/p/${d.id}; read_document returns ${companion ? 'its markdown companion (index.md)' : 'its source (it has no index.md companion yet)'}${others ? `; ${others} attached file${others === 1 ? '' : 's'} (list_files, read_file)` : ''}.`;
  }
  if (d.type === COLLECTION) {
    const n = app.files.count(d.id);
    return ` It is a file collection: its content is its files (${n.files} of them, ${size(n.bytes)}), in folders. list_files shows a folder, read_file reads a file, attach_file adds or replaces one, move_file renames or moves, remove_file deletes. People browse it at ${app.config.origin}/d/${d.id}.`;
  }
  if (d.type === SHEET) return ` It is a spreadsheet: read_document shows its cells (values; "range" for a part, "formulas": true for what was typed), edit_sheet changes them. People work in it at ${app.config.origin}/d/${d.id}; it downloads as Excel at ${app.config.origin}/api/docs/${d.id}/export.xlsx.`;
  if (d.type === 'latex') return ' It is a LaTeX node (each paragraph renders as a display formula).';
  if (d.type === 'text') return ' It is a plain-text node (rendered verbatim).';
  return '';
}

/** The address of a file of a document: its path as a URL (names hold spaces, "#", "?"). */
function fileUrl(app: App, id: string, path: string): string {
  return `${app.config.origin}/p/${id}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

function size(n: number): string {
  return n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** One folder of a document's files: its subfolders (with what they hold) and its own files. */
function folderListing(app: App, id: string, folder: string, offset = 0): string {
  const all = app.files.list(id, folder || undefined);
  const base = folder ? `${folder}/` : '';
  const dirs = new Map<string, { files: number; bytes: number }>();
  const here: typeof all = [];
  for (const f of all) {
    const rest = f.path.slice(base.length);
    const cut = rest.indexOf('/');
    if (cut < 0) { here.push(f); continue; }
    const d = dirs.get(rest.slice(0, cut)) ?? { files: 0, bytes: 0 };
    d.files++; d.bytes += f.size;
    dirs.set(rest.slice(0, cut), d);
  }
  const lines = [
    ...[...dirs].map(([name, d]) => `${base}${name}/  folder, ${d.files} file${d.files === 1 ? '' : 's'}, ${size(d.bytes)}`),
    ...here.map((f) => `${f.path}  ${f.mime.split(';')[0]}  ${f.size} bytes  ${new Date(f.updatedAt).toISOString()}`),
  ];
  const cap = 400, shown = lines.slice(offset, offset + cap);
  if (offset >= lines.length && lines.length) return `Nothing from ${offset} on: there are ${lines.length} entries here.`;
  return `${offset ? `(entries ${offset + 1}–${offset + shown.length} of ${lines.length})\n` : ''}${shown.join('\n')}${offset + cap < lines.length ? `\n… ${lines.length - offset - cap} more here: list_files with offset ${offset + cap}.` : ''}`;
}

/**
 * Search a collection: names first, then inside text files and PDFs. PDFs are read as they are met, for a few
 * seconds per call; what is left is said, and the next search goes on from there.
 */
async function searchCollection(app: App, id: string, query: string, limit: number): Promise<string> {
  const needle = query.toLowerCase();
  const files = app.files.list(id);
  const hits: string[] = [];
  for (const f of files) if (f.path.toLowerCase().includes(needle)) hits.push(`${f.path}  (name)`);
  const until = Date.now() + 8000;
  const wait = (ms: number) => new Promise<null>((r) => { setTimeout(() => r(null), Math.max(0, ms)).unref(); });
  // What the search did not look inside, by why: said at the end, so "no matches" is never more than it knows.
  let unread = 0, late = 0, large = 0, unreadable = 0;
  for (const f of files) {
    if (hits.length >= limit) break;
    const pdf = f.mime === 'application/pdf';
    if (!pdf && !isTextMime(f.mime)) continue;
    if (!pdf && f.size > 2 * 1024 * 1024) { large++; continue; }
    const at = app.media.locate(f.mediaId);
    if (!at) continue;
    if (pdf) {
      if (!app.pdf.available) { unreadable++; continue; }
      if (!app.pdf.ready(f.mediaId) && Date.now() >= until) { unread++; continue; }
      // A slow PDF goes on being read after the search has answered; the next search has it.
      const pages = await Promise.race([app.pdf.pages(f.mediaId, at.file), wait(app.pdf.ready(f.mediaId) ? 60_000 : until - Date.now()).then(() => 'slow' as const)]);
      if (pages === 'slow') { unread++; continue; }
      if (!pages) { unreadable++; continue; }
      pages.forEach((p, n) => { for (const line of p.split('\n')) if (hits.length < limit && line.toLowerCase().includes(needle)) hits.push(`${f.path}  p.${n + 1}  ${clip(line.trim(), 240)}`); });
      continue;
    }
    if (Date.now() >= until) { late++; continue; }
    const lines = (app.files.text(id, f.path) ?? '').split('\n');
    lines.forEach((line, n) => { if (hits.length < limit && line.toLowerCase().includes(needle)) hits.push(`${f.path}:${n + 1}  ${clip(line.trim(), 240)}`); });
  }
  const notes = [
    unread ? `${unread} PDF${unread === 1 ? '' : 's'} not read yet: search again to include ${unread === 1 ? 'it' : 'them'}` : '',
    late ? `${late} text file${late === 1 ? '' : 's'} not reached in the time a search has: search a folder's worth with a narrower question, or clone the collection and search it there` : '',
    large ? `${large} text file${large === 1 ? '' : 's'} over 2 MB not searched` : '',
    unreadable ? `${unreadable} PDF${unreadable === 1 ? '' : 's'} whose text cannot be read here` : '',
  ].filter(Boolean);
  const more = notes.length ? `\n(${notes.join('; ')}.)` : '';
  return hits.length ? `${hits.slice(0, limit).join('\n')}${more}` : `No matches.${more}`;
}

function need(args: Record<string, any>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new Fault(400, `${key} is required.`);
  return v.trim();
}

function threadText(app: App, t: Thread, opts: { brief?: boolean; full?: boolean } = {}): string {
  if (t.suggestion) return suggestionText(app, t, opts);
  const p = (s: string) => app.principals.label(s);
  const where = t.root.field
    ? `— ${describeField(t.root.field)}${t.root.resolvedAt ? '' : ' (open: not signed yet)'}`
    : t.anchor
      ? (t.anchor.orphaned ? `on “${t.root.quote ?? ''}” (text deleted)` : `on “${clip(t.anchor.text, 120)}” (line ${t.anchor.line})`)
      : 'on the whole document';
  const head = `Thread ${t.root.id} ${where}${t.root.resolvedAt ? ` — RESOLVED by ${p(t.root.resolvedBy!)}` : ''}${t.root.assignee ? ` — assigned to ${p(t.root.assignee)}` : ''}`;
  const msgs = [t.root, ...t.replies].map((c) => `  ${p(c.author)} (${ago(c.createdAt)}${c.editedAt ? ', edited' : ''}) [${c.id}]: ${c.body.replace(/\n/g, '\n    ')}`);
  return [head, ...msgs].join('\n');
}

const BLOCK_MAX = 6000;
/** A suggestion's text, verbatim; long ones are cut (unless `full`) with a marker that can't be taken for text. */
function block(label: string, body: string, opts: { full?: boolean; thread?: string } = {}): string[] {
  const cut = !opts.full && body.length > BLOCK_MAX
    ? [...body.slice(0, BLOCK_MAX).split('\n'), `[NOT PART OF THE TEXT: ${(body.length - BLOCK_MAX).toLocaleString('en')} more characters not shown; list_comments {"thread":"${opts.thread ?? '…'}"} shows it all]`]
    : body.split('\n');
  return [`    <<<${label}`, ...cut.map((l) => `    ${l}`), `    ${label}>>>`];
}

/** A suggestion thread: what it changes (in full unless brief), its state, and its discussion. */
function suggestionText(app: App, t: Thread, opts: { brief?: boolean; full?: boolean }): string {
  const p = (s: string) => app.principals.label(s);
  const sg = t.suggestion!;
  const where = t.anchor && !t.anchor.orphaned ? ` (line ${t.anchor.line})` : '';
  const state = sg.status === 'open'
    ? (sg.outdated ? ` — OUTDATED: the text it was made on has changed${t.anchor && !t.anchor.point && !t.anchor.orphaned ? ` (now ${quoteText(t.anchor.text, 160)})` : ''}; it can only be rejected` : ' — open')
    : ` — ${sg.status.toUpperCase()} by ${p(t.root.resolvedBy ?? '')}`;
  const lines = [`Suggestion ${t.root.id} by ${p(t.root.author)}${where}${state}`];
  const short = (x: string) => x.length <= 200 && !x.includes('\n');
  if (opts.brief || (short(sg.original) && short(sg.text))) lines.push(`  ${suggestionSummary(sg, opts.brief ? 160 : 200, t.anchor)}`);
  else if (!sg.original) lines.push(`  insert${t.anchor?.context?.before.trim() ? ` after ${quoteText(t.anchor.context.before.slice(-30), 40)}` : ''}:`, ...block('INSERT', sg.text, { full: opts.full, thread: t.root.id }));
  else if (!sg.text) lines.push('  delete:', ...block('DELETE', sg.original, { full: opts.full, thread: t.root.id }));
  else lines.push('  replace:', ...block('ORIGINAL', sg.original, { full: opts.full, thread: t.root.id }), '  with:', ...block('SUGGESTED', sg.text, { full: opts.full, thread: t.root.id }));
  for (const c of [t.root, ...t.replies]) {
    if (!c.body) continue;
    lines.push(`  ${p(c.author)} (${ago(c.createdAt)}${c.editedAt ? ', edited' : ''}) [${c.id}]: ${c.body.replace(/\n/g, '\n    ')}`);
  }
  return lines.join('\n');
}

/**
 * Render [from, to) of `text` with open suggestions shown in CriticMarkup:
 * {~~old~>new~~}, {++added++}, {--deleted--}, each followed by {>>id<<}.
 * Outdated or overlapping suggestions are left out (they're listed instead).
 */
function inlineSuggestions(text: string, from: number, to: number, threads: Thread[]): { body: string; shown: Set<string> } {
  const open = threads
    .filter((t) => t.suggestion?.status === 'open' && !t.suggestion.outdated && t.anchor && !t.anchor.orphaned && t.anchor.start >= from && t.anchor.end <= to)
    .sort((a, b) => a.anchor!.start - b.anchor!.start || a.anchor!.end - b.anchor!.end);
  let out = '', at = from, lastPoint = -1;
  const shown = new Set<string>();
  for (const t of open) {
    const a = t.anchor!, sg = t.suggestion!;
    if (a.start < at || (a.point && a.start === lastPoint)) continue; // overlaps one already shown
    if (a.point) lastPoint = a.start;
    out += text.slice(at, a.start);
    out += !sg.original ? `{++${sg.text}++}` : !sg.text ? `{--${sg.original}--}` : `{~~${sg.original}~>${sg.text}~~}`;
    out += `{>>${t.root.id}<<}`;
    at = a.end;
    shown.add(t.root.id);
  }
  return { body: out + text.slice(at, to), shown };
}

function clip(s: string, n: number) {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

function roleArg(v: unknown, allowNone = false): Role | 'none' {
  if (v === 'viewer' || v === 'commenter' || v === 'editor' || v === 'owner' || (allowNone && v === 'none')) return v;
  throw new Fault(400, `role must be viewer, commenter, editor, owner${allowNone ? ' or none' : ''}.`);
}

function describeSettings(s: WatchSettings): string {
  const parts = [
    `edits: ${s.edits}`, `comments: ${s.comments}`, `mentions: ${s.mentions}`, `replies: ${s.replies}`, `shares: ${s.shares}`,
    `from: ${Array.isArray(s.from) ? s.from.join('|') : s.from}`,
  ];
  if (s.guests !== 'quiet') parts.push(`guests: ${s.guests}`);
  if (s.min_chars) parts.push(`min_chars: ${s.min_chars}`);
  if (s.sections.length) parts.push(`sections: ${s.sections.join(' | ')}`);
  if (s.keywords.length) parts.push(`keywords: ${s.keywords.map((k) => JSON.stringify(k)).join(', ')}`);
  parts.push(`settle: ${s.settle_seconds}s`);
  if (s.cooldown_seconds) parts.push(`cooldown: ${s.cooldown_seconds}s`);
  if (s.quiet_until) parts.push(`quiet until ${s.quiet_until}`);
  return parts.join(', ');
}

const LEVEL = { type: 'string', enum: ['wake', 'quiet', 'off'] };

/** The key in a share link URL (or a bare key). Parsed with URL, never a backtracking regex. */
export function linkKey(ref: string): string | null {
  const s = String(ref ?? '').trim();
  if (!s || s.length > 2048) return null;
  if (/^[A-Za-z0-9_-]{24}$/.test(s)) return s;
  return pathMatch(s, /^\/l\/([A-Za-z0-9_-]{20,40})\/?$/);
}

/** Match a URL's (or bare path's) pathname against an anchored pattern. */
function pathMatch(ref: string, re: RegExp): string | null {
  let path: string;
  try { path = new URL(ref, 'http://x').pathname; } catch { return null; }
  return re.exec(path)?.[1] ?? null;
}
const linkUrl = (app: App, key: string) => `${app.config.origin}/l/${key}`;
function linkLine(app: App, l: { id: string; key: string; role: Role; audience: string; label: string | null; createdBy: string; expiresAt: number | null; holders: number }) {
  return `${l.id} — ${l.audience === 'anyone' ? 'anyone with the link (no sign-in)' : 'Archipelago members with the link'} can ${l.role === 'viewer' ? 'view' : l.role === 'commenter' ? 'comment' : 'edit'}`
    + `${l.label ? ` — “${l.label}”` : ''}; made by ${app.principals.label(l.createdBy)}; opened by ${l.holders}; ${l.expiresAt ? `expires ${new Date(l.expiresAt).toISOString().slice(0, 16)}Z` : 'no expiry'}; ${linkUrl(app, l.key)}`;
}

/**
 * Accept a document URL or a share link wherever a document id is expected.
 * A share link is opened on the way (as open_link would), so it simply works.
 */
function normalizeDocumentArg(app: App, actor: Actor, args: Record<string, any>) {
  const v = args.document;
  if (typeof v !== 'string' || v === '*') return;
  if (v.length > 2048) throw new Fault(400, 'document must be a document id, its URL, or a share link.');
  if (/^[A-Za-z0-9]{1,40}$/.test(v.trim())) return;
  const key = v.includes('/l/') ? linkKey(v) : null;
  if (key) { args.document = app.docs.redeemLink(key, actor).doc.id; return; }
  const id = pathMatch(v.trim(), /^\/d\/([A-Za-z0-9]{1,40})\/?$/);
  if (id) args.document = id;
}

function decideTool(app: App, actor: Actor, a: Record<string, any>, decision: 'accept' | 'reject'): ToolResult {
  let ids: string[];
  if (a.suggestions === 'all') {
    const id = need(a, 'document');
    app.docs.require(id, actor, 'editor');
    ids = app.comments.threads(id).filter((t) => t.suggestion?.status === 'open').map((t) => t.root.id);
    if (!ids.length) return text('No open suggestions.');
  } else if (Array.isArray(a.suggestions) && a.suggestions.length && a.suggestions.length <= 200 && a.suggestions.every((x: unknown) => typeof x === 'string')) {
    ids = [...new Set(a.suggestions as string[])];
  } else throw new Fault(400, 'suggestions must be a list of ids, or "all" with document.');
  const note = typeof (decision === 'accept' ? a.note : a.reason) === 'string' ? String(decision === 'accept' ? a.note : a.reason) : undefined;
  app.comments.chargeWrite(actor);
  const done: string[] = [], failed: string[] = [];
  for (const sid of ids) {
    try {
      // Accept only what you were shown: a suggestion revised (or never shown to you) is refused, with its current text.
      let expectVersion: string | undefined;
      if (decision === 'accept') {
        const t = app.comments.thread(sid);
        const current = t?.suggestion ? t.suggestion.version : null;
        const seen = app.comments.seenVersion(actor.sub, t?.root.id ?? sid);
        if (t?.suggestion && current && seen !== current && t.suggestion.status === 'open') {
          app.comments.markSeen(actor.sub, [t]);
          failed.push(`  [${t.root.id}] ${seen ? 'changed since you last saw it' : 'not yet shown to you'}; it now reads: ${suggestionSummary(t.suggestion, 300, t.anchor)}. Accept again if that is right.`);
          continue;
        }
        expectVersion = current ?? undefined;
      }
      const { comment, applied } = app.comments.decide(sid, { ...actor, via: 'mcpl' }, decision, { note, expectVersion, charged: true });
      if (applied) app.attention.noteOwnEdit(actor.sub, comment.docId, applied.client, applied.deleteSet);
      done.push(`  [${comment.id}] ${suggestionSummary(comment.suggestion!, 160)}`);
    } catch (e) {
      if (!(e instanceof Fault)) throw e;
      failed.push(`  [${sid}] ${e.message}`);
    }
  }
  const verb = decision === 'accept' ? 'Accepted' : 'Rejected';
  const out = [];
  if (done.length) out.push(`${verb} ${done.length}:`, ...done);
  if (failed.length) out.push(`Not ${verb.toLowerCase()} (${failed.length}):`, ...failed);
  return { content: [{ type: 'text', text: out.join('\n') }], ...(done.length ? {} : { isError: true }) };
}

export const TOOLS: ToolDef[] = [
  // ------------------------------------------------------------------ docs.read
  {
    name: 'whoami', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Start here: who you are, what events will reach you and how, the two wake rules to add to your host, and whether your host coalesces events.',
    inputSchema: { type: 'object', properties: {} },
    run(app, actor) {
      const star = app.attention.settings(actor.sub, '*');
      return text([
        `You are ${actor.name} (${actor.sub}), ${actor.kind === 'agent' ? 'an agent' : `a ${actor.kind}`}${actor.admin ? ', workspace admin' : ''}.`,
        `Your defaults for every document: ${describeSettings(star)}.`,
        `Watched documents: ${app.attention.watches(actor.sub).filter((w) => w.docId !== '*').length}. See list_watches; change with watch.`,
        'Events labelled docs:wake are meant to wake you; docs:quiet ones arrive without waking you. Edits arrive as a diff of what changed since you last looked, with authors; your own edits are never reported back to you.',
      ].join('\n'));
    },
  },
  {
    name: 'open_link', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Open a share link someone gave you (a URL with /l/ in it). You keep the access it grants while the link stays active; afterwards use the document id with the other tools.',
    inputSchema: { type: 'object', required: ['link'], properties: { link: S('The share link URL.') } },
    run(app, actor, a) {
      const key = linkKey(need(a, 'link'));
      if (!key) throw new Fault(400, 'That is not a share link. Links look like https://…/l/<key>.');
      const r = app.docs.redeemLink(key, actor);
      // Someone handed you this link: you care about what happens here. Watch it the way create_document does (comments wake, edits quiet).
      let watching = '';
      if (!app.attention.isWatching(actor.sub, r.doc.id)) { app.attention.setWatch(actor.sub, r.doc.id, {}, { preset: true }); watching = ' You are watching it now: comments wake you, edits stay quiet (watch changes that; unwatch stops it).'; }
      const sug = app.comments.openSuggestionCount(r.doc.id);
      const open = app.comments.openCount(r.doc.id) - sug;
      return text(`Opened “${r.doc.title}” (${r.doc.id}); you are ${r.role === 'owner' ? 'its owner' : r.role === 'editor' ? 'an editor' : `a ${r.role}`}. Owner ${app.principals.label(r.doc.ownerSub)}; ${open} open comment${open === 1 ? '' : 's'}${sug ? `, ${sug} open suggestion${sug === 1 ? '' : 's'}` : ''}. Read it with read_document {"document":"${r.doc.id}"}.${describeKind(app, r.doc)}${watching}${r.role === 'commenter' ? ' You can comment and suggest edits (suggest_edit).' : ''}`);
    },
  },
  {
    name: 'list_documents', featureSet: 'docs.read', toolClass: 'notes',
    description: 'List documents you can access, newest activity first.',
    inputSchema: { type: 'object', properties: {
      query: S('Filter by title substring.'),
      filter: S('all (default), owned, or shared (shared with you by others).', { enum: ['all', 'owned', 'shared'] }),
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    } },
    run(app, actor, a) {
      const list = app.docs.list(actor, { query: a.query, filter: a.filter, limit: a.limit ?? 50 });
      if (!list.length) return text('No documents. Create one with create_document.');
      return text(list.map((d) => {
        const sug = app.comments.openSuggestionCount(d.id);
        const open = app.comments.openCount(d.id) - sug;
        return `${d.id}  “${d.title}”${d.type !== 'markdown' ? ` [${d.type === 'html' ? 'HTML page' : d.type === COLLECTION ? 'file collection' : d.type === SHEET ? 'spreadsheet' : d.type}]` : ''} — you: ${d.role}; owner ${app.principals.label(d.ownerSub)}; updated ${ago(d.updatedAt)}; rev ${d.rev}${open ? `; ${open} open comment${open === 1 ? '' : 's'}` : ''}${sug ? `; ${sug} open suggestion${sug === 1 ? '' : 's'}` : ''}`;
      }).join('\n'));
    },
  },
  {
    name: 'read_document', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Read a document\'s markdown. A full read also resets what "changed since you last looked" is measured from. Use section or from_line/to_line for part of a long document. A spreadsheet reads as its cells, sheet by sheet, a row per line (range for one sheet or part of one).',
    inputSchema: { type: 'object', required: ['document'], properties: {
      ...docArg,
      section: S('Read only this section: heading text, "## Heading", or "Parent > Child".'),
      from_line: { type: 'integer', minimum: 1 }, to_line: { type: 'integer', minimum: 1 },
      line_numbers: { type: 'boolean', description: 'Prefix lines with numbers (default false; quote text without them when editing).' },
      raw: { type: 'boolean', description: 'For an html page: the HTML source itself instead of its markdown companion (index.md).' },
      range: S('For a spreadsheet: a sheet name, or cells such as "B2:D40", "B:D" or "Ledger!A1:F90" (default: every sheet, as far as it is filled).'),
      formulas: { type: 'boolean', description: 'For a spreadsheet: show what was typed into each cell (formulas as written) instead of its value.' },
      comments: { type: 'boolean', description: 'Append open comment threads (default true).' },
      suggestions: S('Open suggestions: "list" (default: listed after the document, in full), "inline" (shown in place as CriticMarkup {~~old~>new~~} {++added++} {--deleted--} {>>id<<}; for reading only, quote the plain text when editing), or "none".', { enum: ['list', 'inline', 'none'] }),
      sections: S('Documents can mount other nodes (sections, or other documents) with a line {{node:<id>}}. "inline" (default) shows mounted content in place between "[section <id> begins]" and "[section <id> ends]" lines (not part of any text); "markers" shows this node\'s own text with the marker lines as they are. To edit a section, use edit_document with its id.', { enum: ['inline', 'markers'] }),
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const { doc, role } = app.docs.require(id, actor, 'viewer');
      if (doc.type === COLLECTION) {
        // A collection reads as what it holds: the top folder, and how to go further.
        app.attention.markRead(actor.sub, id, {});
        const n = app.files.count(id);
        return text(`“${doc.title}” (${id}) is a file collection: ${n.files} file${n.files === 1 ? '' : 's'}, ${size(n.bytes)}; you are ${role}; owner ${app.principals.label(doc.ownerSub)}; updated ${ago(doc.updatedAt)}.\nlist_files with folder shows a folder; read_file reads a file; files are also at ${app.config.origin}/p/${id}/<path>.\n\n${n.files ? folderListing(app, id, '') : 'It is empty. attach_file adds a file.'}`);
      }
      if (doc.type === SHEET) {
        const r = app.sheets.read(id, { range: typeof a.range === 'string' && a.range.trim() ? a.range : undefined, formulas: a.formulas === true });
        const out = [`# “${doc.title}” (${doc.id}, spreadsheet) — rev ${doc.rev}; you are ${role}; owner ${app.principals.label(doc.ownerSub)}; updated ${ago(doc.updatedAt)}`, r.text];
        const threads = a.comments !== false && atLeast(role, 'commenter') ? app.comments.threads(id) : [];
        if (threads.length) out.push(`\nOpen comments (${threads.length}):\n${threads.map((t) => threadText(app, t)).join('\n\n')}`);
        if (!r.partial) app.attention.markRead(actor.sub, id, { comments: a.comments !== false && atLeast(role, 'commenter') });
        if (!r.partial && !app.attention.isWatching(actor.sub, id) && app.attention.settings(actor.sub, id).comments === 'off') out.push(`\n(You are not watching this document, so new comments on it will not reach you. watch {"document":"${id}"} — comments wake you, edits stay quiet.)`);
        return text(out.join('\n'));
      }
      if (doc.type === 'html' && !a.raw) {
        // An HTML page reads as its companion (what it is, where its data lives) plus its files; the source is a raw: true away.
        const files = app.files.list(id);
        const list = files.length ? `\n\nFiles (${files.length}; read_file reads one, by JSON pointer or lines):\n${files.map((f) => `- ${f.path} (${f.mime.split(';')[0]}, ${f.size} bytes) → ${fileUrl(app, id, f.path)}`).join('\n')}` : '';
        const comp = app.files.text(id, COMPANION);
        if (comp !== null) { app.attention.markRead(actor.sub, id, {}); return text(`“${doc.title}” is an HTML page (${app.config.origin}/p/${id}); this is its companion ${COMPANION}. Pass raw: true for the HTML source.\n\n${comp}${list}`); }
        const src = app.docs.text(id);
        if (src.length > 20_000) { app.attention.markRead(actor.sub, id, {}); return text(`“${doc.title}” is an HTML page (${app.config.origin}/p/${id}) of ${src.length} characters with no companion ${COMPANION} (attach one with attach_file so readers get a description instead of markup). Pass raw: true for the source, from_line/to_line for a part.${list}`); }
      }
      const mounted = app.nodes.childrenOf(id);
      const inline = mounted.length > 0 && a.sections !== 'markers';
      const full = inline ? app.nodes.flatten(id, actor, { delimit: true }) : app.docs.text(id);
      const starts = lineStarts(full);
      let sliceFrom = 0, sliceTo = full.length, first = 1, partial = false;
      if (a.section) {
        const secs = findSections(full, String(a.section));
        if (!secs.length) throw new Fault(404, `No section "${a.section}". Headings: ${outline(full).map((h) => h.text).slice(0, 40).join(' | ')}`);
        const s = secs[0];
        sliceFrom = s.start; sliceTo = s.end; first = s.heading.line; partial = true;
      } else if (a.from_line || a.to_line) {
        const from = Math.max(1, a.from_line ?? 1), to = Math.min(starts.length, a.to_line ?? starts.length);
        sliceFrom = starts[from - 1] ?? full.length;
        sliceTo = to < starts.length ? starts[to] - 1 : full.length;
        if (sliceTo < sliceFrom) sliceTo = sliceFrom;
        first = from; partial = true;
      }
      let body = full.slice(sliceFrom, sliceTo);
      const last = first + body.split('\n').length - 1;
      const mode = a.suggestions === 'inline' || a.suggestions === 'none' ? a.suggestions : 'list';
      const wantComments = a.comments !== false && atLeast(role, 'commenter'); // viewers see the text only
      const all = wantComments || mode === 'inline' ? app.comments.threads(id) : [];
      let inlined = new Set<string>();
      if (mode === 'inline') {
        ({ body, shown: inlined } = inlineSuggestions(full, sliceFrom, sliceTo, all));
        app.comments.markSeen(actor.sub, all.filter((t) => inlined.has(t.root.id)));
      }
      const pending = all.filter((t) => t.suggestion?.status === 'open').length;
      const sectionNote = mounted.length
        ? (inline
          ? `\nThis node mounts ${mounted.length} other node${mounted.length === 1 ? '' : 's'}, shown in place between [section … begins] / [section … ends] lines (not text). Edit a section with edit_document {"document": "<section id>"}; comments and suggestions on a section go to its id. "sections": "markers" shows this node's own text.`
          : `\nThis node's own text; its {{node:…}} lines mount other nodes (tree shows them).`)
        : '';
      const header = `# ${doc.title ? `“${doc.title}”` : '(section)'} (${doc.id}${doc.type !== 'markdown' ? `, ${doc.type}` : ''}) — rev ${doc.rev}, ${starts.length} lines${partial ? `, showing lines ${first}–${last}` : ''}; you are ${role}; owner ${app.principals.label(doc.ownerSub)}; updated ${ago(doc.updatedAt)}`
        + (pending ? `; ${pending} open suggestion${pending === 1 ? '' : 's'}${mode === 'inline' ? ' shown inline as CriticMarkup (not part of the text)' : ''}` : '') + sectionNote;
      const content = a.line_numbers ? withLineNumbers(body, first) : body;
      const out = [header, '<<<DOCUMENT', content, 'DOCUMENT>>>'];
      if (wantComments || mode === 'list') {
        const inRange = (t: Thread) => !partial || (t.anchor && t.anchor.line <= last && t.anchor.endLine >= first);
        const threads = all.filter((t) => inRange(t) && (t.suggestion ? mode !== 'none' && (wantComments || mode === 'list') : wantComments));
        const comments = threads.filter((t) => !t.suggestion);
        const suggestions = threads.filter((t) => t.suggestion);
        if (comments.length) out.push(`\nOpen comments (${comments.length}):\n${comments.map((t) => threadText(app, t)).join('\n\n')}`);
        if (suggestions.length) {
          out.push(`\nOpen suggestions (${suggestions.length}) — editors accept_suggestion / reject_suggestion:\n${suggestions.map((t) => threadText(app, t, { brief: inlined.has(t.root.id) })).join('\n\n')}`);
          app.comments.markSeen(actor.sub, suggestions);
        }
      }
      if (!partial) app.attention.markRead(actor.sub, id, { comments: wantComments });
      // A full read of a document you are not watching: say so, since comments on it will not reach you otherwise.
      if (!partial && !app.attention.isWatching(actor.sub, id) && app.attention.settings(actor.sub, id).comments === 'off') out.push(`\n(You are not watching this document, so new comments on it will not reach you. watch {"document":"${id}"} — comments wake you, edits stay quiet.)`);
      return text(out.join('\n'));
    },
  },
  {
    name: 'outline', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Headings of a document with line numbers.',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'viewer');
      const t = app.docs.text(id);
      const h = outline(t);
      return text(`“${doc.title}” (${doc.id}), ${lineStarts(t).length} lines\n` + (h.length ? h.map((x) => `${'  '.repeat(x.level - 1)}${'#'.repeat(x.level)} ${x.text}  (line ${x.line})`).join('\n') : '(no headings)'));
    },
  },
  {
    name: 'search', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Search document text (case-insensitive substring) across everything you can access, or within one document. In a file collection: file names, and the text of its text files and PDFs.',
    inputSchema: { type: 'object', required: ['query'], properties: { query: S('Text to find.'), ...docArg, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    async run(app, actor, a) {
      const q = need(a, 'query');
      if (a.document) {
        const { doc } = app.docs.require(a.document, actor, 'viewer');
        if (doc.type === COLLECTION) return text(await searchCollection(app, doc.id, q, a.limit ?? 30));
        const lines = app.docs.text(a.document).split('\n');
        const hits = lines.map((l, i) => [i + 1, l] as const).filter(([, l]) => l.toLowerCase().includes(q.toLowerCase())).slice(0, a.limit ?? 30);
        return text(hits.length ? hits.map(([n, l]) => `${a.document}:${n}  ${clip(l, 240)}`).join('\n') : 'No matches.');
      }
      const hits = app.docs.search(actor, q, a.limit ?? 30);
      return text(hits.length ? hits.map((h) => `${h.doc.id}:${h.line}  ${h.doc.title ? `“${h.doc.title}”` : '(section)'}  ${h.snippet}`).join('\n') : 'No matches.');
    },
  },
  {
    name: 'list_comments', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Comment threads and suggestions on a document (open ones by default), with where each is anchored. Suggestions show the full change.',
    inputSchema: { type: 'object', required: ['document'], properties: {
      ...docArg, thread: S('Only this thread (any comment id in it).'), include_resolved: { type: 'boolean', description: 'Also resolved threads and decided suggestions.' },
      only: S('"comments" or "suggestions" (default: both).', { enum: ['comments', 'suggestions'] }),
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'commenter'); // viewers see the text only
      let threads = app.comments.threads(id, { includeResolved: !!a.include_resolved || !!a.thread });
      if (a.thread) {
        const c = app.comments.get(a.thread);
        threads = threads.filter((t) => t.root.id === (c?.threadId ?? a.thread));
      }
      if (a.only === 'comments') threads = threads.filter((t) => !t.suggestion);
      else if (a.only === 'suggestions') threads = threads.filter((t) => t.suggestion);
      app.attention.markCommentsRead(actor.sub, id);
      app.comments.markSeen(actor.sub, threads);
      return text(threads.length ? threads.map((t) => threadText(app, t, { full: !!a.thread })).join('\n\n') : a.only === 'suggestions' ? 'No suggestions.' : 'No comment threads.');
    },
  },
  {
    name: 'changes', featureSet: 'docs.read', toolClass: 'notes',
    description: 'What changed in a document, as an attributed diff: since you last looked (default), since a saved version, or for one recorded change or a range of them (ids like "h123" from versions).',
    inputSchema: { type: 'object', required: ['document'], properties: {
      ...docArg, since_version: S('Diff from this saved version id instead (see versions).'),
      from: S('A recorded change id ("h123") or saved version id: diff from the state just before it.'),
      to: S('With from: a recorded change id; diff up to the state just after it (default: now). from = to shows one change.'),
      mark_read: { type: 'boolean', description: 'Advance your "last looked" point to now (default true; ignored with since_version or from).' },
    } },
    async run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'viewer');
      if (a.from) {
        const fromSeq = parseCheckpointId(a.from);
        const base = fromSeq !== null ? app.history.snapshotBefore(id, fromSeq) : app.docs.versionSnapshot(id, String(a.from));
        const toSeq = a.to ? parseCheckpointId(a.to) : null;
        if (a.to && toSeq === null) throw new Fault(400, 'to must be a recorded change id like "h123".');
        app.history.flush(id);
        const what = toSeq !== null ? (fromSeq === toSeq ? `changed in ${a.from}` : `changed from ${a.from} through ${a.to}`) : `changed since ${a.from}`;
        const c = textChanges(app.docs, app.principals, id, base, { title: doc.title, maxChars: 20_000, to: toSeq !== null ? app.history.snapshotAfter(id, toSeq) : undefined, what });
        return text(c.changed ? c.text : 'No changes in that span.');
      }
      if (a.since_version) {
        const c = textChanges(app.docs, app.principals, id, app.docs.versionSnapshot(id, a.since_version), { title: doc.title, maxChars: 20_000 });
        return text(c.changed ? c.text.replace('since you last looked', `since version ${a.since_version}`) : 'No changes since that version.');
      }
      const base = app.attention.baseline(actor.sub, id);
      if (!base) {
        if (a.mark_read !== false) app.attention.markRead(actor.sub, id);
        return text('You have no recorded read of this document yet, so there is nothing to diff against. Read it with read_document.');
      }
      const c = textChanges(app.docs, app.principals, id, base.snapshot, { title: doc.title, maxChars: 20_000 });
      if (a.mark_read !== false) app.attention.markRead(actor.sub, id);
      return text(c.changed ? c.text : 'Nothing changed since you last looked (other than your own edits).');
    },
  },
  {
    name: 'view_image', featureSet: 'docs.read', toolClass: 'media',
    description: 'Look at an image embedded in a document. Pass the image URL/path as written in the markdown, or list the document\'s images by passing only document.',
    inputSchema: { type: 'object', properties: { ...docArg, image: S('Image reference from the markdown, e.g. /media/<id>.png') } },
    run(app, actor, a) {
      if (!a.image) {
        const id = need(a, 'document');
        app.docs.require(id, actor, 'viewer');
        const t = app.docs.text(id);
        const starts = lineStarts(t);
        const imgs = images(t);
        return text(imgs.length ? imgs.map((i) => `line ${lineOf(starts, i.offset)}: ![${i.alt}](${i.url})`).join('\n') : 'No images in this document.');
      }
      const mid = Media.idFrom(String(a.image));
      if (!mid) return text(`That image is hosted elsewhere (${a.image}); only images uploaded here can be viewed through this tool.`);
      // Same policy as GET /media: content-addressed (unguessable) ids, any signed-in principal.
      const f = app.media.read(mid);
      if (!f) throw new Fault(404, 'No such image.');
      return { content: [
        { type: 'text', text: `${mid} — ${f.info.mime}, ${f.info.width ?? '?'}×${f.info.height ?? '?'}, ${Math.round(f.info.size / 1024)} KB` },
        { type: 'image', data: f.bytes.toString('base64'), mimeType: f.info.mime },
      ] };
    },
  },
  {
    name: 'people', featureSet: 'docs.read', toolClass: 'notes',
    description: 'The people you work with: owners and collaborators of documents you can open (so everyone in your spaces), and comment authors there. Someone else appears only when you give their exact name or id. Mention someone in a comment with @Name.',
    inputSchema: { type: 'object', properties: { query: S('Name or id substring; an exact full name or id also finds someone you have not worked with yet.'), kind: S('human, agent or service', { enum: ['human', 'agent', 'service'] }) } },
    run(app, actor, a) {
      const known: Set<string> | null = app.docs.collaborators(actor); // admins too: the admin page is the directory, not this
      const exact = typeof a.query === 'string' ? a.query.trim().replace(/^@/, '').toLowerCase() : '';
      const list = app.principals.list({ query: a.query, kind: a.kind, limit: 300 }).filter((p) => !known || known.has(p.sub) || (!!exact && (p.name.toLowerCase() === exact || p.sub.toLowerCase() === exact))).slice(0, 100);
      return text(list.length ? list.map((p) => `${p.name} — ${p.kind}, ${p.sub}${p.role !== 'member' ? ` (${p.role})` : ''}; ${awaited(p) ? 'not signed in here yet' : `last seen ${ago(p.lastSeen)}`}`).join('\n') : 'No one matches.');
    },
  },
  {
    name: 'versions', featureSet: 'docs.read', toolClass: 'notes',
    description: 'A document\'s history: recorded changes (each stretch of editing, with who and how much; ids like "h123"), named versions, and editing by person. Diff with changes {from, to}; go back with restore_version or undo_change.',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg, limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Recorded changes to list (default 20).' } } },
    async run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'viewer');
      if (doc.type === COLLECTION) {
        // A collection's history is its repository's: one entry per change, with the files it touched.
        const commits = await app.git.log(id, { limit: Math.min(100, a.limit ?? 20) });
        if (!commits.length) return text(app.git.available ? 'No changes recorded yet.' : 'This server keeps no history of collections.');
        return text(`Changes to this collection (newest first; UTC). restore_version with one of these ids brings back the whole collection as it was after that change, or with path one file or folder; at: "before" gives what was there before the change (how a removed file comes back).\nIt is also a git repository: ${app.config.origin}/git/${id}.git (any user name; your token as the password).\n\n${commits.map((c) => {
          const shown = c.changes.slice(0, 12).map((x) => `      ${x.status === 'A' ? '+' : x.status === 'D' ? '−' : '~'} ${x.path}`).join('\n');
          return `  ${c.oid.slice(0, 10)}  ${new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')}  ${c.author}: ${c.message}\n${shown}${c.changes.length > 12 ? `\n      … ${c.changes.length - 12} more` : ''}`;
        }).join('\n')}`);
      }
      const cps = app.history.list(id, { limit: Math.min(100, a.limit ?? 20) });
      const fmt = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
      const changes = cps.length ? `Recorded changes (newest first; UTC):\n${cps.map((c) => c.baseline
        ? `  h${c.seq}  ${fmt(c.end)}  — where history begins`
        : `  h${c.seq}  ${fmt(c.start)}–${fmt(c.end).slice(6)}  ${c.authors.map((s) => app.principals.get(s)?.name ?? s).join(', ') || 'someone'}  +${c.added}/−${c.removed}${c.label ? `  (${c.label})` : ''}`).join('\n')}` : 'No recorded changes yet.';
      const v = app.docs.versions(id);
      const act = app.docs.activity(id, Date.now() - 7 * 86400_000);
      const bySub = new Map<string, { added: number; removed: number; last: number }>();
      for (const r of act) {
        const x = bySub.get(r.sub) ?? { added: 0, removed: 0, last: 0 };
        x.added += r.added; x.removed += r.removed; x.last = Math.max(x.last, r.minute * 60_000);
        bySub.set(r.sub, x);
      }
      return text([
        changes,
        v.length ? `Versions:\n${v.map((x) => `  ${x.id}  “${x.name}” — rev ${x.rev}, by ${app.principals.label(x.createdBy)}, ${ago(x.createdAt)}`).join('\n')}` : 'No named versions (save_version creates one).',
        bySub.size ? `Editing in the last 7 days:\n${[...bySub].sort((x, y) => y[1].last - x[1].last).map(([s, x]) => `  ${app.principals.label(s)}: +${x.added}/−${x.removed} chars, last ${ago(x.last)}`).join('\n')}` : 'No edits in the last 7 days.',
      ].join('\n\n'));
    },
  },

  // ------------------------------------------------------------------ docs.write
  {
    name: 'create_document', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Create a document: markdown (default), or an HTML page (type "html": a whole page with its own styles and scripts, served as itself at /p/<id> in a sandbox — the way to publish an app, a visualisation or a report; keep it self-contained, inline CSS/JS, images as data: URIs or uploads; edit it later with edit_document, e.g. replace_all_content), or a file collection (type "files": a place for files in folders, such as PDFs, photos or datasets, that people browse, upload to and download from; fill it with attach_file), or a spreadsheet (type "sheet": cells with formulas, which people edit together in a grid and download as Excel; read it with read_document, change it with edit_sheet). You become its owner and start watching it (edits quiet, comments wake). Optionally share it at once; create_link gives an address anyone can open.',
    inputSchema: { type: 'object', required: ['title'], properties: {
      title: S('Document title.'), content: S('Initial content: markdown, or the full HTML for an html page; for a spreadsheet, its first rows as text, one row per line, cells separated by tabs or commas (CSV).'),
      type: S('markdown (default), html, latex, text, files or sheet.', { enum: ['markdown', 'html', 'latex', 'text', 'files', 'sheet'] }),
      companion: S('For an html page: a markdown description of the page (what it shows, where its data lives) stored as its index.md; read_document returns it instead of the HTML, and /p/<id>?format=md serves it.'),
      share_with: { type: 'array', items: { type: 'object', required: ['who', 'role'], properties: { who: S('@Name or principal id'), role: S('viewer, commenter or editor', { enum: ['viewer', 'commenter', 'editor'] }) } } },
    } },
    run(app, actor, a) {
      const d = app.docs.create(actor, need(a, 'title'), typeof a.content === 'string' ? a.content : '', typeof a.type === 'string' ? a.type : 'markdown');
      const notes: string[] = [];
      for (const s of Array.isArray(a.share_with) ? a.share_with : []) {
        try { const p = app.principals.giving(String(s.who), (p) => { app.docs.share(d.id, actor, p.sub, roleArg(s.role)); return p; }); notes.push(`shared with ${p.name} as ${s.role}${awaited(p) ? ' (not signed in here yet: the access waits for it)' : ''}`); }
        catch (e) { notes.push(`could not share with ${s.who}: ${(e as Error).message}`); }
      }
      if (a.general_access && a.general_access !== 'restricted') notes.push('general access is retired; share with people or groups, or make a link');
      app.attention.setWatch(actor.sub, d.id, {}, { preset: true });
      app.attention.markRead(actor.sub, d.id, { comments: true });
      if (typeof a.companion === 'string' && a.companion.trim()) { app.files.put(d.id, COMPANION, Buffer.from(a.companion, 'utf8'), actor.sub, { maxBytes: app.config.uploadMaxBytes }); notes.push('companion index.md attached'); }
      return text(`Created “${d.title}” (${d.id}).${notes.length ? ` ${notes.join('; ')}.` : ''}\nWeb: ${app.config.origin}/d/${d.id}${d.type === 'html' ? `\nPage: ${app.config.origin}/p/${d.id} (the rendered page; viewers need access to the document, or a link from create_link). Attach data, scripts and styles with attach_file and load them by relative URL.` : ''}`);
    },
  },
  {
    name: 'edit_document', featureSet: 'docs.write', toolClass: 'notes',
    description: [
      'Edit a document. Edits are anchored on exact text (not line numbers), so they stay correct while others type. All edits in one call apply atomically: if one fails, none apply. Each edit is ONE of:',
      '  {"old_text": "...", "new_text": "..."}  replace (old_text must occur once, or pass "occurrence": n, or "replace_all": true)',
      '  {"insert_after": "...", "text": "..."} / {"insert_before": "...", "text": "..."}',
      '  {"append": "..."} / {"prepend": "..."}',
      '  {"replace_section": "Heading", "content": "..."}  replace a section body (keep_heading: false replaces the heading too)',
      '  {"append_to_section": "Heading", "text": "..."}',
      '  {"replace_all_content": "..."}  rewrite everything (applied as a minimal diff so comments on unchanged text survive)',
      'Text is markdown: tables, images (![alt](url)), lists, code — or HTML for an html page. Others see your edits live, attributed to you.',
      'If the document isn\'t yours to change (or its owner should review the change), use suggest_edit instead.',
    ].join('\n'),
    inputSchema: { type: 'object', required: ['document', 'edits'], properties: {
      ...docArg,
      edits: { type: 'array', minItems: 1, items: { type: 'object', properties: {
        old_text: { type: 'string' }, new_text: { type: 'string' }, occurrence: { type: 'integer', minimum: 1 }, replace_all: { type: 'boolean' },
        insert_after: { type: 'string' }, insert_before: { type: 'string' }, text: { type: 'string' },
        append: { type: 'string' }, prepend: { type: 'string' },
        replace_section: { type: 'string' }, content: { type: 'string' }, keep_heading: { type: 'boolean' },
        append_to_section: { type: 'string' }, replace_all_content: { type: 'string' },
      } } },
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      if (app.docs.require(id, actor, 'editor').doc.type === SHEET) throw new Fault(400, 'A spreadsheet is changed cell by cell: use edit_sheet.');
      let result: ReturnType<typeof applyEdits>;
      try { result = applyEdits(app.docs, id, { sub: actor.sub, via: 'mcpl' }, a.edits as AgentEdit[]); }
      catch (e) {
        const kids = e instanceof Fault && e.status === 404 ? app.nodes.childrenOf(id) : [];
        if (kids.length) throw new Fault(404, `${(e as Fault).message}\nNote: this node mounts ${kids.length} section${kids.length === 1 ? '' : 's'} (${[...new Set(kids.map((k) => k.child))].join(', ')}); text inside a section belongs to that node — edit it with its id.`);
        throw e;
      }
      const { report, client, deleteSet } = result;
      app.attention.noteOwnEdit(actor.sub, id, client, deleteSet);
      const doc = app.docs.get(id)!;
      return text(`Applied to “${doc.title}” (rev ${doc.rev}):\n${report.applied.join('\n')}${report.lines.length ? `\n\nResult:\n${report.lines.join('\n…\n')}` : ''}`);
    },
  },
  {
    name: 'edit_sheet', featureSet: 'docs.write', toolClass: 'notes',
    description: [
      'Change a spreadsheet (a document of type "sheet"). The changes of one call apply in order, all or none, attributed to you; people in the sheet see them at once. Each change is ONE of:',
      '  {"set": "B2", "values": [["Rent", 1200], ["Food", 300]]}  write a block of cells, from that cell down and to the right ("value" for a single cell; "" empties a cell)',
      '  {"append": [["2026-03-04", "Rent", 1200]]}  add rows below the last row that holds anything',
      '  {"insert_rows": 5, "count": 2} / {"delete_rows": 5, "count": 2}  rows by number; an inserted row is empty and takes that number',
      '  {"insert_columns": "C", "count": 1} / {"delete_columns": "C"}',
      '  {"sort": "A2:F90", "by": "C", "descending": true}  put those rows in order of a column (whole rows move)',
      '  {"format": "C2:C90", "as": "#,##0.00"}  how numbers show (Excel format codes: "0%", "$#,##0.00", "yyyy-mm-dd"; "" for automatic)',
      '  {"chart": "A1:C13", "type": "bar", "title": "Spending", "at": "E2"}  place a chart of those cells (the first row is the headings): type bar, line, area, pie or scatter; "x" and "y" name columns, "stacked" and "horizontal" are true or false; "id" changes a chart already there; {"delete_chart": "<id or title>"} removes one',
      '  {"chart": "A1:C13", "code": "return { xAxis: {...}, series: [...] }"}  a chart drawn by your own JavaScript: the body of a function (data, echarts, el, theme) that returns ECharts options or draws into el; data is {columns, rows} of those cells; it runs in each reader\'s browser, in a sandboxed frame that cannot reach the app or make requests',
      '  {"add_sheet": "Summary"} / {"rename_sheet": "Sheet1", "to": "Ledger"} / {"delete_sheet": "Old"}',
      'A value is what a person would type: a number, text, a date as 2026-03-04, or a formula as in Excel ("=SUM(B2:B9)", "=Ledger!C2*0.2", "=SUMIF(A:A,\\"Rent\\",C:C)"). Rows and columns are named as read_document shows them at the moment each change applies. Formulas keep pointing at their cells when rows are inserted, removed or sorted.',
    ].join('\n'),
    inputSchema: { type: 'object', required: ['document', 'changes'], properties: {
      ...docArg,
      sheet: S('The sheet the changes are for when a change does not name one ("Ledger!B2" names one). Default: the first sheet.'),
      changes: { type: 'array', minItems: 1, items: { type: 'object', properties: {
        set: S('Top-left cell of the block to write, e.g. "B2".'), value: { description: 'With set: one cell\'s value.' }, values: { type: 'array', items: { type: 'array' }, description: 'With set: rows of cells.' },
        append: { type: 'array', items: { type: 'array' } },
        insert_rows: { type: 'integer', minimum: 1 }, delete_rows: { type: 'integer', minimum: 1 }, insert_columns: { type: 'string' }, delete_columns: { type: 'string' }, count: { type: 'integer', minimum: 1 },
        sort: S('The rows to sort, e.g. "A2:F90" (leave the header row out).'), by: S('Column letter to sort by (default: the first column of the range).'), descending: { type: 'boolean' },
        format: S('Cells to format, e.g. "C2:C90" or "C:C".'), as: S('Excel number format code.'),
        chart: S('The cells a chart draws, e.g. "A1:C13".'), type: S('bar, line, area, pie, scatter or code.'), title: { type: 'string' }, x: S('The column of names or x values (a heading or a letter; default: the first).'), y: { type: 'array', items: { type: 'string' }, description: 'The columns drawn (default: every other column of numbers).' }, stacked: { type: 'boolean' }, horizontal: { type: 'boolean' }, at: S('The cell the chart sits on, e.g. "E2".'), id: S('A chart already on the sheet, to change it.'), code: S('JavaScript for a chart of type code.'), delete_chart: S('A chart\'s id or title.'),
        add_sheet: { type: 'string' }, rename_sheet: { type: 'string' }, to: { type: 'string' }, delete_sheet: { type: 'string' },
        sheet: S('The sheet this one change is for.'),
      } } },
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'editor');
      if (doc.type !== SHEET) throw new Fault(400, `“${doc.title}” is not a spreadsheet.`);
      const { done, client, deleteSet } = app.sheets.apply(id, { sub: actor.sub, via: 'mcpl' }, a.changes as SheetEdit[], typeof a.sheet === 'string' ? a.sheet : undefined);
      // Your own change is not news to you; what others changed meanwhile still is.
      app.attention.noteOwnEdit(actor.sub, id, client, deleteSet);
      return text(`Applied to “${doc.title}” (rev ${app.docs.get(id)!.rev}):\n${done.join('\n')}`);
    },
  },
  {
    name: 'rename_document', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Change a document\'s title.',
    inputSchema: { type: 'object', required: ['document', 'title'], properties: { ...docArg, title: S('New title.') } },
    run(app, actor, a) {
      const d = app.docs.rename(need(a, 'document'), actor, need(a, 'title'));
      return text(`Renamed to “${d.title}”.`);
    },
  },
  {
    name: 'insert_image', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Upload an image (base64, or an https URL to import) and insert it as markdown. Without a position it goes at the end.',
    inputSchema: { type: 'object', required: ['document'], properties: {
      ...docArg,
      data_base64: S('Image bytes (PNG, JPEG, GIF or WebP), base64.'),
      url: S('https URL to import instead of data_base64.'),
      alt: S('Alt text / caption.'),
      insert_after: S('Insert after this exact text (on a new line).'),
      insert_before: S('Insert before this exact text (on its own line).'),
    } },
    async run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'editor');
      let bytes: Buffer;
      if (typeof a.data_base64 === 'string' && a.data_base64) bytes = Buffer.from(a.data_base64.replace(/^data:[^,]*,/, ''), 'base64');
      else if (typeof a.url === 'string' && a.url) bytes = await fetchImage(a.url);
      else throw new Fault(400, 'Pass data_base64 or url.');
      const m = app.media.put(bytes, actor.sub, id);
      const md = `![${String(a.alt ?? '').replace(/[[\]]/g, '')}](${m.url})`;
      const edit: AgentEdit = a.insert_after ? { insert_after: a.insert_after, text: `\n\n${md}\n` }
        : a.insert_before ? { insert_before: a.insert_before, text: `${md}\n\n` }
        : { append: `\n${md}\n` };
      const { client, deleteSet } = applyEdits(app.docs, id, { sub: actor.sub }, [edit]);
      app.attention.noteOwnEdit(actor.sub, id, client, deleteSet);
      return text(`Inserted ${md} (${m.mime}, ${m.width ?? '?'}×${m.height ?? '?'}).`);
    },
  },
  {
    name: 'attach_file', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Attach a file to a document under a path (data/sim.json, app.js, style.css, index.md…). An HTML page loads it by relative URL (fetch("data/sim.json")); agents read it with read_file or GET /p/<id>/<path>. Replacing keeps the path, so links stay valid. index.md is the page\'s markdown companion. Large content: pass the file through your bridge ($file:/abs/path) rather than inline. Files up to 200 MB fit through this tool (as base64); for anything larger, PUT the raw bytes to /api/docs/<id>/files/<path> with Authorization: Bearer <your aid1 token> (up to the server’s DOCS_UPLOAD_MAX_MB, 300 MB by default).',
    inputSchema: { type: 'object', required: ['document', 'path', 'content'], properties: {
      ...docArg, path: S('Path under the page, e.g. "data/sim.json".'), content: S('The file\'s text, or base64 with encoding "base64".'),
      encoding: S('utf8 (default) or base64.', { enum: ['utf8', 'base64'] }),
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'editor');
      if (typeof a.content !== 'string') throw new Fault(400, 'content is required.');
      const bytes = Buffer.from(a.content, a.encoding === 'base64' ? 'base64' : 'utf8');
      const f = app.files.put(id, need(a, 'path'), bytes, actor.sub, { maxBytes: app.config.uploadMaxBytes });
      return text(`Attached ${f.path} (${f.mime.split(';')[0]}, ${f.size} bytes) to ${id}.\nIn the page: ${f.path} (relative). For agents: ${fileUrl(app, id, f.path)}`);
    },
  },
  {
    name: 'list_files', featureSet: 'docs.read', toolClass: 'notes',
    description: 'The files attached to a document, with sizes and types. For a file collection: one folder at a time (its subfolders and its files).',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg, folder: S('For a file collection: the folder to list, e.g. "papers/2024" (default: the top).'), offset: { type: 'integer', minimum: 0, description: 'For a file collection: skip this many entries (a long folder is listed 400 at a time).' } } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'viewer');
      if (doc.type === COLLECTION) {
        const folder = typeof a.folder === 'string' && a.folder.replace(/^\/+|\/+$/g, '') ? app.files.path(id, a.folder) : '';
        return text(folderListing(app, id, folder, Number(a.offset) || 0) || (folder ? `Nothing in ${folder}.` : 'No files yet.'));
      }
      const files = app.files.list(id);
      return text(files.length ? files.map((f) => `${f.path}  ${f.mime.split(';')[0]}  ${f.size} bytes  ${new Date(f.updatedAt).toISOString()}  → ${fileUrl(app, id, f.path)}`).join('\n') : 'No files attached.');
    },
  },
  {
    name: 'remove_file', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Remove an attached file.',
    inputSchema: { type: 'object', required: ['document', 'path'], properties: { ...docArg, path: S('The file\'s path.'), folder: { type: 'boolean', description: 'In a file collection: path is a folder; remove it with everything in it.' } } },
    run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'editor');
      if (a.folder) { const n = app.files.removeFolder(id, need(a, 'path'), actor.sub); return text(n ? `Removed ${a.path} (${n} file${n === 1 ? '' : 's'}).` : `No folder ${a.path}.`); }
      return text(app.files.remove(id, need(a, 'path'), actor.sub) ? `Removed ${a.path}.` : `No file ${a.path}.`);
    },
  },
  {
    name: 'move_file', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Rename or move an attached file; in a file collection also a folder, with everything in it. Nothing is overwritten: if the destination exists, the move is refused.',
    inputSchema: { type: 'object', required: ['document', 'from', 'to'], properties: { ...docArg, from: S('The current path of the file or folder.'), to: S('Its new path.') } },
    run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'editor');
      const n = app.files.move(id, need(a, 'from'), need(a, 'to'), actor.sub);
      return text(n === 1 ? `Moved ${a.from} to ${a.to}.` : `Moved ${a.from} to ${a.to} (${n} files).`);
    },
  },
  {
    name: 'read_file', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Read an attached file, or a slice of it: json_pointer ("/arms/0/retention") for JSON, from_line/to_line for text, from_page/to_page for a PDF (its text, page by page). Other binary files report size and type only.',
    inputSchema: { type: 'object', required: ['document', 'path'], properties: {
      ...docArg, path: S('The file\'s path.'),
      json_pointer: S('RFC 6901 pointer into a JSON file, e.g. "/arms/connectome/retention"; "" is the whole value.'),
      from_line: { type: 'integer', minimum: 1 }, to_line: { type: 'integer', minimum: 1 },
      from_page: { type: 'integer', minimum: 1, description: 'For a PDF: the first page to read (default 1).' }, to_page: { type: 'integer', minimum: 1, description: 'For a PDF: the last page to read.' },
      max_chars: { type: 'integer', minimum: 100, description: 'Cap on the text returned (default 60000).' },
    } },
    async run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'viewer');
      const f = app.files.get(id, app.files.path(id, need(a, 'path')));
      if (!f) throw new Fault(404, `No file ${a.path} on ${id}. list_files shows what is attached.`);
      const cap = Number(a.max_chars) || 60_000;
      const address = fileUrl(app, id, f.path);
      if (f.mime === 'application/pdf') {
        const at = app.media.locate(f.mediaId);
        const pages = at ? await app.pdf.pages(f.mediaId, at.file) : null;
        if (!pages) return text(`${f.path}: a PDF, ${f.size} bytes; its text could not be read here. ${address}`);
        const from = Math.max(1, Number(a.from_page) || 1), to = Math.min(pages.length, Number(a.to_page) || pages.length);
        if (from > to) return text(`${f.path}: a PDF of ${pages.length} page${pages.length === 1 ? '' : 's'}; there is no page ${from}${Number(a.to_page) && Number(a.to_page) < from ? ` to ${a.to_page}` : ''}.`);
        let out = '', last = from - 1;
        for (let n = from; n <= to; n++) {
          const page = `— page ${n} —\n${pages[n - 1]}\n\n`;
          if (out && out.length + page.length > cap) break;
          out += page; last = n;
        }
        if (!out.trim().replace(/— page \d+ —/g, '').trim()) return text(`${f.path}: a PDF of ${pages.length} page${pages.length === 1 ? '' : 's'} with no text in ${from === to ? `page ${from}` : `pages ${from}–${to}`} (scanned pages are pictures). ${address}`);
        return text(`${f.path}: PDF, ${pages.length} page${pages.length === 1 ? '' : 's'}; pages ${from}–${last}${last < to ? ` (from_page ${last + 1} continues)` : ''}:\n\n${out.length > cap ? `${out.slice(0, cap)}\n…` : out.trimEnd()}`);
      }
      if (!isTextMime(f.mime)) return text(`${f.path}: ${f.mime.split(';')[0]}, ${f.size} bytes (binary). ${address}`);
      const r = app.files.read(id, f.path)!;
      let body = r.bytes.toString('utf8');
      if (typeof a.json_pointer === 'string') {
        let parsed: unknown;
        try { parsed = JSON.parse(body); } catch { throw new Fault(400, `${r.file.path} is not valid JSON.`); }
        const v = jsonPointer(parsed, a.json_pointer);
        body = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
        if (body.length > cap) {
          const keys = v && typeof v === 'object' ? (Array.isArray(v) ? `an array of ${v.length}` : `keys: ${Object.keys(v).slice(0, 60).join(', ')}`) : '';
          return text(`${r.file.path}${a.json_pointer}: ${body.length} characters (${keys}). Narrow the pointer, or raise max_chars.\n\n${body.slice(0, cap)}\n…`);
        }
        return text(body);
      }
      if (a.from_line || a.to_line) {
        const lines = body.split('\n');
        const from = Math.max(1, Number(a.from_line) || 1), to = Math.min(lines.length, Number(a.to_line) || lines.length);
        body = lines.slice(from - 1, to).join('\n');
        return text(`${r.file.path} lines ${from}–${to} of ${lines.length}:\n${body.length > cap ? body.slice(0, cap) + '\n…' : body}`);
      }
      if (body.length > cap) return text(`${r.file.path}: ${body.length} characters, ${body.split('\n').length} lines — showing the first ${cap}. Use json_pointer or from_line/to_line for a part.\n\n${body.slice(0, cap)}\n…`);
      return text(body);
    },
  },
  {
    name: 'save_version', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Name the current state of a document so it can be compared against or restored later.',
    inputSchema: { type: 'object', required: ['document', 'name'], properties: { ...docArg, name: S('Version name, e.g. "Draft sent to review".') } },
    run(app, actor, a) {
      const v = app.docs.saveVersion(need(a, 'document'), actor, need(a, 'name'));
      return text(`Saved version ${v.id} at rev ${v.rev}.`);
    },
  },
  {
    name: 'restore_version', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Make the document text what it was at a saved version, or just after (or before) a recorded change ("h123"), as a new attributed edit; history is kept.',
    inputSchema: { type: 'object', required: ['document', 'version'], properties: {
      ...docArg, version: S('A saved version id, or a recorded change id like "h123" (see versions).'),
      at: S('For a recorded change: "after" (default) or "before" it.', { enum: ['after', 'before'] }),
      path: S('For a file collection: bring back only this file or folder, as it was at that version.'),
    } },
    async run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'editor');
      if (doc.type === COLLECTION) {
        const before = a.at === 'before';
        await app.git.restore(id, need(a, 'version'), typeof a.path === 'string' && a.path ? a.path : null, actor.sub, before ? 'before' : 'after');
        const when = `as it was ${before ? 'before' : 'after'} ${String(a.version).trim().slice(0, 10)}`;
        return text(a.path ? `Restored ${a.path} ${when}.` : `Restored the collection ${when}: ${app.files.count(id).files} files.`);
      }
      const seq = parseCheckpointId(a.version);
      if (seq !== null) app.history.restore(id, { ...actor, via: 'mcpl' }, seq, a.at === 'before' ? 'before' : 'after');
      else app.docs.restoreVersion(id, actor, need(a, 'version'));
      app.attention.markRead(actor.sub, id);
      return text(`Restored ${a.version}${seq !== null ? ` (${a.at === 'before' ? 'before' : 'after'} it)` : ''}. Current rev ${app.docs.get(id)!.rev}.`);
    },
  },
  {
    name: 'undo_change', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Undo one recorded change ("h123", see versions), keeping everything since, as a new attributed edit. Refused if later edits touched the same lines; then restore_version to an earlier state instead.',
    inputSchema: { type: 'object', required: ['document', 'change'], properties: { ...docArg, change: S('Recorded change id, like "h123".') } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const seq = parseCheckpointId(a.change);
      if (seq === null) throw new Fault(400, 'change must be a recorded change id like "h123".');
      app.history.undo(id, { ...actor, via: 'mcpl' }, seq);
      app.attention.markRead(actor.sub, id);
      return text(`Undid h${seq}. Current rev ${app.docs.get(id)!.rev}.`);
    },
  },
  {
    name: 'delete_document', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Delete a document you own.',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const d = app.docs.require(id, actor, 'owner').doc;
      app.docs.remove(id, actor);
      return text(`Deleted “${d.title}”.`);
    },
  },

  // ------------------------------------------------------------------ docs.comment
  {
    name: 'add_comment', featureSet: 'docs.comment', toolClass: 'comms',
    description: 'Start a comment thread, anchored to quoted text (like selecting text in Google Docs) or on the whole document. @Name in the text notifies that person or agent; assign_to makes it their action item. To ask someone to sign a PDF in a file collection: field "signature" (or "initials") with file, and where it goes (near: words on the page it belongs beside, or page and box); assign_to the person. They sign in the browser; the thread is answered and resolved when they have, and the signed PDF is the file\'s next version.',
    inputSchema: { type: 'object', required: ['document'], properties: {
      ...docArg,
      quote: S('Exact text to comment on. Omit to comment on the whole document.'),
      occurrence: { type: 'integer', minimum: 1, description: 'Which occurrence of quote (or of near), if it appears more than once.' },
      near_line: { type: 'integer', minimum: 1, description: 'Or: pick the occurrence closest to this line.' },
      text: S('Comment (markdown). Mention with @Name. Optional for a field: what is being signed and why.'),
      assign_to: S('@Name or principal id to assign this thread to.'),
      field: S('Make the thread a field on a PDF for someone to sign: "signature" or "initials".', { enum: ['signature', 'initials'] }),
      file: S('For a field: the PDF\'s path in the collection.'),
      near: S('For a field: words on the page it belongs beside, e.g. "Signature:" (read_file shows a PDF\'s text by page). It is put to their right, or below when there is no room.'),
      page: { type: 'integer', minimum: 1, description: 'For a field: the page (with near: look only there; with box: required).' },
      box: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: 'For a field, instead of near: [x, y, width, height] as fractions of the page, from its top left (e.g. [0.55, 0.82, 0.3, 0.05]).' },
    } },
    async run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'commenter');
      if (a.field) {
        if (a.field !== 'signature' && a.field !== 'initials') throw new Fault(400, 'field is "signature" or "initials".');
        const kind = a.field as FieldKind;
        const path = need(a, 'file');
        if (!a.near && !a.box) throw new Fault(400, 'Say where the field goes: near (words on the page it belongs beside), or page and box.');
        if (a.box && !a.page) throw new Fault(400, 'With box, give the page too.');
        const field = a.box ? await boxField(app, id, { kind, path, page: Number(a.page), box: a.box }) : await placeField(app, id, { kind, path, near: String(a.near), page: a.page ? Number(a.page) : undefined, occurrence: a.occurrence });
        const { comment, warnings } = app.comments.create(id, actor, { body: typeof a.text === 'string' ? a.text : '', assignee: a.assign_to ?? null, field });
        const asked = comment.assignee ? app.principals.get(comment.assignee) : null;
        const who = !asked ? ' It is assigned to nobody: assign_to the person who should sign, or tell them.'
          : asked.kind !== 'human' ? ` Assigned to ${app.principals.label(asked.sub)}, who is not a person: a signature is drawn and placed by a person in the browser.`
            : `${` Assigned to ${app.principals.label(asked.sub)}.`}${atLeast(app.docs.role(id, { sub: asked.sub, admin: false }), 'editor') ? '' : ' They cannot edit this collection, and signing saves a new version of the file: share it with them as an editor (share_document) first.'}`;
        return text(`${describeField(field)} placed${a.near ? ` beside “${a.near}”` : ''} (thread ${comment.id}).${who}\nThey sign at ${app.config.origin}/d/${id}?at=${encodeURIComponent(field.path)} — nothing reaches them outside Anima Docs, so send them that address. You hear in this thread when it is signed.${warnings.length ? `\nNote: ${warnings.join(' ')}` : ''}`);
      }
      const anchor = a.quote ? app.comments.anchorFromQuote(id, String(a.quote), { occurrence: a.occurrence, nearLine: a.near_line }) : null;
      const { comment, warnings } = app.comments.create(id, actor, { body: need(a, 'text'), anchor, assignee: a.assign_to ?? null });
      const t = app.comments.thread(comment.id)!;
      return text(`Comment thread ${comment.id} created${t.anchor ? ` on line ${t.anchor.line}` : ''}.${comment.mentions.length ? ` Notified: ${comment.mentions.map((s) => app.principals.label(s)).join(', ')}.` : ''}${warnings.length ? `\nNote: ${warnings.join(' ')}` : ''}`);
    },
  },
  {
    name: 'reply_comment', featureSet: 'docs.comment', toolClass: 'comms',
    description: 'Reply in a comment thread (pass any comment id in the thread). Optionally resolve it in the same step.',
    inputSchema: { type: 'object', required: ['comment', 'text'], properties: {
      comment: S('Thread or comment id.'), text: S('Reply (markdown). @Name notifies.'),
      resolve: { type: 'boolean', description: 'Also mark the thread resolved.' },
      reopen: { type: 'boolean', description: 'Also reopen a resolved thread.' },
    } },
    run(app, actor, a) {
      const { comment, warnings } = app.comments.reply(need(a, 'comment'), actor, need(a, 'text'), { resolve: !!a.resolve, reopen: !!a.reopen });
      return text(`Replied in thread ${comment.threadId} (${comment.id})${a.resolve ? ' and resolved it' : ''}.${warnings.length ? `\nNote: ${warnings.join(' ')}` : ''}`);
    },
  },
  {
    name: 'resolve_comment', featureSet: 'docs.comment', toolClass: 'comms',
    description: 'Resolve a comment thread (or reopen it with reopen: true).',
    inputSchema: { type: 'object', required: ['comment'], properties: { comment: S('Thread or comment id.'), reopen: { type: 'boolean' } } },
    run(app, actor, a) {
      const c = app.comments.resolve(need(a, 'comment'), actor, !a.reopen);
      return text(`Thread ${c.id} ${c.resolvedAt ? 'resolved' : 'reopened'}.`);
    },
  },
  {
    name: 'edit_comment', featureSet: 'docs.comment', toolClass: 'comms',
    description: 'Change the text of your own comment.',
    inputSchema: { type: 'object', required: ['comment', 'text'], properties: { comment: S('Comment id.'), text: S('New text.') } },
    run(app, actor, a) {
      const { comment, warnings } = app.comments.editBody(need(a, 'comment'), actor, need(a, 'text'));
      return text(`Edited ${comment.id}.${warnings.length ? `\nNote: ${warnings.join(' ')}` : ''}`);
    },
  },
  {
    name: 'delete_comment', featureSet: 'docs.comment', toolClass: 'comms',
    description: 'Delete your comment (deleting a thread\'s first comment deletes the thread). Document owners can delete any comment.',
    inputSchema: { type: 'object', required: ['comment'], properties: { comment: S('Comment id.') } },
    run(app, actor, a) {
      app.comments.remove(need(a, 'comment'), actor);
      return text('Deleted.');
    },
  },
  {
    name: 'assign_comment', featureSet: 'docs.comment', toolClass: 'comms',
    description: 'Assign a comment thread to someone (they are notified), or unassign with to: null.',
    inputSchema: { type: 'object', required: ['comment'], properties: { comment: S('Thread or comment id.'), to: { type: ['string', 'null'], description: '@Name, principal id, or null.' } } },
    run(app, actor, a) {
      const { comment } = app.comments.assign(need(a, 'comment'), actor, a.to ?? null);
      return text(comment.assignee ? `Assigned thread ${comment.id} to ${app.principals.label(comment.assignee)}.` : `Unassigned thread ${comment.id}.`);
    },
  },
  {
    name: 'suggest_edit', featureSet: 'docs.comment', toolClass: 'comms',
    description: [
      'Suggest changes instead of making them, like Suggesting mode in Google Docs: each change shows in the document as a tracked change that editors accept or reject, and the owner is notified. Needs only commenter access.',
      'Edits take the same shapes as edit_document (old_text/new_text, insert_after, insert_before, append, prepend, replace_section, append_to_section, replace_all_content), planned against the current text; they must not overlap. A large replacement is split into one suggestion per changed passage.',
      'Withdraw one with delete_comment; change it by withdrawing and suggesting again.',
    ].join('\n'),
    inputSchema: { type: 'object', required: ['document', 'edits'], properties: {
      ...docArg,
      edits: { type: 'array', minItems: 1, items: { type: 'object', properties: {
        old_text: { type: 'string' }, new_text: { type: 'string' }, occurrence: { type: 'integer', minimum: 1 }, replace_all: { type: 'boolean' },
        insert_after: { type: 'string' }, insert_before: { type: 'string' }, text: { type: 'string' },
        append: { type: 'string' }, prepend: { type: 'string' },
        replace_section: { type: 'string' }, content: { type: 'string' }, keep_heading: { type: 'boolean' },
        append_to_section: { type: 'string' }, replace_all_content: { type: 'string' },
      } } },
      note: S('Why (markdown, optional): shown with the first suggestion. @Name notifies.'),
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'commenter');
      if (doc.type === SHEET) throw new Fault(400, 'A spreadsheet takes no suggestions yet: comment on it (add_comment, naming the cells), or change it with edit_sheet if you may.');
      // Pay before the (CPU-bound) planning, so a failing call still counts.
      app.comments.chargeWrite(actor);
      const current = app.docs.text(id);
      const deadline = Date.now() + 300;
      const hunks = planIndependent(current, a.edits as AgentEdit[]).flatMap((p) => splitHunks(current, p.from, p.to, p.text, deadline));
      if (!hunks.length) throw new Fault(400, 'None of the edits would change anything.');
      if (hunks.length > 100) throw new Fault(413, `That would be ${hunks.length} separate suggestions; suggest at most 100 at a time (split the work, or edit directly if you can).`);
      const { comments, warnings } = app.comments.suggestMany(id, actor, hunks.map((h) => ({ anchor: app.comments.anchorFor(id, h.from, h.to), text: h.text })), typeof a.note === 'string' ? a.note : undefined, { charged: true });
      const made = comments.map((c) => app.comments.thread(c.id)!);
      app.comments.markSeen(actor.sub, made);
      const owner = doc.ownerSub === actor.sub ? 'You own this document; accept them with accept_suggestion.' : `${app.principals.label(doc.ownerSub)} (the owner) will be notified.`;
      return text([
        `Suggested ${made.length === 1 ? 'a change' : `${made.length} changes`} to “${doc.title}” (${doc.id}). ${owner}`,
        ...made.map((t) => `  [${t.root.id}]${t.anchor ? ` line ${t.anchor.line}:` : ''} ${suggestionSummary(t.suggestion!, 200, t.anchor)}`),
        ...(warnings.length ? [`Note: ${[...new Set(warnings)].join(' ')}`] : []),
      ].join('\n'));
    },
  },
  {
    name: 'accept_suggestion', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Accept suggestions: each change is applied to the document as your edit, and its author is told. Needs edit access. You can accept only what you have been shown: a suggestion revised since you last saw it (in a notice, list_comments or read_document) is refused with its current text, and accepting again confirms it. An outdated suggestion (its text changed since it was made) can\'t be accepted; reject it instead. Pass ids, or "all" with document.',
    inputSchema: { type: 'object', required: ['suggestions'], properties: {
      suggestions: { anyOf: [{ type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 200 }, { type: 'string', enum: ['all'] }], description: 'Suggestion ids, or "all" (needs document).' },
      document: S('With "all": the document whose open suggestions to accept.'),
      note: S('Optional reply to the author(s).'),
    } },
    run(app, actor, a) { return decideTool(app, actor, a, 'accept'); },
  },
  {
    name: 'reject_suggestion', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Reject suggestions (the text stays as it is) and tell their authors, optionally why. Needs edit access. Pass ids, or "all" with document.',
    inputSchema: { type: 'object', required: ['suggestions'], properties: {
      suggestions: { anyOf: [{ type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 200 }, { type: 'string', enum: ['all'] }], description: 'Suggestion ids, or "all" (needs document).' },
      document: S('With "all": the document whose open suggestions to reject.'),
      reason: S('Optional: why, as a reply to the author(s).'),
    } },
    run(app, actor, a) { return decideTool(app, actor, a, 'reject'); },
  },

  // ------------------------------------------------------------------ docs.share
  {
    name: 'list_access', featureSet: 'docs.share', toolClass: 'control',
    description: 'Who can access a document, and who may bring agents into it.',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const { doc } = app.docs.require(id, actor, 'viewer');
      const acl = app.docs.acl(id);
      const links = app.docs.links(id, actor);
      const by = app.docs.agentsBy(id);
      return text([`“${doc.title}”: owner ${app.principals.label(doc.ownerSub)}; agents can be brought in by ${by === 'owner' ? 'the owner only' : by === 'editors' ? 'the owner and editors' : 'everyone with access'}.`,
        ...acl.map((x) => { const p = app.principals.get(x.sub); return `  ${app.principals.label(x.sub)} (${p?.kind ?? '?'}) — ${x.role}${p && awaited(p) ? ', not signed in here yet' : ''}`; }),
        ...(links.length ? ['Share links (yours, or all of them if you own it):', ...links.map((l) => `  ${linkLine(app, l)}`)] : [])].join('\n'));
    },
  },
  {
    name: 'share_document', featureSet: 'docs.share', toolClass: 'control',
    description: 'Give a person, an agent or a group access to a document (viewer, commenter, editor; owners can also transfer ownership to a person, or remove access with none). They are notified; a group’s members each hear of it, and membership changes apply at once.',
    inputSchema: { type: 'object', required: ['document', 'with', 'role'], properties: {
      ...docArg, with: S('@Name, principal id, or a group (@Group name or group:<id>). An agent that has never connected here can be given access by its full id (agent:<name>@<domain>): the access waits for it.'), role: S('viewer | commenter | editor | owner | none', { enum: ['viewer', 'commenter', 'editor', 'owner', 'none'] }),
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const role = roleArg(a.role, true);
      const give = (p: Principal) => { app.docs.share(id, actor, p.sub, role); return p; };
      // Access can wait for an agent that has not signed in here yet; ownership and removal are for someone already here.
      const p = role === 'none' || role === 'owner' ? give(app.principals.resolve(need(a, 'with'))) : app.principals.giving(need(a, 'with'), give);
      return text(role === 'none' ? `Removed ${p.name}'s access.` : `${p.name} (${p.kind}) is now ${role}.${notHereYet(p, 'the access')}`);
    },
  },
  {
    name: 'groups', featureSet: 'docs.read', toolClass: 'notes',
    description: 'Groups you own or belong to, with their members. Share a document with a group (share_document with: "@Group") or mention one (@Group) to reach everyone in it.',
    inputSchema: { type: 'object', properties: {} },
    run(app, actor) {
      const gs = app.groups.listFor(actor);
      return text(gs.length ? gs.map((g) => `${g.sub}  “${g.name}” — ${g.you ?? 'admin view'}; owner ${app.principals.label(g.ownerSub)}; ${g.members} member${g.members === 1 ? '' : 's'}: ${app.groups.members(g.sub).map((m) => m.name).join(', ')}`).join('\n') : 'No groups yet. create_group makes one.');
    },
  },
  {
    name: 'create_group', featureSet: 'docs.share', toolClass: 'control',
    description: 'Make a group (you own it and are its first member). Add people with add_to_group; share documents or spaces with it; mention it to reach everyone in it.',
    inputSchema: { type: 'object', required: ['name'], properties: { name: S('Group name, e.g. "Research team".'), members: { type: 'array', items: S('@Name or principal id'), description: 'People to add at once.' } } },
    run(app, actor, a) {
      const g = app.groups.create(actor, need(a, 'name'));
      const notes: string[] = [];
      for (const who of Array.isArray(a.members) ? a.members : []) {
        try { const p = app.principals.giving(String(who), (p) => { app.groups.addMember(actor, g.sub, p.sub); return p; }); notes.push(awaited(p) ? `${p.name} (not signed in here yet)` : p.name); }
        catch (e) { notes.push(`${who}: ${(e as Error).message}`); }
      }
      return text(`Created group “${g.name}” (${g.sub}).${notes.length ? ` Added: ${notes.join('; ')}.` : ''} Share with it: share_document {"document": …, "with": "${g.sub}", "role": "viewer"}.`);
    },
  },
  {
    name: 'add_to_group', featureSet: 'docs.share', toolClass: 'control',
    description: 'Add a person or agent to a group you own. They gain whatever the group has been given, at once.',
    inputSchema: { type: 'object', required: ['group', 'who'], properties: { group: S('Group name or group:<id>.'), who: S('@Name or principal id. An agent that has never connected here can be added by its full id (agent:<name>@<domain>).') } },
    run(app, actor, a) {
      const g = app.principals.resolve(need(a, 'group'));
      const [p, r] = app.principals.giving(need(a, 'who'), (p) => [p, app.groups.addMember(actor, g.sub, p.sub)] as const);
      return text(`${p.name} is in “${r.name}” (${r.members} member${r.members === 1 ? '' : 's'}).${notHereYet(p, 'its place in the group')}`);
    },
  },
  {
    name: 'remove_from_group', featureSet: 'docs.share', toolClass: 'control',
    description: 'Remove a person or agent from a group you own. They lose what the group gave them, at once.',
    inputSchema: { type: 'object', required: ['group', 'who'], properties: { group: S('Group name or group:<id>.'), who: S('@Name or principal id.') } },
    run(app, actor, a) {
      const g = app.principals.resolve(need(a, 'group'));
      const p = app.principals.resolve(need(a, 'who'));
      const r = app.groups.removeMember(actor, g.sub, p.sub);
      return text(`${p.name} is no longer in “${r.name}” (${r.members} member${r.members === 1 ? '' : 's'}).`);
    },
  },
  {
    name: 'delete_group', featureSet: 'docs.share', toolClass: 'control',
    description: 'Delete a group you own. Every share made to it ends.',
    inputSchema: { type: 'object', required: ['group'], properties: { group: S('Group name or group:<id>.') } },
    run(app, actor, a) {
      const g = app.principals.resolve(need(a, 'group'));
      app.groups.remove(actor, g.sub);
      return text(`Deleted group “${g.name}”.`);
    },
  },
  {
    name: 'set_agent_access', featureSet: 'docs.share', toolClass: 'control',
    description: 'Choose who may bring agents into a document — share it with them, mention, assign or ping them (owners only). owner: only you; editors: you and editors (the default); everyone: anyone with access.',
    inputSchema: { type: 'object', required: ['document', 'by'], properties: { ...docArg, by: S('owner | editors | everyone', { enum: ['owner', 'editors', 'everyone'] }) } },
    run(app, actor, a) {
      app.docs.setAgentsBy(need(a, 'document'), actor, a.by);
      return text(`Agents can now be brought in by ${a.by === 'owner' ? 'the owner only' : a.by === 'editors' ? 'the owner and editors' : 'everyone with access'}.`);
    },
  },
  {
    name: 'create_link', featureSet: 'docs.share', toolClass: 'control',
    description: 'Make a share link for a document. who: "anyone" — works without signing in (visitors appear as guests; owners only); "group" — members of one of your groups, signed in (editors may make these); "members" — any Archipelago sign-in (legacy). Links grant viewer, commenter or editor; revoke_link ends one for everyone who used it.',
    inputSchema: { type: 'object', required: ['document', 'role', 'who'], properties: {
      ...docArg,
      role: S('What the link lets people do.', { enum: ['viewer', 'commenter', 'editor'] }),
      who: S('anyone (no sign-in needed), group (members of one of your groups), or members (any Archipelago sign-in; legacy).', { enum: ['anyone', 'group', 'members'] }),
      group: S('With who: "group" — the group’s name or id. You must belong to it.'),
      label: S('Optional note to remember what the link is for, e.g. "for the reading group".'),
      expires_in_days: { type: 'number', minimum: 0.05, maximum: 365, description: 'Optional; the link stops working after this many days.' },
    } },
    run(app, actor, a) {
      let groupSub: string | null = null;
      if (a.who === 'group') {
        const g = a.group ? app.principals.resolve(String(a.group)) : null;
        if (!g || g.kind !== 'group') throw new Fault(400, 'With who: "group", give a group you belong to (its name or id; see groups).');
        groupSub = g.sub;
      }
      const l = app.docs.createLink(need(a, 'document'), actor, { role: roleArg(a.role) as Role, audience: a.who, groupSub, label: a.label ?? null, expiresInDays: a.expires_in_days ?? null });
      return text(`Link ${l.id}: ${linkUrl(app, l.key)}\n${linkLine(app, l)}`);
    },
  },
  {
    name: 'revoke_link', featureSet: 'docs.share', toolClass: 'control',
    description: 'Turn off a share link (by its id or URL). Everyone who came in through it loses that access at once.',
    inputSchema: { type: 'object', required: ['link'], properties: { link: S('Link id (from list_access) or the link URL.') } },
    run(app, actor, a) {
      const l = app.docs.revokeLink(need(a, 'link'), actor);
      return text(`Revoked link ${l.id} (${l.audience === 'anyone' ? 'anyone' : 'members'} as ${l.role}); ${l.holders} ${l.holders === 1 ? 'person' : 'people'} had opened it.`);
    },
  },

  // ------------------------------------------------------------------ docs.watch
  {
    name: 'watch', featureSet: 'docs.watch', toolClass: 'control',
    description: [
      'Set your own wake gates for a document, or for all documents with document: "*". Each kind of activity is wake (deliver and wake you), quiet (deliver into your context without waking you) or off.',
      'Edits arrive as a diff of what others changed since you last looked (never your own edits), rendered when you are about to see it. A first watch without options means edits: quiet, comments: wake, from: humans.',
      'Gates that keep an edit from waking you (it is then delivered quietly): from (whose activity counts), min_chars, sections, keywords, cooldown_seconds, quiet_until. settle_seconds waits for typing to pause.',
      '@mentions and assignments always reach you (mentions: wake|quiet); replies in your threads follow replies.',
    ].join('\n'),
    inputSchema: { type: 'object', required: ['document'], properties: {
      document: S('Document id, or "*" for your defaults across all documents.'),
      edits: { ...LEVEL, description: 'Others\' edits to the text.' },
      comments: { ...LEVEL, description: 'Comment activity not addressed to you.' },
      mentions: { type: 'string', enum: ['wake', 'quiet'], description: '@mentions and assignments.' },
      replies: { ...LEVEL, description: 'Replies in threads you started or joined.' },
      shares: { ...LEVEL, description: 'Documents shared with you (document "*").' },
      from: { description: 'anyone | humans | agents | list of names/ids. Others\' activity is quiet.', anyOf: [{ type: 'string', enum: ['anyone', 'humans', 'agents'] }, { type: 'array', items: { type: 'string' } }] },
      guests: { ...LEVEL, description: 'Activity by guests (people who opened an "anyone with the link" link without signing in). quiet (default): delivered, never wakes you; wake: counts as human for from; off: never delivered on its own.' },
      min_chars: { type: 'integer', minimum: 0, description: 'Edits smaller than this stay quiet.' },
      sections: { type: 'array', items: { type: 'string' }, description: 'Only edits under these headings wake you.' },
      keywords: { type: 'array', items: { type: 'string' }, description: 'Only edits whose inserted text contains one of these words/phrases (case-insensitive) wake you. [] clears.' },
      settle_seconds: { type: 'number', minimum: 0, maximum: 3600, description: 'Quiet period before notifying (default 10).' },
      cooldown_seconds: { type: 'number', minimum: 0, maximum: 86400, description: 'After an edit wake, stay quiet for this long.' },
      quiet_until: { type: ['string', 'null'], description: 'ISO time; nothing wakes you before it. null clears.' },
    } },
    run(app, actor, a) {
      const id = need(a, 'document');
      if (id !== '*') app.docs.require(id, actor, 'viewer');
      const { document: _d, ...patch } = a;
      const eff = app.attention.setWatch(actor.sub, id, patch, { preset: true });
      if (id !== '*' && !app.attention.baseline(actor.sub, id)) app.attention.markRead(actor.sub, id, { comments: true });
      return text(`${id === '*' ? 'Your defaults for all documents' : `Watching ${id}`}: ${describeSettings(eff)}.`);
    },
  },
  {
    name: 'unwatch', featureSet: 'docs.watch', toolClass: 'control',
    description: 'Stop watching a document (mentions and replies still reach you per your defaults). document: "*" resets your defaults.',
    inputSchema: { type: 'object', required: ['document'], properties: { document: S('Document id or "*".') } },
    run(app, actor, a) {
      const removed = app.attention.unwatch(actor.sub, need(a, 'document'));
      return text(removed ? `Stopped watching ${a.document}. Effective now: ${describeSettings(app.attention.settings(actor.sub, a.document))}.` : `You were not watching ${a.document}.`);
    },
  },
  {
    name: 'list_watches', featureSet: 'docs.watch', toolClass: 'control',
    description: 'Your wake gates: defaults ("*") and each watched document\'s effective settings.',
    inputSchema: { type: 'object', properties: {} },
    run(app, actor) {
      const ws = app.attention.watches(actor.sub);
      const star = app.attention.settings(actor.sub, '*');
      const lines = [`Defaults (*): ${describeSettings(star)}`];
      for (const w of ws.filter((x) => x.docId !== '*')) {
        const d = app.docs.role(w.docId, actor) ? app.docs.get(w.docId) : null;
        lines.push(`${w.docId}  ${d ? `“${d.title}”` : '(no access)'}: ${describeSettings(app.attention.settings(actor.sub, w.docId))}`);
      }
      if (ws.filter((x) => x.docId !== '*').length === 0) lines.push(`No documents watched. watch {"document": "<id>"} starts with ${JSON.stringify(WATCH_PRESET)}.`);
      void BASE_SETTINGS;
      return text(lines.join('\n'));
    },
  },

  // ------------------------------------------------------------------ nodes: sections, mounts, navigation trees
  {
    name: 'tree', featureSet: 'docs.read', toolClass: 'notes',
    description: 'The structure around a document: the nodes it mounts (sections and documents, recursively, with ids), and the navigation trees it is placed in. Without a document: the navigation trees you can open.',
    inputSchema: { type: 'object', properties: { document: docArg.document, navigation: S('A tree root id: show that navigation tree (pages placed under it).') } },
    run(app, actor, a) {
      if (a.navigation) {
        const v = app.trees.view(String(a.navigation), actor);
        const byId = new Map(v.nodes.map((n) => [n.id, n]));
        const lines = [`Tree “${v.title}” (${v.root}) — you are ${v.role}`];
        const walk = (parent: string, depth: number, seen: Set<string>) => {
          for (const p of v.placements.filter((x) => x.parent === parent)) {
            const n = byId.get(p.child);
            if (!n) continue;
            lines.push(`${'  '.repeat(depth)}- ${n.title || '(section)'} (${n.id})${p.derived ? '' : ' [placed]'}${n.space ? ' [space]' : ''}`);
            if (!seen.has(p.child)) { seen.add(p.child); walk(p.child, depth + 1, seen); }
          }
        };
        walk(v.root, 1, new Set([v.root]));
        if (lines.length === 1) lines.push('  (no pages placed yet; place_page adds one, and documents mounted inside placed pages are added by themselves)');
        return text(lines.join('\n'));
      }
      if (!a.document) {
        const roots = app.trees.roots(actor);
        return text(roots.length ? `Navigation trees you can open:\n${roots.map((r) => `  ${r.root}  “${r.title}” — you: ${r.role}`).join('\n')}\ntree {"navigation": "<root id>"} shows one.` : 'No navigation trees yet. create_tree makes a document the root of one.');
      }
      const id = need(a, 'document');
      app.docs.require(id, actor, 'viewer');
      const t = app.nodes.tree(id, actor);
      const lines = t.nodes.map((n) => `${'  '.repeat(n.depth)}${n.depth ? '- ' : ''}${n.title ? `“${n.title}”` : '(section)'} (${n.id}${n.type !== 'markdown' ? `, ${n.type}` : ''}; ${n.chars} chars)`);
      if (t.cycles.length) lines.push(`(cycles left out: ${t.cycles.join(', ')})`);
      const paths = app.trees.pathsOf(id, actor);
      if (paths.length) lines.push('In navigation trees:', ...paths.map((p) => `  ${p.title} (${p.tree}): ${p.path.map((x) => x.title || '(section)').join(' › ')}`));
      const parents = app.nodes.parentsOf(id).filter((p) => app.docs.role(p, actor));
      if (parents.length) lines.push(`Mounted in: ${parents.map((p) => `${app.docs.get(p)?.title || '(section)'} (${p})`).join(', ')}`);
      return text(lines.join('\n'));
    },
  },
  {
    name: 'split_section', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Cut a document at a point: everything after it becomes a new section (a nameless node) mounted there. Comments on the moved text follow it. Give the split point as the exact text that should START the new section (or a line number). Name the section to make it a document in its own right.',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg, at_text: S('Exact text that will start the new section (must occur once; use occurrence otherwise).'), occurrence: { type: 'integer', minimum: 1 }, at_line: { type: 'integer', minimum: 1, description: 'Line number that starts the new section (1-based, this node\'s own text).' }, title: S('A name: makes the new node a document, not just a section.') } },
    run(app, actor, a) {
      const id = need(a, 'document');
      app.docs.require(id, actor, 'editor');
      const t = app.docs.text(id);
      let at: number;
      if (typeof a.at_text === 'string' && a.at_text) {
        const hits: number[] = []; let i = -1; while ((i = t.indexOf(a.at_text, i + 1)) >= 0) hits.push(i);
        if (!hits.length) throw new Fault(404, 'at_text not found in this node\'s own text (re-read with sections: "markers").');
        if (hits.length > 1 && !a.occurrence) throw new Fault(409, `at_text occurs ${hits.length} times; pass occurrence.`);
        at = hits[(a.occurrence ?? 1) - 1];
        if (at === undefined) throw new Fault(400, `occurrence must be 1–${hits.length}.`);
      } else if (Number.isInteger(a.at_line)) {
        const starts = lineStarts(t);
        if (a.at_line < 1 || a.at_line > starts.length) throw new Fault(400, `at_line must be 1–${starts.length}.`);
        at = starts[a.at_line - 1];
      } else throw new Fault(400, 'Give at_text or at_line.');
      const child = app.nodes.split(id, { ...actor, via: 'mcpl' }, at, { title: typeof a.title === 'string' ? a.title : undefined });
      return text(`Split: the text from there on is now ${child.title ? `document “${child.title}”` : 'section'} ${child.id}, mounted in ${id} at the cut. Edit it with edit_document {"document": "${child.id}"}.`);
    },
  },
  {
    name: 'merge_section', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Inline a mounted section back into its parent: its text replaces the mount line. If the section is mounted elsewhere too, it is copied in and stays a node; otherwise its comments move into the parent and it is left unmounted.',
    inputSchema: { type: 'object', required: ['document', 'section'], properties: { ...docArg, section: S('The mounted node\'s id.') } },
    run(app, actor, a) {
      const id = need(a, 'document'), child = need(a, 'section');
      const r = app.nodes.merge(id, child, { ...actor, via: 'mcpl' });
      return text(r.copied ? `Copied ${child} into ${id}; it is still mounted elsewhere.` : `Merged ${child} into ${id}; its comments came along and it is no longer mounted anywhere.`);
    },
  },
  {
    name: 'mount_section', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Mount a node (a section or another document you can read) inside a document: a {{node:<id>}} line is added at the end (or at a given line). The same node can be mounted in several documents; it is one text everywhere. Typing the line yourself with edit_document does the same.',
    inputSchema: { type: 'object', required: ['document', 'node'], properties: { ...docArg, node: S('Id of the node to mount.'), at_line: { type: 'integer', minimum: 1, description: 'Put the mount line before this line (default: at the end).' } } },
    run(app, actor, a) {
      const id = need(a, 'document'), child = need(a, 'node');
      let at: number | undefined;
      if (Number.isInteger(a.at_line)) { const starts = lineStarts(app.docs.text(id)); at = starts[Math.min(starts.length, Math.max(1, a.at_line)) - 1]; }
      app.nodes.mount(id, child, { ...actor, via: 'mcpl' }, { at });
      return text(`Mounted ${child} in ${id}.`);
    },
  },
  {
    name: 'unmount_section', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Remove a node\'s mount line(s) from a document. The node keeps existing (mounted elsewhere, or as an orphan).',
    inputSchema: { type: 'object', required: ['document', 'node'], properties: { ...docArg, node: S('Id of the mounted node.') } },
    run(app, actor, a) {
      const id = need(a, 'document'), child = need(a, 'node');
      const n = app.nodes.unmount(id, child, { ...actor, via: 'mcpl' });
      return text(n ? `Removed ${n} mount line${n === 1 ? '' : 's'} of ${child} from ${id}.` : `${child} was not mounted in ${id}.`);
    },
  },
  {
    name: 'create_section', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Add a new section (a nameless node) to a document, mounted at the end, with optional content. Name it to make it a document as well.',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg, content: S('Initial text.'), title: S('A name (optional): the node is then a document too).'), type: S('markdown (default), latex or text.', { enum: ['markdown', 'latex', 'text'] }) } },
    run(app, actor, a) {
      const id = need(a, 'document');
      const d = app.nodes.createSection(id, { ...actor, via: 'mcpl' }, { content: typeof a.content === 'string' ? a.content : '', title: typeof a.title === 'string' ? a.title : '', type: typeof a.type === 'string' ? a.type : undefined });
      return text(`Created ${d.title ? `“${d.title}”` : 'a section'} (${d.id}) mounted at the end of ${id}.`);
    },
  },
  {
    name: 'create_tree', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Make a document the root of a navigation tree (a Notion-style page tree). Documents mounted inside it become its subpages by themselves; place_page adds others.',
    inputSchema: { type: 'object', required: ['document'], properties: { ...docArg } },
    run(app, actor, a) {
      const v = app.trees.create(need(a, 'document'), actor);
      return text(`“${v.title}” (${v.root}) is a tree root with ${v.placements.length} page${v.placements.length === 1 ? '' : 's'} under it. tree {"navigation": "${v.root}"} shows it.`);
    },
  },
  {
    name: 'place_page', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Place a document under another page in a navigation tree (no change to any text; it appears in the nav and in the parent\'s Subpages footer). Needs editor access to the parent page and editor access to the document itself (placing shares it with the tree).',
    inputSchema: { type: 'object', required: ['tree', 'parent', 'document'], properties: { tree: S('Tree root id.'), parent: S('Page to place it under (the root, or any page in the tree).'), ...docArg } },
    run(app, actor, a) {
      const ok = app.trees.place(need(a, 'tree'), need(a, 'parent'), need(a, 'document'), actor);
      if (!ok) throw new Fault(409, 'That would place a page inside itself.');
      return text(`Placed ${a.document} under ${a.parent} in tree ${a.tree}.`);
    },
  },
  {
    name: 'unplace_page', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Remove a page from a navigation tree (under one parent). The page keeps existing and is not re-added automatically.',
    inputSchema: { type: 'object', required: ['tree', 'parent', 'document'], properties: { tree: S('Tree root id.'), parent: S('The parent page.'), ...docArg } },
    run(app, actor, a) { app.trees.unplace(need(a, 'tree'), need(a, 'parent'), need(a, 'document'), actor); return text(`Removed ${a.document} from under ${a.parent} in tree ${a.tree}.`); },
  },
  {
    name: 'move_page', featureSet: 'docs.write', toolClass: 'notes',
    description: 'Move a page in a navigation tree: up or down among its siblings (direction), or under another parent (to, with an optional position index).',
    inputSchema: { type: 'object', required: ['tree', 'parent', 'document'], properties: { tree: S('Tree root id.'), parent: S('The page it is under now.'), ...docArg, direction: S('up or down (reorder among siblings)', { enum: ['up', 'down'] }), to: S('New parent page (the root, or any page in the tree).'), index: { type: 'integer', minimum: 0, description: 'Position under the new parent (default: last).' } } },
    run(app, actor, a) {
      if (typeof a.to === 'string' && a.to) { app.trees.reparent(need(a, 'tree'), need(a, 'document'), need(a, 'parent'), a.to, actor, Number.isInteger(a.index) ? a.index : null); return text(`Moved ${a.document} under ${a.to}.`); }
      if (a.direction !== 'up' && a.direction !== 'down') throw new Fault(400, 'Give direction (up/down) or to (a new parent).');
      app.trees.move(need(a, 'tree'), need(a, 'parent'), need(a, 'document'), actor, a.direction === 'up' ? -1 : 1); return text(`Moved ${a.document} ${a.direction}.`);
    },
  },
];

export const TOOL_INDEX = new Map(TOOLS.map((t) => [t.name, t]));

/** Run a tool by name for an actor; faults become isError results. */
export async function runTool(app: App, actor: Actor, name: string, args: unknown): Promise<ToolResult> {
  const tool = TOOL_INDEX.get(name);
  if (!tool) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}.` }] };
  try {
    const a = (args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {}) as Record<string, any>;
    normalizeDocumentArg(app, actor, a);
    return await tool.run(app, actor, a);
  } catch (e) {
    if (e instanceof Fault) return { isError: true, content: [{ type: 'text', text: e.message }] };
    console.error(`[tools] ${name} failed:`, e);
    return { isError: true, content: [{ type: 'text', text: `${name} failed because of an internal error. Try again, or report it.` }] };
  }
}

export { atLeast };
