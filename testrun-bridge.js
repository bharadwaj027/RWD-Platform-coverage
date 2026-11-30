/* =====================================================================
 * Load an axe Auditor Test Run through A11y Helper (its VPAT add-on).
 * ---------------------------------------------------------------------
 * A web page can't read axe Auditor itself (another origin, and it needs
 * the browser's Auditor sign-in), so A11y Helper's content script on this
 * site reads the run for the page, with the same reader as its QA Tool.
 * Same protocol as the Conformance Calculator (window.postMessage, same
 * window and origin only):
 *   page -> A11y Helper  {source:'vpat-suite', type:'hello' | 'loadRun' (id, text) | 'cancel' (id)}
 *   A11y Helper -> page  {source:'a11y-helper-bridge', type:'ready' | 'progress' | 'done' (run) | 'error' (code, message)}
 *   run = {runId, name, csv, via, missing, origin, components, pages}
 *
 * window.A11yHelperRuns:
 *   runIdOf(text)                    -> run id or null
 *   available(ms)                    -> Promise<boolean>  (is A11y Helper's bridge here?)
 *   load(text, {onProgress})         -> Promise<run>, with .cancel() on the promise
 *   progressText(p) / errorText(e)   -> status lines
 *   NOT_FOUND                        -> the "A11y Helper wasn't found" message
 *   insideA11yHelper()               -> true when this page is shown by A11y Helper's VPAT add-on
 *                                       (an ancestor frame is a chrome-extension:// page); the Test Run
 *                                       fields are offered only then
 * ===================================================================== */
(function (global) {
  'use strict';

  const FROM_PAGE = 'vpat-suite';
  const TO_PAGE = 'a11y-helper-bridge';
  let ready = false;
  let waiters = [];
  const jobs = {};

  function send(msg) {
    msg.source = FROM_PAGE;
    window.postMessage(msg, location.origin);
  }

  window.addEventListener('message', e => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data;
    if (!d || d.source !== TO_PAGE) return;
    if (d.type === 'ready') {
      ready = true;
      waiters.splice(0).forEach(f => f(true));
      return;
    }
    const job = jobs[d.id];
    if (!job) return;
    if (d.type === 'progress') job.onProgress(d.progress || {});
    else if (d.type === 'done') { delete jobs[d.id]; job.resolve(d.run || {}); }
    else if (d.type === 'error') {
      delete jobs[d.id];
      const err = new Error(d.message || 'Could not load the Test Run.');
      err.code = d.code || '';
      job.reject(err);
    }
  });

  function runIdOf(text) {
    const s = String(text || '').trim();
    const m = /test-?runs?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s) ||
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(s);
    return m ? m[1].toLowerCase() : null;
  }

  function available(ms) {
    if (ready) return Promise.resolve(true);
    return new Promise(resolve => {
      let done = false;
      const finish = v => { if (!done) { done = true; resolve(v); } };
      waiters.push(finish);
      send({ type: 'hello' });
      setTimeout(() => finish(false), ms || 1500);
    });
  }

  function load(text, opts) {
    const onProgress = (opts && opts.onProgress) || (() => {});
    const id = 'run-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    let reject;
    const p = new Promise((res, rej) => {
      reject = rej;
      jobs[id] = { resolve: res, reject: rej, onProgress };
      send({ type: 'loadRun', id, text: String(text || '') });
    });
    p.cancel = () => {
      if (!jobs[id]) return;
      delete jobs[id];
      send({ type: 'cancel', id });
      const err = new Error('Loading was cancelled.');
      err.code = 'cancelled';
      reject(err);
    };
    return p;
  }

  function progressText(p) {
    if (!p) return '';
    if (p.phase === 'start') return 'Opening the Test Run in axe Auditor…';
    if (p.phase === 'export') return 'Downloading the issue export from axe Auditor' + (p.seconds ? ' (' + p.seconds + ' s)…' : '…');
    if (p.phase === 'pages') return 'Reading the issue list: page ' + p.done + ' of ' + p.total + '…';
    if (p.phase === 'details') return 'Reading issue details: ' + p.done + ' of ' + p.total + '…';
    return '';
  }

  function errorText(e) {
    if (!e) return 'Could not load the Test Run.';
    if (e.code === 'auth') return 'Sign in to axe Auditor in this browser (open axeauditor.dequecloud.com and log in), then try again.';
    if (e.code === 'not_found') return 'axe Auditor couldn’t find that Test Run, or your account can’t open it. Check the URL or ID.';
    if (e.code === 'network') return 'Couldn’t reach axe Auditor. Check your connection, then try again.';
    if (e.code === 'timeout' || e.code === 'stalled') return 'axe Auditor took too long to answer. Try again in a moment.';
    return e.message || 'Could not load the Test Run.';
  }

  const NOT_FOUND = 'A11y Helper wasn’t found in this browser, or this copy of it doesn’t have the VPAT add-on. ' +
    'Install or update A11y Helper with the VPAT add-on, reload this page and try again — or upload the CSV exports.';

  function insideA11yHelper() {
    let origins = [];
    try { origins = Array.prototype.slice.call(location.ancestorOrigins || []); } catch (e) { /* not supported */ }
    return origins.some(o => /^chrome-extension:\/\//.test(o));
  }

  global.A11yHelperRuns = { runIdOf, available, load, progressText, errorText, NOT_FOUND, insideA11yHelper };
})(window);
