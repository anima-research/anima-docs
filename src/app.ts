// Service container: everything a request handler or MCPL session needs.

import { join } from 'node:path';
import type { KeyObject } from 'node:crypto';
import { openDatabase, type DB } from './db.js';
import { Principals } from './principals.js';
import { Documents } from './documents.js';
import { Comments } from './comments.js';
import { Media } from './media.js';
import { DocFiles, PageKeys } from './files.js';
import { GitRepos } from './gitrepo.js';
import { PdfText } from './pdftext.js';
import { EVERYONE_GROUP, Groups } from './groups.js';
import { Attention } from './attention.js';
import { History, type HistoryOptions } from './history.js';
import { Nodes } from './nodes.js';
import { Trees } from './trees.js';
import { Wiki } from './wiki.js';
import { Sheets } from './sheets.js';
import { Charts } from './charts.js';
import { DevIssuer, JtiCache, publicKeyFromString, verifyAid1, type Identity } from './auth.js';
import type { Config } from './config.js';

export interface App {
  config: Config;
  db: DB;
  principals: Principals;
  docs: Documents;
  comments: Comments;
  media: Media;
  files: DocFiles;
  /** Every file collection as a git repository: history, clone, push. */
  git: GitRepos;
  /** The text of stored PDFs, for agents. */
  pdf: PdfText;
  pageKeys: PageKeys;
  /** Spreadsheets: what agents read and change, and the Excel file. */
  sheets: Sheets;
  /** Charts: where their data may come from, and charts as pictures for published pages. */
  charts: Charts;
  groups: Groups;
  attention: Attention;
  history: History;
  nodes: Nodes;
  trees: Trees;
  wiki: Wiki;
  issuers: Map<string, KeyObject>;
  devIssuer: DevIssuer | null;
  jti: JtiCache;
  verify(token: string): Identity;
  close(): void;
}

export function createApp(config: Config, issuers: Map<string, KeyObject>, opts: { attentionLog?: (m: string) => void; commentSettleMs?: number; suggestSettleMs?: number; history?: HistoryOptions; gitSettleMs?: number } = {}): App {
  const db = openDatabase(config.dataDir === ':memory:' ? ':memory:' : join(config.dataDir, 'docs.db'));
  const homeIssuer = config.devIssuer ?? config.issuers[0]?.domain ?? 'id.animalabs.ai';
  const everyoneGroup = config.everyoneGroup ? EVERYONE_GROUP : null;
  const principals = new Principals(db, { admins: config.admins, homeIssuer, everyoneGroup });
  const docs = new Documents(db, principals, { defaultAccess: config.defaultAccess, everyoneGroup });
  const comments = new Comments(db, docs, principals);
  const groups = new Groups(db, principals);
  if (config.everyoneGroup) groups.ensureEveryone(config.everyoneGroup, config.admins[0] ?? null);
  comments.membersOf = (g) => groups.memberSubs(g);
  groups.agentGuard = (actor, g) => {
    for (const r of db.prepare('SELECT doc_id FROM doc_acl WHERE sub = ?').all(g) as { doc_id: string }[]) {
      const why = docs.agentBarrier(r.doc_id, actor);
      if (why) return `This group has documents shared with it. ${why}`;
    }
    return null;
  };
  const media = new Media(db, config.dataDir === ':memory:' ? join(process.cwd(), 'data') : config.dataDir);
  const files = new DocFiles(db, media);
  const git = new GitRepos(db, media, files, (sub) => principals.label(sub), { dataDir: config.dataDir === ':memory:' ? join(process.cwd(), 'data') : config.dataDir, host: new URL(config.origin).hostname, maxBytes: config.uploadMaxBytes, settleMs: opts.gitSettleMs, requiredScopes: config.requiredScopes, passwordDays: config.sessionMaxDays });
  files.onChange = (docId, by) => git.changed(docId, by);
  files.onMoved = (docId, moves) => comments.filesMoved(docId, moves);
  const pdf = new PdfText(config.dataDir === ':memory:' ? join(process.cwd(), 'data') : config.dataDir);
  const pageKeys = new PageKeys(config.dataDir === ':memory:' ? null : config.dataDir);
  const sheets = new Sheets(docs);
  const attention = new Attention(db, docs, comments, principals, { log: opts.attentionLog, commentSettleMs: opts.commentSettleMs, suggestSettleMs: opts.suggestSettleMs });
  const history = new History(db, docs, principals, opts.history ?? config.history);
  const nodes = new Nodes(db, docs);
  nodes.attachComments(comments);
  const trees = new Trees(db, docs, nodes);
  const charts = new Charts(db, docs, sheets, nodes, () => config.origin);
  const partial = { config, db, principals, docs, comments, media, files, git, pdf, pageKeys, sheets, charts, groups, attention, history, nodes, trees } as unknown as App;
  const wiki = new Wiki(partial);
  let devIssuer: DevIssuer | null = null;
  if (config.devIssuer) {
    devIssuer = new DevIssuer(config.devIssuer, config.dataDir === ':memory:' ? join(process.cwd(), 'data') : config.dataDir);
    issuers.set(config.devIssuer, publicKeyFromString(devIssuer.publicKey));
  }
  const verifierOpts = { audience: config.audience, issuers, requiredScopes: config.requiredScopes };
  // Housekeeping: unload idle documents (gc is off, so loaded docs carry history), prune old state.
  let lastHistoryPrune = 0;
  const maintenance = setInterval(() => {
    try {
      docs.sweep();
      attention.prune();
      db.prepare('DELETE FROM used_jti WHERE expires_at < ?').run(Date.now());
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
      pruneLinksAndGuests(db);
      if (Date.now() - lastHistoryPrune > 3600_000) { lastHistoryPrune = Date.now(); history.prune(); }
    } catch (e) { console.error('[maintenance]', (e as Error).message); }
  }, 5 * 60_000);
  maintenance.unref();
  return {
    config, db, principals, docs, comments, media, files, git, pdf, pageKeys, sheets, charts, groups, attention, history, nodes, trees, wiki, issuers, devIssuer,
    jti: new JtiCache(),
    verify: (token: string) => verifyAid1(token, verifierOpts),
    close() { clearInterval(maintenance); sheets.close(); git.close(); history.shutdown(); attention.close(); db.close(); },
  };
}

/**
 * Holders of links that ended over a week ago, and guests who left no trace
 * (no session, no writing, no comment activity) for a month, are forgotten.
 */
export function pruneLinksAndGuests(db: DB, now = Date.now()) {
  const week = now - 7 * 86400_000, month = now - 30 * 86400_000;
  db.prepare(`DELETE FROM link_holders WHERE link_id IN (SELECT id FROM doc_links
    WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (expires_at IS NOT NULL AND expires_at < ?))`).run(week, week);
  db.prepare(`DELETE FROM principals WHERE kind = 'guest' AND last_seen < ?
    AND sub NOT IN (SELECT sub FROM sessions) AND sub NOT IN (SELECT author_sub FROM comments)
    AND sub NOT IN (SELECT actor_sub FROM comment_events) AND sub NOT IN (SELECT sub FROM yclients)
    AND sub NOT IN (SELECT sub FROM doc_deletions) AND sub NOT IN (SELECT sub FROM doc_activity)`).run(month);
  db.prepare(`DELETE FROM link_holders WHERE sub LIKE 'guest:%' AND sub NOT IN (SELECT sub FROM principals)`).run();
}
