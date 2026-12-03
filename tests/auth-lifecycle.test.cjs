const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('templates/index.html', 'utf8');
const authScript = html.match(/<script>\s*(\(function \(\) \{[\s\S]*?\}\)\(\);)\s*<\/script>/)[1];
const leaderScript = fs.readFileSync('static/leader.js', 'utf8');

function storage(initial = {}) {
    const values = new Map(Object.entries(initial));
    return {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, String(value)),
        removeItem: key => values.delete(key),
    };
}

function createPage({ token = null, workspace, local = storage(), session = storage(), postStatus = 200, getError = null } = {}) {
    const nodes = new Map();
    const documentEvents = {};
    const requests = [];
    let reloads = 0;
    let initializations = 0;
    let creates = 0;
    const savedWorkspaces = [];
    let responseStatus = postStatus;

    function element(id) {
        if (nodes.has(id)) return nodes.get(id);
        const classes = new Set(['hidden', 'opacity-0', 'scale-95']);
        const listeners = {};
        const node = {
            id, value: '', textContent: '', innerHTML: '', style: {}, disabled: false,
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                contains: name => classes.has(name),
                toggle: (name, force) => {
                    const add = force === undefined ? !classes.has(name) : force;
                    if (add) classes.add(name); else classes.delete(name);
                },
            },
            addEventListener: (name, listener) => { listeners[name] = listener; },
            querySelector: () => element(`${id}-card`),
            contains: () => false,
            focus() {},
            reset() {},
            dispatch: (name, event = {}) => listeners[name]?.(event),
        };
        nodes.set(id, node);
        return node;
    }

    const document = {
        getElementById: element,
        addEventListener: (name, listener) => { (documentEvents[name] ||= []).push(listener); },
    };
    // Mirrors the live m-stash API: invalid type names 404, and records come back as { data: record }.
    const notFound = () => Object.assign(new Error('Resource not found'), { status: 404 });
    const checkType = type => { if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(type)) throw notFound(); };
    const stash = {
        token,
        async login() { this.token = 'valid-session-token'; return { user: { username: 'alice' } }; },
        logout() { this.token = null; },
        me: {
            async get(type, slug) {
                checkType(type);
                if (getError) throw getError;
                const data = type === 'sauron-config' ? await workspace : undefined;
                if (!data) throw notFound();
                return { data: { type, slug, data } };
            },
            async create(type, record) { checkType(type); creates++; return { data: { type, ...record } }; },
            async update(type, slug, payload) { checkType(type); savedWorkspaces.push({ type, slug, payload }); },
        },
    };
    const window = {
        mStash: stash,
        location: { reload() { reloads++; } },
        addEventListener() {},
        fetch: async (url, init = {}) => {
            requests.push({ url, init });
            return new Response('{}', { status: responseStatus, headers: { 'Content-Type': 'application/json' } });
        },
    };
    const context = vm.createContext({
        window, document, localStorage: local, sessionStorage: session, Headers, Response,
        console, Date, Math, Promise,
        requestAnimationFrame: fn => fn(),
        setTimeout: fn => { fn(); return 1; },
        setInterval: () => 1,
        initializeApp: () => { initializations++; },
    });
    vm.runInContext(authScript, context);
    vm.runInContext(leaderScript, context);
    for (const listener of documentEvents.DOMContentLoaded) listener();
    return {
        window, stash, local, session, element, requests, savedWorkspaces,
        get reloads() { return reloads; },
        get initializations() { return initializations; },
        get creates() { return creates; },
        set responseStatus(status) { responseStatus = status; },
    };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('signed-out startup waits for sign-in and sign-in reloads the workspace', async () => {
    const page = createPage();
    await tick();
    assert.equal(page.initializations, 0);
    assert.equal(page.requests.length, 0);
    assert.equal(page.element('mstash-auth-modal').classList.contains('hidden'), false);
    page.element('mstash-email').value = 'alice@example.com';
    await page.element('mstash-auth-form').dispatch('submit', { preventDefault() {} });
    assert.equal(page.session.getItem('sauron_mstash_identity'), 'alice');
    assert.equal(page.reloads, 1);
});

test('restored session hydrates before initializing, and logout clears account state', async () => {
    let resolveWorkspace;
    const workspace = new Promise(resolve => { resolveWorkspace = resolve; });
    const local = storage({ slackWebhookUrl: 'saved-webhook', localPatterns: 'old', localApiSources: 'old', autoScanMinutes: '5' });
    const session = storage({ sauron_mstash_identity: 'alice' });
    const page = createPage({ token: 'valid-session-token', workspace, local, session });
    await tick();
    assert.equal(page.initializations, 0);
    resolveWorkspace({ patterns: [], sources: [], slackWebhookUrl: '' });
    await tick();
    assert.equal(page.initializations, 1);
    assert.equal(page.creates, 0);
    assert.deepEqual(page.requests.map(request => request.url), ['/patterns', '/api-sources']);
    assert.equal(page.requests[0].init.headers.get('Authorization'), 'Bearer valid-session-token');
    assert.equal(local.getItem('slackWebhookUrl'), 'saved-webhook');
    page.element('mstash-logout-btn').dispatch('click');
    assert.equal(page.stash.token, null);
    assert.equal(local.getItem('localPatterns'), null);
    assert.equal(local.getItem('localApiSources'), null);
    assert.equal(local.getItem('slackWebhookUrl'), null);
    assert.equal(local.getItem('autoScanMinutes'), null);
    assert.equal(session.getItem('sauron_mstash_identity'), null);
    assert.equal(page.reloads, 1);
    const signedOutPage = createPage({ local, session });
    await tick();
    assert.equal(signedOutPage.requests.length, 0);
    assert.match(signedOutPage.element('mstash-auth-error').textContent, /signed out/i);
});

test('an unauthorized workspace response signs out rather than initializing', async () => {
    const page = createPage({
        token: 'expired-session-token',
        workspace: { patterns: [], sources: [] },
        postStatus: 401,
    });
    await tick();
    assert.equal(page.initializations, 0);
    assert.equal(page.stash.token, null);
    assert.equal(page.reloads, 1);
    assert.match(page.session.getItem('sauron_auth_message'), /expired/i);
});

test('a later unauthorized API response ends the session', async () => {
    const failingPage = createPage({ token: 'valid-session-token', workspace: { patterns: [], sources: [] } });
    await tick();
    assert.equal(failingPage.initializations, 1);
    failingPage.responseStatus = 401;
    await failingPage.window.fetch('/analytics/daily-stats');
    assert.equal(failingPage.stash.token, null);
    assert.equal(failingPage.reloads, 1);
});

test('workspace load errors do not initialize or replace the saved workspace', async () => {
    const page = createPage({ token: 'valid-session-token', workspace: { patterns: [] } });
    await tick();
    assert.equal(page.initializations, 0);
    assert.equal(page.creates, 0);
    assert.equal(page.requests.length, 0);
    assert.match(page.element('mstash-auth-error').textContent, /could not load your workspace/i);
    assert.equal(page.element('mstash-modal-logout-btn').classList.contains('hidden'), false);
});

test('a new account receives its starter workspace before initialization', async () => {
    const page = createPage({ token: 'valid-session-token' });
    await tick();
    assert.equal(page.creates, 1);
    assert.equal(page.requests.length, 2);
    assert.equal(page.initializations, 1);
});

test('workspace sync includes the current webhook', async () => {
    const local = storage({ slackWebhookUrl: 'webhook-value' });
    const page = createPage({ token: 'valid-session-token', workspace: { patterns: [], sources: [] }, local });
    await tick();
    assert.equal(await page.window.sauronSyncWorkspace(), true);
    assert.equal(page.savedWorkspaces[0].payload.data.slackWebhookUrl, 'webhook-value');
});

const mstashError = (status, body) => Object.assign(new Error(body.error), { status, body });

test('an expired m-stash token (403) ends the session', async () => {
    const page = createPage({
        token: 'expired-session-token',
        getError: mstashError(403, { error: 'Invalid or expired token' }),
    });
    await tick();
    assert.equal(page.initializations, 0);
    assert.equal(page.stash.token, null);
    assert.equal(page.reloads, 1);
    assert.match(page.session.getItem('sauron_auth_message'), /expired/i);
});

test('a non-session m-stash 403 keeps the user signed in', async () => {
    const page = createPage({
        token: 'valid-session-token',
        getError: mstashError(403, { error: 'Origin https://example.test is not allowed for this application.' }),
    });
    await tick();
    assert.equal(page.stash.token, 'valid-session-token');
    assert.equal(page.reloads, 0);
    assert.match(page.element('mstash-auth-error').textContent, /could not load your workspace/i);
});
