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
//
// Writes copy.md, export.json, raw_fetch.json and run_report.json. On any failure it exits 1, writes run_report.json with
// ok: false and writes NO copy.md: a partial Copy is never written. The token is never printed, logged or written.
// raw_fetch.json holds health data: it stays in the task's sandbox and is never committed.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');

const DEFAULT_BASE_URL = 'https://bmac.us.nightscoutpro.com';
const OUTPUT_FILES = ['copy.md', 'export.json', 'raw_fetch.json'];
// replay mode mirrors the replay harness's own endpoints so its output can be compared with it byte for byte
const REPLAY_NS_URL = 'https://ns.example', REPLAY_SHEETS_URL = 'https://sheets.example/exec', REPLAY_TOKEN = 'fixture';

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
    const o = { log: 'off' }, valued = ['html', 'out', 'token-file', 'base-url', 'raw', 'log'];
    for (let i = 0; i < argv.length; i++) {
        const m = String(argv[i]).match(/^--([a-z-]+)(?:=(.*))?$/);
        if (!m || !valued.includes(m[1])) throw new Error('unknown argument: ' + argv[i]);
        o[m[1]] = m[2] !== undefined ? m[2] : argv[++i];
        if (o[m[1]] === undefined) throw new Error('missing value for --' + m[1]);
    }
    if (!['off', 'on'].includes(o.log)) throw new Error('--log must be off or on');
    return o;
};

const readToken = (env, tokenFile) => {
    if (env.NS_TOKEN && String(env.NS_TOKEN).trim()) return String(env.NS_TOKEN).trim();
    if (tokenFile) { const line = fs.readFileSync(tokenFile, 'utf8').split(/\r?\n/)[0].trim(); if (line) return line; }
    return null;
};

// A Nightscout stand-in over a raw_fetch file: honours find[<field>][$gte] / [$lt] and count, newest first, as the replay harness does.
const makeFixtureFetch = (fixture) => async (url) => {
    const u = String(url);
    const body = u.includes('entries/sgv') ? fixture.glucose : u.includes('treatments') ? fixture.treatments : u.includes('devicestatus') ? fixture.deviceStatus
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
    profile: raw.nightscoutData.profile, profiles: raw.nightscoutData.profiles || null, sheets: { success: true, entries: raw.history || [], total: (raw.history || []).length } });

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

// opts: { html, out, token, baseUrl, log: 'off' | 'on', raw, fetchImpl, say }. Resolves { exitCode, report }.
const runExport = async (opts) => {
    const t0 = Date.now(), out = opts.out, replay = !!opts.raw;
    const token = replay ? null : (opts.token || null), redact = makeRedactor(token);
    const say = opts.say || ((line) => console.log(line));
    const warnings = [], warn = (w) => { if (warnings.length < 200) warnings.push(redact(w).slice(0, 600)); };
    const errorLines = [], posts = [], inflight = [], captured = {};
    const report = { ok: false, toolVersion: null, dataFetchedAt: null, durationMs: null, counts: { glucose: null, treatments: null, deviceStatus: null, profiles: null, historyRows: null },
                     postsSuppressed: 0, mode: replay ? 'replay' : 'live', log: opts.log === 'on' ? 'on' : 'off', posts: [], warnings };
    const finish = (exitCode, error) => {
        report.durationMs = Date.now() - t0; report.ok = exitCode === 0;
        report.posts = posts.map(p => ({ url: redact(p.url), sent: p.sent === true, payloadKeys: p.payloadKeys }));
        report.postsSuppressed = posts.filter(p => p.sent !== true).length;
        if (error) report.error = redact(error).slice(0, 2000);
        if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'run_report.json'), JSON.stringify(report, null, 2)); }
        say(redact(exitCode === 0 ? 'run_export: ok — v' + report.toolVersion + ', data fetched ' + report.dataFetchedAt + ', ' + report.durationMs + ' ms' : 'run_export: FAILED — ' + (error || 'unknown error')));
        return { exitCode, report };
    };
    const onRejection = (e) => warn('unhandled rejection: ' + ((e && e.message) || e));
    process.on('unhandledRejection', onRejection);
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
        const upstream = replay ? makeFixtureFetch(fixture) : (opts.fetchImpl || globalThis.fetch);
        if (typeof upstream !== 'function') return finish(1, 'no fetch implementation available (Node 22 or later is required)');

        // an apiSecret is refused by construction: the config the build reads carries an empty one
        const store = { nightscoutConfig: JSON.stringify({ baseUrl: replay ? REPLAY_NS_URL : String(opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''), apiSecret: '', token: replay ? REPLAY_TOKEN : token }) };
        if (replay) store.googleSheetsWebAppUrl = REPLAY_SHEETS_URL;
        let logScriptUrl = replay ? REPLAY_SHEETS_URL : null;

        const sandboxFetch = (url, init) => {
            const method = String((init && init.method) || 'GET').toUpperCase();
            if (method === 'GET') { const p = Promise.resolve().then(() => upstream(url, init)); inflight.push(p.catch(() => {})); return p; }
            let payloadKeys = null; try { payloadKeys = Object.keys(JSON.parse(init.body)); } catch (e) { payloadKeys = null; }
            const post = { url: String(url), payloadKeys, sent: false };
            const toLogScript = logScriptUrl !== null && String(url) === logScriptUrl;
            if (opts.log !== 'on' || !toLogScript) {
                if (opts.log === 'on' && !toLogScript) warn('a ' + method + ' to a URL that is not the Log Script URL was not sent: ' + String(url));
                posts.push(post);
                return Promise.resolve({ ok: true, status: 0, type: 'opaque', json: async () => ({}), text: async () => '' });
            }
            post.sent = true; posts.push(post);
            const p = Promise.resolve().then(() => (replay ? { ok: true, status: 200, json: async () => ({}), text: async () => '' } : upstream(url, init)));
            inflight.push(p.catch(() => {})); return p;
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
            inflight.push(p);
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
        await Promise.allSettled(inflight);

        const text = captured.clipboard || captured.text || '';
        if (!text) return finish(1, 'the build produced no Copy: ' + (errorLines.slice(-3).join(' | ') || 'no error was logged') + ((captured.alerts || []).length ? ' — alert: ' + captured.alerts.join(' | ') : ''));
        const a = text.indexOf('```json'), b = a < 0 ? -1 : text.indexOf('```', a + 7);
        if (a < 0 || b < 0) return finish(1, 'the Copy carries no JSON block');
        let exp; try { exp = JSON.parse(text.slice(a + 7, b)); } catch (e) { return finish(1, 'the JSON block does not parse: ' + e.message); }
        if (!exp || !exp.meta || !exp.meta.version) return finish(1, 'meta.version is absent from the export');
        const rawText = captured.rawBlob || null;
        if (token && [text, rawText || ''].some(s => s.includes(token))) return finish(1, 'the token value appears in an output; nothing was written');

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
        OUTPUT_FILES.forEach(f => { try { const p = path.join(out || '.', f); if (out && fs.existsSync(p)) fs.unlinkSync(p); } catch (x) { /* nothing to remove */ } });
        return finish(1, (e && e.message) || String(e));
    } finally {
        process.removeListener('unhandledRejection', onRejection);
    }
};

module.exports = { runExport, makeRedactor, makeFixtureFetch, fixtureOfRaw, parseArgs, readToken };

if (require.main === module) {
    (async () => {
        let args;
        try { args = parseArgs(process.argv.slice(2)); }
        catch (e) { console.error('run_export: ' + e.message + '\nusage: node run_export.js --html index.html --out <dir> [--token-file <path>] [--base-url <url>] [--log=off|on] [--raw <raw_fetch.json>]'); process.exit(2); }
        let token = null;
        try { token = args.raw ? null : readToken(process.env, args['token-file']); }
        catch (e) { console.error('run_export: the token file could not be read'); process.exit(1); }
        const { exitCode } = await runExport({ html: args.html, out: args.out, token, baseUrl: args['base-url'], log: args.log, raw: args.raw });
        process.exit(exitCode);
    })();
}
