import { useEffect, useId, useRef, useState } from 'preact/hooks';

/* Zensical's search worker fed /search.json; ranking, totals, and highlight ranges are its verbatim */

interface IndexItem {
  location: string;
  title: string;
  text: string;
  path: string[];
}

interface HighlightRange { start: number; end: number }

interface WorkerMatch {
  field: 'title' | 'text' | 'path' | 'tags';
  value: { highlight?: { ranges: HighlightRange[] } };
}

interface WorkerItem { id: number; matches: WorkerMatch[] }

interface WorkerResult {
  items: WorkerItem[];
  pagination: { total: number; prev?: unknown; next?: unknown };
}

/* Shape the site's main bundle sends with every query */
const QUERY_FILTER = {
  input: { type: 'operator', data: { operator: 'and', operands: [] } },
  aggregation: { input: [{ type: 'term', data: { field: 'tags' } }] },
};

const EXCERPT_BEFORE = 80;
const EXCERPT_AFTER = 560;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/* Highlight ranges index the raw HTML, so track how each raw index maps into the plain text */
function htmlToPlain(html: string): { plain: string; map: Int32Array } {
  const map = new Int32Array(html.length + 1);
  let plain = '';
  let i = 0;
  while (i < html.length) {
    const ch = html[i];
    if (ch === '<') {
      const close = html.indexOf('>', i);
      const end = close === -1 ? html.length : close + 1;
      while (i < end) map[i++] = plain.length;
      continue;
    }
    if (ch === '&') {
      const close = html.indexOf(';', i);
      if (close !== -1 && close - i <= 8) {
        const name = html.slice(i + 1, close);
        const cp = name[0] === '#' ? parseInt(name[1] === 'x' ? name.slice(2) : name.slice(1), name[1] === 'x' ? 16 : 10) : NaN;
        const decoded = name[0] === '#'
          ? (cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '?')
          : Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : undefined;
        if (decoded) {
          const end = close + 1;
          while (i < end) map[i++] = plain.length;
          plain += decoded;
          continue;
        }
      }
    }
    map[i++] = plain.length;
    plain += ch;
  }
  map[html.length] = plain.length;
  return { plain, map };
}

function mergeRanges(ranges: HighlightRange[]): HighlightRange[] {
  const sorted = ranges.filter(r => r.start < r.end).sort((a, b) => a.start - b.start);
  const out: HighlightRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ start: r.start, end: r.end });
  }
  return out;
}

/* Plain text + ranges → text/<mark> segments (offset shifts everything left for excerpts) */
function markSegments(text: string, ranges: HighlightRange[], offset = 0) {
  const nodes = [];
  let pos = 0;
  for (const r of ranges) {
    const start = Math.max(0, r.start - offset);
    const end = Math.min(text.length, r.end - offset);
    if (end <= pos || start >= text.length) continue;
    if (start > pos) nodes.push(text.slice(pos, start));
    nodes.push(<mark>{text.slice(Math.max(pos, start), end)}</mark>);
    pos = end;
  }
  if (pos < text.length) nodes.push(text.slice(pos));
  return nodes;
}

type EngineQuery = { input: string; page?: unknown };

interface Engine {
  items: IndexItem[];
  dead: boolean;
  search(q: EngineQuery): Promise<WorkerResult>;
}

const INIT_TIMEOUT_MS = 10_000;
const REPLY_TIMEOUT_MS = 5_000;

let enginePromise: Promise<Engine> | null = null;

function loadEngine(): Promise<Engine> {
  if (enginePromise) return enginePromise;
  const load: Promise<Engine> = (async () => {
    /* One deadline covers the fetches and the worker start; it aborts the fetches until a worker exists */
    const ctrl = new AbortController();
    let fail = (err: Error) => ctrl.abort(err);
    const initTimer = window.setTimeout(() => fail(new Error('Search did not start')), INIT_TIMEOUT_MS);
    try {
      const [pageText, index] = await Promise.all([
        fetch('/404.html', { signal: ctrl.signal }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); }),
        fetch('/search.json', { signal: ctrl.signal }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }),
      ]);
      const cfgMatch = pageText.match(/<script id="__config"[^>]*>(.*?)<\/script>/s);
      if (!cfgMatch) throw new Error('No __config in site page');
      const workerPath = JSON.parse(cfgMatch[1]).search.replace(/^\.\//, '/');
      const worker = new Worker(workerPath);

      const resolvers: Array<{ res: (r: WorkerResult) => void; rej: (e: Error) => void; timer: number }> = [];
      let rejectReady: (e: Error) => void = () => {};
      const engine: Engine = {
        items: index.items as IndexItem[],
        dead: false,
        /* Worker answers strictly in order, so a FIFO of resolvers correlates replies */
        search: (q: EngineQuery) => engine.dead
          ? Promise.reject(new Error('Search worker stopped'))
          : new Promise<WorkerResult>((res, rej) => {
            const timer = window.setTimeout(() => kill(new Error('Search worker did not reply')), REPLY_TIMEOUT_MS);
            resolvers.push({ res, rej, timer });
            worker.postMessage({ type: 2, data: { input: q.input, filter: QUERY_FILTER, page: q.page } });
          }),
      };
      /* A lost or late reply breaks FIFO correlation, so the worker is discarded and the next search loads a fresh one */
      const kill = (err: Error) => {
        if (engine.dead) return;
        console.warn('[Search] Worker stopped:', err.message);
        engine.dead = true;
        worker.terminate();
        if (enginePromise === load) enginePromise = null;
        rejectReady(err);
        for (const p of resolvers.splice(0)) { clearTimeout(p.timer); p.rej(err); }
      };
      fail = kill;
      worker.onerror = e => kill(new Error(`Search worker error: ${e.message || workerPath}`));
      worker.onmessageerror = () => kill(new Error('Search worker sent an unreadable message'));

      const ready = new Promise<void>((res, rej) => {
        rejectReady = rej;
        worker.onmessage = (e: MessageEvent) => {
          if (e.data.type === 1) res();
          else if (e.data.type === 3) {
            const p = resolvers.shift();
            if (p) { clearTimeout(p.timer); p.res(e.data.data); }
          }
        };
      });
      worker.postMessage({ type: 0, data: { items: index.items, config: index.config } });
      await ready;
      return engine;
    } finally {
      clearTimeout(initTimer);
    }
  })().catch(err => {
    if (enginePromise === load) enginePromise = null;
    console.warn('[Search] Engine load failed:', err);
    throw err;
  });
  enginePromise = load;
  return load;
}

/* Title with entities decoded; ranges index the raw string so they go through the same map */
function plainTitle(title: string, ranges: HighlightRange[]) {
  const { plain, map } = htmlToPlain(title);
  return markSegments(plain, ranges.map(r => ({ start: map[Math.min(r.start, title.length)], end: map[Math.min(r.end, title.length)] })));
}

function fieldRanges(item: WorkerItem, field: WorkerMatch['field']): HighlightRange[] {
  return mergeRanges(item.matches.filter(m => m.field === field).flatMap(m => m.value.highlight?.ranges ?? []));
}

function Crumbs({ path, ranges }: { path: string[]; ranges: HighlightRange[] }) {
  /* Path ranges index the bare segment concatenation (no separators) */
  const nodes = [];
  let cum = 0;
  for (let i = 0; i < path.length; i++) {
    if (i > 0) nodes.push(' › ');
    const local = ranges
      .filter(r => r.start < cum + path[i].length && r.end > cum)
      .map(r => ({ start: r.start - cum, end: r.end - cum }));
    nodes.push(...markSegments(path[i], local));
    cum += path[i].length;
  }
  return <span class="vamp-search__result-crumbs">{nodes}</span>;
}

interface PreparedExcerpt { text: string; ranges: HighlightRange[]; from: number; clippedEnd: boolean }

const isLowSurrogate = (s: string, i: number) => { const c = s.charCodeAt(i); return c >= 0xDC00 && c <= 0xDFFF; };

function prepareExcerpt(html: string, ranges: HighlightRange[]): PreparedExcerpt {
  const { plain, map } = htmlToPlain(html);
  const plainRanges = ranges.map(r => ({ start: map[Math.min(r.start, html.length)], end: map[Math.min(r.end, html.length)] }));
  const first = plainRanges[0];
  let from = first ? Math.max(0, first.start - EXCERPT_BEFORE) : 0;
  let to = first ? Math.min(plain.length, first.end + EXCERPT_AFTER) : Math.min(plain.length, EXCERPT_AFTER);
  if (from > 0 && isLowSurrogate(plain, from)) from--;
  if (to < plain.length && isLowSurrogate(plain, to)) to++;
  return { text: plain.slice(from, to), ranges: plainRanges, from, clippedEnd: to < plain.length };
}

interface PreparedRow { pathRanges: HighlightRange[]; titleRanges: HighlightRange[]; excerpt: PreparedExcerpt }

/* Keyed by the worker's item object, so selection re-renders skip the full-text HTML scan */
const preparedRows = new WeakMap<WorkerItem, PreparedRow>();

function prepareRow(it: WorkerItem, doc: IndexItem): PreparedRow {
  let row = preparedRows.get(it);
  if (!row) {
    row = {
      pathRanges: fieldRanges(it, 'path'),
      titleRanges: fieldRanges(it, 'title'),
      excerpt: prepareExcerpt(doc.text, fieldRanges(it, 'text')),
    };
    preparedRows.set(it, row);
  }
  return row;
}

function Excerpt({ excerpt }: { excerpt: PreparedExcerpt }) {
  return (
    <span class="vamp-search__result-excerpt">
      {excerpt.from > 0 && '…'}
      {markSegments(excerpt.text, excerpt.ranges, excerpt.from)}
      {excerpt.clippedEnd && '…'}
    </span>
  );
}

/* The site appends ?h=<query> so the target page highlights the terms on arrival */
function resultHref(location: string, query: string): string {
  const [base, anchor] = location.split('#', 2);
  const h = encodeURIComponent(query).replace(/%20/g, '+');
  return `/${base}?h=${h}${anchor ? `#${anchor}` : ''}`;
}

export function SiteSearch() {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<WorkerResult | null>(null);
  const [items, setItems] = useState<WorkerItem[]>([]);
  /* The query the shown results answer; differs from `query` while a newer search is pending */
  const [resultFor, setResultFor] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const engineRef = useRef<Engine | null>(null);
  /* Bumped on every input; a reply applies only when its ID matches the current one */
  const reqId = useRef(0);
  /* State, not a ref: a pagination callback must see the ID its own render showed */
  const [resultId, setResultId] = useState(0);
  const pendingInput = useRef<string | null>(null);
  const busy = useRef(false);
  const scrollToSelected = useRef(false);
  /* State, not a ref: the sentinel remounts with the panel and the observer must follow it */
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  const listboxId = useId();
  const optionId = (i: number) => `${listboxId}-opt-${i}`;

  const runQuery = async (input: string, id: number, page?: unknown) => {
    try {
      if (engineRef.current?.dead) engineRef.current = null;
      const engine = engineRef.current ?? (engineRef.current = await loadEngine());
      if (id !== reqId.current) return;
      const res = await engine.search({ input, page });
      if (id !== reqId.current) return;
      setFailed(false);
      setResultId(id);
      setResultFor(input);
      setResult(res);
      setItems(prev => (res.pagination.prev !== undefined ? [...prev, ...res.items] : res.items));
      if (page === undefined) setSelected(0);
    } catch {
      if (engineRef.current?.dead) engineRef.current = null;
      if (id === reqId.current) setFailed(true);
    }
  };

  /* One worker request at a time; inputs typed meanwhile collapse into the latest */
  const pump = async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      while (pendingInput.current !== null) {
        const input = pendingInput.current;
        pendingInput.current = null;
        await runQuery(input, reqId.current);
      }
    } finally {
      busy.current = false;
    }
  };

  const loadMore = async (id: number, input: string, page: unknown) => {
    if (busy.current || id !== reqId.current) return;
    busy.current = true;
    try {
      await runQuery(input, id, page);
    } finally {
      busy.current = false;
    }
    pump();
  };

  const onInput = (value: string) => {
    setQuery(value);
    setOpen(true);
    reqId.current++;
    if (value.trim()) {
      pendingInput.current = value;
      pump();
    } else {
      pendingInput.current = null;
      setResult(null);
      setItems([]);
      setResultFor('');
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k')) return;
      const input = inputRef.current;
      /* Hidden on narrow screens; leave the browser's own shortcut alone there */
      if (!input || !(typeof input.checkVisibility === 'function' ? input.checkVisibility() : input.offsetParent !== null)) return;
      e.preventDefault();
      input.focus();
      input.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!sentinel) return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && result?.pagination.next !== undefined) {
        loadMore(resultId, resultFor, result.pagination.next);
      }
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [result, resultId, resultFor, sentinel]);

  useEffect(() => {
    if (!scrollToSelected.current) return;
    scrollToSelected.current = false;
    document.getElementById(optionId(selected))?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const showPanel = open && query.trim().length > 0;
  const engine = engineRef.current;
  const stale = resultFor !== query;
  const showList = !failed && !!result && !!engine && items.length > 0;

  const go = (location: string) => {
    /* New tab is load-bearing: without a target, preact-router swallows these root-relative links */
    window.open(resultHref(location, resultFor), '_blank', 'noopener');
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      setOpen(false);
      inputRef.current?.blur();
    } else if (e.key === 'ArrowDown' && items.length > 0) {
      e.preventDefault();
      scrollToSelected.current = true;
      setSelected(s => (s + 1) % items.length);
    } else if (e.key === 'ArrowUp' && items.length > 0) {
      e.preventDefault();
      scrollToSelected.current = true;
      setSelected(s => (s - 1 + items.length) % items.length);
    } else if (e.key === 'Enter' && !stale && items[selected] && engine) {
      go(engine.items[items[selected].id].location);
    }
  };

  return (
    <div class="vamp-search">
      {/* Zensical's Lucide search icon, inlined because stroke-only SVGs fail as Firefox masks */}
      <svg class="vamp-search__icon" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
        <path d="m21 21-4.34-4.34" />
        <circle cx="11" cy="11" r="8" />
      </svg>
      <input
        ref={inputRef}
        class="vamp-search__input"
        type="search"
        placeholder="Search Coterie.zip"
        aria-label="Search the Coterie.zip rules site"
        role="combobox"
        /* Preact's ARIA typings only allow combobox on a search input that has `list`; undefined renders nothing */
        list={undefined}
        aria-expanded={showPanel}
        aria-controls={showPanel ? listboxId : undefined}
        aria-activedescendant={showPanel && showList && items[selected] ? optionId(selected) : undefined}
        aria-autocomplete="list"
        value={query}
        onFocus={() => { setOpen(true); if (!engineRef.current || engineRef.current.dead) loadEngine().then(e => { engineRef.current = e; }).catch(() => {}); }}
        onBlur={() => setOpen(false)}
        onInput={e => onInput((e.target as HTMLInputElement).value)}
        onKeyDown={onKeyDown}
      />
      <kbd class="vamp-search__key" aria-hidden="true">Ctrl+K</kbd>
      {showPanel && (
        /* Result mousedown would blur the input and close the panel before click lands;
           bare-panel mousedown stays default so the scrollbar remains draggable */
        <div id={listboxId} class="vamp-search__panel" role="listbox" onMouseDown={e => { if ((e.target as HTMLElement).closest('.vamp-search__result')) e.preventDefault(); }}>
          {failed ? (
            <div class="vamp-search__empty">Search unavailable</div>
          ) : !result || !engine ? (
            <div class="vamp-search__empty">Searching…</div>
          ) : items.length === 0 ? (
            <div class="vamp-search__empty">{stale ? 'Searching…' : 'No matching documents'}</div>
          ) : (
            <>
              <div class="vamp-search__count">{result.pagination.total} result{result.pagination.total === 1 ? '' : 's'}</div>
              {items.map((it, i) => {
                const doc = engine.items[it.id];
                const row = prepareRow(it, doc);
                return (
                  <a
                    key={`${it.id}-${i}`}
                    id={optionId(i)}
                    class={`vamp-search__result ${i === selected ? 'vamp-search__result--selected' : ''}`}
                    href={resultHref(doc.location, resultFor)}
                    target="_blank"
                    rel="noopener"
                    role="option"
                    aria-selected={i === selected}
                    aria-disabled={stale || undefined}
                    onMouseEnter={() => setSelected(i)}
                  >
                    <Crumbs path={doc.path} ranges={row.pathRanges} />
                    <span class="vamp-search__result-title">{plainTitle(doc.title, row.titleRanges)}</span>
                    <Excerpt excerpt={row.excerpt} />
                  </a>
                );
              })}
              {result.pagination.next !== undefined && <div ref={setSentinel} class="vamp-search__sentinel" />}
            </>
          )}
        </div>
      )}
    </div>
  );
}
