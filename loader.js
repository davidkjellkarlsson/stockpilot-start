// Startsidan för StockPilot. Den enda publika delen: frågar efter repo och nyckel en gång,
// hämtar appens filer ur mappen app/ i det privata repot genom GitHubs API, sparar dem i
// telefonen och startar dem. Innehåller ingen appkod och ingen data. Appen får också starta
// två workflows på main (Kvittering och Anteckna) och läsa körningar genom startsidan, så att
// den aldrig rör nyckeln.
(() => {
  'use strict';

  const API = 'https://api.github.com';
  const DATA_ROOT = 'reports/app/';
  const KEY_CHECK = 'v1/meta.json';
  const APP_CACHE = 'sp-app';
  const DATA_CACHE = 'sp-data';
  const WAIT_MS = 1200; // så länge väntar starten på GitHub när en sparad version finns
  const LOADER_VERSION = 4;
  const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  const TOKEN = /^[\x21-\x7e]{20,}$/;
  const APP_FILE = /^[A-Za-z0-9_.-]+\.(js|css)$/;
  const DATA_PATH = /^v[0-9]+(\/[a-z0-9_-]+)+\.json$/;
  // Det appen får be om utöver datan: starta en workflow, och läsa körningar, jobb och anteckningar.
  // Det enda appen får starta: Kvittering, med ett av de här kommandona för ett bolag, och
  // Anteckna, med ett av de här slagen av beslut för ett bolag. Ett nytt kommando eller slag
  // kräver en ny startsida, så att ett fel i appen aldrig kan starta något annat.
  const WORKFLOW = 'manual.yml';
  const COMMANDS = ['ack accepted', 'ack rejected', 'ack deferred', 'watch answer', 'case approve', 'case reject', 'case generate'];
  const INPUTS = ['kommando', 'ins_id', 'note', 'villkor', 'kurs', 'punkt', 'svar', 'datum'];
  const NOTE_WORKFLOW = 'anteckna.yml';
  const NOTE_KINDS = ['follow', 'unfollow', 'dismiss', 'wait'];
  const NOTE_INPUTS = ['kind', 'ins_id', 'reason', 'note', 'until', 'price_level', 'currency', 'basis_date', 'at'];
  const INS_ID = /^[1-9][0-9]*$/;
  const ACTIONS_PATH = /^(actions\/(runs|jobs|workflows)(\/[A-Za-z0-9_-]+(\.yml)?)*|check-runs\/[0-9]+\/annotations)(\?[A-Za-z0-9_=&-]*)?$/;
  const NOTE_MAX = 8000; // tecken i anteckningen om ett pågående svar
  const MEMO_MAX = 20000; // tecken i minnet om besluten om uppmärksamhet
  const TEXTS = {
    auth: 'GitHub godtar inte nyckeln. Den kan vara felskriven, ha gått ut eller sakna rätt att läsa repot. Lägg in en ny.',
    missing: 'Nyckeln når inte repot, eller så finns inga resultatfiler där än. Kontrollera repots namn och att nyckeln gäller just det repot.',
    offline: 'Inget nät. Försök igen när telefonen har nät.',
    limit: 'GitHub begränsar antalet anrop just nu. Försök igen om en stund.',
    other: 'GitHub svarade med ett fel. Försök igen om en stund.',
  };

  const store = window.localStorage;
  let started = false;
  let gone = false; // sant när nyckeln glöms: efter det sparas ingenting
  const $ = (id) => document.getElementById(id);
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const fail = (kind) => Object.assign(new Error(kind), { kind });
  const load = (name) => {
    try { return JSON.parse(store.getItem(name)); } catch { return null; }
  };
  // En version av appen känns igen på filernas hashar.
  const sign = (version) => (version ? version.files.map((file) => file.sha).join(' ') : '');

  // Tar bort appen och all sparad data ur telefonen. Nyckeln tas bort av den som anropar.
  async function wipe() {
    ['sp.app', 'sp.good', 'sp.bad', 'sp.keyExpires', 'sp.note', 'sp.memo'].forEach((name) => store.removeItem(name));
    await Promise.all([APP_CACHE, DATA_CACHE].map((name) => caches.delete(name)));
  }

  function show(text, buttons = []) {
    $('app').hidden = true;
    $('loader').hidden = false;
    $('message').textContent = text;
    $('setup').hidden = !buttons.includes('setup');
    $('retry').hidden = !buttons.includes('retry');
    $('rekey').hidden = !buttons.includes('rekey');
  }

  function showSetup(text) {
    const saved = load('sp.settings');
    if (saved && !$('repo').value) $('repo').value = saved.repo;
    show(text || 'Lägg in repot och din åtkomstnyckel. Det görs en gång.', ['setup']);
  }

  // Ett anrop till GitHub. Nyckeln står bara i huvudet Authorization, aldrig i adressen.
  // Med `body` skickas anropet som POST. `actions` är anropen appen ber om: där betyder ett nej
  // att nyckeln saknar en rätt, inte att den är ogiltig, och skärmen för nyckeln visas inte.
  async function github(path, { raw = false, etag = null, as = null, body = null, actions = false } = {}) {
    const who = as || load('sp.settings');
    if (!who) throw fail('auth');
    const headers = {
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      Authorization: `Bearer ${who.token}`,
    };
    if (etag) headers['If-None-Match'] = etag;
    const init = { headers, cache: 'no-store', credentials: 'omit' };
    if (body) {
      headers['Content-Type'] = 'application/json';
      Object.assign(init, { method: 'POST', body: JSON.stringify(body) });
    }
    let response;
    try {
      response = await fetch(`${API}/repos/${who.repo}/${path}`, init);
    } catch {
      throw fail('offline');
    }
    const expires = response.headers.get('github-authentication-token-expiration');
    if (expires && !as) store.setItem('sp.keyExpires', expires);
    if (response.ok || response.status === 304) return response;
    const limited = response.status === 429 || (response.status === 403
      && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
    if (limited) throw fail('limit');
    if (actions && response.status === 403) throw fail('forbidden');
    if (response.status === 401 || response.status === 403) {
      $('token').value = '';
      if (!as) showSetup(TEXTS.auth);
      throw fail('auth');
    }
    if (actions && response.status === 422) {
      const answer = await response.json().catch(() => null);
      throw Object.assign(fail('invalid'), { detail: String((answer && answer.message) || '').slice(0, 300) });
    }
    throw Object.assign(fail(response.status === 404 ? 'missing' : 'other'), { status: response.status });
  }

  const appKey = (file) => `./_app/${file.sha}/${file.name}`;

  // Jämför filerna i app/ på main med de sparade och hämtar det som ändrats. Sant när något byttes.
  async function update() {
    const saved = load('sp.app');
    const cache = await caches.open(APP_CACHE);
    const kept = new Set([saved, load('sp.good')].flatMap((version) => (version ? version.files : []))
      .map((file) => new URL(appKey(file), location.href).href));
    await Promise.all((await cache.keys()).filter((key) => !kept.has(key.url)).map((key) => cache.delete(key)));
    // Frågar bara "har något ändrats" när varje sparad fil faktiskt finns kvar i telefonen.
    const whole = saved && (await Promise.all(saved.files.map((file) => cache.match(appKey(file))))).every(Boolean);
    const response = await github('contents/app?ref=main', { etag: whole ? saved.etag : null });
    if (response.status === 304) return false;
    const listing = await response.json();
    const files = (Array.isArray(listing) ? listing : [])
      .filter((entry) => entry.type === 'file' && APP_FILE.test(entry.name) && /^[0-9a-f]{40,64}$/.test(entry.sha))
      .map((entry) => ({ name: entry.name, sha: entry.sha }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    if (!files.some((file) => file.name.endsWith('.js'))) throw fail('missing');
    // En version som inte gick att starta hämtas inte igen förrän main har ändrats.
    if (sign({ files }) === store.getItem('sp.bad')) return false;
    await Promise.all(files.map(async (file) => {
      if (await cache.match(appKey(file))) return;
      const text = await (await github(`git/blobs/${file.sha}`, { raw: true })).text();
      if (!gone) await cache.put(appKey(file), new Response(text));
    }));
    let version = {};
    try {
      const commits = await (await github('commits?sha=main&path=app&per_page=1')).json();
      version = { commit: commits[0].sha, date: commits[0].commit.committer.date };
    } catch { /* versionen är en upplysning och får saknas */ }
    if (gone) return false;
    store.removeItem('sp.bad');
    store.setItem('sp.app', JSON.stringify({ files, etag: response.headers.get('etag'), ...version }));
    return true;
  }

  function inject(tag, attributes) {
    return new Promise((resolve, reject) => {
      const node = Object.assign(document.createElement(tag), attributes);
      node.onload = resolve;
      node.onerror = () => reject(fail('other'));
      document.head.append(node);
    });
  }

  async function readData(path) {
    if (!DATA_PATH.test(path)) throw fail('other');
    const saved = await (await caches.open(DATA_CACHE)).match(`./_data/${path}`);
    return saved ? { data: await saved.json(), fetchedAt: saved.headers.get('x-fetched-at') } : null;
  }

  async function fetchData(path) {
    if (!DATA_PATH.test(path)) throw fail('other');
    const cache = await caches.open(DATA_CACHE);
    const saved = await cache.match(`./_data/${path}`);
    const known = saved ? saved.headers.get('x-etag') : null;
    const response = await github(`contents/${DATA_ROOT}${path}`, { raw: true, etag: known });
    const unchanged = response.status === 304;
    const text = await (unchanged ? saved : response).text();
    const data = JSON.parse(text);
    const fetchedAt = new Date().toISOString();
    const headers = { 'x-etag': (unchanged ? known : response.headers.get('etag')) || '', 'x-fetched-at': fetchedAt };
    if (!gone) await cache.put(`./_data/${path}`, new Response(text, { headers }));
    return { data, fetchedAt, changed: !unchanged };
  }

  // Startar en workflow på main med fälten ifyllda. Svarar med det GitHub säger om körningen,
  // eller null när GitHub tog emot starten utan att säga vilken körning det blev.
  async function dispatchWorkflow(workflow, inputs) {
    const given = inputs || {};
    const fields = Object.entries(given);
    const texts = (allowed) => fields.every(([name, value]) => allowed.includes(name) && typeof value === 'string');
    const sound = (workflow === WORKFLOW && texts(INPUTS) && COMMANDS.includes(given.kommando) && INS_ID.test(given.ins_id))
      || (workflow === NOTE_WORKFLOW && texts(NOTE_INPUTS) && NOTE_KINDS.includes(given.kind) && INS_ID.test(given.ins_id));
    if (!sound) {
      throw Object.assign(fail('invalid'), { detail: 'startsidan startar bara Kvittering med ett känt kommando och Anteckna med ett känt beslut, för ett bolag' });
    }
    const response = await github(`actions/workflows/${workflow}/dispatches`, {
      actions: true, body: { ref: 'main', inputs: Object.fromEntries(fields), return_run_details: true },
    });
    return response.status === 204 ? null : response.json().catch(() => null);
  }

  // Läser körningar, jobb och anteckningar. Inget annat i repot går att läsa den här vägen.
  async function readActions(path) {
    if (typeof path !== 'string' || !ACTIONS_PATH.test(path)) throw fail('other');
    return (await github(path, { actions: true })).json();
  }

  // En kort anteckning som appen lämnar till nästa gång den öppnas: svaret som pågår.
  function readNote() {
    return store.getItem('sp.note');
  }

  function writeNote(text) {
    if (gone) return;
    if (text === null || text === undefined) store.removeItem('sp.note');
    else if (typeof text === 'string' && text.length <= NOTE_MAX) store.setItem('sp.note', text);
    else throw fail('other');
  }

  // Appens minne om besluten om uppmärksamhet: kön, det som är sparat och vad som redan har visats.
  function readMemo() {
    return store.getItem('sp.memo');
  }

  function writeMemo(text) {
    if (gone) return;
    if (text === null || text === undefined) store.removeItem('sp.memo');
    else if (typeof text === 'string' && text.length <= MEMO_MAX) store.setItem('sp.memo', text);
    else throw fail('other');
  }

  async function forget() {
    gone = true;
    store.removeItem('sp.settings');
    await wipe();
    location.reload();
  }

  // Versionen gick inte att starta. Finns en äldre som fungerade används den, annars sägs det.
  function startFailed() {
    const good = load('sp.good');
    const tried = load('sp.app');
    if (good && tried && sign(good) !== sign(tried)) {
      store.setItem('sp.bad', sign(tried));
      store.setItem('sp.app', JSON.stringify(good));
      return location.reload();
    }
    store.removeItem('sp.app');
    return show('Appen gick inte att starta. Försök igen, så hämtas den på nytt.', ['retry', 'rekey']);
  }

  // Startar den sparade versionen. Appen får ett litet gränssnitt och rör aldrig nyckeln själv.
  async function startApp(updated) {
    const saved = load('sp.app');
    if (!saved || !saved.files.length) return false;
    const cache = await caches.open(APP_CACHE);
    const texts = await Promise.all(saved.files.map(async (file) => {
      const hit = await cache.match(appKey(file));
      return hit ? hit.text() : null;
    }));
    if (texts.includes(null)) {
      store.removeItem('sp.app');
      return false;
    }
    const url = (text, type) => URL.createObjectURL(new Blob([text], { type }));
    for (const [index, file] of saved.files.entries()) {
      if (file.name.endsWith('.css')) await inject('link', { rel: 'stylesheet', href: url(texts[index], 'text/css') });
    }
    for (const [index, file] of saved.files.entries()) {
      if (file.name.endsWith('.js')) await inject('script', { src: url(texts[index], 'text/javascript') });
    }
    const settings = load('sp.settings');
    $('loader').hidden = true;
    $('app').hidden = false;
    started = true;
    let works = false;
    const running = window.spApp.start(Object.freeze({
      version: Object.freeze({ commit: saved.commit || null, date: saved.date || null, loader: LOADER_VERSION,
        skipped: Boolean(store.getItem('sp.bad')) }),
      settings: Object.freeze({ repo: settings.repo, keySavedAt: settings.savedAt || null }),
      keyExpires: () => store.getItem('sp.keyExpires'),
      read: readData,
      fetch: fetchData,
      actions: Object.freeze({ dispatch: dispatchWorkflow, get: readActions }),
      note: Object.freeze({ read: readNote, write: writeNote }),
      memo: Object.freeze({ read: readMemo, write: writeMemo }),
      // Appen säger till när den har ritat sin första vy. Då räknas versionen som fungerande.
      ready: () => {
        works = true;
        if (!gone) store.setItem('sp.good', JSON.stringify(saved));
      },
      updated,
      forget,
    }));
    Promise.resolve(running).catch(() => { if (!works && !gone) startFailed(); });
    return true;
  }

  async function saveSettings(event) {
    event.preventDefault();
    const candidate = { repo: $('repo').value.trim(), token: $('token').value.trim() };
    if (!REPO.test(candidate.repo)) return showSetup('Skriv repot som ägare/repo, till exempel anna/aktier.');
    if (!TOKEN.test(candidate.token)) return showSetup('Det där ser inte ut som en åtkomstnyckel från GitHub.');
    showSetup('Prövar nyckeln …');
    try {
      await github(`contents/${DATA_ROOT}${KEY_CHECK}`, { raw: true, as: candidate });
    } catch (error) {
      return showSetup(TEXTS[error.kind] || TEXTS.other);
    }
    const previous = load('sp.settings');
    if (previous && previous.repo !== candidate.repo) await wipe();
    store.removeItem('sp.keyExpires');
    store.setItem('sp.settings', JSON.stringify({ ...candidate, savedAt: new Date().toISOString() }));
    $('token').value = '';
    return location.reload();
  }

  async function boot() {
    $('setup').addEventListener('submit', saveSettings);
    $('retry').addEventListener('click', () => location.reload());
    $('rekey').addEventListener('click', () => showSetup());
    if (window.top !== window.self) return show('Sidan kan inte visas inuti en annan sida.');
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => undefined);
    const settings = load('sp.settings');
    if (!settings || !REPO.test(settings.repo || '') || !TOKEN.test(settings.token || '')) {
      await wipe(); // utan nyckel ska ingen data ligga kvar
      return showSetup();
    }
    show('Hämtar appen …');
    let problem = null;
    const updated = update().catch((error) => { problem = error; return false; });
    // Sant bara när en ny version sparades efter att den gamla redan hade startat.
    const later = updated.then((changed) => changed && started);
    if (!load('sp.app')) await updated;
    else if (navigator.onLine !== false) await Promise.race([updated, wait(WAIT_MS)]);
    try {
      if (!(problem && problem.kind === 'auth') && await startApp(later)) return undefined;
      await updated; // inget sparat gick att starta: vänta ut hämtningen och försök en gång till
      if (problem && problem.kind === 'auth') return undefined;
      if (await startApp(later)) return undefined;
    } catch {
      return startFailed();
    }
    if (problem && problem.kind === 'missing') {
      return show('Appen finns inte på main i repot än. Kontrollera repots namn, eller försök igen senare.', ['retry', 'rekey']);
    }
    if (problem && problem.kind === 'offline') {
      return show('Inget nät, och appen är inte sparad i telefonen än. Försök igen när telefonen har nät.', ['retry']);
    }
    return show(TEXTS[problem ? problem.kind : 'other'] || TEXTS.other, ['retry', 'rekey']);
  }

  boot();
})();
