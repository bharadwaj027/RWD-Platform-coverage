(function(){
  // ---------- Config (loaded from config.json, with a built-in fallback so the
  // tool still works if it's opened in a context that can't fetch local files) ----------
  const DEFAULT_CONFIG = {
    platforms: ['Desktop', 'RWD Tablet', 'RWD Mobile'],
    // Full platform names used in the generated VPAT text (the tool's short internal
    // labels aren't the wording VPATs use). Editable in config.json.
    vpatLabels: {
      'Desktop': 'Desktop',
      'RWD Tablet': 'Responsive Web Design Tablet',
      'RWD Mobile': 'Responsive Web Design Mobile'
    },
    sourceDefaults: { web: 'Desktop', tablet: 'RWD Tablet', mobile: 'RWD Mobile' },
    columns: {
      page: 'Test Unit',
      summary: 'Summary',
      checkpoint: 'Checkpoint',
      ruleId: 'Rule Id',
      issueStatus: 'Issue Status',
      successCriteria: 'Success Criteria',
      checkpointGroup: 'Checkpoint Group',
      unitType: 'Unit Type',
      issueId: 'Issue ID',
      impact: 'Impact',
      description: 'Description'
    },
    siteWidePageName: 'project wide'
  };

  let CONFIG = DEFAULT_CONFIG;

  // "Components as pages" variant (opened via components-as-pages.html, i.e.
  // index.html?mode=components-as-pages): no component mapping step — each component is
  // listed under its own name with its own issue platforms, exactly like a page. It is the suite's
  // "RWD Coverage" tab, so the page carries no "Components as pages" label of its own.
  const COMPONENTS_AS_PAGES = new URLSearchParams(location.search).get('mode') === 'components-as-pages';
  let PLATFORMS = [];

  // Conformance Calculator data sources (the single source of truth for issue/VPAT
  // info — no duplicate database is kept in this tool):
  //   VPAT_LOOKUP  — from bulleted_vpat_text.json, keyed by Rule ID. Primary source of
  //                  VPAT prose: { one, multiple, short, cp, standard, issueType, impact }.
  //   ISSUE_DESC   — from issue-descriptions.json, keyed by id. Supporting source of
  //                  issue descriptions / checkpoint mapping: { short, desc, cp, standards }.
  // Both load at startup; if either can't be fetched the tool still works and falls back
  // to emitting the page list on its own (it never invents VPAT wording).
  let VPAT_LOOKUP = {};
  let VPAT_LOOKUP_CP = {};  // 'rule|checkpoint' -> entry: a rule whose wording differs by checkpoint (alt-text-missing 1.1.1.a / 1.1.1.b)
  let ISSUE_DESC = {};

  // bulleted_vpat_text.json is an array of VPAT-Generator rows. Index it by Rule ID,
  // preferring the row that actually carries prose when a rule appears more than once.
  // The checkpoint id ("1.1.1.b") in a Checkpoint value, or ''.
  function cpIdOf(v){
    const m = /\b(\d+\.\d+\.\d+\.[a-z])\b/i.exec(String(v || ''));
    return m ? m[1].toLowerCase() : '';
  }
  // RULE_SC: rule -> criteria it belongs to; RULE_BY_TEXT: short / description text -> ['rule@criterion'].
  // Built from both data files; used to spot a Rule ID picked for the wrong criterion (see resolveRule).
  const RULE_SC = {}, RULE_BY_TEXT = {};
  const normWords = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  function noteRuleText(rid, checkpoint, texts){
    const m = /^(\d+\.\d+\.\d+)/.exec(String(checkpoint || ''));
    if (!rid || !m) return;
    (RULE_SC[rid] = RULE_SC[rid] || new Set()).add(m[1]);
    texts.forEach(t => { const k = normWords(t); if (k) (RULE_BY_TEXT[k] = RULE_BY_TEXT[k] || new Set()).add(rid + '@' + m[1]); });
  }
  function buildVpatLookup(rows){
    const map = {};
    const byCp = {};
    (rows || []).forEach(r => noteRuleText((r['Rule ID'] || '').toString().trim().toLowerCase(), r['Checkpoint'], [r['Short Text'], r['Description Text']]));
    (rows || []).forEach(r => {
      const rid = (r['Rule ID'] || '').toString().trim().toLowerCase();
      if (!rid) return;
      const entry = {
        one: r['VPAT Text One'] || null,
        multiple: r['VPAT Text Multiple'] || null,
        short: r['Short Text'] || r['Removed Short Text'] || null,
        cp: r['Checkpoint'] || null,
        standard: r['Standard'] || null,
        issueType: r['Issue Type'] || null,
        impact: r['Impact'] || null
      };
      const better = ex => !ex || (!(ex.one || ex.multiple) && (entry.one || entry.multiple));
      if (better(map[rid])) map[rid] = entry;
      const cpk = cpIdOf(entry.cp);
      if (cpk && better(byCp[rid + '|' + cpk])) byCp[rid + '|' + cpk] = entry;
    });
    VPAT_LOOKUP_CP = byCp;
    return map;
  }

  // issue-descriptions.json is an array keyed by `id`. Keep the supporting fields.
  function buildIssueDesc(rows){
    const map = {};
    (rows || []).forEach(it => {
      const id = (it.id || '').toString().trim().toLowerCase();
      if (!id) return;
      const d0 = (it.data && it.data[0]) || {};
      (it.data || []).forEach(q => noteRuleText(id, q.checkpoint, [it.shortText, it.issueDescText]));
      map[id] = {
        short: it.shortText || null,
        desc: it.issueDescText || null,
        cp: d0.checkpoint || null,
        standards: d0.standards || []
      };
    });
    return map;
  }

  // Resolve a rule's entry: bulleted_vpat_text.json first (Rule ID), enriched from
  // issue-descriptions.json for any missing supporting field. Returns null if neither
  // source knows the rule. VPAT prose (one/multiple) only ever comes from the bulleted
  // source — issue-descriptions never supplies prose (so wording is never invented).
  // With a checkpoint, that checkpoint's own row wins when it has prose.
  function vpatEntry(ruleId, checkpoint){
    const rid = (ruleId || '').toString().trim().toLowerCase();
    if (!rid) return null;
    const own = VPAT_LOOKUP_CP[rid + '|' + cpIdOf(checkpoint)];
    const base = (own && (own.one || own.multiple)) ? own : VPAT_LOOKUP[rid];
    const desc = ISSUE_DESC[rid];
    if (!base && !desc) return null;
    const e = base ? Object.assign({}, base) : { one: null, multiple: null };
    if (desc) {
      if (!e.short) e.short = desc.short;
      if (!e.cp) e.cp = desc.cp;
      if (!e.description) e.description = desc.desc;
    }
    return e;
  }

  // ---------- Which rule an issue's remark is written from (same rules as the Conformance Calculator) ----------
  // Auditor issue Rule IDs that are a variant of a rule the VPAT sheet words: -> [rule, checkpoint].
  const RULE_ALIAS = {
    'alt-text-dynamic-image-inconsistent-active': ['alt-text-dynamic-image-inconsistent', '1.1.1.a'],
    'nonvisual-description-missing-multimedia': ['nonvisual-description-missing', '1.2.3.a'],
    'audio-description-inadequate-aa': ['audio-description-inadequate', '1.2.5.a']
  };
  // Automated (axe DevTools) issues whose pages go into a manual rule's remark, under one criterion only. Matched by
  // Rule ID, or by the issue's Summary / Description text. `label` names them in the hint under the VPAT text.
  const RULE_MERGE = [
    { sc: '1.1.1', into: 'alt-text-missing', cp: '1.1.1.b', label: 'Informative images must have accessible names', re: /informative images must have accessible names/i },
    { sc: '1.3.1', into: 'semantic-heading', cp: '', label: 'Headings must use heading markup', re: /headings must use heading markup/i },
    { sc: '1.4.3', into: 'contrast-text-4.5-1', cp: '', label: 'Text must have sufficient color contrast', re: /text must have sufficient colou?r contrast/i },
    { sc: '1.4.3', into: 'contrast-text-4.5-1', cp: '', label: 'The color contrast ratio between text and its background is less than 4.5:1 (color-contrast)', rule: 'color-contrast', re: /the colou?r contrast ratio between text and its background is less than 4\.5:1/i }
  ];
  function resolveRule(x){
    const rid = (x.ruleId || '').toLowerCase();
    const sc = (/(\d+\.\d+\.\d+)/.exec(x.sc || '') || [])[1] || '';
    if (RULE_ALIAS[rid]) return { ruleId: RULE_ALIAS[rid][0], cp: RULE_ALIAS[rid][1] };
    const text = (x.summary || '') + ' ' + (x.desc || '');
    const m = RULE_MERGE.find(r => r.sc === sc && rid !== r.into && ((r.rule && rid === r.rule) || r.re.test(text)));
    if (m) return { ruleId: m.into, cp: m.cp, note: { kind: 'merged', label: m.label } };
    // A Rule ID that belongs to other criteria only (picked by mistake in Auditor): use the rule its Summary matches.
    if (rid && sc && RULE_SC[rid] && !RULE_SC[rid].has(sc)) {
      const hit = [normWords(x.summary), normWords(x.desc)].map(t => [...(RULE_BY_TEXT[t] || [])].find(v => v.split('@')[1] === sc)).find(Boolean);
      const to = hit ? hit.split('@')[0] : '';
      return { ruleId: to, note: { kind: 'fixed', label: x.ruleId, to } };
    }
    return null;
  }

  // Platform parsing (Summary prefix -> platforms) and the whole page/rule model now live
  // in redistribute.js (RWDModel), shared with the regression test. This file keeps only
  // presentation + the shared-unit mapping UI.
  function applyConfig(cfg){
    CONFIG = cfg;
    PLATFORMS = cfg.platforms.slice();
  }

  applyConfig(DEFAULT_CONFIG); // safe to use immediately; upgraded below if config.json loads

  fetch('./config.json')
    .then(res => (res.ok ? res.json() : null))
    .then(cfg => {
      if (cfg && cfg.platforms) {
        applyConfig(cfg);
        if (state.pages.length) {
          state.vpatDuplicates = computeVpatDuplicates();
          render();
        }
      }
    })
    .catch(() => { /* keep DEFAULT_CONFIG */ });

  fetch('./bulleted_vpat_text.json?v=2')
    .then(res => (res.ok ? res.json() : null))
    .then(rows => {
      if (rows) {
        VPAT_LOOKUP = buildVpatLookup(rows);
        if (state.pages.length) recompute(false);
      }
    })
    .catch(() => { /* keep empty VPAT_LOOKUP — page list still generated */ });

  fetch('./issue-descriptions.json')
    .then(res => (res.ok ? res.json() : null))
    .then(rows => {
      if (rows) {
        ISSUE_DESC = buildIssueDesc(rows);
        if (state.pages.length) recompute(false);
      }
    })
    .catch(() => { /* supporting source only */ });

  // DOM wiring only — which upload zone maps to which element ids. The platform each
  // one defaults to when an issue has no prefix comes from CONFIG.sourceDefaults instead,
  // so that mapping can be edited in config.json without touching this file.
  const SOURCES = {
    web:    { inputId: 'file-web',    statusId: 'status-web',    dzId: 'dz-web' },
    tablet: { inputId: 'file-tablet', statusId: 'status-tablet', dzId: 'dz-tablet' },
    mobile: { inputId: 'file-mobile', statusId: 'status-mobile', dzId: 'dz-mobile' }
  };

  function emptyCounts(){
    const o = {};
    PLATFORMS.forEach(p => { o[p] = 0; });
    return o;
  }

  const state = {
    files: { web: null, tablet: null, mobile: null }, // { name, rows }
    pages: [],
    scGroups: [],
    sharedUnits: [],            // components + project-wide pages found in the uploads
    sharedMap: {},              // unitKey -> { mode:'all'|'pages'|'none', pages:[pageKey,...] } (persisted across recomputes)
    realPageKeys: [],           // page universe (real pages only) offered as mapping targets
    manualPages: [],            // hand-added zero-issue pages: [{ id, name, platforms:[...] }] (persisted)
    manualSeq: 0,               // id generator for manual pages
    pendingManualPlatforms: [], // platforms multi-selected for the page being added (source of truth)
    projectWideExplicit: {},    // pageKey -> bool: user overrides of the auto project-wide marking (sticks)
    pwIssueMap: {},             // issue uid (section::Issue ID) -> { mode:'all'|'pages'|'none', pages:[pageKey,...] } (persisted)
    pageCatalog: [],            // every candidate page (real + project-wide + manual) for the mark grid
    projectWideKeys: [],        // currently-marked project-wide page keys
    pwSections: [],             // project-wide issues grouped into platform sections
    remEdits: new Map(),        // SC key -> { base, html }: the user's edits to that SC's remarks
    pageFilter: '',             // results filter: only criteria with this page (page key)
    totalPages: '',             // typed "Total pages in scope" (blank = the pages known here)
    vpatDuplicates: new Set(),  // final VPAT remark strings that occur more than once (flagged "Duplicate")
    sort: { key: 'sc', dir: 'asc' },
    search: '',
    tier: 'all',
    includeClosed: false, // when false, "Closed" issues are ignored everywhere
    levelCollapsed: { A: false, AA: false, Other: false }, // WCAG level sections; false = expanded
    sectionCollapsed: { pagePresence: true, manual: true, mapping: true, projectWide: true },
    expanded: new Set(), // sc-group keys with page drill-down open
    pagesExpanded: new Set() // sc-group keys with the affected-pages table open
  };

  // WCAG conformance level per Success Criterion (2.0 / 2.1 / 2.2, Levels A & AA).
  // Levels are fixed by the spec, so this is a static lookup; anything not listed
  // (AAA or non-standard) falls into the "Other" section rather than being dropped.
  const WCAG_LEVEL = {
    '1.1.1':'A','1.2.1':'A','1.2.2':'A','1.2.3':'A','1.3.1':'A','1.3.2':'A','1.3.3':'A',
    '1.4.1':'A','1.4.2':'A','2.1.1':'A','2.1.2':'A','2.1.4':'A','2.2.1':'A','2.2.2':'A',
    '2.3.1':'A','2.4.1':'A','2.4.2':'A','2.4.3':'A','2.4.4':'A','2.5.1':'A','2.5.2':'A',
    '2.5.3':'A','2.5.4':'A','3.1.1':'A','3.2.1':'A','3.2.2':'A','3.2.6':'A','3.3.1':'A',
    '3.3.2':'A','3.3.7':'A','4.1.1':'A','4.1.2':'A',
    '1.2.4':'AA','1.2.5':'AA','1.3.4':'AA','1.3.5':'AA','1.4.3':'AA','1.4.4':'AA','1.4.5':'AA',
    '1.4.10':'AA','1.4.11':'AA','1.4.12':'AA','1.4.13':'AA','2.4.5':'AA','2.4.6':'AA','2.4.7':'AA',
    '2.4.11':'AA','2.5.7':'AA','2.5.8':'AA','3.1.2':'AA','3.2.3':'AA','3.2.4':'AA','3.3.3':'AA',
    '3.3.4':'AA','3.3.8':'AA','4.1.3':'AA'
  };
  const LEVEL_ORDER = ['A', 'AA', 'Other'];
  const LEVEL_LABEL = { A: 'Level A', AA: 'Level AA', Other: 'Other / Unspecified' };

  function levelForSc(sc){
    return WCAG_LEVEL[String(sc || '').trim()] || 'Other';
  }

  function compareSC(a, b){
    const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const x = pa[i] || 0, y = pb[i] || 0;
      if (x !== y) return x - y;
    }
    return 0;
  }

  function announce(msg){
    document.getElementById('ariaLive').textContent = msg;
  }
  // Put focus back on a button the re-render replaced (Select matches).
  function refocus(sel, attr, value){
    const b = [...document.querySelectorAll(sel)].find(x => x.getAttribute(attr) === value);
    if (b) b.focus();
  }
  // Filter boxes narrow their page list as you type (or paste), like the Calculator's.
  document.addEventListener('input', e => {
    const t = e.target;
    if (t.matches && t.matches('.map-filter')){
      const unit = t.getAttribute('data-unit');
      pasteBox('map:' + unit).raw = t.value;
      applyPasteFilter(t.closest('.mapping-unit'), mappingRealPages(), t.value, '.map-page', '.map-page-cb');
    } else if (t.matches && t.matches('.pw-filter')){
      const id = t.getAttribute('data-issue');
      pasteBox('pw:' + id).raw = t.value;
      applyPasteFilter(t.closest('.pw-issue'), issueApplicablePages(id), t.value, '.pw-page', '.pw-page-cb');
    }
  });

  function handleFile(srcKey, file){
    const cfg = SOURCES[srcKey];
    const statusEl = document.getElementById(cfg.statusId);
    const dzEl = document.getElementById(cfg.dzId);
    dzEl.classList.remove('has-error', 'is-loaded');
    statusEl.className = 'dz-status';
    statusEl.textContent = 'Reading ' + file.name + '…';

    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: function(results){
        acceptRows(srcKey, file.name, results.data || [], 'CSV');
      },
      error: function(err){
        dzEl.classList.add('has-error');
        statusEl.className = 'dz-status err';
        statusEl.textContent = 'Could not read this file: ' + err.message;
      }
    });
  }

  // Rows from a CSV file or a Test Run become this platform's issues. -> true when accepted.
  // units (Test Runs only): { pages, components } from the run's overview, so every unit the run covers is
  // present on this platform even with no issues there (redistribute.js, "Test Run units").
  function acceptRows(srcKey, name, rows, kind, units){
    const cfg = SOURCES[srcKey];
    const statusEl = document.getElementById(cfg.statusId);
    const dzEl = document.getElementById(cfg.dzId);
    dzEl.classList.remove('has-error', 'is-loaded');
    const unitCount = units ? (units.pages || []).length + (units.components || []).length : 0;
    // A run with no issues still says which units exist on this platform, so it is accepted on its unit list.
    if ((rows.length || !unitCount) && (!rows.length || !(CONFIG.columns.page in rows[0]) || !(CONFIG.columns.summary in rows[0]))) {
      dzEl.classList.add('has-error');
      statusEl.className = 'dz-status err';
      statusEl.textContent = kind === 'Test Run'
        ? 'This Test Run has no issues to load, or its issue list had no "' + CONFIG.columns.page + '" / "' + CONFIG.columns.summary + '" columns.'
        : 'This file is missing "' + CONFIG.columns.page + '" or "' + CONFIG.columns.summary + '" columns — is it an axe Auditor export?';
      return false;
    }
    state.files[srcKey] = units ? { name: name, rows: rows, units: units } : { name: name, rows: rows };
    dzEl.classList.add('is-loaded');
    statusEl.className = 'dz-status ok';
    statusEl.innerHTML = '&#10003; Loaded' + (kind === 'Test Run' ? ' from Test Run' : '') + ' &middot; ' + rows.length + ' issue rows' +
      (units ? ' &middot; ' + (units.pages || []).length + ' pages, ' + (units.components || []).length + ' components' : '') +
      '<span class="fname">' + escapeHtml(name) + '</span>';
    announce('Loaded ' + srcKey + ' ' + kind + ', ' + rows.length + ' rows.');
    recompute();
    return true;
  }

  // Components-as-pages mode, opened from A11y Helper's VPAT add-on only: load each platform's axe Auditor Test Run
  // through A11y Helper (testrun-bridge.js). From the plain link the panel stays hidden and CSVs are the way in.
  // Runs are read one after another (A11y Helper reads one at a time); a failed one doesn't stop the others.
  (function setupTestRuns(){
    const panel = document.getElementById('runPanel');
    const runs = window.A11yHelperRuns;
    if (!panel || !runs || !COMPONENTS_AS_PAGES || !runs.insideA11yHelper()) return;
    panel.hidden = false;
    const loadBtn = document.getElementById('runLoadBtn');
    const cancelBtn = document.getElementById('runCancelBtn');
    const statusEl = document.getElementById('runPanelStatus');
    const LABEL = { web: 'Desktop / Web', tablet: 'RWD Tablet', mobile: 'RWD Mobile' };
    let current = null, cancelled = false;
    const say = (msg, kind) => { statusEl.className = 'runpanel-status' + (kind ? ' ' + kind : ''); statusEl.textContent = msg; };

    async function loadAll(){
      const todo = Object.keys(SOURCES).map(k => ({ key: k, text: document.getElementById('run-' + k).value.trim() })).filter(x => x.text);
      if (!todo.length) { say('Paste at least one Test Run URL or ID.', 'err'); document.getElementById('run-web').focus(); return; }
      const bad = todo.filter(x => !runs.runIdOf(x.text));
      if (bad.length) { say(bad.map(x => LABEL[x.key]).join(', ') + ': not an axe Auditor Test Run URL or ID.', 'err'); document.getElementById('run-' + bad[0].key).focus(); return; }
      loadBtn.disabled = true;
      say('Looking for A11y Helper…');
      if (!await runs.available(1500)) { loadBtn.disabled = false; say(runs.NOT_FOUND, 'err'); return; }
      cancelled = false;
      cancelBtn.hidden = false;
      const done = [], failed = [];
      for (const x of todo) {
        if (cancelled) break;
        const dzStatus = document.getElementById(SOURCES[x.key].statusId);
        dzStatus.className = 'dz-status';
        dzStatus.textContent = 'Loading the Test Run…';
        say(LABEL[x.key] + ': opening the Test Run in axe Auditor…');
        try {
          current = runs.load(x.text, { onProgress: p => { const t = runs.progressText(p); if (t) say(LABEL[x.key] + ': ' + t); } });
          const run = await current;
          const parsed = Papa.parse(run.csv || '', { header: true, skipEmptyLines: true });
          const units = { pages: run.pages || [], components: run.components || [] };
          if (acceptRows(x.key, (run.name || 'Test Run') + ' (Test Run)', parsed.data || [], 'Test Run', units)) done.push(LABEL[x.key]);
          else failed.push(LABEL[x.key]);
        } catch (e) {
          if (e.code === 'cancelled') { dzStatus.textContent = 'Drop file here or click to browse'; break; }
          failed.push(LABEL[x.key] + ' (' + runs.errorText(e) + ')');
          dzStatus.className = 'dz-status err';
          dzStatus.textContent = runs.errorText(e);
        }
      }
      current = null;
      loadBtn.disabled = false;
      cancelBtn.hidden = true;
      if (cancelled) say('Loading was cancelled.' + (done.length ? ' Loaded: ' + done.join(', ') + '.' : ''), 'err');
      else if (failed.length) say((done.length ? 'Loaded: ' + done.join(', ') + '. ' : '') + 'Not loaded: ' + failed.join('; ') + '.', 'err');
      else say('Loaded the ' + done.join(', ') + ' Test Run' + (done.length > 1 ? 's' : '') + '.', 'ok');
    }

    loadBtn.addEventListener('click', loadAll);
    Object.keys(SOURCES).forEach(k => document.getElementById('run-' + k).addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); if (!loadBtn.disabled) loadAll(); }
    }));
    cancelBtn.addEventListener('click', () => { cancelled = true; if (current && current.cancel) current.cancel(); });
  })();

  function escapeHtml(s){
    return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  // Rebuild the whole model from the raw rows via the shared RWDModel (redistribute.js),
  // then reconcile the persisted mapping and refresh the mapping UI + results table.
  // `structural` = true when the set of shared units / pages may have changed (upload,
  // reset, Include-Closed toggle) so the mapping UI is re-rendered; a plain mapping edit
  // passes false so the user's in-progress checkboxes/radios are left untouched.
  function recompute(structural){
    const model = RWDModel.build({
      files: state.files,
      config: CONFIG,
      includeClosed: state.includeClosed,
      sharedMap: state.sharedMap,
      manualPages: state.manualPages.map(e => ({ name: e.name, platforms: manualEntryPlatforms(e), isComponent: !!e.isComponent })),
      pwExplicit: state.projectWideExplicit,
      pwIssueMap: state.pwIssueMap,
      componentsAsPages: COMPONENTS_AS_PAGES,
      resolveRule: resolveRule
    });

    state.pages = model.pages;
    state.sharedUnits = model.sharedUnits;
    state.realPageKeys = model.realPageKeys;
    state.pageCatalog = model.pageCatalog;
    state.componentBlockers = model.componentBlockers || {};
    state.projectWideKeys = model.projectWideKeys;
    state.pwSections = model.pwSections;

    // Drop mapping entries for units that no longer exist; default any newly seen unit to
    // "not mapped" (mirrors the Conformance Calculator — nothing is redistributed until
    // you choose where it goes). Also prune page keys that are no longer in scope.
    const liveUnitKeys = new Set(state.sharedUnits.map(u => u.key));
    Object.keys(state.sharedMap).forEach(k => { if (!liveUnitKeys.has(k)) delete state.sharedMap[k]; });
    const livePageKeys = new Set(state.realPageKeys);
    state.sharedUnits.forEach(u => {
      if (!state.sharedMap[u.key]) state.sharedMap[u.key] = { mode: 'none', pages: [] };
      const sel = state.sharedMap[u.key];
      if (sel.pages && sel.pages.length) sel.pages = sel.pages.filter(pk => livePageKeys.has(pk));
    });

    // Prune project-wide state that no longer applies (pages/issues gone from the uploads).
    const liveCatalogKeys = new Set(state.pageCatalog.map(c => c.key));
    Object.keys(state.projectWideExplicit).forEach(k => { if (!liveCatalogKeys.has(k)) delete state.projectWideExplicit[k]; });
    const liveIssueIds = new Set();
    state.pwSections.forEach(s => s.issues.forEach(i => liveIssueIds.add(i.uid)));
    Object.keys(state.pwIssueMap).forEach(id => { if (!liveIssueIds.has(id)) delete state.pwIssueMap[id]; });

    state.scGroups = buildScGroups(state.pages);

    // Rule-level VPAT groups (one paste-ready remark per rule), indexed by the same key
    // scGroups use (sc || checkpoint string) so each SC panel can show the VPAT text for
    // every rule it covers.
    state.ruleGroups = model.ruleGroups;
    state.rulesBySc = new Map();
    state.ruleGroups.forEach(rg => {
      const k = rg.sc || rg.checkpoint;
      if (!state.rulesBySc.has(k)) state.rulesBySc.set(k, []);
      state.rulesBySc.get(k).push(rg);
    });

    // Duplicate VPAT text: the set of final remark strings that occur more than once across
    // the whole generated output (every SC panel + the bulk export). Computed on the final
    // displayed value so identical wording is flagged everywhere it appears.
    state.vpatDuplicates = computeVpatDuplicates();

    if (structural !== false) renderMapping();
    render();
  }

  // Count every generated VPAT remark across all SCs; return the set of remark strings that
  // appear more than once (each such occurrence gets a "Duplicate" indicator when rendered).
  function computeVpatDuplicates(){
    const counts = new Map();
    if (state.rulesBySc) {
      state.rulesBySc.forEach(rules => {
        mergeRulesByText(rules).forEach(m => {
          const t = vpatRemark(m);
          counts.set(t, (counts.get(t) || 0) + 1);
        });
      });
    }
    const dup = new Set();
    counts.forEach((n, t) => { if (n > 1) dup.add(t); });
    return dup;
  }

  function buildScGroups(pages){
    const scMap = new Map(); // scKey -> group

    pages.forEach(page => {
      page.checkpoints.forEach(cp => {
        const scKey = cp.sc || cp.label;

        if (!scMap.has(scKey)) {
          scMap.set(scKey, {
            sc: cp.sc,
            group: cp.group,
            checkpointLabels: new Set(),
            platforms: new Set(),
            counts: emptyCounts(),
            totalRows: 0,
            pages: new Map(),
            blockerPages: new Set() // pages/components with a blocker issue for this criterion
          });
        }
        const g = scMap.get(scKey);
        if (cp.blocker) g.blockerPages.add(page.display);
        g.checkpointLabels.add(cp.label);
        if (!g.group && cp.group) g.group = cp.group;
        g.totalRows += cp.totalRows;
        PLATFORMS.forEach(pl => {
          if (cp.platforms.has(pl)) { g.platforms.add(pl); g.counts[pl] += cp.counts[pl]; }
        });

        if (!g.pages.has(page.key)) {
          g.pages.set(page.key, {
            key: page.key,
            display: page.display,
            variants: page.variants,
            hasVariantMismatch: page.hasVariantMismatch,
            isSiteWide: page.isSiteWide,
            isManual: page.isManual,
            isComponent: page.isComponent,
            platforms: new Set(),
            counts: emptyCounts(),
            totalRows: 0,
            checkpointLabels: new Set(),
            sources: new Set() // shared units this SC's coverage on this page came from
          });
        }
        const gp = g.pages.get(page.key);
        if (cp.direct) gp.direct = true;
        gp.checkpointLabels.add(cp.label);
        gp.totalRows += cp.totalRows;
        (cp.sources || []).forEach(s => gp.sources.add(s));
        PLATFORMS.forEach(pl => {
          if (cp.platforms.has(pl)) { gp.platforms.add(pl); gp.counts[pl] += cp.counts[pl]; }
        });
      });
    });

    return Array.from(scMap.values()).map(g => ({
      key: g.sc || Array.from(g.checkpointLabels)[0] || 'unspecified',
      sc: g.sc,
      group: g.group,
      checkpointLabels: Array.from(g.checkpointLabels).sort(),
      platforms: g.platforms,
      counts: g.counts,
      coverage: g.platforms.size,
      totalRows: g.totalRows,
      blockerPages: Array.from(g.blockerPages),
      pages: Array.from(g.pages.values())
        .map(p => ({ ...p, coverage: p.platforms.size, checkpointLabels: Array.from(p.checkpointLabels).sort(), sources: Array.from(p.sources).sort() }))
        .sort((a, b) => a.display.localeCompare(b.display))
    })).sort((a, b) => compareSC(a.sc, b.sc));
  }

  // ---------- VPAT text generation ----------
  // The actual sentence assembly lives in vpat-format.js (VPATFormat), shared with the
  // regression test so both run identical code. This file only prepares the merged data.

  // Merge rules that resolve to the SAME VPAT prose into one remark, pooling their
  // pages: deduped by page (case-insensitive), platforms unioned, so a page never
  // appears twice. Rules with no prose stay separate (keyed by rule). Order follows
  // first appearance. Returns [{ one, multiple, hasProse, pages:[{display,platforms}] }].
  function mergeRulesByText(rules){
    const map = new Map();
    const order = [];
    const normText = s => (s || '').replace(/\s+/g, ' ').trim();
    rules.forEach(rg => {
      const entry = vpatEntry(rg.ruleId, rg.cpId || rg.checkpoint);
      // Only entries with actual prose merge by text; prose-less rules (best-practice
      // rows exist in the source with null VPAT text) stay separate, keyed by rule, so
      // they don't all collapse into a single empty-text bullet. The merge key is
      // whitespace-normalized so rules whose source wording differs only by stray
      // spaces (e.g. a trailing space) still merge; the displayed wording is untouched.
      const hasProse = !!(entry && (entry.one || entry.multiple));
      const textKey = hasProse
        ? ('t\x01' + normText(entry.one) + '\x01' + normText(entry.multiple))
        : ('r\x01' + (rg.ruleId || rg.checkpoint));
      if (!map.has(textKey)) {
        map.set(textKey, { one: entry && entry.one, multiple: entry && entry.multiple, hasProse: hasProse, summary: rg.summary || '', pages: new Map(), notes: new Map(), ids: new Set() });
        order.push(textKey);
      }
      const m = map.get(textKey);
      // For prose-less rules, keep the first non-empty Summary as the VPAT fallback text.
      if (!m.summary && rg.summary) m.summary = rg.summary;
      (rg.ids || []).forEach(i => m.ids.add(i));
      (rg.notes || []).forEach(n => {
        const k = n.kind + '\x01' + n.label;
        if (!m.notes.has(k)) m.notes.set(k, { kind: n.kind, label: n.label, to: n.to, ids: new Set(), pages: new Map() });
        const e = m.notes.get(k);
        n.ids.forEach(i => e.ids.add(i));
        n.pages.forEach(p => { const pk = p.toLowerCase().replace(/\s+/g, ' ').trim(); if (!e.pages.has(pk)) e.pages.set(pk, p); });
      });
      rg.pages.forEach(pg => {
        if (!m.pages.has(pg.key)) m.pages.set(pg.key, { display: pg.display, platforms: new Set(pg.platforms), isComponent: !!pg.isComponent });
        else { const ex = m.pages.get(pg.key); pg.platforms.forEach(p => ex.platforms.add(p)); }
      });
    });
    return order.map(k => {
      const m = map.get(k);
      return { one: m.one, multiple: m.multiple, hasProse: m.hasProse, summary: m.summary, ids: Array.from(m.ids), pages: Array.from(m.pages.values()),
        notes: Array.from(m.notes.values()).map(n => ({ kind: n.kind, label: n.label, to: n.to, ids: Array.from(n.ids), pages: Array.from(n.pages.values()).sort((a, b) => a.localeCompare(b)) })) };
    });
  }

  // Delegate the actual VPAT sentence assembly to the shared module (see vpat-format.js).
  function vpatRemark(m){
    return VPATFormat.vpatRemark(m, PLATFORMS, CONFIG.vpatLabels);
  }

  function vpatDisplayHtml(text){
    const escaped = escapeHtml(text);
    const prefix = escapeHtml('[Action Required: Change to Human-Centered VPAT Text]');
    return escaped.replace(prefix, '<span class="vpat-action-required">' + prefix + '</span>');
  }

  // ---------- Shared-unit mapping UI (Section: components + project-wide pages) ----------
  const UNIT_BADGE = { component: 'Component', projectwide: 'Project-wide' };

  function unmappedCount(){
    return state.sharedUnits.filter(u => (state.sharedMap[u.key] || {}).mode !== 'all' &&
      !(((state.sharedMap[u.key] || {}).pages || []).length)).length;
  }

  // ---------- Pasted page lists ("Select matches") ----------
  // Same rules as the VPAT Conformance Calculator: one page per line (or comma-separated),
  // leading bullets stripped, case / spacing / trailing period ignored. Never split on " - ":
  // real names contain it ("Exam - Results").
  function normPageName(s){
    return String(s).replace(/\s+/g, ' ').trim().replace(/\.+$/, '').trim().toLowerCase();
  }
  function parsePageTokens(str){
    if (!str) return [];
    return [...new Set(String(str).split(/\r?\n|,/)
      .map(s => normPageName(s.replace(/^\s*[-*\u2022]\s*/, ''))).filter(Boolean))];
  }
  // Pages a filter box shows, and "Select matches" selects: exactly the VPAT Conformance
  // Calculator's rule. Two or more pasted lines: only pages whose full name is one of them
  // ("Home" selects "Home", never "Home loans"). One line or typed text: pages whose name
  // contains it. Empty: every page.
  function pastedPages(pages, raw){
    const tokens = parsePageTokens(raw);
    if (tokens.length > 1){
      const set = new Set(tokens);
      return pages.filter(pg => set.has(normPageName(pg.display)));
    }
    const q = (raw || '').trim().toLowerCase();
    return pages.filter(pg => pg.display.toLowerCase().includes(q));
  }
  function missingPastedTokens(pages, raw){
    const tokens = parsePageTokens(raw);
    if (tokens.length < 2) return [];
    const have = new Set(pages.map(pg => normPageName(pg.display)));
    return tokens.filter(t => !have.has(t));
  }
  function pastedMatchMessage(n, missing){
    let msg = n ? '\u2713 selected ' + n + ' matching page' + (n === 1 ? '' : 's') : 'No pages matched \u2014 check spelling or paste exact page names.';
    if (missing.length) msg += ' \u00b7 ' + missing.length + ' not found: ' + missing.slice(0, 4).map(x => '\u201c' + x + '\u201d').join(', ') + (missing.length > 4 ? '\u2026' : '');
    return msg;
  }
  // What each filter box holds and its last message, kept across re-renders.
  // Keys: 'map:' + unit key, 'pw:' + issue id.
  const pasteBoxes = {};
  function pasteBox(key){ return pasteBoxes[key] || (pasteBoxes[key] = { raw: '', hint: '' }); }
  function pasteHintHtml(key){
    return '<div class="paste-hint" data-paste="' + escapeHtml(key) + '" aria-live="polite">' + escapeHtml(pasteBox(key).hint) + '</div>';
  }
  // Show only the pages the box's text matches, as the Calculator's list does while you type.
  function applyPasteFilter(container, pages, raw, labelSel, cbSel){
    const shown = new Set(pastedPages(pages, raw).map(pg => pg.key));
    container.querySelectorAll(labelSel).forEach(l => {
      const cb = l.querySelector(cbSel);
      l.hidden = !!cb && !shown.has(cb.getAttribute('data-page'));
    });
  }

  // Real pages offered as mapping targets for every component, alphabetical.
  function mappingRealPages(){
    return state.pages.map(p => ({ key: p.key, display: p.display }))
      .sort((a, b) => a.display.localeCompare(b.display));
  }

  // Resolved page-key selection for a unit, reading the last-computed model so an "all"
  // mapping expands to the full page list before a single page is unticked. Mirrors the
  // project-wide issue mapping's currentIssueSelection.
  function currentUnitSelection(unitKey){
    const u = (state.sharedUnits || []).find(x => x.key === unitKey);
    return new Set(u ? u.mappedPageKeys : []);
  }

  // Update just one card's "X / N pages" counter in place (used after an in-place checkbox
  // toggle that re-runs the model but not the mapping UI).
  function updateUnitCount(unitKey){
    const total = state.pages.length;
    const selCount = currentUnitSelection(unitKey).size;
    document.querySelectorAll('.mapping-unit').forEach(card => {
      if (card.getAttribute('data-unit') !== unitKey) return;
      const c = card.querySelector('.mapping-unit-count');
      if (c) c.textContent = selCount + ' / ' + total + ' page' + (total === 1 ? '' : 's');
    });
  }

  function renderMapping(){
    const wrap = document.getElementById('mappingWrap');
    const list = document.getElementById('mappingList');
    if (!state.sharedUnits.length) {
      wrap.hidden = true;
      list.innerHTML = '';
      updateUnmappedBanner();
      return;
    }
    wrap.hidden = false;

    const realPages = mappingRealPages();
    const total = realPages.length;

    list.innerHTML = state.sharedUnits.map(u => {
      const sel = state.sharedMap[u.key] || { mode: 'none', pages: [] };
      const liveKeys = new Set(realPages.map(p => p.key));
      const selectedKeys = sel.mode === 'all'
        ? new Set(liveKeys)
        : sel.mode === 'pages'
          ? new Set((sel.pages || []).filter(k => liveKeys.has(k)))
          : new Set();
      const selCount = selectedKeys.size;
      const plats = u.platforms.length ? u.platforms.join(', ') : 'no platform detected';
      const scs = u.scList.length ? u.scList.join(', ') : '';
      const titleMeta = plats + ' · ' + u.totalRows + ' issue' + (u.totalRows === 1 ? '' : 's') +
        (u.scList.length ? ' · SC ' + u.scList.join(', ') : '');
      const shownKeys = new Set(pastedPages(realPages, pasteBox('map:' + u.key).raw).map(pg => pg.key));
      const checks = realPages.map(pg =>
        '<label class="map-page' + (selectedKeys.has(pg.key) ? ' on' : '') + '"' + (shownKeys.has(pg.key) ? '' : ' hidden') + '>' +
          '<input type="checkbox" class="map-page-cb" data-unit="' + escapeHtml(u.key) + '" data-page="' + escapeHtml(pg.key) + '"' +
          (selectedKeys.has(pg.key) ? ' checked' : '') + ' /> ' +
          escapeHtml(pg.display) +
        '</label>'
      ).join('') || '<p class="map-empty">No real pages in scope yet — upload a CSV that contains page-type Test Units.</p>';

      return '<div class="mapping-unit" data-unit="' + escapeHtml(u.key) + '">' +
        '<div class="mapping-unit-head">' +
          '<span class="unit-name" title="' + escapeHtml(titleMeta) + '">' + escapeHtml(u.display) + '</span>' +
          (scs ? '<span class="unit-sc-badge">' + escapeHtml(scs) + '</span>' : '') +
          '<span class="mapping-unit-count">' + selCount + ' / ' + total + ' page' + (total === 1 ? '' : 's') + '</span>' +
        '</div>' +
        '<div class="mapping-unit-actions">' +
          '<button class="btn ghost map-global" type="button" data-unit="' + escapeHtml(u.key) + '" title="Map ' + escapeHtml(u.display) + ' to every page">Global (all ' + total + ')</button>' +
          '<button class="btn ghost map-clear" type="button" data-unit="' + escapeHtml(u.key) + '" title="Unmap ' + escapeHtml(u.display) + '">Clear</button>' +
        '</div>' +
        '<div class="mapping-unit-filter">' +
          '<textarea class="map-filter" data-unit="' + escapeHtml(u.key) + '" placeholder="Filter, or paste one page per line to select…" rows="2" aria-label="Filter or paste pages for ' + escapeHtml(u.display) + '">' + escapeHtml(pasteBox('map:' + u.key).raw) + '</textarea>' +
          '<button class="btn map-selectmatches" type="button" data-unit="' + escapeHtml(u.key) + '">Select matches</button>' +
        '</div>' +
        pasteHintHtml('map:' + u.key) +
        '<div class="mapping-unit-pages">' + checks + '</div>' +
      '</div>';
    }).join('');

    updateUnmappedBanner();
  }

  function updateUnmappedBanner(){
    const el = document.getElementById('mappingUnmapped');
    if (!el) return;
    const n = state.sharedUnits.length ? unmappedCount() : 0;
    if (!n) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = n + ' shared unit' + (n === 1 ? '' : 's') + ' not yet mapped — their issues are excluded from coverage below until you map them (or use “Map all → All pages”).';
  }

  // ---------- Add pages manually (zero-issue pages join the page universe) ----------
  // Manual pages carry the EXACT platform(s) the user selected (multi-select) — never
  // silently defaulted to Desktop. Selections are normalized to the canonical PLATFORMS
  // order so the stored platforms + labels are stable regardless of click order.
  function orderedPlatforms(list){ const s = new Set(list || []); return PLATFORMS.filter(p => s.has(p)); }
  function platformsLabel(list){
    const o = orderedPlatforms(list);
    return o.length === PLATFORMS.length ? 'All 3 platforms' : (o.join(', ') || 'No platform');
  }
  // Back-compat: normalize an entry to its platforms array, tolerating an older shape that
  // stored a single `choice` ('Desktop' | 'RWD Tablet' | 'RWD Mobile' | 'all') instead.
  function manualEntryPlatforms(e){
    if (e && e.platforms && e.platforms.length) return orderedPlatforms(e.platforms);
    if (e && e.choice) return e.choice === 'all' ? PLATFORMS.slice() : [e.choice];
    return [];
  }

  // Platforms a page is already present on (from CSV presence + earlier manual adds),
  // read from the last-computed model so duplicate checks see the real universe.
  function presenceForPageKey(key){
    const p = state.pages.find(pg => pg.key === key);
    return new Set(p && p.presence ? p.presence : []);
  }

  function manualMsg(text){
    const el = document.getElementById('manualMsg');
    if (!text){ el.hidden = true; el.textContent = ''; return; }
    el.hidden = false; el.textContent = text;
  }

  // Reflect the current multi-selection onto the chooser's toggle buttons.
  function syncChooserButtons(){
    const chosen = new Set(state.pendingManualPlatforms);
    document.querySelectorAll('#manualChooser .chooser-opt').forEach(btn => {
      const on = chosen.has(btn.getAttribute('data-choice'));
      btn.setAttribute('aria-pressed', String(on));
      btn.classList.toggle('on', on);
    });
    // "All platforms" reads as pressed only when every platform is selected.
    const allBtn = document.getElementById('chooserAll');
    if (allBtn){
      const allOn = PLATFORMS.length > 0 && PLATFORMS.every(p => chosen.has(p));
      allBtn.setAttribute('aria-pressed', String(allOn));
      allBtn.classList.toggle('on', allOn);
    }
  }

  // Clear the in-progress page name + platform selection. The chooser itself is always
  // visible (no reveal step) — this just returns it to an empty state.
  function resetChooser(){
    state.pendingManualPlatforms = [];
    const input = document.getElementById('manualPageName');
    if (input) input.value = '';
    setManualAsComponent(false);
    manualMsg('');
    syncChooserButtons();
  }

  // Toggle one platform in the pending multi-selection.
  function toggleChooserPlatform(choice){
    if (PLATFORMS.indexOf(choice) < 0) return;
    const set = new Set(state.pendingManualPlatforms);
    if (set.has(choice)) set.delete(choice); else set.add(choice);
    state.pendingManualPlatforms = orderedPlatforms(set);
    syncChooserButtons();
    manualMsg('');
  }

  // "All platforms": select all three at once; a second click (when all are already
  // selected) clears them.
  function toggleAllPlatforms(){
    const allSelected = PLATFORMS.every(p => state.pendingManualPlatforms.indexOf(p) >= 0);
    state.pendingManualPlatforms = allSelected ? [] : PLATFORMS.slice();
    syncChooserButtons();
    manualMsg('');
  }

  // "Add as component" (Components-as-pages tool only): the added entry is treated as a
  // component — tagged Component and listed in the remarks' "following component(s)" clause.
  function manualAsComponent(){
    const cb = document.getElementById('manualAsComponent');
    return !!(COMPONENTS_AS_PAGES && cb && cb.checked);
  }
  function setManualAsComponent(on){
    const cb = document.getElementById('manualAsComponent');
    if (cb) cb.checked = !!on;
    syncManualKind();
  }
  function syncManualKind(){
    const kind = manualAsComponent() ? 'component' : 'page';
    const btn = document.getElementById('chooserConfirm');
    if (btn) btn.textContent = 'Add ' + kind;
    const q = document.getElementById('chooserQ');
    if (q) q.textContent = 'Which platform is this ' + kind + ' present on?';
  }

  // "Add page" confirmed — validate, then add. A page cannot be added without a name AND
  // at least one selected platform.
  function commitAddPage(){
    const input = document.getElementById('manualPageName');
    const name = (input.value || '').trim();
    const asComponent = manualAsComponent();
    const kind = asComponent ? 'component' : 'page';
    if (!name){ manualMsg('Please enter a ' + kind + ' name.'); input.focus(); return; }
    const chosen = orderedPlatforms(state.pendingManualPlatforms);
    if (!chosen.length){ manualMsg('Select at least one platform this ' + kind + ' is present on.'); return; }
    const key = name.toLowerCase();
    const present = presenceForPageKey(key);
    const isNew = chosen.filter(p => !present.has(p));
    if (!isNew.length){
      manualMsg('“' + name + '” is already present on ' + platformsLabel(chosen) + '. Nothing added.');
      return;
    }
    state.manualPages.push({ id: ++state.manualSeq, name: name, platforms: chosen, isComponent: asComponent });
    input.value = '';
    state.pendingManualPlatforms = [];
    syncChooserButtons();
    setManualAsComponent(false);
    manualMsg('');
    recompute(); // structural: the new page joins the universe + every mapping list
    announce('Added ' + kind + ' ' + name + ' on ' + platformsLabel(chosen) + '.');
  }

  function removeManualPage(id){
    const idx = state.manualPages.findIndex(e => e.id === id);
    if (idx < 0) return;
    const removed = state.manualPages.splice(idx, 1)[0];
    recompute();
    announce('Removed page ' + removed.name + '.');
  }

  function renderManualPages(){
    document.getElementById('manualCount').textContent = state.manualPages.length + ' added';
    const list = document.getElementById('manualList');
    list.innerHTML = state.manualPages.map(e => {
      const label = platformsLabel(manualEntryPlatforms(e));
      return '<div class="manual-row">' +
        '<span class="manual-row-name">' + escapeHtml(e.name) +
          (e.isComponent ? '<span class="page-tag component">Component</span>' : '') + '</span>' +
        '<span class="manual-row-plat">' + escapeHtml(label) + '</span>' +
        '<button class="btn ghost manual-remove" type="button" data-id="' + e.id + '" aria-label="Remove ' + escapeHtml(e.name) + ' (' + escapeHtml(label) + ')">Remove</button>' +
      '</div>';
    }).join('');
  }

  function renderPagePresence(){
    const wrap = document.getElementById('pagePresenceWrap');
    const pages = state.pageCatalog || [];
    wrap.hidden = !pages.length;
    // Pages, components and project-wide pages counted apart: only the pages are screens in the page count.
    const plural = (k, w) => k + ' ' + w + (k === 1 ? '' : 's');
    const pw = pages.filter(p => p.selected).length;
    const comps = pages.filter(p => !p.selected && p.isComponent).length;
    const real = pages.length - pw - comps;
    document.getElementById('pagePresenceCount').textContent = [plural(real, 'page')]
      .concat(comps ? [plural(comps, 'component')] : [], pw ? [pw + ' project-wide'] : []).join(' \u00b7 ');
    document.getElementById('pagePresenceList').innerHTML = pages.map(page =>
      '<div class="page-presence-row">' +
        '<span class="page-presence-name">' + escapeHtml(page.display) +
          (page.isComponent ? '<span class="page-tag component">Component</span>' : '') +
          (page.selected ? '<span class="page-tag">Project-wide</span>' : '') + '</span>' +
        '<span class="page-presence-platforms">' + escapeHtml(page.presence.length ? page.presence.join(', ') : 'No platform presence recorded') + '</span>' +
      '</div>'
    ).join('');
  }

  function renderSectionToggles(){
    const sections = {
      pagePresence: 'pagePresenceBody',
      manual: 'manualBody',
      mapping: 'mappingBody',
      projectWide: 'projectWideBody'
    };
    Object.entries(sections).forEach(([key, bodyId]) => {
      const collapsed = !!state.sectionCollapsed[key];
      const body = document.getElementById(bodyId);
      const button = document.querySelector('.section-toggle[data-section="' + key + '"]');
      if (body) body.hidden = collapsed;
      if (button){
        const heading = button.closest('section').querySelector('h2').textContent;
        button.setAttribute('aria-expanded', String(!collapsed));
        button.setAttribute('aria-label', (collapsed ? 'Expand ' : 'Collapse ') + heading);
        button.setAttribute('title', collapsed ? 'Expand section' : 'Collapse section');
      }
    });
  }

  // ---------- 2b. Project-wide / app-wide pages ----------
  function sevClass(impact){
    const s = (impact || '').toLowerCase();
    if (/blocker|critical/.test(s)) return 'sev-critical';
    if (/serious|high/.test(s)) return 'sev-serious';
    if (/moderate|medium/.test(s)) return 'sev-moderate';
    if (/minor|low/.test(s)) return 'sev-minor';
    return 'sev-none';
  }

  // Current mapped page keys for an issue, from the last-computed model (so an "All pages"
  // issue expands to the full applicable list before a single page is unticked).
  function currentIssueSelection(id){
    for (const sec of state.pwSections){
      const iss = sec.issues.find(i => i.uid === id);
      if (iss) return new Set(iss.mappedPageKeys);
    }
    return new Set();
  }
  // The Auditor Issue ID of a listed copy's key (section::Issue ID, #n for a repeat).
  function issueIdOf(uid){ return String(uid).replace(/^.*?::/, '').replace(/#\d+$/, ''); }
  function issueApplicablePages(id){
    for (const sec of state.pwSections){
      if (sec.issues.some(i => i.uid === id)) return sec.applicablePages;
    }
    return [];
  }

  function renderPwIssue(sec, iss){
    const mapped = new Set(iss.mappedPageKeys);
    const on = k => (iss.mode === 'all' || mapped.has(k));
    const shownKeys = new Set(pastedPages(sec.applicablePages, pasteBox('pw:' + iss.uid).raw).map(pg => pg.key));
    const checks = sec.applicablePages.length
      ? sec.applicablePages.map(pg =>
          '<label class="pw-page' + (on(pg.key) ? ' on' : '') + '"' + (shownKeys.has(pg.key) ? '' : ' hidden') + '>' +
            '<input type="checkbox" class="pw-page-cb" data-issue="' + escapeHtml(iss.uid) + '" data-page="' + escapeHtml(pg.key) + '"' + (on(pg.key) ? ' checked' : '') + ' /> ' +
            escapeHtml(pg.display) +
          '</label>'
        ).join('')
      : '<p class="pw-empty">No applicable pages for this platform yet — add one under &ldquo;Add pages manually&rdquo;.</p>';
    return '<div class="pw-issue" data-issue="' + escapeHtml(iss.uid) + '">' +
      '<div class="pw-issue-head">' +
        '<span class="pw-issue-id">' + escapeHtml(iss.id) + '</span>' +
        (iss.impact ? '<span class="pw-sev ' + sevClass(iss.impact) + '">' + escapeHtml(iss.impact) + '</span>' : '') +
        (iss.sc ? '<span class="pw-sc">' + escapeHtml(iss.sc) + '</span>' : '') +
        (iss.platforms.length ? '<span class="pw-issue-plats">' + escapeHtml(iss.platforms.join(', ')) + '</span>' : '') +
        '<span class="pw-issue-count">' + iss.mappedCount + ' / ' + iss.applicableCount + ' pages</span>' +
      '</div>' +
      (iss.desc ? '<p class="pw-issue-desc">' + escapeHtml(iss.desc) + '</p>' : '') +
      '<div class="pw-issue-controls">' +
        '<button class="btn ghost pw-all" type="button" data-issue="' + escapeHtml(iss.uid) + '">All pages (' + iss.applicableCount + ')</button>' +
        '<button class="btn ghost pw-clear" type="button" data-issue="' + escapeHtml(iss.uid) + '">Clear</button>' +
      '</div>' +
      '<div class="pw-issue-filter">' +
        '<textarea class="pw-filter" data-issue="' + escapeHtml(iss.uid) + '" placeholder="Filter, or paste one page per line to select…" rows="2" aria-label="Filter or paste pages for issue ' + escapeHtml(iss.id) + '">' + escapeHtml(pasteBox('pw:' + iss.uid).raw) + '</textarea>' +
        '<button class="btn pw-selectmatches" type="button" data-issue="' + escapeHtml(iss.uid) + '">Select matches</button>' +
      '</div>' +
      pasteHintHtml('pw:' + iss.uid) +
      '<div class="pw-issue-pages">' + checks + '</div>' +
    '</div>';
  }

  function renderPwSection(sec){
    return '<div class="pw-section">' +
      '<div class="pw-section-head">' +
        '<span class="pw-section-title">Project Wide &mdash; ' + escapeHtml(sec.label) + '</span>' +
        '<span class="pw-section-meta">project-wide &middot; ' + sec.issueCount + ' issue' + (sec.issueCount === 1 ? '' : 's') + ' &middot; ' + sec.unmappedCount + ' unmapped</span>' +
      '</div>' +
      sec.issues.map(iss => renderPwIssue(sec, iss)).join('') +
    '</div>';
  }

  function renderProjectWide(){
    const wrap = document.getElementById('pwWrap');
    const cat = state.pageCatalog || [];
    if (!cat.length){ wrap.hidden = true; return; }
    wrap.hidden = false;

    document.getElementById('pwMarkCount').textContent =
      state.projectWideKeys.length + ' selected · removed from page count';
    document.getElementById('pwMarkGrid').innerHTML = cat.map(c =>
      '<label class="pw-mark-item' + (c.selected ? ' on' : '') + '">' +
        '<input type="checkbox" class="pw-mark-cb" data-key="' + escapeHtml(c.key) + '"' + (c.selected ? ' checked' : '') + ' /> ' +
        escapeHtml(c.display) +
        (c.auto ? '<span class="pw-auto" title="Auto-detected from the page name">auto</span>' : '') +
      '</label>'
    ).join('');

    const secWrap = document.getElementById('pwSections');
    secWrap.innerHTML = state.pwSections.length
      ? state.pwSections.map(renderPwSection).join('')
      : '<p class="pw-empty">No pages are marked project-wide. Tick a page above to map its issues onto the real pages where they reproduce.</p>';
  }

  function render(){
    const loadedCount = Object.values(state.files).filter(Boolean).length;
    const hasAny = loadedCount > 0;

    document.getElementById('emptyState').hidden = hasAny;
    document.getElementById('stats').hidden = !hasAny;
    document.getElementById('toolbar').hidden = !hasAny;
    document.getElementById('tableWrap').hidden = !hasAny;
    document.getElementById('manualWrap').hidden = !hasAny;
    renderPagePresence();
    renderSectionToggles();
    if (hasAny) renderManualPages(); else resetChooser();
    if (hasAny) renderProjectWide(); else document.getElementById('pwWrap').hidden = true;
    if (!hasAny) document.getElementById('mappingWrap').hidden = true;

    const banner = document.getElementById('completenessBanner');
    if (hasAny && loadedCount < 3) {
      const missing = Object.keys(SOURCES).filter(k => !state.files[k]);
      const labels = { web: 'Desktop / Web', tablet: 'RWD Tablet', mobile: 'RWD Mobile' };
      banner.hidden = false;
      document.getElementById('completenessText').textContent =
        'Only ' + loadedCount + ' of 3 CSVs uploaded. Missing: ' + missing.map(m => labels[m]).join(', ') +
        '. Platforms shown as absent below may just be missing data, not confirmed compliance.';
    } else {
      banner.hidden = true;
    }

    if (!hasAny) return;

    const groups = state.scGroups;
    const full = groups.filter(g => g.coverage === 3).length;
    const partial = groups.filter(g => g.coverage === 2).length;
    const single = groups.filter(g => g.coverage === 1).length;

    document.getElementById('statTotal').textContent = groups.length;
    document.getElementById('statFull').textContent = full;
    document.getElementById('statPartial').textContent = partial;
    document.getElementById('statSingle').textContent = single;

    renderTable();
  }

  function scHeaderMatchesQuery(g, q){
    return (g.sc || '').toLowerCase().includes(q) ||
      (g.group || '').toLowerCase().includes(q) ||
      g.checkpointLabels.some(l => l.toLowerCase().includes(q));
  }

  function scGroupMatchesQuery(g, q){
    if (scHeaderMatchesQuery(g, q)) return true;
    return g.pages.some(p => p.display.toLowerCase().includes(q));
  }

  function visiblePagesFor(g, q){
    if (!q) return g.pages;
    if (scHeaderMatchesQuery(g, q)) return g.pages;
    return g.pages.filter(p => p.display.toLowerCase().includes(q));
  }

  function getFilteredSorted(){
    let rows = state.scGroups.slice();

    if (state.search) {
      const q = state.search.toLowerCase();
      rows = rows.filter(r => scGroupMatchesQuery(r, q));
    }
    if (state.pageFilter) {
      rows = rows.filter(r => r.pages.some(p => p.key === state.pageFilter));
    }
    if (state.tier !== 'all') {
      const tierNum = Number(state.tier);
      rows = rows.filter(r => r.coverage === tierNum);
    }

    const { key, dir } = state.sort;
    rows.sort((a, b) => {
      let cmp;
      if (key === 'sc') cmp = compareSC(a.sc, b.sc);
      else cmp = a[key] - b[key];
      if (cmp === 0) cmp = compareSC(a.sc, b.sc);
      return dir === 'asc' ? cmp : -cmp;
    });

    return rows;
  }

  function platformCellHtml(page, platform){
    const present = page.platforms.has(platform);
    const icons = {
      'Desktop': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="19" height="13" rx="1.4"/><line x1="8" y1="20.5" x2="16" y2="20.5"/><line x1="12" y1="17" x2="12" y2="20.5"/></svg>',
      'RWD Tablet': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="2.5" width="16" height="19" rx="2"/><line x1="12" y1="18.6" x2="12" y2="18.7"/></svg>',
      'RWD Mobile': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2" width="10" height="20" rx="2.2"/><line x1="12" y1="18.3" x2="12" y2="18.4"/></svg>'
    };
    const cnt = page.counts[platform] || 0;
    return '<div class="platform-cell ' + (present ? 'present' : 'absent') + '">' +
      icons[platform] +
      '<span class="cnt">' + (present ? cnt : '—') + '</span>' +
      '</div>';
  }

  function stampHtml(coverage){
    if (coverage === 3) return '<span class="stamp full">Full RWD</span>';
    if (coverage === 2) return '<span class="stamp partial">Partial</span>';
    return '<span class="stamp single">Single</span>';
  }

  // "2 components and 5 pages" — components are counted apart from real pages so the
  // panel label matches the VPAT remark's separate component / page clauses.
  // Conformance, as the Conformance Calculator decides it: Does Not Support if a blocker issue is present
  // anywhere (a page or a component), or the criterion fails directly on MORE than half of the in-scope pages;
  // otherwise Partially Supports. Components never count toward the page share, and neither do pages that
  // only get the failure through a mapped component. Project-wide issues mapped onto pages do count.
  // In-scope pages, as the Calculator counts them: the pages known here (components and project-wide pages
  // left out), or the typed "Total pages in scope" when it is larger. The typed total counts every audited
  // page, project-wide containers included, so the marked project-wide pages are subtracted from it first.
  function inScopePageCount(){
    const known = (state.pages || []).filter(p => !p.isComponent).length;
    const typed = parseInt(state.totalPages, 10);
    if (!(typed > 0)) return known;
    const pw = (state.pageCatalog || []).filter(p => p.selected && !p.isComponent).length;
    return Math.max(Math.max(0, typed - pw), known);
  }
  function conformanceFor(group){
    const total = inScopePageCount();
    const failing = group.pages.filter(p => !p.isComponent && p.direct).length;
    const compBlk = (state.componentBlockers && state.componentBlockers[group.sc]) || [];
    const isComp = new Set(group.pages.filter(p => p.isComponent).map(p => p.display));
    const blkComps = new Set(compBlk);
    const blkPages = [];
    (group.blockerPages || []).forEach(n => { if (isComp.has(n)) blkComps.add(n); else blkPages.push(n); });
    const blocker = blkComps.size > 0 || blkPages.length > 0;
    const over50 = total > 0 && failing * 2 > total; // strictly more than half, never a rounded percent
    const pct = total ? Math.min(100, Math.round(failing / total * 100)) : 0;
    const reason = [];
    if (blocker) reason.push('a blocker issue is present' + (blkComps.size ? ' in ' + Array.from(blkComps).join(', ') : '') + (blkPages.length ? (blkComps.size ? ' and on ' : ' on ') + blkPages.join(', ') : ''));
    if (over50) reason.push('it fails on more than half of in-scope pages');
    return { verdict: (blocker || over50) ? 'dns' : 'part', failing, total, pct, reason: reason.join(' and ') };
  }
  function conformanceHtml(group){
    const c = conformanceFor(group);
    const label = c.verdict === 'dns' ? 'Does Not Support' : 'Partially Supports';
    const why = c.verdict === 'dns'
      ? 'Does Not Support because ' + c.reason + '.'
      : 'Partially Supports: no blocker, and it fails on half of the in-scope pages or fewer.';
    const detail = c.failing + '/' + c.total + ' in-scope pages = ' + c.pct + '%';
    return '<span class="conf-pill ' + c.verdict + '" title="' + escapeHtml(why + ' Components do not count toward the page share.') + '">' + label + '</span>' +
      '<span class="conf-detail">' + escapeHtml(detail) + (c.verdict === 'dns' ? ' \u00b7 ' + escapeHtml(c.reason) : '') + '</span>';
  }

  function affectedCountText(pgs){
    const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
    const comps = pgs.filter(p => p.isComponent).length;
    const pages = pgs.length - comps;
    if (!comps) return plural(pages, 'page');
    if (!pages) return plural(comps, 'component');
    return plural(comps, 'component') + ' and ' + plural(pages, 'page');
  }

  function pagesTableHtml(group, q){
    const pgs = visiblePagesFor(group, q);
    const isPagesExpanded = state.pagesExpanded.has(group.key);
    const panelHead = '<div class="cp-panel-head">' +
      '<p class="cp-panel-label">' + affectedCountText(pgs) + ' affected by this success criterion' + conformanceHtml(group) + '</p>' +
      '<button class="btn ghost panel-collapse-btn" type="button" data-group-key="' + escapeHtml(group.key) + '" aria-expanded="' + isPagesExpanded + '" aria-label="' + (isPagesExpanded ? 'Collapse' : 'Expand') + ' pages for success criterion ' + escapeHtml(group.sc || '') + '">' + (isPagesExpanded ? 'Collapse' : 'Expand') + '</button>' +
      '</div>';
    if (!isPagesExpanded) return panelHead;
    if (!pgs.length) {
      return panelHead + '<p class="cp-panel-label">No pages match this filter for this success criterion.</p>';
    }
    const body = pgs.map(p => {
      const nameCell = escapeHtml(p.display) +
        (p.isSiteWide ? '<span class="page-tag">Site-wide</span>' : '') +
        (p.isManual ? '<span class="page-tag manual">Added</span>' : '') +
        (p.isComponent ? '<span class="page-tag component">Component</span>' : '') +
        ((p.sources && p.sources.length) ? '<span class="via-flag" title="Coverage on this page redistributed from shared unit(s): ' + escapeHtml(p.sources.join(' / ')) + '">via ' + escapeHtml(p.sources.join(', ')) + '</span>' : '') +
        (p.hasVariantMismatch ? '<span class="variant-flag" title="Appears with different spelling/casing across files: ' + escapeHtml(p.variants.join(' / ')) + '">&#9888;</span>' : '') +
        (p.checkpointLabels.length > 1 ? '<span class="cp-count-flag" title="Via ' + p.checkpointLabels.length + ' checkpoints: ' + escapeHtml(p.checkpointLabels.join(' / ')) + '">' + p.checkpointLabels.length + ' checkpoints</span>' : '');
      return '<tr>' +
        '<td class="page-name">' + nameCell + '</td>' +
        '<td class="col-platform">' + platformCellHtml(p, 'Desktop') + '</td>' +
        '<td class="col-platform">' + platformCellHtml(p, 'RWD Tablet') + '</td>' +
        '<td class="col-platform">' + platformCellHtml(p, 'RWD Mobile') + '</td>' +
        '<td class="col-coverage">' + stampHtml(p.coverage) + '</td>' +
        '<td class="col-issues"><span class="issues-count">' + p.totalRows + '</span></td>' +
        '</tr>';
    }).join('');

    return panelHead +
      '<table class="checkpoint-table">' +
      '<thead><tr><th>Page</th><th class="col-platform">Desktop</th><th class="col-platform">RWD Tablet</th><th class="col-platform">RWD Mobile</th><th class="col-coverage">Coverage</th><th class="col-issues">Issues</th></tr></thead>' +
      '<tbody>' + body + '</tbody></table>';
  }

  // All of this SC's VPAT remarks in ONE paste-ready field with a single Copy button:
  // one bullet per rule (the Generator's prose + the annotated page list), rendered in
  // Arial 11 so it pastes into the VPAT document as-is.
  const REMARK_TAGS = ['(Thirdparty content)', '(Responsive web design mobile only)', '(Responsive web design tablet only)', '(Responsive web design mobile and tablet only)'];
  function vpatBlocksHtml(group){
    const rules = (state.rulesBySc && state.rulesBySc.get(group.key)) || [];
    if (!rules.length) return '';
    const merged = mergeRulesByText(rules);
    const sc = group.sc || '';
    const hints = merged.map((m, i) => (m.notes || []).map(n => n.kind === 'merged'
      ? '<div class="hint">Bullet ' + (i + 1) + ' includes pages from the automated issue \u201c' + escapeHtml(n.label) + '\u201d: ' + escapeHtml(n.pages.join('; ')) + '</div>'
      : '<div class="hint">\u26a0 Bullet ' + (i + 1) + ': issue ' + escapeHtml(n.ids.join(', ') || '(no ID)') + ' has Rule ID \u201c' + escapeHtml(n.label) + '\u201d, which is not a ' + escapeHtml(sc) + ' rule. ' +
        (n.to ? 'Its Summary matches \u201c' + escapeHtml(n.to) + '\u201d, so that rule\u2019s remark is used.' : 'Its remark is built from its Summary.') + ' Correct the Rule ID in axe Auditor.</div>'
    ).join('')).join('');
    const items = merged.map(m => {
      const text = vpatRemark(m);
      // Duplicate VPAT text is highlighted, with a "duplicate" marker shown (not copied).
      const isDup = state.vpatDuplicates && state.vpatDuplicates.has(text);
      return '<li' + (isDup ? ' class="dup" title="Duplicate remark \u2014 identical text appears more than once in this report; consider merging before finalizing."' : '') + '>' + vpatDisplayHtml(text) + '</li>';
    }).join('');
    const baseHtml = '<ul>' + items + '</ul>';
    // Keep the user's edits across re-renders while the generated text is unchanged.
    const saved = state.remEdits.get(group.key);
    const bodyHtml = (saved && saved.base === baseHtml) ? saved.html : baseHtml;
    const src = merged.map((m, i) => {
      const lbl = 'Bullet ' + (i + 1) + ' \u2014 Issue ID(s): ' + ((m.ids || []).length ? m.ids.join(', ') : 'none found in source data');
      return '<button type="button" class="infoic" aria-label="' + escapeHtml(lbl) + '" title="' + escapeHtml(lbl) + '">' + (i + 1) + '</button>';
    }).join(' ');
    const name = group.group || '';
    const tagBtns = REMARK_TAGS.map(t => '<button type="button" class="tagbtn" data-tag="' + escapeHtml(t) + '">+ ' + escapeHtml(t) + '</button>').join('');
    return '<div class="vpat-section rembox" data-group-key="' + escapeHtml(group.key) + '" data-base="' + escapeHtml(baseHtml) + '">' +
      '<div class="rembox-head"><b>Remarks &amp; Explanations (draft) \u2014 ' + escapeHtml(sc) + (name ? ' ' + escapeHtml(name) : '') + '</b>' +
      '<button class="vpat-copy" type="button">Copy</button></div>' +
      '<div class="remedit vpat-text" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Editable remarks and explanations for ' + escapeHtml(sc + (name ? ' ' + name : '')) + '">' + bodyHtml + '</div>' +
      '<div class="remtags">' + tagBtns + '</div>' +
      hints +
      '<div class="hint">Sources: ' + (src || '\u2014') + ' \u2014 hover/focus a number for that bullet\u2019s Issue ID(s). Click into the text to edit; Copy preserves the bulleted list when pasted into Word/your ACR. Tag buttons insert a note at the cursor.</div>' +
      '</div>';
  }

  function scRowHtml(group, q){
    const nameCell = '<span class="sc-name">SC ' + escapeHtml(group.sc || '—') + '</span>' +
      (group.checkpointLabels.length > 1 ? '<span class="cp-count-flag" title="' + escapeHtml(group.checkpointLabels.join(' / ')) + '">' + group.checkpointLabels.length + ' checkpoints</span>' : '') +
      (group.group ? '<span class="sc-group-sub">' + escapeHtml(group.group) + '</span>' : '');

    const isExpanded = state.expanded.has(group.key);

    const mainRow = '<tr>' +
      '<td class="col-expand"><button class="expand-btn" data-group-key="' + escapeHtml(group.key) + '" aria-expanded="' + isExpanded + '" aria-label="' + (isExpanded ? 'Collapse' : 'Expand') + ' pages for success criterion ' + escapeHtml(group.sc || '') + '"><svg viewBox="0 0 10 10" fill="currentColor"><path d="M2 0 L8 5 L2 10 Z"/></svg></button></td>' +
      '<td class="page-name">' + nameCell + '</td>' +
      '<td class="col-platform">' + platformCellHtml(group, 'Desktop') + '</td>' +
      '<td class="col-platform">' + platformCellHtml(group, 'RWD Tablet') + '</td>' +
      '<td class="col-platform">' + platformCellHtml(group, 'RWD Mobile') + '</td>' +
      '<td class="col-coverage">' + stampHtml(group.coverage) + '</td>' +
      '<td class="col-issues"><span class="issues-count">' + group.totalRows + '</span></td>' +
      '</tr>';

    const pageRow = isExpanded
      ? '<tr class="row-checkpoints"><td colspan="7">' + pagesTableHtml(group, q) + vpatBlocksHtml(group) + '</td></tr>'
      : '';

    return mainRow + pageRow;
  }

  function levelHeaderHtml(lvl, count){
    const collapsed = !!state.levelCollapsed[lvl];
    return '<tr class="level-row"><td colspan="7">' +
      '<button class="level-toggle" data-level="' + lvl + '" aria-expanded="' + (!collapsed) + '">' +
      '<svg class="level-chev" viewBox="0 0 10 10" fill="currentColor"><path d="M2 0 L8 5 L2 10 Z"/></svg>' +
      '<span class="level-name">' + LEVEL_LABEL[lvl] + '</span>' +
      '<span class="level-count">' + count + ' criteri' + (count === 1 ? 'on' : 'a') + '</span>' +
      '</button></td></tr>';
  }

  // "Filter by page": every page in the report (not components), as in the Calculator.
  function renderPageFilter(){
    const sel = document.getElementById('pageFilter');
    if (!sel) return;
    const pages = new Map();
    (state.scGroups || []).forEach(g => g.pages.forEach(p => { if (!p.isComponent && !pages.has(p.key)) pages.set(p.key, p.display); }));
    if (state.pageFilter && !pages.has(state.pageFilter)) state.pageFilter = '';
    const opts = Array.from(pages.entries()).sort((a, b) => a[1].localeCompare(b[1]));
    sel.innerHTML = '<option value="">All pages</option>' + opts.map(([k, d]) => '<option value="' + escapeHtml(k) + '">' + escapeHtml(d) + '</option>').join('');
    sel.value = state.pageFilter;
  }

  function renderPageFilterBanner(count){
    const el = document.getElementById('pfBanner');
    if (!el) return;
    if (!state.pageFilter) { el.innerHTML = ''; el.hidden = true; return; }
    const sel = document.getElementById('pageFilter');
    const opt = sel && sel.selectedOptions[0];
    const name = opt ? opt.textContent : state.pageFilter;
    el.hidden = false;
    el.innerHTML = '<div class="pfbanner"><span>Showing only the <b>' + count + '</b> criteri' + (count === 1 ? 'on' : 'a') + ' failing on <b>' + escapeHtml(name) + '</b>. The summary cards above still reflect the whole report.</span><button type="button" class="btn" id="pfClear">Show all pages</button></div>';
  }

  function renderTable(){
    renderPageFilter();
    const rows = getFilteredSorted();
    renderPageFilterBanner(rows.length);
    const tbody = document.getElementById('tableBody');
    const q = state.search ? state.search.toLowerCase() : '';

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:28px; color:var(--ink-soft);">No success criteria match this filter.</td></tr>';
      return;
    }

    // Partition the already-filtered/sorted SCs into WCAG level sections. Each level
    // gets its own collapse toggle; collapsing one simply omits that level's SC rows,
    // leaving the other level (and all counts/VPAT/closed filtering) untouched.
    const buckets = { A: [], AA: [], Other: [] };
    rows.forEach(g => { buckets[levelForSc(g.sc)].push(g); });

    let html = '';
    LEVEL_ORDER.forEach(lvl => {
      const list = buckets[lvl];
      if (!list.length) return;
      html += levelHeaderHtml(lvl, list.length);
      if (!state.levelCollapsed[lvl]) html += list.map(g => scRowHtml(g, q)).join('');
    });
    tbody.innerHTML = html;
  }

  function updateSortButtons(){
    document.querySelectorAll('.sortbtn').forEach(btn => {
      const key = btn.getAttribute('data-key');
      if (key === state.sort.key) {
        btn.setAttribute('aria-sort', state.sort.dir === 'asc' ? 'ascending' : 'descending');
      } else {
        btn.setAttribute('aria-sort', 'none');
      }
    });
  }

  function exportCsv(){
    const rows = getFilteredSorted();
    const header = ['Success Criteria', 'Checkpoint Group', 'Checkpoints Included', 'Desktop', 'Desktop Issues', 'RWD Tablet', 'RWD Tablet Issues', 'RWD Mobile', 'RWD Mobile Issues', 'Coverage', 'Total Issues', 'Pages Affected'];
    const lines = [header.join(',')];
    rows.forEach(g => {
      const cov = g.coverage === 3 ? 'Full (3/3)' : g.coverage === 2 ? 'Partial (2/3)' : 'Single (1/3)';
      const cells = [
        g.sc,
        g.group,
        g.checkpointLabels.join(' | '),
        g.platforms.has('Desktop') ? 'Yes' : 'No',
        g.counts['Desktop'],
        g.platforms.has('RWD Tablet') ? 'Yes' : 'No',
        g.counts['RWD Tablet'],
        g.platforms.has('RWD Mobile') ? 'Yes' : 'No',
        g.counts['RWD Mobile'],
        cov,
        g.totalRows,
        g.pages.length
      ].map(v => {
        const s = String(v);
        return /[,"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      });
      lines.push(cells.join(','));
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rwd-sc-summary.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    announce('Exported ' + rows.length + ' success criteria rows to CSV.');
  }

  function exportCheckpointsCsv(){
    // Full, unfiltered detail — one row per (Success Criteria, Page) combo regardless of current search/filter,
    // so nothing is lost even when the on-screen view is narrowed down.
    const header = ['Success Criteria', 'Checkpoint Group', 'Checkpoint', 'Page', 'Site-wide', 'Redistributed From', 'Desktop', 'Desktop Issues', 'RWD Tablet', 'RWD Tablet Issues', 'RWD Mobile', 'RWD Mobile Issues', 'Coverage', 'Total Issues'];
    const lines = [header.join(',')];
    let count = 0;
    state.pages.forEach(page => {
      page.checkpoints.forEach(cp => {
        const cov = cp.coverage === 3 ? 'Full (3/3)' : cp.coverage === 2 ? 'Partial (2/3)' : 'Single (1/3)';
        const cells = [
          cp.sc,
          cp.group,
          cp.label,
          page.display,
          page.isSiteWide ? 'Yes' : 'No',
          (cp.sources && cp.sources.length) ? cp.sources.join(' | ') : '',
          cp.platforms.has('Desktop') ? 'Yes' : 'No',
          cp.counts['Desktop'],
          cp.platforms.has('RWD Tablet') ? 'Yes' : 'No',
          cp.counts['RWD Tablet'],
          cp.platforms.has('RWD Mobile') ? 'Yes' : 'No',
          cp.counts['RWD Mobile'],
          cov,
          cp.totalRows
        ].map(v => {
          const s = String(v);
          return /[,"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
        });
        lines.push(cells.join(','));
        count++;
      });
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rwd-full-detail.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    announce('Exported ' + count + ' rows to CSV.');
  }

  // Copy rich HTML (so Word keeps the Arial 11 bullet list) with a plain-text bullet
  // fallback for editors/clipboards that don't take HTML.
  function copyRich(html, text, done){
    if (navigator.clipboard && window.ClipboardItem && navigator.clipboard.write) {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' })
      });
      navigator.clipboard.write([item]).then(done).catch(() => {
        if (navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
        else fallbackCopy(text, done);
      });
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, done){
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* no-op */ }
    document.body.removeChild(ta);
    if (done) done();
  }

  function downloadBlob(content, filename, type){
    const blob = new Blob([content], { type: type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // Bulk export: every SC's VPAT remarks as bullets (rules with identical prose merged),
  // grouped by SC, in SC order.
  function exportVpatText(){
    if (!state.rulesBySc || !state.rulesBySc.size) { announce('No data to export.'); return; }
    const parts = [];
    let count = 0;
    state.rulesBySc.forEach(rules => {
      parts.push('SC ' + (rules[0].sc || '—'));
      mergeRulesByText(rules).forEach(m => {
        const text = vpatRemark(m);
        const flagged = (state.vpatDuplicates && state.vpatDuplicates.has(text)) ? text + ' Duplicate' : text;
        parts.push('• ' + flagged); count++;
      });
      parts.push('');
    });
    downloadBlob(parts.join('\n'), 'rwd-vpat-text.txt', 'text/plain;charset=utf-8;');
    announce('Exported ' + count + ' VPAT remarks.');
  }

  // ---------- Wiring ----------
  Object.keys(SOURCES).forEach(srcKey => {
    const cfg = SOURCES[srcKey];
    const input = document.getElementById(cfg.inputId);
    const dz = document.getElementById(cfg.dzId);

    input.addEventListener('change', e => {
      if (e.target.files && e.target.files[0]) handleFile(srcKey, e.target.files[0]);
    });
    dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('is-dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('is-dragover'));
    dz.addEventListener('drop', e => {
      e.preventDefault();
      dz.classList.remove('is-dragover');
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) handleFile(srcKey, file);
    });
  });

  let totTimer = null;
  document.getElementById('totPages').addEventListener('input', e => {
    clearTimeout(totTimer);
    totTimer = setTimeout(() => { state.totalPages = e.target.value.trim(); renderTable(); }, 250);
  });

  document.getElementById('pageFilter').addEventListener('change', e => {
    state.pageFilter = e.target.value;
    renderTable();
    announce(state.pageFilter ? 'Showing criteria failing on ' + e.target.selectedOptions[0].textContent + '.' : 'Showing all pages.');
  });
  document.getElementById('pfBanner').addEventListener('click', e => {
    if (!e.target.closest('#pfClear')) return;
    state.pageFilter = '';
    renderTable();
    document.getElementById('pageFilter').focus();
    announce('Showing all pages.');
  });

  document.getElementById('searchInput').addEventListener('input', e => {
    state.search = e.target.value.trim();
    renderTable();
  });

  document.getElementById('includeClosed').addEventListener('change', e => {
    state.includeClosed = e.target.checked;
    recompute(); // re-filter from the raw rows so counts + VPAT text update immediately
  });

  document.querySelectorAll('.chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.chip').forEach(c => c.setAttribute('aria-pressed', 'false'));
      chip.setAttribute('aria-pressed', 'true');
      state.tier = chip.getAttribute('data-tier');
      renderTable();
    });
  });

  document.querySelectorAll('.sortbtn').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-key');
      if (state.sort.key === key) {
        state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
      } else {
        state.sort.key = key;
        state.sort.dir = key === 'sc' ? 'asc' : 'desc';
      }
      updateSortButtons();
      renderTable();
    });
  });

  document.getElementById('exportBtn').addEventListener('click', exportCsv);
  document.getElementById('exportCheckpointsBtn').addEventListener('click', exportCheckpointsCsv);
  document.getElementById('exportVpatBtn').addEventListener('click', exportVpatText);

  // Shared-unit mapping. Radio = mode; checkboxes = which pages when mode is "Selected
  // pages". A mapping edit re-runs the model (recompute) but NOT the mapping UI itself
  // (structural=false), so in-progress radios/checkboxes keep their focus and state.
  const mappingList = document.getElementById('mappingList');
  // Ticking/unticking a page maps the component to exactly the selected pages. The model is
  // re-run (recompute) but NOT the mapping UI (structural=false), so the in-progress
  // checkboxes keep focus/scroll; the card's count is refreshed in place.
  mappingList.addEventListener('change', e => {
    const cb = e.target.closest('.map-page-cb');
    if (cb) {
      const unit = cb.getAttribute('data-unit');
      const page = cb.getAttribute('data-page');
      const sel = currentUnitSelection(unit); // resolves an "all" mapping to the full list first
      if (cb.checked) sel.add(page); else sel.delete(page);
      state.sharedMap[unit] = { mode: 'pages', pages: Array.from(sel) };
      cb.closest('.map-page').classList.toggle('on', cb.checked);
      recompute(false);
      updateUnitCount(unit);
      return;
    }
  });
  // Global / Clear / Select matches per component. These re-render the mapping UI
  // (recompute true) so every checkbox + the count reflect the new selection.
  mappingList.addEventListener('click', e => {
    const globalBtn = e.target.closest('.map-global');
    if (globalBtn) {
      const unit = globalBtn.getAttribute('data-unit');
      state.sharedMap[unit] = { mode: 'all', pages: [] };
      recompute(true);
      announce('Mapped component to all pages.');
      return;
    }
    const clearBtn = e.target.closest('.map-clear');
    if (clearBtn) {
      const unit = clearBtn.getAttribute('data-unit');
      state.sharedMap[unit] = { mode: 'none', pages: [] };
      recompute(true);
      announce('Component mapping cleared.');
      return;
    }
    const smBtn = e.target.closest('.map-selectmatches');
    if (smBtn) {
      const unit = smBtn.getAttribute('data-unit');
      const card = smBtn.closest('.mapping-unit');
      const ta = card && card.querySelector('.map-filter');
      const raw = (ta && ta.value) || '';
      const all = mappingRealPages();
      const m = pastedPages(all, raw);
      const sel = currentUnitSelection(unit);
      m.forEach(pg => sel.add(pg.key));
      state.sharedMap[unit] = { mode: 'pages', pages: Array.from(sel) };
      Object.assign(pasteBox('map:' + unit), { raw, hint: pastedMatchMessage(m.length, missingPastedTokens(all, raw)) });
      recompute(true);
      refocus('.map-selectmatches', 'data-unit', unit);
      return;
    }
  });

  // Add pages manually. The chooser is always visible: type a name, toggle platform(s)
  // (or "All platforms"), then "Add page". Enter in the name field also commits.
  document.getElementById('manualPageName').addEventListener('keydown', e => {
    if (e.key === 'Enter'){ e.preventDefault(); commitAddPage(); }
  });
  document.getElementById('chooserCancel').addEventListener('click', resetChooser);
  document.getElementById('chooserConfirm').addEventListener('click', commitAddPage);
  document.getElementById('chooserAll').addEventListener('click', toggleAllPlatforms);
  // Guarded: if the markup lacks the checkbox (e.g. a stale cached index.html), skip it
  // rather than throwing — a throw here would leave every listener below unwired.
  const asComponentWrap = document.getElementById('manualAsComponentWrap');
  const asComponentCb = document.getElementById('manualAsComponent');
  if (COMPONENTS_AS_PAGES && asComponentWrap && asComponentCb) {
    asComponentWrap.hidden = false;
    asComponentCb.addEventListener('change', () => { syncManualKind(); manualMsg(''); });
  }
  document.querySelectorAll('#manualChooser .chooser-opt').forEach(btn => {
    btn.addEventListener('click', () => toggleChooserPlatform(btn.getAttribute('data-choice')));
  });
  document.getElementById('manualList').addEventListener('click', e => {
    const rm = e.target.closest('.manual-remove');
    if (rm) removeManualPage(parseInt(rm.getAttribute('data-id'), 10));
  });

  // Project-wide 2b: mark grid + per-issue mapping.
  const pwWrap = document.getElementById('pwWrap');
  pwWrap.addEventListener('change', e => {
    const markCb = e.target.closest('.pw-mark-cb');
    if (markCb){
      state.projectWideExplicit[markCb.getAttribute('data-key')] = markCb.checked;
      recompute(true);
      return;
    }
    const pageCb = e.target.closest('.pw-page-cb');
    if (pageCb){
      const id = pageCb.getAttribute('data-issue');
      const key = pageCb.getAttribute('data-page');
      const sel = currentIssueSelection(id);
      if (pageCb.checked) sel.add(key); else sel.delete(key);
      state.pwIssueMap[id] = { mode: 'pages', pages: Array.from(sel) };
      recompute(true);
      return;
    }
  });
  pwWrap.addEventListener('click', e => {
    const allBtn = e.target.closest('.pw-all');
    if (allBtn){
      const id = allBtn.getAttribute('data-issue');
      state.pwIssueMap[id] = { mode: 'all', pages: [] };
      recompute(true);
      announce('Issue ' + issueIdOf(id) + ' mapped to all applicable pages.');
      return;
    }
    const clrBtn = e.target.closest('.pw-clear');
    if (clrBtn){
      const id = clrBtn.getAttribute('data-issue');
      state.pwIssueMap[id] = { mode: 'none', pages: [] };
      recompute(true);
      announce('Issue ' + issueIdOf(id) + ' mapping cleared.');
      return;
    }
    const smBtn = e.target.closest('.pw-selectmatches');
    if (smBtn){
      const id = smBtn.getAttribute('data-issue');
      const block = smBtn.closest('.pw-issue');
      const ta = block && block.querySelector('.pw-filter');
      const raw = (ta && ta.value) || '';
      const apps = issueApplicablePages(id);
      const m = pastedPages(apps, raw);
      const sel = currentIssueSelection(id);
      m.forEach(pg => sel.add(pg.key));
      state.pwIssueMap[id] = { mode: 'pages', pages: Array.from(sel) };
      Object.assign(pasteBox('pw:' + id), { raw, hint: pastedMatchMessage(m.length, missingPastedTokens(apps, raw)) });
      recompute(true);
      refocus('.pw-selectmatches', 'data-issue', id);
      return;
    }
  });

  document.getElementById('mapAllBtn').addEventListener('click', () => {
    if (!state.sharedUnits.length) return;
    state.sharedUnits.forEach(u => { state.sharedMap[u.key] = { mode: 'all', pages: [] }; });
    recompute(true); // re-render the mapping UI so every radio reflects "All pages"
    announce('All shared units mapped to All pages.');
  });

  document.querySelectorAll('.section-toggle').forEach(button => {
    button.addEventListener('click', () => {
      const key = button.getAttribute('data-section');
      state.sectionCollapsed[key] = !state.sectionCollapsed[key];
      renderSectionToggles();
      announce((state.sectionCollapsed[key] ? 'Collapsed ' : 'Expanded ') + key.replace(/([A-Z])/g, ' $1').toLowerCase() + ' section.');
    });
  });

  // Editable remarks: remember edits (kept while the generated text is unchanged) and
  // the cursor, so a tag button inserts where the user last clicked.
  const remRanges = new Map();
  function saveRemark(ed){
    const box = ed.closest('.vpat-section');
    if (!box) return;
    const key = box.getAttribute('data-group-key');
    state.remEdits.set(key, { base: box.getAttribute('data-base'), html: ed.innerHTML });
    const sel = window.getSelection();
    if (sel.rangeCount && ed.contains(sel.anchorNode)) remRanges.set(key, sel.getRangeAt(0).cloneRange());
  }
  const tableBodyEl = document.getElementById('tableBody');
  tableBodyEl.addEventListener('input', e => { const ed = e.target.closest && e.target.closest('.remedit'); if (ed) saveRemark(ed); });
  ['mouseup', 'keyup'].forEach(ev => tableBodyEl.addEventListener(ev, e => { const ed = e.target.closest && e.target.closest('.remedit'); if (ed) saveRemark(ed); }));
  tableBodyEl.addEventListener('focusout', e => { const ed = e.target.closest && e.target.closest('.remedit'); if (ed) saveRemark(ed); });

  document.getElementById('tableBody').addEventListener('click', e => {
    const copyBtn = e.target.closest('.vpat-copy');
    if (copyBtn) {
      const ed = copyBtn.closest('.vpat-section').querySelector('.remedit');
      if (!ed) return;
      // Paste-ready: Arial 11 on every block so Word/the ACR keeps the bulleted list as shown.
      const clone = ed.cloneNode(true);
      clone.querySelectorAll('*').forEach(el => { el.removeAttribute('class'); el.removeAttribute('title'); });
      clone.querySelectorAll('ul, li, p, div').forEach(el => el.setAttribute('style', 'font-family:Arial,sans-serif;font-size:11pt;'));
      const html = '<div style="font-family:Arial,sans-serif;font-size:11pt;">' + clone.innerHTML + '</div>';
      const lis = [...ed.querySelectorAll('li')];
      const text = lis.length ? lis.map(li => '\u2022 ' + li.textContent.trim()).join('\n') : ed.innerText;
      const done = () => { const t = copyBtn.textContent; copyBtn.textContent = 'Copied!'; setTimeout(() => { copyBtn.textContent = t; }, 1200); };
      copyRich(html, text, done);
      announce('Copied remarks to clipboard.');
      return;
    }
    const tagBtn = e.target.closest('.tagbtn');
    if (tagBtn) {
      const box = tagBtn.closest('.vpat-section');
      const ed = box && box.querySelector('.remedit');
      if (!ed) return;
      ed.focus();
      const sel = window.getSelection();
      const savedRange = remRanges.get(box.getAttribute('data-group-key'));
      if (savedRange && ed.contains(savedRange.startContainer)) { sel.removeAllRanges(); sel.addRange(savedRange); }
      else { const range = document.createRange(); range.selectNodeContents(ed); range.collapse(false); sel.removeAllRanges(); sel.addRange(range); }
      document.execCommand('insertText', false, ' ' + tagBtn.getAttribute('data-tag') + ' ');
      saveRemark(ed);
      return;
    }
    const lvlBtn = e.target.closest('.level-toggle');
    if (lvlBtn) {
      const lvl = lvlBtn.getAttribute('data-level');
      state.levelCollapsed[lvl] = !state.levelCollapsed[lvl];
      renderTable();
      announce(LEVEL_LABEL[lvl] + (state.levelCollapsed[lvl] ? ' collapsed.' : ' expanded.'));
      return;
    }
    const panelCollapseBtn = e.target.closest('.panel-collapse-btn');
    if (panelCollapseBtn) {
      const key = panelCollapseBtn.getAttribute('data-group-key');
      if (state.pagesExpanded.has(key)) state.pagesExpanded.delete(key);
      else state.pagesExpanded.add(key);
      renderTable();
      return;
    }
    const btn = e.target.closest('.expand-btn');
    if (!btn) return;
    const key = btn.getAttribute('data-group-key');
    if (state.expanded.has(key)) {
      state.expanded.delete(key);
      state.pagesExpanded.delete(key);
    } else {
      state.expanded.add(key);
    }
    renderTable();
  });

  document.getElementById('expandAllBtn').addEventListener('click', () => {
    state.scGroups.forEach(g => { state.expanded.add(g.key); state.pagesExpanded.add(g.key); });
    renderTable();
    announce('All success criteria expanded.');
  });

  document.getElementById('collapseAllBtn').addEventListener('click', () => {
    state.expanded.clear();
    state.pagesExpanded.clear();
    state.sectionCollapsed = { pagePresence: true, manual: true, mapping: true, projectWide: true };
    renderTable();
    announce('All success criteria collapsed.');
  });

  document.getElementById('resetBtn').addEventListener('click', () => {
    state.files = { web: null, tablet: null, mobile: null };
    state.pages = [];
    state.scGroups = [];
    state.remEdits = new Map();
    state.pageFilter = '';
    state.totalPages = '';
    document.getElementById('totPages').value = '';
    state.sharedUnits = [];
    state.sharedMap = {};
    state.realPageKeys = [];
    state.manualPages = [];
    state.manualSeq = 0;
    state.pendingManualPlatforms = [];
    state.projectWideExplicit = {};
    state.pwIssueMap = {};
    state.pageCatalog = [];
    state.projectWideKeys = [];
    state.pwSections = [];
    document.getElementById('manualPageName').value = '';
    resetChooser();
    document.getElementById('pwWrap').hidden = true;
    state.expanded.clear();
    state.pagesExpanded.clear();
    state.includeClosed = false;
    state.levelCollapsed = { A: false, AA: false, Other: false };
    document.getElementById('includeClosed').checked = false;
    Object.keys(SOURCES).forEach(srcKey => {
      const cfg = SOURCES[srcKey];
      document.getElementById(cfg.inputId).value = '';
      document.getElementById(cfg.dzId).classList.remove('is-loaded', 'has-error');
      const statusEl = document.getElementById(cfg.statusId);
      statusEl.className = 'dz-status';
      statusEl.textContent = 'Drop file here or click to browse';
    });
    renderMapping();
    render();
    announce('All files cleared.');
  });

  updateSortButtons();
})();
