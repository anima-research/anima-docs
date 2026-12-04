// Edge-case & seeded property tests for src/sheetcalc.ts and src/nodes.ts.
// Runs directly under Node >=22/26 (`node --test test/sheetcalc-nodes-edge.test.ts`),
// using real third-party deps when installed and lightweight in-memory shims
// (backed by node:sqlite) in dependency-free environments.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import module from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// Deterministic PRNG (Mulberry32) for reproducible property tests.
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Check whether optional external packages are present; if not, install minimal
// in-process hooks so the real src/sheetcalc.ts and src/nodes.ts run unmodified.
let hasRealDeps = true;
try {
  await import('hyperformula');
  await import('fractional-indexing');
} catch {
  hasRealDeps = false;
}

if (!hasRealDeps && typeof (module as any).registerHooks === 'function') {
  const hfSource = `
    export class DetailedCellError {
      constructor(type, value) { this.type = type; this.value = value; }
      toString() { return this.value; }
    }
    function colToIdx(s) {
      let n = 0;
      for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
      return n - 1;
    }
    const KNOWN_FNS = new Set(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'IF']);
    export class HyperFormula {
      constructor(sheets, config) {
        this._names = Object.keys(sheets);
        this._grids = this._names.map((k) => sheets[k].map((r) => r.slice()));
        this._config = config || {};
      }
      static buildFromSheets(sheets, config) { return new HyperFormula(sheets, config); }
      destroy() {}
      batch(fn) { fn(); }
      getSheetId(name) { const i = this._names.indexOf(name); return i < 0 ? undefined : i; }
      setCellContents({ sheet, row, col }, val) {
        const g = this._grids[sheet];
        while (g.length <= row) g.push([]);
        g[row][col] = val;
      }
      numberToDateTime(n) {
        const whole = Math.floor(n);
        const frac = n - whole;
        const ms = Date.UTC(1899, 11, 30) + whole * 86400000;
        const d = new Date(ms);
        const secs = Math.round(frac * 86400);
        return {
          year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
          hours: Math.floor(secs / 3600) % 24, minutes: Math.floor((secs % 3600) / 60), seconds: secs % 60,
        };
      }
      getCellValueDetailedType({ sheet, row, col }) {
        const raw = this._grids[sheet]?.[row]?.[col];
        if (typeof raw === 'string' && raw.endsWith('%') && Number.isFinite(Number(raw.slice(0, -1)))) return 'NUMBER_PERCENT';
        return 'NUMBER_RAW';
      }
      getCellValueFormat() { return '$'; }
      getCellValue(addr) { return this._evalCell(addr.sheet, addr.row, addr.col, new Set()); }
      _evalCell(sheet, row, col, visiting) {
        const key = sheet + ':' + row + ':' + col;
        if (visiting.has(key)) return new DetailedCellError('CYCLE', '#CYCLE!');
        const raw = this._grids[sheet]?.[row]?.[col];
        if (raw === null || raw === undefined || raw === '') return null;
        if (typeof raw === 'number' || typeof raw === 'boolean') return raw;
        const s = String(raw).trim();
        if (!s.startsWith('=')) {
          if (s.toUpperCase() === 'TRUE') return true;
          if (s.toUpperCase() === 'FALSE') return false;
          if (s.endsWith('%') && s.length > 1 && Number.isFinite(Number(s.slice(0, -1)))) return Number(s.slice(0, -1)) / 100;
          if (s !== '' && Number.isFinite(Number(s))) return Number(s);
          return s;
        }
        visiting.add(key);
        try { return this._evalExpr(sheet, s.slice(1).trim(), visiting); }
        finally { visiting.delete(key); }
      }
      _evalRange(sheet, spec, visiting) {
        const parts = spec.split(':');
        if (parts.length !== 2) return [new DetailedCellError('REF', '#REF!')];
        const m1 = /^\\$?([A-Za-z]+)\\$?(\\d+)$/.exec(parts[0].trim());
        const m2 = /^\\$?([A-Za-z]+)\\$?(\\d+)$/.exec(parts[1].trim());
        if (!m1 || !m2) return [new DetailedCellError('REF', '#REF!')];
        const c1 = colToIdx(m1[1]), r1 = Number(m1[2]) - 1;
        const c2 = colToIdx(m2[1]), r2 = Number(m2[2]) - 1;
        const vals = [];
        for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) {
          for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) {
            vals.push(this._evalCell(sheet, r, c, visiting));
          }
        }
        return vals;
      }
      _splitArgs(s) {
        const out = []; let cur = ''; let depth = 0;
        for (const ch of s) {
          if (ch === '(') depth++;
          else if (ch === ')') depth--;
          if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; }
          else cur += ch;
        }
        if (cur.trim()) out.push(cur.trim());
        return out;
      }
      _evalExpr(sheet, expr, visiting) {
        if (!expr) return null;
        if (expr === '#REF!') return new DetailedCellError('REF', '#REF!');
        // Strip outer parens
        if (expr.startsWith('(') && expr.endsWith(')')) {
          let d = 0, wraps = true;
          for (let i = 0; i < expr.length; i++) {
            if (expr[i] === '(') d++;
            else if (expr[i] === ')') d--;
            if (d === 0 && i < expr.length - 1) { wraps = false; break; }
          }
          if (wraps) return this._evalExpr(sheet, expr.slice(1, -1).trim(), visiting);
        }
        // Binary + / - at depth 0 (right-to-left)
        let depth = 0;
        for (let i = expr.length - 1; i > 0; i--) {
          const ch = expr[i];
          if (ch === ')') depth++;
          else if (ch === '(') depth--;
          else if (depth === 0 && (ch === '+' || ch === '-')) {
            const left = this._evalExpr(sheet, expr.slice(0, i).trim(), visiting);
            if (left instanceof DetailedCellError) return left;
            const right = this._evalExpr(sheet, expr.slice(i + 1).trim(), visiting);
            if (right instanceof DetailedCellError) return right;
            const l = Number(left ?? 0), r = Number(right ?? 0);
            return ch === '+' ? l + r : l - r;
          }
        }
        // Binary * / / at depth 0
        depth = 0;
        for (let i = expr.length - 1; i > 0; i--) {
          const ch = expr[i];
          if (ch === ')') depth++;
          else if (ch === '(') depth--;
          else if (depth === 0 && (ch === '*' || ch === '/')) {
            const left = this._evalExpr(sheet, expr.slice(0, i).trim(), visiting);
            if (left instanceof DetailedCellError) return left;
            const right = this._evalExpr(sheet, expr.slice(i + 1).trim(), visiting);
            if (right instanceof DetailedCellError) return right;
            const l = Number(left ?? 0), r = Number(right ?? 0);
            if (ch === '/') return r === 0 ? new DetailedCellError('DIV_BY_ZERO', '#DIV/0!') : l / r;
            return l * r;
          }
        }
        // Function call
        const fn = /^([A-Za-z_][A-Za-z0-9_]*)\\(([\\s\\S]*)\\)$/.exec(expr);
        if (fn) {
          const name = fn[1].toUpperCase();
          if (!KNOWN_FNS.has(name)) return new DetailedCellError('NAME', '#NAME?');
          const args = this._splitArgs(fn[2]);
          const flat = [];
          for (const a of args) {
            if (a.includes(':') && !a.includes('(')) flat.push(...this._evalRange(sheet, a, visiting));
            else flat.push(this._evalExpr(sheet, a, visiting));
          }
          for (const v of flat) if (v instanceof DetailedCellError) return v;
          const nums = flat.filter((v) => typeof v === 'number');
          if (name === 'SUM') return nums.reduce((a, b) => a + b, 0);
          if (name === 'AVERAGE') return nums.length === 0 ? new DetailedCellError('DIV_BY_ZERO', '#DIV/0!') : nums.reduce((a, b) => a + b, 0) / nums.length;
          if (name === 'MIN') return nums.length ? Math.min(...nums) : 0;
          if (name === 'MAX') return nums.length ? Math.max(...nums) : 0;
          if (name === 'COUNT') return nums.length;
          if (name === 'COUNTA') return flat.filter((v) => v !== null && v !== '').length;
        }
        // Single cell ref
        const cell = /^\\$?([A-Za-z]+)\\$?(\\d+)$/.exec(expr);
        if (cell) return this._evalCell(sheet, Number(cell[2]) - 1, colToIdx(cell[1]), visiting);
        if (Number.isFinite(Number(expr))) return Number(expr);
        return new DetailedCellError('NAME', '#NAME?');
      }
    }
  `;
  const fiSource = `
    let seq = 0;
    export function generateNKeysBetween(a, b, n) {
      return Array.from({ length: n }, () => 'k' + String(++seq).padStart(6, '0'));
    }
  `;
  const docsSource = `
    export const ROLES = ['viewer', 'commenter', 'editor', 'owner'];
    export const atLeast = (have, need) => !!have && ROLES.indexOf(have) >= ROLES.indexOf(need);
    export class Documents {}
  `;
  const authSource = `
    export class Fault extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
  `;
  const virtuals: Record<string, string> = {
    hyperformula: hfSource,
    'fractional-indexing': fiSource,
  };
  (module as any).registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
      if (specifier in virtuals) return { url: `virtual:${specifier}`, shortCircuit: true };
      if (specifier === './documents.js' && context.parentURL?.endsWith('/src/nodes.ts')) {
        return { url: 'virtual:documents', shortCircuit: true };
      }
      if (specifier === './auth.js' && context.parentURL?.endsWith('/src/nodes.ts')) {
        return { url: 'virtual:auth', shortCircuit: true };
      }
      if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
        try { return nextResolve(specifier, context); }
        catch { return nextResolve(specifier.slice(0, -3) + '.ts', context); }
      }
      return nextResolve(specifier, context);
    },
    load(url: string, context: any, nextLoad: any) {
      if (url === 'virtual:hyperformula') return { format: 'module', source: hfSource, shortCircuit: true };
      if (url === 'virtual:fractional-indexing') return { format: 'module', source: fiSource, shortCircuit: true };
      if (url === 'virtual:documents') return { format: 'module', source: docsSource, shortCircuit: true };
      if (url === 'virtual:auth') return { format: 'module', source: authSource, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
}

const { Calc, formatNumber, sortOrder, rangeValues } = await import('../src/sheetcalc.ts');
const { readBook } = await import('../src/sheet.ts');
const { Nodes, marker, scanMounts } = await import('../src/nodes.ts');

// Build a lightweight in-memory Store compatible with readBook / Calc.
function makeBook(grid: string[][], fmts: Record<string, string> = {}) {
  const maps: Record<string, Map<string, unknown>> = {
    sheets: new Map([['s1', 'a0']]),
    names: new Map([['s1', 'Sheet1']]),
    rows: new Map(),
    cols: new Map(),
    cells: new Map(),
    fmt: new Map(),
    widths: new Map(),
    charts: new Map(),
  };
  const nRows = Math.max(grid.length, 1);
  const nCols = Math.max(...grid.map((r) => r.length), 1);
  for (let r = 0; r < nRows; r++) maps.rows.set(`s1:r${r}`, `r${String(r).padStart(4, '0')}`);
  for (let c = 0; c < nCols; c++) maps.cols.set(`s1:c${c}`, `c${String(c).padStart(4, '0')}`);
  for (let r = 0; r < grid.length; r++) {
    for (let c = 0; c < grid[r].length; c++) {
      if (grid[r][c] !== '') maps.cells.set(`s1:r${r}:c${c}`, grid[r][c]);
    }
  }
  for (const [k, v] of Object.entries(fmts)) maps.fmt.set(k, v);
  const store = {
    get: (m: string, k: string) => maps[m].get(k),
    entries: (m: string) => maps[m].entries(),
  };
  return readBook(store as any);
}

// ---------------------------------------------------------------------------
// 1. sheetcalc.ts unit & seeded property tests
// ---------------------------------------------------------------------------

test('sheetcalc: circular reference cycles, division by zero, unknown functions, nested ranges', () => {
  const b = makeBook([
    ['=A1', '=B1', '=C1'],                 // A1 self-cycle; B1, C1 self-cycles
    ['=B2', '=A2', '=D2'],                 // A2 <-> B2 2-cycle; C2 -> D2
    ['=B3', '=C3', '=A3'],                 // 3-cycle A3 -> B3 -> C3 -> A3
    ['=1/0', '=10/C4', '0'],               // #DIV/0! direct and via zero cell
    ['=UNKNOWN_FUNC(1, 2)', '10', '20'],   // #NAME? unknown function
    ['30', '40', '=SUM(B5:C5, A6:B6)'],    // nested multi-range SUM = 10+20+30+40 = 100
    ['=SUM(A6:B6)/0', '=SUM(B5:C5)+SUM(A6:B6)', '=AVERAGE(B5:C5)'],
  ]);
  const calc = new Calc(b);
  const s = b.sheets[0];
  try {
    // Self, 2-cycle, and 3-cycle all report #CYCLE! as kind 'error'
    for (const [r, c] of [[0, 0], [1, 0], [1, 1], [2, 0], [2, 1], [2, 2]]) {
      const shown = calc.shown(s, r, c);
      assert.equal(shown.kind, 'error', `cell (${r},${c}) must be error`);
      assert.equal(shown.text, '#CYCLE!', `cell (${r},${c}) must report #CYCLE!`);
    }
    // Division by zero
    assert.deepEqual(calc.shown(s, 3, 0), { text: '#DIV/0!', kind: 'error' });
    assert.deepEqual(calc.shown(s, 3, 1), { text: '#DIV/0!', kind: 'error' });
    assert.deepEqual(calc.shown(s, 6, 0), { text: '#DIV/0!', kind: 'error' });
    // Unknown function
    assert.deepEqual(calc.shown(s, 4, 0), { text: '#NAME?', kind: 'error' });
    // Multi-range / nested range sums & average
    assert.deepEqual(calc.shown(s, 5, 2), { text: '100', kind: 'number' });
    assert.deepEqual(calc.shown(s, 6, 1), { text: '100', kind: 'number' });
    assert.deepEqual(calc.shown(s, 6, 2), { text: '15', kind: 'number' });
    // Out-of-bounds coordinates never throw
    assert.equal(calc.value(s, -1, 0), null);
    assert.equal(calc.value(s, 0, -5), null);
    assert.equal(calc.value(s, 999, 0), null);
    assert.equal(calc.formatFor(s, -1, 0), '');
    assert.deepEqual(calc.shown(s, -1, -1), { text: '', kind: 'empty' });
  } finally {
    calc.destroy();
  }
});

test('sheetcalc: formatNumber handles non-finite values and quoted date/zero literals cleanly', () => {
  const toDate = () => ({ year: 2026, month: 3, day: 4, hours: 15, minutes: 30, seconds: 9 });
  // Non-finite values stay clean strings rather than "$Infinity" or "NaN%"
  assert.equal(formatNumber(Number.NaN, '$#,##0.00', toDate), 'NaN');
  assert.equal(formatNumber(Number.POSITIVE_INFINITY, '0.00%', toDate), 'Infinity');
  assert.equal(formatNumber(Number.NEGATIVE_INFINITY, 'yyyy-mm-dd', toDate), '-Infinity');
  // Quoted words containing d/m/y/h/s in a zero section are NOT mistaken for date formats
  assert.equal(formatNumber(0, '#,##0.00;(#,##0.00);"dash"', toDate), 'dash');
  assert.equal(formatNumber(-1234.5, '#,##0.00;(#,##0.00);"dash"', toDate), '(1,234.50)');
  // Quoted literals inside a date format are preserved verbatim (no 'D' -> '4' corruption)
  assert.equal(formatNumber(46085, '"Date: "yyyy-mm-dd hh:mm:ss', toDate), 'Date: 2026-03-04 15:30:09');
  // Standard numeric formats still work identically
  assert.equal(formatNumber(1234.5, '$#,##0.00', toDate), '$1,234.50');
  assert.equal(formatNumber(-0.0001, '0.00', toDate), '0.00');
  assert.equal(formatNumber(0.125, '0.00%', toDate), '12.50%');
});

test('sheetcalc: sortOrder and rangeValues handle mixed types, errors, and empties', () => {
  const b = makeBook([
    [''],
    ['=1/0'],
    ['TRUE'],
    ['banana'],
    ['10'],
    ['2'],
    ['FALSE'],
    ['apple'],
    [''],
  ]);
  const calc = new Calc(b);
  const s = b.sheets[0];
  try {
    const asc = sortOrder(calc, s, 0, 8, 0, false);
    // Excel order: numbers (2, 10), text (apple, banana), bools (FALSE, TRUE), errors (#DIV/0!), empties last
    assert.deepEqual(asc, [5, 4, 7, 3, 6, 2, 1, 0, 8]);
    const desc = sortOrder(calc, s, 0, 8, 0, true);
    // Empties still stay last in descending order!
    assert.deepEqual(desc, [1, 2, 6, 3, 7, 4, 5, 0, 8]);
    const rv = rangeValues(calc, s, 0, 0, 5, 0);
    assert.deepEqual(rv, [[null], ['#DIV/0!'], ['TRUE'], ['banana'], [10], [2]]);
  } finally {
    calc.destroy();
  }
});

test('sheetcalc seeded property test: random formula dependency graphs detect every cycle and evaluate acyclic cells', () => {
  const rng = mulberry32(0x5eed2026);
  for (let trial = 0; trial < 40; trial++) {
    const n = 8;
    const edges = new Array<number>(n).fill(-1);
    const base = new Array<number>(n).fill(0);
    const row: string[] = [];
    for (let i = 0; i < n; i++) {
      if (rng() < 0.75) {
        const target = Math.floor(rng() * n);
        edges[i] = target;
        const col = String.fromCharCode(65 + target);
        row.push(`=${col}1+1`);
      } else {
        base[i] = Math.floor(rng() * 10);
        row.push(String(base[i]));
      }
    }
    const b = makeBook([row]);
    const calc = new Calc(b);
    const s = b.sheets[0];
    try {
      for (let i = 0; i < n; i++) {
        // Compute ground truth via cycle-detecting walk
        const seen = new Set<number>();
        let cur = i, steps = 0, cyclic = false;
        while (edges[cur] !== -1) {
          if (seen.has(cur)) { cyclic = true; break; }
          seen.add(cur);
          cur = edges[cur];
          steps++;
        }
        const shown = calc.shown(s, 0, i);
        if (cyclic) {
          assert.equal(shown.kind, 'error', `trial ${trial} cell ${i} expected cycle error`);
          assert.equal(shown.text, '#CYCLE!');
        } else {
          assert.equal(shown.kind, 'number', `trial ${trial} cell ${i} expected number`);
          assert.equal(Number(shown.text), base[cur] + steps);
        }
      }
    } finally {
      calc.destroy();
    }
  }
});

// ---------------------------------------------------------------------------
// 2. nodes.ts unit & seeded property tests (real Nodes + real node:sqlite DB)
// ---------------------------------------------------------------------------

function makeNodeHarness() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE documents (id TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 1, deleted_at INTEGER);
    CREATE TABLE mounts (parent_id TEXT NOT NULL, child_id TEXT NOT NULL, nth INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'inline');
    CREATE TABLE mount_scan (doc_id TEXT PRIMARY KEY, rev INTEGER NOT NULL);
    CREATE TABLE mount_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, parent_id TEXT NOT NULL, child_id TEXT NOT NULL, op TEXT NOT NULL, sub TEXT, at INTEGER NOT NULL);
    CREATE TABLE placements (parent_id TEXT NOT NULL, child_id TEXT NOT NULL);
  `);
  const db = {
    prepare: (sql: string) => {
      const st = raw.prepare(sql);
      return {
        get: (...args: any[]) => st.get(...args),
        all: (...args: any[]) => st.all(...args),
        run: (...args: any[]) => st.run(...args),
      };
    },
    transaction: (fn: () => void) => () => {
      raw.exec('BEGIN');
      try { fn(); raw.exec('COMMIT'); } catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  };

  let seq = 0;
  const bodies = new Map<string, string>();
  const prevBodies = new Map<string, string>();
  const metas = new Map<string, { id: string; title: string; type: string; ownerSub: string; rev: number }>();

  class MockDocs extends EventEmitter {
    parentsFn: ((id: string) => string[]) | null = null;
    failNextEdit: string | null = null;
    setParents(fn: (id: string) => string[]) { this.parentsFn = fn; }
    create(actor: { sub: string }, title: string, content = '', type = 'markdown') {
      const id = `d${++seq}`;
      metas.set(id, { id, title, type, ownerSub: actor.sub, rev: 1 });
      bodies.set(id, content);
      raw.prepare('INSERT INTO documents (id, deleted_at) VALUES (?, NULL)').run(id);
      return metas.get(id)!;
    }
    createNode(actor: { sub: string }, opts: { title: string; content: string; type?: string; owner?: string; vouch?: (id: string) => void }) {
      const id = `d${++seq}`;
      metas.set(id, { id, title: opts.title, type: opts.type ?? 'markdown', ownerSub: opts.owner ?? actor.sub, rev: 1 });
      bodies.set(id, opts.content);
      raw.prepare('INSERT INTO documents (id, deleted_at) VALUES (?, NULL)').run(id);
      opts.vouch?.(id);
      return metas.get(id)!;
    }
    get(id: string) { return metas.get(id) ?? null; }
    isSheet(id: string) { return metas.get(id)?.type === 'sheet'; }
    text(id: string) { return bodies.get(id) ?? ''; }
    bodyBefore(id: string) { return prevBodies.get(id) ?? null; }
    role(id: string, actor: { sub: string }) { return metas.has(id) && actor.sub ? 'editor' : null; }
    require(id: string, actor: { sub: string }, _need: string) {
      const doc = metas.get(id);
      if (!doc) throw new Error(`404 ${id}`);
      return { doc, role: 'owner' };
    }
    edit(id: string, origin: { sub: string; via?: string; label?: string }, fn: (t: any) => void) {
      if (this.failNextEdit === id) {
        this.failNextEdit = null;
        throw new Error('simulated edit failure');
      }
      const before = bodies.get(id) ?? '';
      prevBodies.set(id, before);
      let cur = before;
      const ranges: [number, number][] = [];
      let inserted = '';
      let removed = 0;
      const t = {
        toString: () => cur,
        get length() { return cur.length; },
        insert(at: number, str: string) {
          cur = cur.slice(0, at) + str + cur.slice(at);
          inserted += str;
          ranges.push([at, at + str.length]);
        },
        delete(at: number, len: number) {
          cur = cur.slice(0, at) + cur.slice(at + len);
          removed += len;
        },
      };
      fn(t);
      bodies.set(id, cur);
      const m = metas.get(id)!;
      m.rev++;
      this.emit('change', { docId: id, inserted, removed, ranges, origin });
    }
  }

  const docs = new MockDocs();
  const nodes = new Nodes(db as any, docs as any);
  return { raw, db, docs, nodes };
}

function hasCycleInMounts(nodes: InstanceType<typeof Nodes>, ids: string[]): boolean {
  const color = new Map<string, number>(); // 0=unvisited, 1=visiting, 2=done
  const dfs = (u: string): boolean => {
    color.set(u, 1);
    for (const { child } of nodes.childrenOf(u)) {
      const c = color.get(child) ?? 0;
      if (c === 1) return true;
      if (c === 0 && dfs(child)) return true;
    }
    color.set(u, 2);
    return false;
  };
  for (const id of ids) {
    if ((color.get(id) ?? 0) === 0 && dfs(id)) return true;
  }
  return false;
}

test('scanMounts handles inline, aside, CRLF, long trailing whitespace, and rejects inline markers', () => {
  const longSpaces = ' '.repeat(80);
  const text = `head\r\n{{node:d1}}\r\n{{node:d2|aside}}${longSpaces}\n  {{node:d3}}\n| {{node:d4}} |\n{{node:d5}}   `;
  const scanned = scanMounts(text);
  assert.deepEqual(
    scanned.map((m) => [m.child, m.role, m.line]),
    [['d1', 'inline', 2], ['d2', 'aside', 3], ['d5', 'inline', 6]],
  );
});

test('nodes: refuses self-mount and transitive cycles via both mount() and hand-typed {{node:<id>}} edits', () => {
  const { docs, nodes } = makeNodeHarness();
  const owner = { sub: 'human:owner', admin: false, via: 'web' as const };
  const a = docs.create(owner, 'A', 'A body\n');
  const b = docs.create(owner, 'B', 'B body\n');
  const c = docs.create(owner, 'C', 'C body\n');

  nodes.mount(a.id, b.id, owner as any);
  nodes.mount(b.id, c.id, owner as any);

  // Explicit mount() refuses self-mount and cycle
  assert.throws(() => nodes.mount(a.id, a.id, owner as any), /inside itself/);
  assert.throws(() => nodes.mount(c.id, a.id, owner as any), /inside itself/);

  // Hand-typing {{node:<id>}} into a document body ALSO refuses self-mount and cycle!
  docs.edit(a.id, owner, (t: any) => t.insert(t.length, `${marker(a.id)}\n`));
  assert.ok(!nodes.childrenOf(a.id).some((x) => x.child === a.id), 'self-mount via typed marker must be refused');

  docs.edit(c.id, owner, (t: any) => t.insert(t.length, `${marker(a.id)}\n`));
  assert.deepEqual(nodes.childrenOf(c.id), [], 'transitive cycle via typed marker must be refused');
  assert.equal(hasCycleInMounts(nodes, [a.id, b.id, c.id]), false);

  // Clean up vouched if merge edit throws
  docs.failNextEdit = a.id;
  assert.throws(() => nodes.merge(a.id, b.id, owner as any), /simulated edit failure/);
  assert.equal((nodes as any).vouched.size, 0, 'vouched set must be empty after failed merge');
});

test('nodes seeded property test: randomized interleaved mount/unmount/typed-marker operations preserve DAG invariants', () => {
  const { docs, nodes } = makeNodeHarness();
  const owner = { sub: 'human:prop', admin: false, via: 'web' as const };
  const rng = mulberry32(0x1234abcd);
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(docs.create(owner, `N${i}`, `Node ${i}\n`).id);

  for (let step = 0; step < 200; step++) {
    const p = ids[Math.floor(rng() * ids.length)];
    const c = ids[Math.floor(rng() * ids.length)];
    const op = rng();

    if (op < 0.45) {
      const shouldFail = nodes.wouldCycle(p, c);
      if (shouldFail) {
        assert.throws(() => nodes.mount(p, c, owner as any), /inside itself/);
      } else {
        nodes.mount(p, c, owner as any);
      }
    } else if (op < 0.75) {
      // Hand-typed mount line (may attempt cycles!)
      docs.edit(p, owner, (t: any) => t.insert(t.length, `${marker(c)}\n`));
    } else {
      nodes.unmount(p, c, owner as any);
    }

    // Invariant 1: mounts table is ALWAYS acyclic (strict DAG)
    assert.equal(hasCycleInMounts(nodes, ids), false, `cycle introduced at step ${step}`);

    // Invariant 2: parentsOf and childrenOf agree bidirectionally
    for (const id of ids) {
      const kids = new Set(nodes.childrenOf(id).map((x) => x.child));
      for (const k of kids) {
        assert.ok(nodes.parentsOf(k).includes(id), `step ${step}: ${id} missing from parentsOf(${k})`);
      }
    }
  }

  // Every node's tree() and flatten() terminate cleanly with zero reported cycles
  for (const id of ids) {
    const t = nodes.tree(id, owner);
    assert.deepEqual(t.cycles, [], `tree(${id}) should report no cycles`);
    const flat = nodes.flatten(id, owner);
    assert.equal(typeof flat, 'string');
  }
});
