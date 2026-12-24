#!/usr/bin/env node
// Headless Copy (DEF-316). The 8:30 PM run is a cloud scheduled task with no browser; it needs the same Copy text the tool
// produces, from live data, with a read-only Nightscout token. This file holds NO tool logic: it loads the build's own
// <script type="text/babel"> body into a vm context, stubs the React hooks (state kept by call order) and the browser globals
// the analysis path touches, drives runAnalysis() then copyForClaudeReview(), and writes what the clipboard received.
// It is the method of Specs/differential_replay.js with live I/O in place of the fixture.
//
//   TZ=America/New_York NS_TOKEN=… node run_export.js --html index.html --out <dir> [--base-url <url>] [--log=off|on]
//   TZ=America/New_York node run_export.js --html index.html --out <dir> --token-file <path>
//   TZ=America/New_York node run_export.js --html index.html --out <dir> --raw <raw_fetch.json>     offline replay, no token
//   node run_export.js --save-log --html index.html --file <entry file> --out <dir> (--date YYYY-MM-DD | --export <export.json>) [--dry-run]
//
// Writes copy.md, export.json, raw_fetch.json and run_report.json. On any failure it exits 1, writes run_report.json with
// ok: false and writes NO copy.md: a partial Copy is never written. The token is never printed, logged or written.
// Exit 0 is reached only through finish(0): a request that never completes ends in a timeout or the drained-loop failure,
// never in a silent exit (DEF-320).
// raw_fetch.json holds health data: it stays in the task's sandbox and is never committed.
//
// --save-log (DEF-322) saves a decision-log entry to the sheet row of an explicit date. It loads no build and reads no token.
// It writes save_log_report.json and decision_log_previous.txt (the cell's text before the save), and exits 0 only when the
// row, read back, holds the entry — or already held it, or on --dry-run.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), { spawnSync } = require('child_process');

const DEFAULT_BASE_URL = 'https://bmac.us.nightscoutpro.com';
const OUTPUT_FILES = ['copy.md', 'export.json', 'raw_fetch.json'];
// replay mode mirrors the replay harness's own endpoints so its output can be compared with it byte for byte
const REPLAY_NS_URL = 'https://ns.example', REPLAY_SHEETS_URL = 'https://sheets.example/exec', REPLAY_TOKEN = 'fixture';
// DEF-320. A request with no reply: 90 s per request; 30 s for whatever is still in flight once the Copy is taken; 10 min for the run.
const REQUEST_TIMEOUT_MS = 90000, SETTLE_MS = 30000, RUN_TIMEOUT_MS = 600000;
// DEF-321. Through the cloud proxy the sheet write lands and its reply never arrives, so a write with no reply is confirmed by
// reading the sheet back: doPost stores the payload's timestamp on the row, and a row carrying it (within 1 s: the sheet may
// drop milliseconds) is the write. The tolerance is not a timezone allowance; an offset shows up as closestTimestamp.
const READBACK_ATTEMPTS = 3, READBACK_GAP_MS = 5000, READBACK_TOLERANCE_MS = 1000;
const DRAINED_ERROR = 'the event loop drained before the export finished (a request never completed)';
// DEF-322. The tool page's save sends the date of the click, so after midnight it writes the next day's row, and the Log Script
// appends that row if it is not there. The save mode takes the date as an argument or from the session's export, writes only
// to a row it has read, and believes the sheet, never the reply. A day is a day in New York, whatever the process TZ.
const SAVE_LOG_MAX_CHARS = 50000, SAVE_LOG_MAX_DAYS_BACK = 58, SAVE_LOG_MIN_READ_DAYS = 3, SAVE_LOG_MAX_READ_DAYS = 60;
const SAVE_LOG_FILES = { report: 'save_log_report.json', previous: 'decision_log_previous.txt' };
const SAVE_LOG_DRAINED_ERROR = 'the event loop drained before the save finished (a request never completed)';
const LOG_SCRIPT_URL_IN_BUILD = /localStorage\.getItem\('googleSheetsWebAppUrl'\)\s*\|\|\s*'(https:\/\/script\.google\.com\/macros\/s\/[^']+\/exec)'/g;
const NY_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const nyDateOf = (ms) => { const p = Object.fromEntries(NY_DATE.formatToParts(new Date(ms)).map(x => [x.type, x.value])); return p.year + '-' + p.month + '-' + p.day; };
const utcDayOf = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const isCalendarDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(utcDayOf(s)).toISOString().slice(0, 10) === s;
const entryText = (v) => String(v ?? '').replace(/\r\n/g, '\n').trim();
const span = (ms) => (ms >= 60000 ? (ms / 60000) + ' min' : ms >= 1000 ? (ms / 1000) + ' s' : ms + ' ms');
// Node's fetch uses HTTPS_PROXY only when NODE_USE_ENV_PROXY=1. 'reexec': the CLI restarted itself with it; 'env': the caller set it.
const proxySet = (env) => !!(env && (env.HTTPS_PROXY || env.https_proxy));
const proxyMode = (env) => (!proxySet(env) || env.NODE_USE_ENV_PROXY !== '1') ? 'none' : env.RUN_EXPORT_REEXEC === '1' ? 'reexec' : 'env';
const needsProxyReexec = (env) => proxySet(env) && env.NODE_USE_ENV_PROXY !== '1' && !env.RUN_EXPORT_REEXEC;

// A request whose caller set no signal gets one, and fails by name when it fires even if the transport ignores the signal.
const withRequestTimeout = (source, ms, redact, onTimeout) => (url, init) => {
    if (init && init.signal) return source(url, init);
    const signal = AbortSignal.timeout(ms);
    const named = () => new Error('request timed out after ' + span(ms) + ': ' + String((init && init.method) || 'GET').toUpperCase() + ' ' + redact(String(url)).slice(0, 300));
    return new Promise((resolve, reject) => {
        const onAbort = () => { const e = named(); onTimeout(e.message); reject(e); };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve().then(() => source(url, { ...(init || {}), signal })).then(
            (res) => { signal.removeEventListener('abort', onAbort); resolve(res); },
            (e) => { signal.removeEventListener('abort', onAbort); reject(signal.aborted ? named() : e); });
    });
};
// The Log Script's ?action=read reply: JSON, or JSONP when a callback was sent. A non-JSON body or success: false is a failed read.
const sheetEntriesOf = async (res) => {
    if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'no response'));
    const text = String(await res.text()), wrapped = text.match(/^\s*[A-Za-z_$][\w$.]*\s*\(([\s\S]*)\)\s*;?\s*$/);
    let data; try { data = JSON.parse(wrapped ? wrapped[1] : text); } catch (e) { throw new Error('the read is not JSON: ' + text.slice(0, 80).replace(/\s+/g, ' ')); }
    if (!data || data.success === false || !Array.isArray(data.entries)) throw new Error('the read did not succeed' + (data && data.error ? ': ' + String(data.error).slice(0, 120) : ''));
    return data.entries;
};

const makeRedactor = (token) => {
    const forms = token ? [...new Set([token, encodeURIComponent(token)])].filter(Boolean) : [];
    return (value) => {
        let s = typeof value === 'string' ? value : (value instanceof Error ? (value.stack || value.message) : (() => { try { return JSON.stringify(value); } catch (e) { return String(value); } })());
        s = String(s);
        forms.forEach(f => { s = s.split(f).join('•••'); });
        return s.replace(/token=[^&\s"'`)]*/g, 'token=•••');
    };
};

const parseArgs = (argv) => {
    const o = { log: 'off' }, valued = ['html', 'out', 'token-file', 'base-url', 'raw', 'log', 'file', 'date', 'export'], flags = ['save-log', 'dry-run'], given = [];
    for (let i = 0; i < argv.length; i++) {
        const m = String(argv[i]).match(/^--([a-z-]+)(?:=(.*))?$/);
        if (m && flags.includes(m[1])) { if (m[2] !== undefined) throw new Error('--' + m[1] + ' takes no value'); o[m[1]] = true; given.push(m[1]); continue; }
        if (!m || !valued.includes(m[1])) throw new Error('unknown argument: ' + argv[i]);
        o[m[1]] = m[2] !== undefined ? m[2] : argv[++i];
        if (o[m[1]] === undefined) throw new Error('missing value for --' + m[1]);
        given.push(m[1]);
    }
    if (!['off', 'on'].includes(o.log)) throw new Error('--log must be off or on');
    Object.defineProperty(o, 'given', { value: given, enumerable: false });
    return o;
};
// Which arguments belong to which mode. A message means a usage error: exit 2, with nothing read and nothing sent.
const usageError = (args) => {
    const has = (k) => args.given.includes(k);
    if (!has('save-log')) { const stray = ['dry-run', 'file', 'date', 'export'].filter(has); return stray.length ? '--' + stray[0] + ' needs --save-log' : null; }
    const clash = ['token-file', 'raw', 'log', 'base-url'].filter(has); if (clash.length) return '--save-log does not take --' + clash[0];
    const missing = ['html', 'file', 'out'].filter(k => !has(k)); if (missing.length) return '--save-log needs --' + missing[0];
    if (has('date') === has('export')) return '--save-log needs --date or --export, one of them';
    return null;
};

const readToken = (env, tokenFile) => {
    if (env.NS_TOKEN && String(env.NS_TOKEN).trim()) return String(env.NS_TOKEN).trim();
    if (tokenFile) { const line = fs.readFileSync(tokenFile, 'utf8').split(/\r?\n/)[0].trim(); if (line) return line; }
    return null;
};

// A Nightscout stand-in over a raw_fetch file: honours find[<field>][$gte] / [$lt] and count, newest first, as the replay harness does.
const makeFixtureFetch = (fixture) => async (url) => {
    const u = String(url);
    const segment = u.includes('[$lt]') && (u.includes('entries/sgv') || u.includes('treatments'));
    const body = segment ? ((u.includes('entries/sgv') ? fixture.longHorizon?.glucose : fixture.longHorizon?.treatments) || [])
        : u.includes('entries/sgv') ? fixture.glucose : u.includes('treatments') ? fixture.treatments : u.includes('devicestatus') ? fixture.deviceStatus
        : u.includes('profile') ? (Array.isArray(fixture.profiles) && fixture.profiles.length ? fixture.profiles : [fixture.profile]) : [];
    const q = (name) => { const m = u.match(new RegExp(name.replace(/[\[\]$]/g, '\\$&') + '=([^&]+)')); return m ? decodeURIComponent(m[1]) : null; };
    const field = /devicestatus|treatments/.test(u) ? 'created_at' : /entries\/sgv/.test(u) ? 'dateString' : null;
    let out = body;
    if (Array.isArray(body) && field) {
        const gte = q('find[' + field + '][$gte]'), lt = q('find[' + field + '][$lt]'), count = q('count');
        if (lt) {
            const g = gte ? Date.parse(gte) : -Infinity, l = Date.parse(lt);
            out = body.filter(r => { const t = Date.parse(r && r[field]); return Number.isFinite(t) && t >= g && t < l; })
                .slice().sort((x, y) => (Date.parse(y[field]) || 0) - (Date.parse(x[field]) || 0));
            if (count && Number.isFinite(Number(count)) && out.length > Number(count)) out = out.slice(0, Number(count));
        }
    }
    return { ok: true, status: 200, json: async () => out, text: async () => JSON.stringify(out) };
};
const fixtureOfRaw = (raw) => ({ glucose: raw.nightscoutData.glucose, treatments: raw.nightscoutData.treatments, deviceStatus: raw.nightscoutData.deviceStatus,
    profile: raw.nightscoutData.profile, profiles: raw.nightscoutData.profiles || null, longHorizon: raw.nightscoutData.longHorizon || null, sheets: { success: true, entries: raw.history || [], total: (raw.history || []).length } });

const loadBuild = (htmlPath, sandbox) => {
    const html = fs.readFileSync(htmlPath, 'utf8');
    const m = html.match(/<script type="text\/babel">([\s\S]*?)<\/script>/);
    if (!m) throw new Error('no <script type="text/babel"> body in ' + path.basename(htmlPath));
    const body = m[1], cs = body.indexOf('const DailyInsulinReview = () => {');
    if (cs < 0) throw new Error('component not found in ' + path.basename(htmlPath));
    // Cut at the first render helper: JSX begins there, and everything the Copy needs is declared before it.
    const decls = [...body.slice(cs, body.indexOf('return (', cs)).matchAll(/\n            const ([A-Za-z_]+) = /g)];
    if (!decls.length) throw new Error('render-helper cut not found');
    const hooksLine = 'const { useState, useRef, useEffect, useMemo, useCallback } = React;';
    if (!body.includes(hooksLine)) throw new Error('React hooks line not found');
    const hooks = `
        const __states = []; let __hi = 0; const __refs = [];
        const useState = (init) => { const i = __hi++; if (!(i in __states)) __states[i] = (typeof init === 'function') ? init() : init;
            return [__states[i], (v) => { __states[i] = (typeof v === 'function') ? v(__states[i]) : v; }]; };
        const useRef = (init) => { const i = __hi; __hi++; if (!(i in __refs)) __refs[i] = { current: init }; return __refs[i]; };
        const useEffect = () => {}; const useMemo = (fn) => fn(); const useCallback = (fn) => fn;
        const __render = () => { __hi = 0; return DailyInsulinReview(); };
    `;
    const src = (body.slice(0, cs + decls[decls.length - 1].index) + '\n            return { runAnalysis, copyForClaudeReview };\n        };\n').replace(hooksLine, hooks);
    vm.createContext(sandbox);
    vm.runInContext(src + '\n;globalThis.__render = __render; globalThis.__states = __states;', sandbox, { filename: path.basename(htmlPath) });
    const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
    return { title };
};

// opts: { html, out, token, baseUrl, log: 'off' | 'on', raw, fetchImpl, say, env, requestTimeoutMs, settleMs, runTimeoutMs, readbackAttempts, readbackGapMs }. Resolves { exitCode, report }.
const runExport = (opts) => {
    const t0 = Date.now(), out = opts.out, replay = !!opts.raw;
    const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, settleMs = opts.settleMs ?? SETTLE_MS, runTimeoutMs = opts.runTimeoutMs ?? RUN_TIMEOUT_MS;
    const readbackAttempts = opts.readbackAttempts ?? READBACK_ATTEMPTS, readbackGapMs = opts.readbackGapMs ?? READBACK_GAP_MS;
    const token = replay ? null : (opts.token || null), redact = makeRedactor(token);
    const say = opts.say || ((line) => console.log(line));
    const warnings = [], warn = (w) => { if (warnings.length < 200) warnings.push(redact(w).slice(0, 600)); };
    const errorLines = [], posts = [], inflight = [], timeouts = [], captured = {};
    const track = (p, label, post = null) => { const e = { label, post, settled: false, replied: false }; e.p = p.then(() => { e.settled = true; e.replied = true; }, () => { e.settled = true; }); inflight.push(e); };
    const report = { ok: false, toolVersion: null, dataFetchedAt: null, durationMs: null, counts: { glucose: null, treatments: null, deviceStatus: null, profiles: null, historyRows: null },
                     postsSuppressed: 0, mode: replay ? 'replay' : 'live', log: opts.log === 'on' ? 'on' : 'off', proxy: proxyMode(opts.env), posts: [], warnings };
    let finished = null;
    const removeOutputs = () => OUTPUT_FILES.forEach(f => { try { const p = path.join(out || '.', f); if (out && fs.existsSync(p)) fs.unlinkSync(p); } catch (x) { /* nothing to remove */ } });
    const finish = (exitCode, error) => {
        if (finished) return finished;
        if (exitCode !== 0 && timeouts.length && !/timed out/.test(String(error))) error = String(error) + ' — ' + timeouts.slice(0, 3).join('; ');
        report.durationMs = Date.now() - t0; report.ok = exitCode === 0;
        report.posts = posts.map(p => ({ url: redact(p.url), sent: p.sent === true, confirmed: p.sent === true ? p.confirmed === true : null, confirmedBy: p.sent === true ? (p.confirmedBy || null) : null,
                                         payloadTimestamp: p.payloadTimestamp ?? null, payloadKeys: p.payloadKeys, ...(p.readback ? { readback: p.readback } : {}) }));
        report.postsSuppressed = posts.filter(p => p.sent !== true).length;
        if (error) report.error = redact(error).slice(0, 2000);
        if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'run_report.json'), JSON.stringify(report, null, 2)); }
        say(redact(exitCode === 0 ? 'run_export: ok — v' + report.toolVersion + ', data fetched ' + report.dataFetchedAt + ', ' + report.durationMs + ' ms' : 'run_export: FAILED — ' + (error || 'unknown error')));
        finished = { exitCode, report };
        return finished;
    };
    // Neither guard holds the process open. If nothing else does either, the loop drains and onDrained reports it at once.
    const onDrained = () => { if (finished) return; removeOutputs(); finish(1, DRAINED_ERROR); process.exit(1); };
    let watchdog = null;
    const timedOut = new Promise((resolve) => { watchdog = setTimeout(() => { if (finished) return; removeOutputs(); resolve(finish(1, 'timed out after ' + span(runTimeoutMs))); }, runTimeoutMs); if (typeof watchdog.unref === 'function') watchdog.unref(); });
    process.on('beforeExit', onDrained);
    const onRejection = (e) => warn('unhandled rejection: ' + ((e && e.message) || e));
    process.on('unhandledRejection', onRejection);
    const main = async () => {
    try {
        if (!opts.html) return finish(1, 'missing --html');
        if (!out) return finish(1, 'missing --out');
        fs.mkdirSync(out, { recursive: true });
        // a failed run must not leave an earlier run's Copy where the task would read it
        OUTPUT_FILES.forEach(f => { const p = path.join(out, f); if (fs.existsSync(p)) fs.unlinkSync(p); });
        if (!replay && !token) return finish(1, 'no Nightscout token: set NS_TOKEN (or pass --token-file <path>); refusing to run without a read-only token');

        const raw = replay ? JSON.parse(fs.readFileSync(opts.raw, 'utf8')) : null;
        if (raw && raw.meta?.kind !== 'raw_fetch') return finish(1, 'not a raw_fetch file: ' + path.basename(opts.raw));
        const fixture = raw ? fixtureOfRaw(raw) : null;
        // replay: the clock is pinned as the replay harness pins it — analysis at the raw's fetch, Copy at its capture
        let fixedNow = raw ? new Date(raw.meta.dataFetchedAt || raw.meta.capturedAt) : null;
        const copyGapMs = (raw && raw.meta.dataFetchedAt && raw.meta.capturedAt) ? new Date(raw.meta.capturedAt).getTime() - new Date(raw.meta.dataFetchedAt).getTime() : 0;
        const source = replay ? makeFixtureFetch(fixture) : (opts.fetchImpl || globalThis.fetch);
        if (typeof source !== 'function') return finish(1, 'no fetch implementation available (Node 22 or later is required)');
        const upstream = replay ? source : withRequestTimeout(source, requestTimeoutMs, redact, (message) => { timeouts.push(message); warn(message); });

        // an apiSecret is refused by construction: the config the build reads carries an empty one
        const store = { nightscoutConfig: JSON.stringify({ baseUrl: replay ? REPLAY_NS_URL : String(opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''), apiSecret: '', token: replay ? REPLAY_TOKEN : token }) };
        if (replay) store.googleSheetsWebAppUrl = REPLAY_SHEETS_URL;
        let logScriptUrl = replay ? REPLAY_SHEETS_URL : null;

        const sandboxFetch = (url, init) => {
            const method = String((init && init.method) || 'GET').toUpperCase();
            if (method === 'GET') { const p = Promise.resolve().then(() => upstream(url, init)); track(p, 'GET ' + String(url)); return p; }
            let payload = null; try { payload = JSON.parse(init.body); } catch (e) { payload = null; }
            const payloadKeys = (payload && typeof payload === 'object') ? Object.keys(payload) : null;
            const post = { url: String(url), payloadKeys, sent: false, confirmed: null, confirmedBy: null, payloadTimestamp: null };
            const toLogScript = logScriptUrl !== null && String(url) === logScriptUrl;
            if (opts.log !== 'on' || !toLogScript) {
                if (opts.log === 'on' && !toLogScript) warn('a ' + method + ' to a URL that is not the Log Script URL was not sent: ' + String(url));
                posts.push(post);
                return Promise.resolve({ ok: true, status: 0, type: 'opaque', json: async () => ({}), text: async () => '' });
            }
            post.sent = true; posts.push(post);
            if (payload && typeof payload.timestamp === 'string' && Number.isFinite(Date.parse(payload.timestamp))) post.payloadTimestamp = payload.timestamp;
            const p = Promise.resolve().then(() => (replay ? { ok: true, status: 200, json: async () => ({}), text: async () => '' } : upstream(url, init)));
            p.then(() => { post.confirmed = true; post.confirmedBy = 'reply'; }, () => { post.confirmed = false; });
            track(p, method + ' ' + String(url), post); return p;
        };

        const line = (args) => args.map(a => (typeof a === 'string' ? a : (a instanceof Error || (a && a.message && a.stack)) ? a.message : (() => { try { return JSON.stringify(a); } catch (e) { return String(a); } })())).join(' ');
        const sandbox = {
            console: { log() {}, info() {}, group() {}, groupEnd() {}, table() {}, warn: (...a) => warn(line(a)), error: (...a) => { const l = line(a); errorLines.push(l); warn(l); } },
            localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
            Math, JSON, Object, Array, Number, String, Boolean, Map, Set, parseInt, parseFloat, isNaN, isFinite, Intl, Promise, Error, RegExp, Symbol, encodeURIComponent, decodeURIComponent,
            navigator: { clipboard: { write: (items) => { captured.items = items; return Promise.resolve(); }, writeText: (t) => { captured.text = t; return Promise.resolve(); } }, userAgent: 'run_export' },
            ClipboardItem: class { constructor(map) { this.map = map; } },
            // two Blobs exist in a Copy: the clipboard's text and the raw capture's JSON; they are kept apart by type
            Blob: class { constructor(parts, o) { this.parts = parts; this.type = o && o.type; if (this.type === 'application/json') captured.rawBlob = parts.join(''); else captured.clipboard = parts.join(''); } },
            alert: (m) => { captured.alerts = (captured.alerts || []).concat(String(m)); },
            URL: { createObjectURL: () => 'blob:run_export', revokeObjectURL() {} },
            fetch: sandboxFetch,
            React: {}, ReactDOM: { render() {} }
        };
        if (replay) {
            sandbox.Date = class extends Date { constructor(...a) { super(...(a.length ? a : [fixedNow])); } static now() { return fixedNow.getTime(); } };
            sandbox.setTimeout = () => 0; sandbox.clearTimeout = () => {};
        } else {
            // timers are real (the build's fetch and JSONP budgets depend on them) and never hold the process open on their own
            sandbox.setTimeout = (fn, ms) => { const t = setTimeout(fn, ms); if (t && typeof t.unref === 'function') t.unref(); return t; };
            sandbox.clearTimeout = (t) => clearTimeout(t);
            sandbox.AbortController = AbortController;
        }
        sandbox.window = { location: { hostname: 'localhost' }, localStorage: sandbox.localStorage, navigator: sandbox.navigator };
        const jsonpFailures = [];
        // JSONP, done for real: GET the script URL (redirects followed), parse callback(<json>), call window[callback](data).
        const jsonpLive = (script) => {
            const src = String(script.src), cb = (src.match(/[?&]callback=([^&]+)/) || [])[1];
            if (logScriptUrl === null) logScriptUrl = src.split('?')[0];
            const fail = (why) => { jsonpFailures.push(why); warn('history JSONP: ' + why); if (typeof script.onerror === 'function') script.onerror(); };
            if (!cb) { fail('no callback parameter'); return; }
            const p = Promise.resolve().then(() => upstream(src, { redirect: 'follow' })).then(async (res) => {
                if (!res || !res.ok) return fail('HTTP ' + (res ? res.status : 'no response'));
                const text = await res.text(), m = String(text).match(/^\s*([A-Za-z_$][\w$]*)\s*\(([\s\S]*)\)\s*;?\s*$/);
                let data; try { if (!m || m[1] !== cb) throw new Error('not ' + cb + '(…)'); data = JSON.parse(m[2]); }
                catch (e) { return fail('response is not a JSONP callback with a JSON body (' + e.message + '): ' + String(text).slice(0, 80).replace(/\s+/g, ' ')); }
                if (typeof sandbox.window[cb] === 'function') sandbox.window[cb](data);
            }).catch((e) => fail('request failed: ' + ((e && e.message) || e)));
            track(p, 'GET (history JSONP) ' + src);
        };
        const jsonpReplay = (script) => { const m = String(script.src).match(/callback=([^&]+)/); if (!m || typeof sandbox.window[m[1]] !== 'function') return;
            sandbox.window[m[1]](/days=14/.test(script.src) ? { ...fixture.sheets, entries: fixture.sheets.entries.slice(-14) } : fixture.sheets); };
        sandbox.document = { title: '', getElementById: () => null,
            createElement: () => ({ style: {}, parentNode: null, click() { captured.anchorClicks = (captured.anchorClicks || 0) + 1; }, setAttribute() {}, focus() {}, setSelectionRange() {} }),
            head: { appendChild: (script) => (replay ? jsonpReplay(script) : jsonpLive(script)) },
            body: { appendChild() {}, removeChild() {} }, execCommand: () => false };
        sandbox.globalThis = sandbox; sandbox.self = sandbox;

        const { title } = loadBuild(opts.html, sandbox);
        sandbox.document.title = title;

        const r1 = sandbox.__render();
        await r1.runAnalysis();
        if (replay && copyGapMs) fixedNow = new Date(fixedNow.getTime() + copyGapMs);
        const states = Array.from(sandbox.__states || []);
        const stop = states.find(s => s && typeof s === 'object' && !Array.isArray(s) && 'liveError' in s && 'attempts' in s) || null;
        if (stop || states.includes('history_stop'))
            return finish(1, 'history read failed, so the build stopped before the analysis (no Copy is produced without the Sheets history): ' + (stop ? stop.liveError : 'history_live_read_failed')
                + (jsonpFailures.length ? ' — ' + jsonpFailures.slice(-2).join('; ') : ''));
        const r2 = sandbox.__render();
        await r2.copyForClaudeReview();
        // what is still in flight gets settleMs, no more: the sheet write has been seen to reach the sheet and never answer
        let settleTimer = null;
        await Promise.race([Promise.all(inflight.map(e => e.p)), new Promise((resolve) => { settleTimer = setTimeout(resolve, settleMs); })]);
        clearTimeout(settleTimer);
        if (finished) return finished;
        const open = inflight.filter(e => !e.settled);
        const stuck = open.filter(e => !e.post);
        if (stuck.length) return finish(1, 'a request did not complete within ' + span(settleMs) + ' of the Copy: ' + stuck.slice(0, 3).map(e => e.label).join('; '));
        // a sheet write with no reply (or a failed one) is looked for on the sheet; whatever the read finds, the Copy is written
        const readSheet = async () => sheetEntriesOf(await upstream(logScriptUrl + '?action=read&days=1', { redirect: 'follow' }));
        for (const post of posts.filter(p => p.sent === true && p.confirmedBy !== 'reply')) {
            post.confirmed = false;
            if (post.payloadTimestamp === null) { warn('sheet write sent; no timestamp to confirm it by'); continue; }
            const want = Date.parse(post.payloadTimestamp), rb = { attempts: 0, entries: null, closestTimestamp: null, payloadTimestamp: post.payloadTimestamp };
            let lastError = null, found = false;
            for (let i = 0; i < readbackAttempts && !found; i++) {
                if (finished) return finished;
                if (i > 0) await new Promise((resolve) => setTimeout(resolve, readbackGapMs));
                rb.attempts = i + 1;
                try {
                    const stamps = (await readSheet()).map(e => (e ? e.timestamp : null));
                    const dated = stamps.map(t => ({ t, ms: Date.parse(t) })).filter(x => Number.isFinite(x.ms)).sort((x, y) => Math.abs(x.ms - want) - Math.abs(y.ms - want));
                    rb.entries = stamps.length; rb.closestTimestamp = dated.length ? String(dated[0].t) : null;
                    found = dated.length > 0 && Math.abs(dated[0].ms - want) <= READBACK_TOLERANCE_MS;
                } catch (e) { lastError = redact((e && e.message) || e).slice(0, 300); }
            }
            post.readback = rb;
            if (post.confirmedBy === 'reply') continue;
            if (found) { post.confirmed = true; post.confirmedBy = 'readback'; }
            else if (rb.entries !== null) warn('sheet write not found on read-back');
            else warn('sheet write sent; read-back failed: ' + lastError);
        }
        if (finished) return finished;

        const text = captured.clipboard || captured.text || '';
        if (!text) return finish(1, 'the build produced no Copy: ' + (errorLines.slice(-3).join(' | ') || 'no error was logged') + ((captured.alerts || []).length ? ' — alert: ' + captured.alerts.join(' | ') : ''));
        const a = text.indexOf('```json'), b = a < 0 ? -1 : text.indexOf('```', a + 7);
        if (a < 0 || b < 0) return finish(1, 'the Copy carries no JSON block');
        let exp; try { exp = JSON.parse(text.slice(a + 7, b)); } catch (e) { return finish(1, 'the JSON block does not parse: ' + e.message); }
        if (!exp || !exp.meta || !exp.meta.version) return finish(1, 'meta.version is absent from the export');
        const rawText = captured.rawBlob || null;
        if (token && [text, rawText || ''].some(s => s.includes(token))) return finish(1, 'the token value appears in an output; nothing was written');
        if (finished) return finished;

        report.toolVersion = exp.meta.version; report.dataFetchedAt = exp.meta.dataFetchedAt ?? null;
        if (rawText) { try { const rp = JSON.parse(rawText), nd = rp.nightscoutData || {};
            report.counts = { glucose: (nd.glucose || []).length, treatments: (nd.treatments || []).length, deviceStatus: (nd.deviceStatus || []).length,
                              profiles: Array.isArray(nd.profiles) ? nd.profiles.length : (nd.profile ? 1 : 0), historyRows: Array.isArray(rp.history) ? rp.history.length : null }; }
            catch (e) { warn('raw capture did not parse: ' + e.message); } }
        else warn('the build took no raw capture: ' + (exp.meta.rawCaptureError || 'unknown reason'));
        fs.writeFileSync(path.join(out, 'export.json'), JSON.stringify(exp, null, 2));
        if (rawText) fs.writeFileSync(path.join(out, 'raw_fetch.json'), rawText);
        fs.writeFileSync(path.join(out, 'copy.md'), text);
        return finish(0, null);
    } catch (e) {
        if (finished) return finished;
        removeOutputs();
        return finish(1, (e && e.message) || String(e));
    }
    };
    return Promise.race([main(), timedOut]).finally(() => {
        clearTimeout(watchdog);
        process.removeListener('beforeExit', onDrained);
        process.removeListener('unhandledRejection', onRejection);
    });
};

// opts: { html, file, out, date | export, dryRun, fetchImpl, now, readbackAttempts, readbackGapMs, requestTimeoutMs, runTimeoutMs, say }. Resolves { exitCode, report }.
const runSaveLog = (opts) => {
    const t0 = Date.now(), out = opts.out;
    const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, runTimeoutMs = opts.runTimeoutMs ?? RUN_TIMEOUT_MS;
    const readbackAttempts = opts.readbackAttempts ?? READBACK_ATTEMPTS, readbackGapMs = opts.readbackGapMs ?? READBACK_GAP_MS;
    const nowMs = () => { const n = typeof opts.now === 'function' ? opts.now() : opts.now; return n === undefined || n === null ? Date.now() : new Date(n).getTime(); };
    const say = opts.say || ((line) => console.log(line));
    const report = { ok: false, mode: 'save-log', status: 'refused', date: null, dateSource: null, dataFetchedAt: null, logScriptUrl: null, textLength: null, previousLength: null,
                     reply: null, readback: null, error: null, durationMs: null };
    let finished = null, sent = false;
    // the URL is in the report and nowhere else: not in the error text, not on stdout
    const scrub = (s) => (report.logScriptUrl ? String(s).split(report.logScriptUrl).join('<logScriptUrl>') : String(s));
    const finish = (exitCode, status, error) => {
        if (finished) return finished;
        report.ok = exitCode === 0; report.status = status; report.error = error ? scrub(error).slice(0, 2000) : null; report.durationMs = Date.now() - t0;
        if (out) { try { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, SAVE_LOG_FILES.report), JSON.stringify(report, null, 2)); } catch (e) { /* the line below still reports the run */ } }
        say(exitCode === 0 ? 'run_export: save-log ' + status + ' — ' + report.date + ', ' + report.textLength + ' chars' : 'run_export: save-log FAILED — ' + (report.error || 'unknown error'));
        finished = { exitCode, report };
        return finished;
    };
    // before the POST nothing was sent, so a failure is a refusal; after it, the entry may be on the sheet and is not confirmed
    const fail = (error) => finish(1, sent ? 'not_confirmed' : 'refused', sent && !/^sent; |does not hold the entry/.test(error) ? 'sent; ' + error : error);
    const onDrained = () => { if (finished) return; fail(SAVE_LOG_DRAINED_ERROR); process.exit(1); };
    let watchdog = null;
    const timedOut = new Promise((resolve) => { watchdog = setTimeout(() => { if (finished) return; resolve(fail('timed out after ' + span(runTimeoutMs))); }, runTimeoutMs); if (typeof watchdog.unref === 'function') watchdog.unref(); });
    process.on('beforeExit', onDrained);
    const main = async () => {
    try {
        if (!opts.html || !opts.file || !out) return fail('missing ' + (!opts.html ? '--html' : !opts.file ? '--file' : '--out'));
        if ((opts.date === undefined || opts.date === null) === (opts.export === undefined || opts.export === null)) return fail('give --date or --export, one of them');
        fs.mkdirSync(out, { recursive: true });
        // a failed run must not leave an earlier run's report where the session would read it
        if (fs.existsSync(path.join(out, SAVE_LOG_FILES.report))) fs.unlinkSync(path.join(out, SAVE_LOG_FILES.report));

        let date;
        if (opts.date !== undefined && opts.date !== null) {
            if (!isCalendarDate(opts.date)) return fail('--date is not a calendar date in the form YYYY-MM-DD: ' + String(opts.date).slice(0, 40));
            date = opts.date; report.dateSource = 'date';
        } else {
            report.dateSource = 'export';
            let exp; try { exp = JSON.parse(fs.readFileSync(opts.export, 'utf8')); } catch (e) { return fail('the export could not be read as JSON: ' + path.basename(String(opts.export))); }
            const fetchedAt = exp && exp.meta ? exp.meta.dataFetchedAt : null, ms = typeof fetchedAt === 'string' ? Date.parse(fetchedAt) : NaN;
            if (!Number.isFinite(ms)) return fail('meta.dataFetchedAt is absent or does not parse in ' + path.basename(String(opts.export)));
            date = nyDateOf(ms); report.dataFetchedAt = fetchedAt;
        }
        report.date = date;

        let text; try { text = entryText(fs.readFileSync(opts.file, 'utf8')); } catch (e) { return fail('the entry file could not be read: ' + path.basename(String(opts.file))); }
        report.textLength = text.length;
        if (!text) return fail('the entry is empty');
        if (text.length > SAVE_LOG_MAX_CHARS) return fail('the entry is ' + text.length + ' characters; a sheet cell holds ' + SAVE_LOG_MAX_CHARS);
        if ('=+-@'.includes(text[0])) return fail('the entry starts with "' + text[0] + '", which the sheet would read as a formula');

        let html; try { html = fs.readFileSync(opts.html, 'utf8'); } catch (e) { return fail('the build could not be read: ' + path.basename(String(opts.html))); }
        const urls = [...new Set([...html.matchAll(LOG_SCRIPT_URL_IN_BUILD)].map(m => m[1]))];
        if (urls.length !== 1) return fail('found ' + urls.length + ' Log Script URLs in ' + path.basename(String(opts.html)) + '; exactly one is needed');
        const url = urls[0]; report.logScriptUrl = url;

        const today = nyDateOf(nowMs()), daysBack = Math.round((utcDayOf(today) - utcDayOf(date)) / 86400000);
        if (daysBack < 0) return fail(date + ' is after today in New York (' + today + '); nothing was sent');
        if (daysBack > SAVE_LOG_MAX_DAYS_BACK) return fail(date + ' is ' + daysBack + ' days back; the save reads at most ' + SAVE_LOG_MAX_DAYS_BACK + ' days back. Nothing was sent.');
        const days = Math.min(SAVE_LOG_MAX_READ_DAYS, Math.max(SAVE_LOG_MIN_READ_DAYS, daysBack + 2));

        const source = opts.fetchImpl || globalThis.fetch;
        if (typeof source !== 'function') return fail('no fetch implementation available (Node 22 or later is required)');
        const request = withRequestTimeout(source, requestTimeoutMs, scrub, () => {});
        const readRows = async () => (await sheetEntriesOf(await request(url + '?action=read&days=' + days, { redirect: 'follow' })))
            .filter(e => e && typeof e.date === 'string' && Number.isFinite(Date.parse(e.date)) && nyDateOf(Date.parse(e.date)) === date);

        let rows; try { rows = await readRows(); } catch (e) { if (finished) return finished; return fail('could not read the sheet before writing: ' + ((e && e.message) || e) + '; nothing was sent'); }
        if (finished) return finished;
        if (rows.length === 0) return fail('no sheet row for ' + date + '; the scheduled run writes it. Nothing was sent.');
        if (rows.length > 1) return fail(rows.length + ' sheet rows for ' + date + '; nothing was sent');
        const previous = entryText(rows[0].decisionLog);
        fs.writeFileSync(path.join(out, SAVE_LOG_FILES.previous), previous);
        report.previousLength = previous.length;
        if (previous === text) return finish(0, 'unchanged', null);
        if (opts.dryRun) return finish(0, 'dry-run', null);

        sent = true; report.reply = { received: false, status: null };
        try {
            const res = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'follow', body: JSON.stringify({ date, decisionLogOnly: true, decisionLog: text }) });
            report.reply = { received: true, status: res && typeof res.status === 'number' ? res.status : null };
        } catch (e) { report.reply = { received: false, status: null }; }
        if (finished) return finished;

        // the reply says the script ran; only the row says what the cell holds
        const rb = { attempts: 0, matchedRows: null, lengthFound: null }; report.readback = rb;
        let lastError = null, read = false;
        for (let i = 0; i < readbackAttempts; i++) {
            await new Promise((resolve) => setTimeout(resolve, readbackGapMs));
            if (finished) return finished;
            rb.attempts = i + 1;
            try {
                const found = await readRows(), held = found.length === 1 ? entryText(found[0].decisionLog) : null;
                read = true; rb.matchedRows = found.length; rb.lengthFound = held === null ? null : held.length;
                if (held === text) return finish(0, 'confirmed', null);
            } catch (e) { lastError = (e && e.message) || String(e); }
            if (finished) return finished;
        }
        if (!read) return fail('sent; read-back failed: ' + lastError);
        return fail(rb.matchedRows === 1 ? 'the sheet row for ' + date + ' does not hold the entry (' + rb.lengthFound + ' chars found, ' + text.length + ' sent)'
                                         : 'the sheet row for ' + date + ' does not hold the entry (' + rb.matchedRows + ' rows found for that date on read-back, ' + text.length + ' chars sent)');
    } catch (e) {
        if (finished) return finished;
        return fail((e && e.message) || String(e));
    }
    };
    return Promise.race([main(), timedOut]).finally(() => {
        clearTimeout(watchdog);
        process.removeListener('beforeExit', onDrained);
    });
};

module.exports = { runExport, runSaveLog, makeRedactor, makeFixtureFetch, fixtureOfRaw, parseArgs, usageError, readToken, proxyMode, needsProxyReexec };

const USAGE = 'usage: node run_export.js --html index.html --out <dir> [--token-file <path>] [--base-url <url>] [--log=off|on] [--raw <raw_fetch.json>]\n'
            + '       node run_export.js --save-log --html index.html --file <entry file> --out <dir> (--date YYYY-MM-DD | --export <export.json>) [--dry-run]';

if (require.main === module) {
    const env = process.env;
    process.exitCode = 1;
    if (needsProxyReexec(env)) {
        const r = spawnSync(process.execPath, process.argv.slice(1), { env: { ...env, NODE_USE_ENV_PROXY: '1', RUN_EXPORT_REEXEC: '1' }, stdio: 'inherit' });
        process.exit(typeof r.status === 'number' ? r.status : 1);
    }
    (async () => {
        let args;
        try { args = parseArgs(process.argv.slice(2)); }
        catch (e) { console.error('run_export: ' + e.message + '\n' + USAGE); process.exit(2); }
        const misuse = usageError(args);
        if (misuse) { console.error('run_export: ' + misuse + '\n' + USAGE); process.exit(2); }
        const saveLog = args['save-log'] === true;
        let token = null;
        try { token = (saveLog || args.raw) ? null : readToken(env, args['token-file']); }
        catch (e) { console.error('run_export: the token file could not be read'); process.exit(1); }
        const { exitCode } = saveLog
            ? await runSaveLog({ html: args.html, file: args.file, out: args.out, date: args.date, export: args.export, dryRun: args['dry-run'] === true })
            : await runExport({ html: args.html, out: args.out, token, baseUrl: args['base-url'], log: args.log, raw: args.raw, env });
        process.exit(exitCode);
    })().catch(() => { console.error('run_export: FAILED — unexpected error'); process.exit(1); });
}
