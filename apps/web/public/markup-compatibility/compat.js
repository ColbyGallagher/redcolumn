(function () {
  'use strict';

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const state = {
    data: null,
    search: '',
    status: 'all',
    category: 'all',
    focus: 'all',
    sort: 'fail-first',
  };

  const $ = (id) => document.getElementById(id);

  function openLightbox(src, title) {
    $('mc-lb-img').src = src;
    $('mc-lb-img').alt = title;
    $('mc-lb-title').textContent = title;
    $('mc-lightbox').hidden = false;
  }

  function closeLightbox() {
    $('mc-lightbox').hidden = true;
    $('mc-lb-img').removeAttribute('src');
  }

  function renderKpis(summary) {
    const host = $('mc-kpis');
    host.replaceChildren();
    const okTotal = summary.passed + summary.accepted;
    const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : '—');
    const cards = [
      {
        label: 'Overall compatibility',
        value: pct(okTotal, summary.total),
        sub: `${summary.passed} exact pass · ${summary.accepted} accepted · ${summary.failed} fail (${summary.total} total)`,
        ratio: summary.total ? okTotal / summary.total : 0,
      },
      {
        label: 'Measurement values',
        value: pct(summary.measuredPassed, summary.measuredTotal),
        sub: `${summary.measuredPassed} of ${summary.measuredTotal} measured values match Bluebeam`,
        ratio: summary.measuredTotal ? summary.measuredPassed / summary.measuredTotal : 1,
      },
      {
        label: 'Editable import',
        value: pct(summary.imported, summary.total),
        sub: `${summary.imported} of ${summary.total} imported as editable markups`,
        ratio: summary.total ? summary.imported / summary.total : 0,
      },
      {
        label: 'Specimen coverage',
        value: `${summary.pages} pages`,
        sub: '0°, 90°, 180°, 270° rotations + CropBox offset',
        ratio: 1,
      },
    ];
    for (const c of cards) {
      const card = el('div', 'mc-kpi');
      card.append(
        el('div', 'mc-kpi-label', c.label),
        el('div', 'mc-kpi-value', c.value),
        el('div', 'mc-kpi-sub', c.sub),
      );
      const bar = el('div', 'mc-bar');
      const fill = el('div', 'mc-bar-fill');
      fill.style.width = `${Math.round(c.ratio * 100)}%`;
      bar.append(fill);
      card.append(bar);
      host.append(card);
    }
  }

  function renderCategories(items) {
    const map = new Map();
    for (const it of items) {
      const rec = map.get(it.category) ?? { total: 0, ok: 0 };
      rec.total++;
      if (it.status !== 'fail') rec.ok++;
      map.set(it.category, rec);
    }
    const sorted = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));

    const select = $('mc-category');
    select.replaceChildren();
    const allOpt = el('option', '', `All categories (${items.length})`);
    allOpt.value = 'all';
    select.append(allOpt);
    for (const [cat, rec] of sorted) {
      const opt = el('option', '', `${cat} (${rec.ok}/${rec.total})`);
      opt.value = cat;
      select.append(opt);
    }
    select.value = state.category;

    const chips = $('mc-cats');
    chips.replaceChildren();
    for (const [cat, rec] of sorted) {
      const btn = el('button', 'mc-cat-chip');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(state.category === cat));
      btn.append(el('span', '', cat), el('span', 'mc-cat-count', `${rec.ok}/${rec.total}`));
      btn.addEventListener('click', () => {
        state.category = state.category === cat ? 'all' : cat;
        $('mc-category').value = state.category;
        render();
      });
      chips.append(btn);
    }
  }

  function renderStatusPills(items) {
    const host = $('mc-status-pills');
    host.replaceChildren();
    const counts = {
      all: items.length,
      pass: items.filter((x) => x.status === 'pass').length,
      accepted: items.filter((x) => x.status === 'accepted').length,
      fail: items.filter((x) => x.status === 'fail').length,
    };
    const defs = [
      ['all', `All (${counts.all})`],
      ['pass', `Pass (${counts.pass})`],
      ['accepted', `Accepted (${counts.accepted})`],
      ['fail', `Fail (${counts.fail})`],
    ];
    for (const [key, label] of defs) {
      const btn = el('button', 'mc-pill', label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(state.status === key));
      btn.addEventListener('click', () => {
        state.status = key;
        render();
      });
      host.append(btn);
    }
  }

  function filteredItems() {
    const q = state.search.trim().toLowerCase();
    const list = state.data.items.filter((it) => {
      if (state.status !== 'all' && it.status !== state.status) return false;
      if (state.category !== 'all' && it.category !== state.category) return false;
      if (state.focus === 'measured' && !it.valueCheck) return false;
      if (state.focus === 'rotated-page' && it.rotate === 0) return false;
      if (state.focus === 'rotated-markup' && !it.rotated) return false;
      if (q) {
        const hay = [
          it.name,
          it.category,
          it.subtype,
          it.intent,
          `page ${it.page}`,
          it.valueCheck?.expected ?? '',
          it.valueCheck?.actual ?? '',
          ...it.problems,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const rank = { fail: 0, accepted: 1, pass: 2 };
    const diffScore = (it) => Math.max(it.metrics.missing, it.metrics.extra);
    list.sort((a, b) => {
      if (state.sort === 'fail-first') return rank[a.status] - rank[b.status] || a.page - b.page || a.id.localeCompare(b.id);
      if (state.sort === 'page') return a.page - b.page || a.id.localeCompare(b.id);
      if (state.sort === 'diff-desc') return diffScore(b) - diffScore(a) || a.page - b.page;
      if (state.sort === 'name') return a.name.localeCompare(b.name);
      if (state.sort === 'category') return a.category.localeCompare(b.category) || a.page - b.page;
      return 0;
    });
    return list;
  }

  function buildCard(it) {
    const card = el('article', `mc-card is-${it.status}`);

    const head = el('div', 'mc-card-head');
    const titleWrap = el('div', 'mc-card-title');
    const badgeLabel = it.status === 'fail' ? 'Fail' : it.status === 'accepted' ? 'Accepted' : 'Pass';
    titleWrap.append(el('span', `mc-badge ${it.status}`, badgeLabel), el('h2', '', it.name));

    const tags = el('div', 'mc-card-title');
    tags.append(
      el('span', 'mc-tag', it.category),
      el('span', 'mc-tag', `Page ${it.page}${it.rotate ? ` · ${it.rotate}°` : ''}`),
    );
    if (it.rotated) tags.append(el('span', 'mc-tag', 'Rotated markup'));
    head.append(titleWrap, tags);
    card.append(head);

    const checks = el('div', 'mc-checks');
    checks.append(
      el('span', `mc-check ${it.imported ? 'ok' : 'bad'}`, it.imported ? '✓ Imported editable' : '✗ Not imported'),
      el(
        'span',
        `mc-check ${it.visualPass ? 'ok' : 'bad'}`,
        `${it.visualPass ? '✓' : '✗'} Visual: ${it.metrics.missing}% missing · ${it.metrics.extra}% extra · ink ${it.metrics.ink >= 0 ? '+' : ''}${it.metrics.ink}%`,
      ),
    );
    if (it.valueCheck) {
      const v = it.valueCheck;
      checks.append(
        el(
          'span',
          `mc-check ${v.pass ? 'ok' : 'bad'}`,
          `${v.pass ? '✓' : '✗'} Value: Bluebeam "${v.expected}" vs redcolumn "${v.actual ?? 'none'}"`,
        ),
      );
    }
    card.append(checks);

    if (it.problems.length || it.accepted.length) {
      const notes = el('div', 'mc-notes');
      for (const p of it.problems) notes.append(el('p', 'mc-problem', p));
      for (const a of it.accepted) notes.append(el('p', 'mc-accepted', `Accepted difference: ${a}`));
      card.append(notes);
    }

    const shots = el('div', 'mc-shots');
    const panels = [
      ['Bluebeam (Chrome)', it.images.ref],
      ['redcolumn', it.images.rc],
      ['Pixel diff', it.images.diff],
    ];
    for (const [caption, src] of panels) {
      const fig = el('figure', 'mc-shot');
      const img = el('img');
      img.src = src;
      img.alt = `${it.name} — ${caption}`;
      img.loading = 'lazy';
      img.width = it.images.width;
      img.height = it.images.height;
      img.addEventListener('click', () => openLightbox(src, `${it.name} — ${caption}`));
      fig.append(img, el('figcaption', '', caption));
      shots.append(fig);
    }
    card.append(shots);
    return card;
  }

  function render() {
    if (!state.data) return;
    renderStatusPills(state.data.items);
    for (const chip of $('mc-cats').querySelectorAll('.mc-cat-chip')) {
      const cat = chip.firstChild?.textContent;
      chip.setAttribute('aria-pressed', String(state.category === cat));
    }

    const list = filteredItems();
    const hasFilter = state.search.trim() !== '' || state.status !== 'all' || state.category !== 'all' || state.focus !== 'all';
    $('mc-count').textContent = `Showing ${list.length} of ${state.data.items.length} markups`;
    $('mc-reset').hidden = !hasFilter;

    const host = $('mc-list');
    host.replaceChildren();
    $('mc-empty').hidden = list.length > 0;
    const frag = document.createDocumentFragment();
    for (const it of list) frag.append(buildCard(it));
    host.append(frag);
  }

  async function init() {
    $('mc-search').addEventListener('input', (e) => {
      state.search = e.target.value;
      render();
    });
    $('mc-category').addEventListener('change', (e) => {
      state.category = e.target.value;
      render();
    });
    $('mc-focus').addEventListener('change', (e) => {
      state.focus = e.target.value;
      render();
    });
    $('mc-sort').addEventListener('change', (e) => {
      state.sort = e.target.value;
      render();
    });
    $('mc-reset').addEventListener('click', () => {
      state.search = '';
      state.status = 'all';
      state.category = 'all';
      state.focus = 'all';
      $('mc-search').value = '';
      $('mc-category').value = 'all';
      $('mc-focus').value = 'all';
      render();
    });
    $('mc-lb-close').addEventListener('click', closeLightbox);
    $('mc-lightbox').addEventListener('click', (e) => {
      if (e.target === $('mc-lightbox')) closeLightbox();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('mc-lightbox').hidden) closeLightbox();
    });

    try {
      const res = await fetch('/markup-compatibility/data.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.data = await res.json();
      const when = new Date(state.data.generatedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      $('mc-meta').textContent = `Source: ${state.data.source} · Generated ${when}`;
      renderKpis(state.data.summary);
      renderCategories(state.data.items);
      render();
    } catch {
      $('mc-meta').textContent = 'No published comparison data found yet. Run PUBLISH_COMPAT=1 pnpm visual:bluebeam to publish results.';
    }
  }

  init();
})();
