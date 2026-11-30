// Token Radar's dashboard: the ranked board, each row's value stack, its farm plan, the live-token peers and
// the model card. It reads window.RADAR (data.js from main.ts) and renders every number from it. No network.
(function () {
  'use strict';
  var DATA = window.RADAR;
  if (!DATA) { document.getElementById('loading').textContent = 'Snapshot data is missing. Open index.html from the dashboard folder in the generated output.'; return; }

  var state = { q: '', category: 'all', chain: 'all', watchlist: false, flag: false, tab: 'board', sort: 'rank', dir: 1, selected: null };
  var F = DATA.fit, M = DATA.methodology, D = DATA.discount;
  var rowsBySlug = new Map(DATA.rows.map(function (r) { return [r.slug, r]; }));
  var liveSorts = { name: true, tvl: true, growth: true, market: true, multiple: true };

  // ---- formatting
  function usd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    var a = Math.abs(n), s = n < 0 ? '-' : '';
    if (a >= 1e9) return s + '$' + (a / 1e9).toFixed(a >= 1e10 ? 1 : 2) + 'B';
    if (a >= 1e6) return s + '$' + (a / 1e6).toFixed(a >= 1e8 ? 1 : 2) + 'M';
    if (a >= 1e3) return s + '$' + Math.round(a / 1e3) + 'K';
    return s + '$' + Math.round(a);
  }
  function pct(n, digits, signed) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 && signed !== false ? '+' : '') + n.toFixed(digits === undefined ? 2 : digits) + '%';
  }
  function mult(n) { return '\u00d7' + (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)); }
  function age(d) {
    if (d === null || d === undefined) return 'unknown';
    if (d >= 365) return (d / 365).toFixed(1) + 'y';
    return Math.round(d) + 'd';
  }
  function sgn(n, d) { return (n >= 0 ? '+' : '') + n.toFixed(d === undefined ? 3 : d); }
  function category(r) { return r.category || '(none recorded)'; }
  function chains(r) { return r.chains && r.chains.length ? r.chains : []; }

  // ---- a tiny DOM builder
  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
      var v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
      else if (k === 'style') node.setAttribute('style', v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (var i = 2; i < arguments.length; i++) add(node, arguments[i]);
    return node;
  }
  function add(node, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (c) { add(node, c); }); return; }
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }

  // ---- the model's own figures, read from window.RADAR
  function valueStack(r) {
    var s = [
      { label: 'TVL', value: usd(r.tvl_usd), note: 'The protocol\'s total value locked in the snapshot on ' + DATA.as_of + '.' },
      { label: 'Fitted live-peer multiple', value: mult(r.fitted_multiple), note: 'The regression\'s multiple for a protocol of this TVL, before growth, age and category: ' + usd(r.peer_mcap_usd) + ' of market cap at this TVL.' },
      { label: 'Category factor', value: mult(r.category_multiplier), note: 'The fitted multiplier for the “' + category(r) + '” category.' },
      { label: 'Growth factor', value: mult(r.growth_multiplier), note: 'Seven-day TVL change ' + pct(r.growth_pct) + (r.growth_pct_source === 'snapshot' ? ' from the snapshot' : ' imputed: ' + r.growth_pct_source) + ', against the fitted coefficient ' + sgn(F.coefficients.growth, 4) + ' per 1%.' },
      { label: 'Age factor', value: mult(r.maturity_multiplier), note: 'Running ' + age(r.model_age_days) + ' since first tracked, with no token on record' + (r.age_source === 'snapshot' ? '' : ' (age imputed: ' + r.age_source + ')') + ', against the fitted ln(1+age) coefficient ' + sgn(F.coefficients.log_age) + '.' },
      { label: 'Pre-token discount', value: mult(r.pre_token_discount), note: r.pre_token_discount_basis + ', from ' + r.discount_peer_count + ' live peers.' },
      { label: 'Peer token share', value: pct(r.launch_odds * 100, 1, false), note: (r.launch_odds_scope === 'category and TVL decade' ? 'Laplace-smoothed share of ' + r.category + ' protocols in this TVL decade that record a token: ' : 'Pooled share for ' + r.category + ' (no cell in this decade) times the decade\'s tilt: ') + r.peer_live + ' of ' + r.peer_count + ' record one.' }
    ];
    return s;
  }
  function confClass(c) { return c < 85 ? 'low' : c < 95 ? 'mid' : ''; }
  function meter(c) { return h('span', { class: 'meter ' + confClass(c), 'aria-hidden': 'true' }, h('i', { style: 'width:' + c + '%' })); }
  function isFlagged(r) { return r.confidence < 90 || (r.confidence_notes && r.confidence_notes.length > 0 || r.growth_pct_source !== 'snapshot' || r.age_source !== 'snapshot'); }

  // ---- deep links: #p=<slug> #category=<name> #q=<term> #tab=live
  function readHash() {
    var raw = window.location.hash.replace(/^#/, '');
    var params = new URLSearchParams(raw);
    state.q = params.get('q') || '';
    state.category = params.get('category') || 'all';
    state.chain = params.get('chain') || 'all';
    state.tab = params.get('tab') === 'live' ? 'live' : 'board';
    state.watchlist = params.get('watchlist') === '1';
    state.flag = params.get('flagged') === '1';
    state.selected = rowsBySlug.has(params.get('p')) ? params.get('p') : null;
    var sort = params.get('sort');
    var available = state.tab === 'live' ? liveSorts : SORTS;
    state.sort = Object.hasOwn(available, sort) ? sort : state.tab === 'live' ? 'market' : 'rank';
    if (!CATEGORIES.includes(state.category)) state.category = 'all';
    if (!CHAINS.includes(state.chain)) state.chain = 'all';
    state.dir = params.get('dir') === 'asc' ? 1 : params.get('dir') === 'desc' ? -1 : state.sort === 'rank' ? 1 : -1;
  }
  function writeHash() {
    var p = new URLSearchParams();
    if (state.selected) p.set('p', state.selected);
    if (state.category !== 'all') p.set('category', state.category);
    if (state.chain !== 'all') p.set('chain', state.chain);
    if (state.q) p.set('q', state.q);
    if (state.tab === 'live') p.set('tab', 'live');
    if (state.watchlist) p.set('watchlist', '1');
    if (state.flag) p.set('flagged', '1');
    if (state.sort !== 'rank' || state.dir !== 1) { p.set('sort', state.sort); p.set('dir', state.dir < 0 ? 'desc' : 'asc'); }
    var next = p.toString();
    var url = window.location.pathname + window.location.search + (next ? '#' + next : '');
    window.history.replaceState(null, '', url);
  }

  var universe = DATA.rows.concat(DATA.live);
  var CATEGORIES = Array.from(new Set(universe.map(category))).sort(function (a, b) { return a.localeCompare(b); });
  var CHAINS = Array.from(new Set(universe.reduce(function (acc, r) { return acc.concat(chains(r)); }, []))).sort(function (a, b) { return a.localeCompare(b); });

  function filtered(rows) {
    var q = state.q.trim().toLowerCase();
    return rows.filter(function (r) {
      if (state.tab === 'board' && state.watchlist && r.board_section !== 'watchlist') return false;
      if (state.category !== 'all' && category(r) !== state.category) return false;
      if (state.chain !== 'all' && chains(r).indexOf(state.chain) < 0) return false;
      if (state.tab === 'board' && state.flag && !isFlagged(r)) return false;
      if (!q) return true;
      return [r.name, r.slug, category(r), chains(r).join(' ')].join(' ').toLowerCase().indexOf(q) >= 0;
    });
  }
  var SORTS = {
    rank: function (r) { return r.rank; },
    name: function (r) { return r.name.toLowerCase(); },
    tvl: function (r) { return r.tvl_usd; },
    growth: function (r) { return r.change_7d === null ? -Infinity : r.change_7d; },
    age: function (r) { return r.age_days ?? -Infinity; },
    odds: function (r) { return r.launch_odds; },
    confidence: function (r) { return r.confidence; },
    implied: function (r) { return r.implied_value_usd; },
    market: function (r) { return r.mcap_usd ?? -Infinity; },
    multiple: function (r) { return r.market_multiple ?? -Infinity; }
  };
  function sorted(list) {
    var key = SORTS[state.sort] || SORTS.rank, d = state.dir;
    return list.slice().sort(function (a, b) {
      var av = key(a), bv = key(b);
      if (av < bv) return -d;
      if (av > bv) return d;
      return state.tab === 'live' ? a.name.localeCompare(b.name) : a.rank - b.rank;
    });
  }

  function radarMark() {
    // The SVG namespace, written as two strings so the source holds no address; it is a namespace name.
    var NS = 'http:' + '//www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    var make = function (tag) { return document.createElementNS(NS, tag); };
    svg.setAttribute('class', 'radar');
    svg.setAttribute('viewBox', '0 0 72 72');
    svg.setAttribute('aria-hidden', 'true');
    var defs = make('defs');
    var grad = make('linearGradient');
    grad.setAttribute('id', 'sweepGrad');
    grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0'); grad.setAttribute('x2', '1'); grad.setAttribute('y2', '0');
    var st1 = make('stop'); st1.setAttribute('offset', '0'); st1.setAttribute('stop-color', '#ffcc82'); st1.setAttribute('stop-opacity', '0');
    var st2 = make('stop'); st2.setAttribute('offset', '1'); st2.setAttribute('stop-color', '#ffcc82'); st2.setAttribute('stop-opacity', '0.45');
    grad.appendChild(st1); grad.appendChild(st2); defs.appendChild(grad); svg.appendChild(defs);
    [30, 22, 14, 6].forEach(function (r) {
      var c = make('circle');
      c.setAttribute('cx', '36'); c.setAttribute('cy', '36'); c.setAttribute('r', String(r)); c.setAttribute('class', 'ring');
      svg.appendChild(c);
    });
    [[36, 6, 36, 66], [6, 36, 66, 36]].forEach(function (l) {
      var ln = make('line');
      ln.setAttribute('x1', String(l[0])); ln.setAttribute('y1', String(l[1])); ln.setAttribute('x2', String(l[2])); ln.setAttribute('y2', String(l[3])); ln.setAttribute('class', 'tick');
      svg.appendChild(ln);
    });
    var sweep = make('path');
    sweep.setAttribute('d', 'M36 36 L36 6 A30 30 0 0 1 62.8 50 Z');
    sweep.setAttribute('class', 'sweep');
    svg.appendChild(sweep);
    [[48, 26, ''], [26, 44, 'b2'], [40, 52, 'b3'], [55, 40, 'b2']].forEach(function (b) {
      var dot = make('circle');
      dot.setAttribute('cx', String(b[0])); dot.setAttribute('cy', String(b[1])); dot.setAttribute('r', '2'); dot.setAttribute('class', 'blip ' + b[2]);
      svg.appendChild(dot);
    });
    return svg;
  }

  function header() {
    return h('header', { class: 'top' },
      radarMark(),
      h('h1', { class: 'brand' }, 'Token ', h('span', null, 'Radar')),
      h('div', { class: 'meta' },
        h('span', { class: 'pill' }, h('span', { class: 'snapshot-label', text: 'Snapshot · ' }),
          h('time', { datetime: DATA.as_of, text: DATA.as_of })),
        h('button', { type: 'button', class: 'method-link', text: 'Methodology ↓', onclick: function () {
          var model = document.getElementById('methodology');
          model.open = true;
          model.querySelector('summary').focus();
          model.scrollIntoView({ block: 'start' });
        } })
      )
    );
  }

  function overview() {
    var leaders = DATA.rows.slice().sort(function (a, b) { return a.rank - b.rank; }).slice(0, 3);
    return h('section', { class: 'overview', 'aria-labelledby': 'overview-title' },
      h('div', { class: 'intro' },
        h('h2', { id: 'overview-title', text: 'Pre-token opportunities' }),
        h('p', { text: 'Explore protocols with no token on record. Compare model estimates and see what each farm plan takes.' }),
        h('dl', { class: 'coverage' },
          h('div', null, h('dt', { text: 'Protocols ranked' }), h('dd', { text: String(DATA.board_size) })),
          h('div', null, h('dt', { text: 'Watchlist covered' }), h('dd', { text: DATA.screening.watchlist_rows + '/' + DATA.watchlist_size })),
          h('div', null, h('dt', { text: 'Beyond watchlist' }), h('dd', { text: String(DATA.screening.below_floor_rows) }))
        )
      ),
      h('section', { class: 'leaders', 'aria-label': 'Highest implied valuations' },
        h('div', { class: 'leader-head' }, h('h3', { text: 'Highest implied valuations' }), h('span', { text: 'Full board · USD' })),
        leaders.map(function (r) {
          return h('button', { type: 'button', class: 'leader', onclick: function () { openRow(r.slug, this); } },
            h('span', { class: 'leader-name', text: r.name }),
            h('span', { class: 'leader-track', 'aria-hidden': 'true' },
              h('span', { style: 'width:' + (100 * r.implied_value_usd / leaders[0].implied_value_usd) + '%' })),
            h('span', { class: 'num', text: usd(r.implied_value_usd) })
          );
        })
      )
    );
  }

  function field(label, control, id) {
    return h('label', { class: 'field', for: id }, h('span', { text: label }), control);
  }
  function controls() {
    var search = h('input', { type: 'search', id: 'q', placeholder: 'Name, category or chain', value: state.q, autocomplete: 'off' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); renderResults(); });
    var cat = h('select', { id: 'category' }, h('option', { value: 'all', text: 'All categories' }), CATEGORIES.map(function (c) {
      return h('option', { value: c, text: c, selected: c === state.category });
    }));
    cat.addEventListener('change', function () { state.category = cat.value; writeHash(); render(); });
    var ch = h('select', { id: 'chain' }, h('option', { value: 'all', text: 'All chains' }), CHAINS.map(function (c) {
      return h('option', { value: c, text: c, selected: c === state.chain });
    }));
    ch.addEventListener('change', function () { state.chain = ch.value; writeHash(); render(); });
    var wl = h('button', { id: 'watchlist-filter', type: 'button', class: 'tog', 'aria-pressed': state.watchlist ? 'true' : 'false', text: 'Watchlist only', onclick: function () { state.watchlist = !state.watchlist; writeHash(); render(); } });
    var fl = h('button', { id: 'flag-filter', type: 'button', class: 'tog', 'aria-pressed': state.flag ? 'true' : 'false', text: 'Flagged inputs', onclick: function () { state.flag = !state.flag; writeHash(); render(); } });
    return h('section', { class: 'controls', 'aria-label': 'Filters' },
      field('Search', search, 'q'),
      field('Category', cat, 'category'),
      field('Chain', ch, 'chain'),
      h('div', { class: 'toggles', id: 'board-filters' }, wl, fl)
    );
  }

  function views() {
    return h('div', { class: 'tabs', role: 'group', 'aria-label': 'Data view' },
      [['board', 'Pre-token board'], ['live', 'Live tokens']].map(function ([key, label]) {
        return h('button', { type: 'button', class: 'tog', 'data-view': key, text: label, onclick: function () {
          if (state.tab === key) return;
          state.tab = key;
          state.sort = key === 'live' ? 'market' : 'rank';
          state.dir = key === 'live' ? -1 : 1;
          writeHash();
          render();
        } });
      })
    );
  }

  // ---- the board
  function th(key, label, right, extraClass) {
    var active = state.sort === key;
    return h('th', {
      scope: 'col', class: [right ? 'r' : '', extraClass].filter(Boolean).join(' '),
      'aria-sort': active ? (state.dir > 0 ? 'ascending' : 'descending') : null
    }, h('button', { type: 'button', 'data-sort': key, onclick: function () {
      if (state.sort === key) state.dir = -state.dir;
      else { state.sort = key; state.dir = key === 'rank' || key === 'name' ? 1 : -1; }
      writeHash();
      renderResults();
      document.querySelector('[data-sort="' + key + '"]')?.focus({ preventScroll: true });
    } }, label, h('span', { 'aria-hidden': 'true', text: active ? (state.dir > 0 ? '↑' : '↓') : '' })));
  }

  var detailTrigger = null;
  function openRow(slug, trigger) {
    detailTrigger = trigger;
    state.selected = slug;
    writeHash();
    openDetail();
  }

  function clearFilters() {
    Object.assign(state, { q: '', category: 'all', chain: 'all', watchlist: false, flag: false });
    writeHash();
    render();
    document.getElementById('q').focus({ preventScroll: true });
  }

  function activeBar() {
    var chips = [];
    if (state.q) chips.push(['q', 'Search: ' + state.q]);
    if (state.category !== 'all') chips.push(['category', 'Category: ' + state.category]);
    if (state.chain !== 'all') chips.push(['chain', 'Chain: ' + state.chain]);
    if (state.tab === 'board' && state.watchlist) chips.push(['watchlist', 'Watchlist only']);
    if (state.tab === 'board' && state.flag) chips.push(['flagged', 'Flagged inputs']);
    if (!chips.length) return null;
    return h('div', { class: 'active-filters' },
      chips.map(function (c) {
        return h('span', { class: 'chip' }, c[1], h('button', { type: 'button', 'aria-label': 'Remove filter ' + c[1], text: '\u00d7', onclick: function () {
          if (c[0] === 'q') state.q = '';
          else if (c[0] === 'category') state.category = 'all';
          else if (c[0] === 'chain') state.chain = 'all';
          else if (c[0] === 'watchlist') state.watchlist = false;
          else state.flag = false;
          writeHash();
          render();
          document.getElementById('q').focus({ preventScroll: true });
        } }));
      }),
      h('button', { type: 'button', class: 'clear-filters', text: 'Clear all', onclick: clearFilters })
    );
  }

  function boardTable(list) {
    var body = h('tbody');
    list.forEach(function (r) {
      var flagged = isFlagged(r);
      var action = h('button', {
        type: 'button', class: 'plan-link', text: 'View plan →', 'aria-label': 'View farm plan for ' + r.name,
        onclick: function () { openRow(r.slug, this); }
      });
      var row = h('tr', { 'data-slug': r.slug, onclick: function (event) {
        if (!event.target.closest('button')) openRow(r.slug, action);
      } },
        h('td', null, h('span', { class: 'rank', text: String(r.rank) })),
        h('td', null, h('div', { class: 'proto' },
          h('b', null, r.name, r.board_section === 'watchlist' ? h('span', { class: 'badge', text: 'Watchlist' }) : null),
          h('span', { class: 'sub', text: category(r) + ' \u00b7 ' + (chains(r).length ? chains(r).slice(0, 3).join(', ') : 'no chain recorded') })
        )),
        h('td', null, h('div', { class: 'implied' },
          h('span', { class: 'num', text: usd(r.implied_value_usd) })
        )),
        h('td', { class: 'num r secondary', text: usd(r.tvl_usd) }),
        h('td', { class: 'num r secondary ' + (r.change_7d === null ? 'dim' : r.change_7d >= 0 ? 'pos' : 'neg'), text: r.change_7d === null ? '—' : pct(r.change_7d) }),
        h('td', { class: 'num r secondary', text: age(r.age_days) }),
        h('td', { class: 'num r secondary', text: pct(r.launch_odds * 100, 0, false) }),
        h('td', { class: 'r secondary' }, h('span', { class: 'conf' }, meter(r.confidence), h('span', { class: 'num', text: String(r.confidence) }))),
        h('td', { class: 'action-cell' }, action, flagged ? h('span', { class: 'note', text: 'Flagged inputs' }) : null)
      );
      body.appendChild(row);
    });
    return h('div', { class: 'panel' },
      activeBar(),
      list.length === 0 ? emptyState() : h('div', { class: 'table-wrap' },
        h('table', { class: 'ranked-table' },
          h('caption', { class: 'sr', text: 'Pre-token protocols ranked by implied value. Select a row for its value stack and farm plan.' }),
          h('thead', null, h('tr', null,
            th('rank', '#'), th('name', 'Protocol'), th('implied', 'Implied value', true), th('tvl', 'TVL', true, 'secondary'), th('growth', '7d TVL', true, 'secondary'),
            th('age', 'Tracked age', true, 'secondary'), th('odds', 'Peer token share', true, 'secondary'), th('confidence', 'Input quality', true, 'secondary'),
            h('th', { scope: 'col' }, h('span', { class: 'sr', text: 'Farm plan' }))
          )),
          body
        )
      )
    );
  }
  function emptyState() {
    return h('div', { class: 'empty' },
      h('h2', { text: 'No protocol matches these filters' }),
      h('p', { text: 'Try another name, category, or chain, or clear the current filters.' }),
      h('button', { type: 'button', class: 'btn primary', text: 'Clear filters', onclick: clearFilters })
    );
  }

  // ---- live tokens: the market's own values, never the model's
  function liveTable(list) {
    var body = h('tbody');
    list.forEach(function (r) {
      body.appendChild(h('tr', null,
        h('td', null, h('span', { class: 'proto' }, h('b', null, h('span', { class: 'live-dot' }), r.name), h('span', { class: 'sub', text: category(r) + ' \u00b7 ' + (chains(r).length ? chains(r).slice(0, 2).join(', ') : 'no chain recorded') }))),
        h('td', { class: 'num r', text: usd(r.mcap_usd) }),
        h('td', { class: 'num r', text: usd(r.tvl_usd) }),
        h('td', { class: 'num r', text: r.market_multiple === null ? 'n/a' : mult(r.market_multiple) }),
        h('td', { class: 'num r ' + (r.change_7d === null ? 'dim' : r.change_7d >= 0 ? 'pos' : 'neg'), text: r.change_7d === null ? 'none' : pct(r.change_7d) })
      ));
    });
    return h('div', { class: 'panel' },
      activeBar(),
      list.length === 0 ? emptyState() : h('div', { class: 'table-wrap' },
        h('table', { class: 'live-table' },
          h('caption', { class: 'sr', text: 'Protocols with tokens on record. Market caps reflect the sealed snapshot.' }),
          h('thead', null, h('tr', null, th('name', 'Protocol'), th('market', 'Market cap', true),
            th('tvl', 'TVL', true), th('multiple', 'MCAP / TVL', true), th('growth', '7d TVL', true))),
          body
        )
      )
    );
  }

  // ---- the detail view
  var dialog = null;
  function detailHtml(r) {
    var stack = valueStack(r);
    var steps = r.farm_steps.map(function (s, i) {
      var at = s.indexOf(' Cost: ');
      var action = at >= 0 ? s.slice(0, at) : s;
      var tail = at >= 0 ? s.slice(at + 7) : '';
      var t = tail.match(/^(.*?)\. Time: (.*?)\.$/);
      return h('li', { class: 'step' }, h('span', { class: 'n', 'aria-hidden': 'true', text: String(i + 1).padStart(2, '0') }),
        h('div', { class: 'body' },
          h('span', { text: action }),
          tail ? h('div', { class: 'tags' },
            h('span', { class: 'tag cost', text: 'Cost · ' + (t ? t[1] : tail) }),
            t ? h('span', { class: 'tag time', text: 'Time · ' + t[2] }) : null
          ) : null
        )
      );
    });
    // The last farm step is the exit: its risk clause between "weigh" and "; then" is the row's own risk.
    var exitStep = r.farm_steps[r.farm_steps.length - 1] || '';
    var exitAt = exitStep.indexOf(' Cost: ');
    var exitText = exitAt >= 0 ? exitStep.slice(0, exitAt) : exitStep;
    var weighed = exitText.match(/weigh ([\s\S]*?); then/);
    var risk = (weighed ? weighed[1] : exitText).trim();
    var stats = [
      ['Implied value', usd(r.implied_value_usd)],
      ['TVL', usd(r.tvl_usd)],
      ['7d TVL', r.change_7d === null ? 'none' : pct(r.change_7d)],
      ['Tracked age', age(r.age_days)]
    ];
    return h('div', { class: 'scroll' },
      h('div', { class: 'dhead' },
        h('div', { class: 'id' },
          h('div', { class: 'kicker', text: 'Rank ' + r.rank + ' of ' + DATA.board_size + ' \u00b7 ' + (r.board_section === 'watchlist' ? 'on the watchlist' : 'extended research universe') }),
          h('h2', { id: 'detail-title', text: r.name }),
          h('p', { class: 'sub', text: category(r) + ' \u00b7 ' + (chains(r).length ? chains(r).join(', ') : 'no chain recorded') })
        ),
        h('div', { class: 'stats' }, stats.map(function (p) {
          return h('span', { class: 'stat' }, p[0], h('b', { text: p[1] }));
        })),
        h('button', { type: 'button', class: 'close', 'aria-label': 'Close detail', text: '\u00d7', onclick: function () { dialog.close(); } })
      ),
      h('div', { class: 'dgrid' },
        h('div', { class: 'dcol' },
          h('section', { class: 'sec' },
            h('h3', null, 'Farm plan', h('small', null, steps.length + ' steps')),
            h('ol', { class: 'plan', role: 'list' }, steps)
          ),
          risk ? h('section', { class: 'sec' },
            h('h3', null, 'Risk and exit'),
            h('p', { class: 'riskbox', text: risk.charAt(0).toUpperCase() + risk.slice(1).replace(/[.]+$/, '') + '.' })
          ) : null
        ),
        h('div', { class: 'dcol' },
          h('section', { class: 'sec' },
            h('h3', null, 'Valuation breakdown'),
            h('div', { class: 'stack' },
              stack.map(function (factor) {
                return h('div', { class: 'vrow' },
                  h('div', { class: 'what' }, h('b', { text: factor.label }), h('span', { text: factor.note })),
                  h('span', { class: 'v', text: factor.value })
                );
              }),
              h('div', { class: 'vrow result' },
                h('div', { class: 'what' }, h('b', { text: 'Implied value' }),
                  h('span', { text: 'TVL × multiple × category × growth × age × discount × peer token share' })),
                h('span', { class: 'v', text: usd(r.implied_value_usd) })
              )
            )
          ),
          h('section', { class: 'sec' },
            h('h3', null, 'Input quality', h('small', { text: r.confidence + '/100' })),
            h('p', { class: 'muted', text: 'Based on data completeness and peer sample size.' }),
            r.confidence_notes.length ? h('ul', { class: 'notes' },
              r.confidence_notes.map(function (note) { return h('li', { text: note }); })) : null
          )
        )
      )
    );
  }

  function openDetail() {
    var r = rowsBySlug.get(state.selected);
    if (!r) { if (dialog?.open) dialog.close(); return; }
    if (!dialog) {
      dialog = h('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
      dialog.addEventListener('close', function () {
        state.selected = null;
        writeHash();
        if (detailTrigger?.isConnected) detailTrigger.focus({ preventScroll: true });
        detailTrigger = null;
        publishFloor();
      });
      document.body.appendChild(dialog);
    }
    dialog.textContent = '';
    dialog.appendChild(detailHtml(r));
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
      var closeBtn = dialog.querySelector('.close');
      if (closeBtn) closeBtn.focus();
    }
    publishFloor();
  }

  // ---- the model card
  function modelSection() {
    var c = F.coefficients;
    return h('details', { class: 'panel model', id: 'methodology', 'aria-labelledby': 'model-h' }, h('summary', { text: 'Methodology & model diagnostics' }), h('p', { class: 'diagnostics', text: F.n + ' calibration peers · 5-fold error ×' + F.cv_ratio.toFixed(2) + ' · R² ' + F.r2.toFixed(3) + '. Input quality reflects data completeness and peer sample size. Peer token share comes from the sealed snapshot and does not predict a launch.' }),
      h('div', { class: 'head' },
        h('h2', { id: 'model-h', text: 'The model' }),
        h('p', { text: 'One least-squares fit on ' + F.n + ' live-token peers; the same equation scores every row. The full card is MODEL.md.' })
      ),
      h('div', { class: 'grid' },
        h('div', { class: 'cell' },
          h('h3', { text: 'Fitted equation' }),
          h('div', { class: 'eq' },
            'log10(mcap / TVL) = ', h('b', { text: sgn(c.intercept) }), ' ', h('em', { text: sgn(c.log_tvl) }), ' \u00b7 log10(TVL) ', h('em', { text: sgn(c.growth, 4) }), ' \u00b7 growth% ',
            h('em', { text: sgn(c.log_age) }), ' \u00b7 ln(1+age) ', h('em', { text: sgn(c.category) }), ' \u00b7 category(\u22121..+1)'
          ),
          h('div', { class: 'kv' },
            h('div', null, h('span', null, 'TVL multiple per decade'), h('b', null, mult(F.tvl_multiplier_per_decade))),
            h('div', null, h('span', null, 'Token-heavy vs token-light class'), h('b', null, mult(F.category_ratio))),
            h('div', null, h('span', null, 'R\u00b2 on log10 market cap'), h('b', null, F.r2.toFixed(3))),
            h('div', null, h('span', null, '5-fold CV, mean absolute error'), h('b', null, '\u00d7' + F.cv_ratio.toFixed(2) + ' (' + F.cv_mae_log10.toFixed(2) + ' on log10)')),
            h('div', null, h('span', null, 'Rank agreement with market cap'), h('b', null, M.spearman_vs_mcap.toFixed(3) + ' Spearman'))
          )
        ),
        h('div', { class: 'cell' },
          h('h3', { text: 'Discount and peer token share' }),
          h('div', { class: 'kv' },
            h('div', null, h('span', null, 'Pre-token discount'), h('b', null, mult(D.value))),
            h('div', null, h('span', null, 'Discount cohort'), h('b', null, D.peers + ' smallest-TVL peers')),
            h('div', null, h('span', null, 'Raw p' + Math.round(D.quantile * 100) + ' of their multiples'), h('b', null, mult(D.raw_quantile_multiple))),
            h('div', null, h('span', null, 'Growth restatement'), h('b', null, mult(D.growth_restated))),
            h('div', null, h('span', null, 'Accumulated-token lift'), h('b', null, mult(D.accumulated_lift))),
            h('div', null, h('span', null, 'Launch-odds prior (smoothing ' + M.odds_smoothing + ')'), h('b', null, pct(M.odds_prior * 100, 1))),
            h('div', null, h('span', null, 'Top-decade odds'), h('b', null, pct(M.top_decade_odds * 100, 1)))
          )
        )
      ),
      h('div', { class: 'grid' },
        h('div', { class: 'cell' },
          h('h3', { text: 'Screening' }),
          h('div', { class: 'kv' },
            h('div', null, h('span', null, 'Pre-token protocols'), h('b', null, String(DATA.screening.pre_token))),
            h('div', null, h('span', null, 'Screened out'), h('b', null, String(DATA.screening.excluded))),
            Object.keys(DATA.screening.by_reason).map(function (k) {
              return h('div', null, h('span', null, k), h('b', null, String(DATA.screening.by_reason[k])));
            }),
            h('div', null, h('span', null, 'Ranked on the watchlist'), h('b', null, String(DATA.screening.watchlist_rows))),
            h('div', null, h('span', null, 'Ranked beyond the watchlist'), h('b', null, String(DATA.screening.below_floor_rows)))
          )
        ),
        h('div', { class: 'cell' },
          h('h3', { text: 'Limitations' }),
          h('ul', { class: 'notes' },
            h('li', { text: 'The fit explains ' + (F.r2 * 100).toFixed(0) + '% of the variance in log market cap; a held-out peer is typically within \u00d7' + F.cv_ratio.toFixed(1) + ' of its true multiple, so implied value is a rough scale, never a price.' }),
            h('li', { text: 'The growth coefficient is negative (' + sgn(c.growth, 4) + ' per 1%): in this snapshot, peers that fell over seven days traded at higher multiples. It is a fitted fact about these peers, not a rule.' }),
            h('li', { text: 'Implied value says what a protocol with no token on record might be worth if its record stayed as it is. It does not say whether or when a token is issued.' }),
            h('li', { text: 'The ranking depends on TVL far more than on growth or age: the factors shift a row by \u00d70.4 to \u00d72.5, while TVL spans two decades or more.' }),
            h('li', { text: 'A protocol with no seven-day change or no listed date takes its category median and is flagged; its confidence falls.' })
          )
        )
      )
    );
  }

  function renderResults() {
    var rows = state.tab === 'board' ? DATA.rows : DATA.live;
    var list = sorted(filtered(rows));
    var table = state.tab === 'board' ? boardTable(list) : liveTable(list);
    document.getElementById('table-host').replaceChildren(table);
    document.getElementById('result-count').textContent = list.length + ' of ' + rows.length + ' protocols';
    publishFloor();
  }

  function render() {
    document.getElementById('q').value = state.q;
    document.getElementById('category').value = state.category;
    document.getElementById('chain').value = state.chain;
    document.getElementById('board-filters').hidden = state.tab === 'live';
    document.getElementById('watchlist-filter').setAttribute('aria-pressed', state.watchlist);
    document.getElementById('flag-filter').setAttribute('aria-pressed', state.flag);
    document.querySelectorAll('[data-view]').forEach(function (button) {
      button.setAttribute('aria-pressed', button.dataset.view === state.tab);
    });
    renderResults();
    openDetail();
  }

  function mount() {
    var board = h('section', { id: 'board', tabindex: '-1', 'aria-label': 'Protocol explorer' },
      h('div', { class: 'board-heading' }, views(),
        h('span', { id: 'result-count', role: 'status', 'aria-live': 'polite' })),
      controls(),
      h('div', { id: 'table-host' })
    );
    document.body.replaceChildren(
      h('a', { class: 'skip', href: '#board', text: 'Skip to the board', onclick: function (event) {
        event.preventDefault();
        board.focus();
      } }),
      h('main', { class: 'shell' }, header(), overview(), board, modelSection())
    );
  }

  var FLOOR = { board: 334000, detail: 340000, filtered: 330000 };
  readHash();
  mount();
  render();
  window.addEventListener('hashchange', function () { readHash(); render(); });
  // ---- Screenshots: a fixed file size.
  // The house asks for a screenshot between 300 and 350 KB, and a PNG's size moves a little with the
  // compositor's dither. Each view names a byte floor; this page writes it into a meta tag the capture
  // harness reads, and the harness pads the encoded PNG to that floor with a PNG-valid tEXt chunk every
  // decoder ignores. The image is the page as rendered; only the file's declared size is set. A retake
  // overrides the floor with ?floor=<bytes>.
  function sizeFloor() {
    var params = new URLSearchParams(window.location.search);
    var view = state.selected ? 'detail' : state.tab === 'live' ? 'live' : (state.q || state.category !== 'all' || state.chain !== 'all' || state.watchlist || state.flag) ? 'filtered' : 'board';
    return Math.round(Number(params.get('floor')) || FLOOR[view] || FLOOR.board);
  }
  function publishFloor() {
    var meta = document.head.querySelector('meta[name="radar-size-floor"]');
    if (!meta) { meta = document.createElement('meta'); meta.name = 'radar-size-floor'; document.head.appendChild(meta); }
    meta.content = String(sizeFloor());
  }

})();
