import { describe, expect, test } from 'bun:test';
import { GitHub } from '../src/adapters/github/host';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const pull = { number: 4, html_url: 'https://github.com/acme/repo/pull/4', state: 'open', merged: false, merge_commit_sha: null, draft: false, user: { login: 'owner' }, head: { ref: 'feature', sha: A, repo: { full_name: 'acme/repo' } }, base: { ref: 'main', sha: B, repo: { full_name: 'acme/repo' } }, title: 'Title', body: '' };
function fake(handler: (url: URL, init: RequestInit) => unknown): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const result = handler(new URL(String(url)), init!);
    return result instanceof Response ? result : Response.json(result);
  }) as typeof fetch;
}
const client = (handler: (url: URL, init: RequestInit) => unknown) => new GitHub('acme/repo', { apiUrl: 'http://127.0.0.1:3000/', token: 'secret', fetcher: fake(handler) });

describe('GitHub adapter', () => {
  test('finds an exact open pull and requests detail', async () => {
    const paths: string[] = [];
    const gh = client((url, init) => { paths.push(url.pathname + url.search); expect(init.redirect).toBe('error'); return url.pathname.endsWith('/pulls') ? [{ number: 4 }] : pull; });
    expect((await gh.findPull('feature'))?.head).toBe(A);
    expect(paths[0]).toContain('head=acme%3Afeature'); expect(paths[1]).toEndWith('/pulls/4');
  });
  test('refuses ambiguity and invalid API origins', async () => {
    await expect(client(() => [{ number: 4 }, { number: 5 }]).findPull('feature')).rejects.toThrow();
    expect(() => new GitHub('acme/repo', { apiUrl: 'https://evil.example/' })).toThrow();
    expect(() => new GitHub('acme/repo', { apiUrl: 'http://localhost.evil.example/' })).toThrow();
  });
  test('a connection that goes silent ends the request, before or inside the answer', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: req => new URL(req.url).pathname === '/user'
        ? new Promise<Response>(() => {})
        : new Response(new ReadableStream({ start: c => c.enqueue(new TextEncoder().encode('{"a":')) })),
    });
    try {
      const silent = (signal?: AbortSignal) => new GitHub('acme/repo', { apiUrl: `http://127.0.0.1:${server.port}/`, token: 'secret', timeoutMs: 200, signal });
      for (const path of ['user', 'half'])
        await expect(silent().request(path)).rejects.toMatchObject({ code: 'github_transport', message: 'GitHub did not answer within 0.2 seconds' });
      await expect(silent(AbortSignal.timeout(50)).request('user')).rejects.toMatchObject({ code: 'CANCELLED' });
    } finally { server.stop(true); }
  });
  test('a read that fails for a moment is repeated, a write is not', async () => {
    const calls: string[] = [];
    const busy = (failures: number, status = 503) => client((_url, init) => {
      calls.push(init.method!);
      return calls.length > failures ? { ok: true } : new Response('', { status });
    });
    expect(await busy(2).request('user')).toEqual({ ok: true });
    calls.length = 0;
    await expect(busy(1).request('repos/acme/repo/issues?x=1', 'POST', {})).rejects.toThrow('(HTTP 503): POST repos/acme/repo/issues');
    expect(calls).toEqual(['POST']);
    calls.length = 0;
    await expect(busy(1, 500).request('user')).rejects.toThrow('HTTP 500');
    await expect(busy(9).request('user')).rejects.toThrow('HTTP 503');
    expect(calls).toHaveLength(4);
  });
  test('creates a draft and confirms identity', async () => {
    let body: unknown;
    const gh = client((url, init) => {
      if (init.method === 'POST') { body = JSON.parse(String(init.body)); return { number: 4 }; }
      if (url.pathname.endsWith('/pulls')) return [];
      return { ...pull, draft: true };
    });
    expect((await gh.publish({ branch: 'feature', base: 'main', head: A, title: 'Title' })).draft).toBe(true);
    expect(body).toEqual({ head: 'feature', base: 'main', title: 'Title', draft: true });
  });
  test('preserves an existing title and body unless supplied, while allowing retarget', async () => {
    const patches: unknown[] = [];
    let current = { ...pull, title: 'Manual title', body: 'Manual body' };
    const gh = client((url, init) => {
      if (init.method === 'PATCH') {
        const patch: { base?: string } = JSON.parse(String(init.body));
        patches.push(patch);
        if (patch.base) current = { ...current, base: { ...current.base, ref: patch.base } };
        return current;
      }
      return url.pathname.endsWith('/pulls') ? [{ number: 4 }] : current;
    });
    await gh.publish({ branch: 'feature', base: 'main', head: A });
    expect(patches).toEqual([]);
    await gh.publish({ branch: 'feature', base: 'develop', head: A });
    expect(patches).toEqual([{ base: 'develop' }]);
  });
  test('defaults a new pull title to its branch', async () => {
    let created: unknown;
    const gh = client((url, init) => {
      if (init.method === 'POST') { created = JSON.parse(String(init.body)); return { number: 4 }; }
      return url.pathname.endsWith('/pulls') ? [] : { ...pull, draft: true };
    });
    await gh.publish({ branch: 'feature', base: 'main', head: A });
    expect(created).toEqual({ head: 'feature', base: 'main', title: 'feature', draft: true });
  });
  test('maps non-success checks conservatively using exact SHA', async () => {
    const paths: string[] = [];
    const gh = client(url => { paths.push(url.pathname + url.search); return url.pathname.endsWith('/check-runs') ? { check_runs: [{ name: 'ok', head_sha: A, status: 'completed', conclusion: 'success' }, { name: 'bad', head_sha: A, status: 'completed', conclusion: 'neutral' }, { name: 'wait', head_sha: A, status: 'queued', conclusion: null }] } : { sha: A, statuses: [{ context: 'legacy', state: 'error' }] }; });
    expect(await gh.checks(A)).toEqual([{ name: 'ok', source: 'check-run', state: 'pass' }, { name: 'bad', source: 'check-run', state: 'fail', reason: 'neutral' }, { name: 'wait', source: 'check-run', state: 'pending' }, { name: 'legacy', source: 'status', state: 'fail', reason: 'error' }]);
    expect(paths.every(p => p.includes(A))).toBe(true); expect(paths[0]).toContain('filter=latest');
  });
  test('merge requires strict protection and sends expected SHA', async () => {
    let sent: unknown;
    const gh = client((url, init) => { if (url.pathname.endsWith('/protection')) return { required_status_checks: { strict: true, contexts: ['ci'] }, enforce_admins: { enabled: true } }; if (url.pathname.includes('/rules/branches/')) return []; if (url.pathname.endsWith('/branches/main')) return { commit: { sha: B } }; if (url.pathname.endsWith('/merge')) { sent = JSON.parse(String(init.body)); return { merged: true, sha: B }; } return pull; });
    expect(await gh.merge(4, A, 'squash', { base: 'main', baseHead: B })).toEqual({ sha: B }); expect(sent).toEqual({ sha: A, merge_method: 'squash' });
    // The base head matches, so only the protection check can make this fail.
    const unsafe = client(url => url.pathname.endsWith('/protection') ? { required_status_checks: { strict: false }, enforce_admins: { enabled: true } } : url.pathname.includes('/rules/branches/') ? [] : url.pathname.endsWith('/branches/main') ? { commit: { sha: B } } : pull);
    await expect(unsafe.merge(4, A, 'merge', { base: 'main', baseHead: B })).rejects.toMatchObject({ code: 'github_protection' });
    const draft = client(() => ({ ...pull, draft: true })); await expect(draft.merge(4, A, 'merge', { base: 'main', baseHead: B })).rejects.toThrow();
  });
  test('rejects changed base, unprotected base and mismatched check revisions', async () => {
    let puts = 0;
    const changed = client((url, init) => {
      if (init.method === 'PUT') puts++;
      if (url.pathname.endsWith('/protection')) return { required_status_checks: { strict: true, contexts: ['ci'] }, enforce_admins: { enabled: true } };
      if (url.pathname.includes('/rules/branches/')) return [];
      if (url.pathname.endsWith('/branches/main')) return { commit: { sha: A } };
      return pull;
    });
    await expect(changed.merge(4, A, 'merge', { base: 'main', baseHead: B })).rejects.toThrow(); expect(puts).toBe(0);
    const noChecks = client(url => url.pathname.includes('/rules/branches/') ? [] : { required_status_checks: { strict: true, contexts: [] }, enforce_admins: { enabled: true } });
    await expect(noChecks.requireProtectedBase('main', 'merge')).rejects.toThrow();
    const wrong = client(url => url.pathname.endsWith('/check-runs') ? { check_runs: [{ name: 'ci', head_sha: B, status: 'completed', conclusion: 'success' }] } : { sha: A, statuses: [] });
    await expect(wrong.checks(A)).rejects.toThrow();
  });
  test('loopback does not use real GitHub tokens', async () => {
    const ghToken = process.env.GH_TOKEN, githubToken = process.env.GITHUB_TOKEN, testToken = process.env.LANES_GITHUB_TEST_TOKEN;
    try {
      process.env.GH_TOKEN = 'real-secret'; delete process.env.GITHUB_TOKEN; delete process.env.LANES_GITHUB_TEST_TOKEN;
      const gh = new GitHub('acme/repo', { apiUrl: 'http://127.0.0.1:1234/', fetcher: fake(() => { throw new Error('should not send'); }) });
      await expect(gh.authenticatedActor()).rejects.toThrow('token required');
    } finally {
      if (ghToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = ghToken;
      if (githubToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = githubToken;
      if (testToken === undefined) delete process.env.LANES_GITHUB_TEST_TOKEN; else process.env.LANES_GITHUB_TEST_TOKEN = testToken;
    }
  });
  test('paginates reviews in order and preserves revision evidence', async () => {
    const review = { user: { login: 'reviewer' }, author_association: 'MEMBER', commit_id: A, state: 'APPROVED', body: 'ok' };
    const pages: string[] = [];
    const gh = client(url => { pages.push(url.searchParams.get('page')!); return url.searchParams.get('page') === '1' ? Array.from({ length: 100 }, () => review) : [{ ...review, state: 'CHANGES_REQUESTED' }]; });
    const reviews = await gh.reviews(4);
    expect(pages).toEqual(['1', '2']); expect(reviews).toHaveLength(101); expect(reviews[100]?.state).toBe('CHANGES_REQUESTED'); expect(reviews[0]?.head).toBe(A);
  });
  test('never includes server body or credentials in errors and rejects redirects', async () => {
    const gh = client(() => new Response('secret server details', { status: 403 }));
    try { await gh.authenticatedActor(); throw new Error('expected rejection'); } catch (e) { expect(String(e)).not.toContain('secret'); }
    const redirect = new GitHub('acme/repo', { apiUrl: 'http://localhost:1234/', token: 'secret', fetcher: fake((_u, init) => { expect(init.redirect).toBe('error'); throw new Error('secret'); }) });
    try { await redirect.authenticatedActor(); throw new Error('expected rejection'); } catch (e) { expect(String(e)).not.toContain('secret'); }
  });
});

test('review thread queries refuse incomplete results', async () => {
  const page = { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: true, endCursor: 'repeat' } };
  const data = { repository: { pullRequest: { reviewThreads: page } } };
  await expect(client(() => ({ data, errors: [{ message: 'partial' }] })).unresolvedThreads(1))
    .rejects.toThrow('Cannot verify review threads');
  await expect(client(() => ({ data })).unresolvedThreads(1)).rejects.toThrow('pagination');
  await expect(client(() => ({ data: null })).unresolvedThreads(1)).rejects.toThrow('Malformed');
});

type Strategy = 'merge' | 'squash' | 'rebase';
const strictClassic = { required_status_checks: { strict: true, contexts: ['ci'] }, enforce_admins: { enabled: true } };
const ciRule = (extra: Record<string, unknown> = {}) => ({ type: 'required_status_checks', ruleset_source_type: 'Repository', ruleset_id: 1, parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: 'ci' }], ...extra } });
const prRule = (methods?: string[]) => ({ type: 'pull_request', parameters: { required_approving_review_count: 1, ...(methods ? { allowed_merge_methods: methods } : {}) } });
const notProtected = () => new Response(JSON.stringify({ message: 'Branch not protected' }), { status: 404 });
// Ruleset detail; an explicit `undefined` enforcement is passed through rather than defaulting to "active".
const bypass = (value: unknown, ...enforcement: unknown[]) => ({ current_user_can_bypass: value, enforcement: enforcement.length ? enforcement[0] : 'active' });
// Simulated protection endpoints. `classic` and `rules` may be a Response to simulate failures.
// `rulesets` serves GET /rulesets/{id}: a function of the id, or a value; rulesets default to "never" bypass.
function gated(classic: unknown, rules: unknown, rulesets: unknown = bypass('never'), base = 'main') {
  const calls = { puts: 0, paths: [] as string[], rulesets: [] as string[] };
  const gh = client((url, init) => {
    calls.paths.push(url.pathname + url.search);
    if (url.pathname.endsWith('/protection')) return typeof classic === 'function' ? classic() : classic;
    if (url.pathname.includes('/rules/branches/')) return typeof rules === 'function' ? rules(url) : rules;
    if (url.pathname.includes('/rulesets/')) { const id = url.pathname.split('/').at(-1)!; calls.rulesets.push(id); return typeof rulesets === 'function' ? rulesets(id) : rulesets; }
    if (url.pathname.endsWith(`/branches/${encodeURIComponent(base)}`)) return { commit: { sha: B } };
    if (url.pathname.endsWith('/merge')) { calls.puts++; expect(init.method).toBe('PUT'); return { merged: true, sha: B }; }
    return { ...pull, base: { ...pull.base, ref: base } };
  });
  return { gh, calls, merge: (strategy: Strategy = 'merge') => gh.merge(4, A, strategy, { base, baseHead: B }) };
}

describe('GitHub base protection', () => {
  test('accepts a non-strict ruleset check without classic protection', async () => {
    const g = gated(notProtected, [ciRule(), prRule(['merge', 'squash'])]);
    expect(await g.merge('squash')).toEqual({ sha: B }); expect(g.calls.puts).toBe(1);
  });
  test('accepts classic protection alone and with rules, and both together', async () => {
    const classic = gated(strictClassic, []); await classic.merge(); expect(classic.calls.puts).toBe(1);
    const both = gated(strictClassic, [ciRule()]); await both.merge(); expect(both.calls.puts).toBe(1);
    const reviewOnly = gated({ required_pull_request_reviews: { required_approving_review_count: 1 }, enforce_admins: { enabled: true } }, [ciRule()]);
    await reviewOnly.merge(); expect(reviewOnly.calls.puts).toBe(1);
  });
  test('refuses when neither source enforces a required check', async () => {
    for (const g of [
      gated({ required_status_checks: { strict: false, contexts: ['ci'] }, enforce_admins: { enabled: true } }, []),
      gated({ required_status_checks: { strict: true, contexts: ['ci'] }, enforce_admins: { enabled: false } }, []),
      gated(notProtected, []),
      gated(notProtected, [{ type: 'deletion' }, prRule()]),
      gated(notProtected, [ciRule({ required_status_checks: [] })]),
      gated({ required_status_checks: { strict: true, contexts: [] }, enforce_admins: { enabled: true } }, [ciRule({ required_status_checks: [] })]),
    ]) {
      const err = await g.merge().catch(e => e);
      expect(err).toMatchObject({ code: 'github_protection' }); expect(String(err.message)).toContain('required status check'); expect(g.calls.puts).toBe(0);
    }
  });
  test('a base that may move needs enforced checks but not strict ones', async () => {
    const moving = (g: ReturnType<typeof gated>) => g.gh.merge(4, A, 'squash', { base: 'main' });
    const classic = (strict: boolean, admins: boolean, contexts = ['ci']) => gated({ required_status_checks: { strict, contexts }, enforce_admins: { enabled: admins } }, []);
    const loose = classic(false, true); await moving(loose); expect(loose.calls.puts).toBe(1);
    for (const g of [classic(false, false), classic(false, true, []), gated(notProtected, [])]) { await expect(moving(g)).rejects.toMatchObject({ code: 'github_protection' }); expect(g.calls.puts).toBe(0); }
  });
  test('reads classic checks[] and requires strict, administrator-inclusive enforcement', async () => {
    const classic = (strict: boolean, admins: boolean, checks: unknown = [{ context: 'ci' }]) => ({ required_status_checks: { strict, checks }, enforce_admins: { enabled: admins } });
    const ok = gated(classic(true, true), []); await ok.merge(); expect(ok.calls.puts).toBe(1);
    for (const g of [gated(classic(false, true), []), gated(classic(true, false), []), gated(classic(true, true, []), [])]) {
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(g.calls.puts).toBe(0);
    }
    const bad = gated(classic(true, true, [{ context: 5 }]), [ciRule()]);
    await expect(bad.merge()).rejects.toMatchObject({ code: 'github_response', message: expect.stringContaining('Malformed') }); expect(bad.calls.puts).toBe(0);
  });
  test('never passes when protection data is unreadable', async () => {
    const http = (status: number) => () => new Response('{}', { status });
    // Classic would pass here, so only the malformed-data path can make these throw.
    const malformedRules = [
      { rules: [] }, [ciRule(), 'oops'], [ciRule(), {}], [ciRule(), { type: '' }],
      [{ type: 'required_status_checks' }], [{ type: 'required_status_checks', parameters: 'x' }],
      [ciRule({ strict_required_status_checks_policy: 'no' })],
      [ciRule({ required_status_checks: { context: 'ci' } })],
      [ciRule({ required_status_checks: [{ context: 5 }] })],
      [ciRule({ required_status_checks: [{}] })],
      [ciRule(), { type: 'pull_request', parameters: { allowed_merge_methods: 'merge' } }],
    ];
    const malformed = [
      ...malformedRules.map(rules => gated(strictClassic, rules)),
      gated(strictClassic, () => new Response('not json')),
      gated(() => new Response('not json'), [ciRule()]),
      gated({ required_status_checks: 'nope', enforce_admins: { enabled: true } }, [ciRule()]),
      gated({ required_status_checks: { strict: true, contexts: [1] }, enforce_admins: { enabled: true } }, [ciRule()]),
    ];
    for (const g of malformed) { await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0); }
    const failures = [
      gated(notProtected, http(500)), gated(notProtected, http(403)), gated(notProtected, http(404)),
      gated(strictClassic, http(500)), gated(strictClassic, http(403)),
      gated(http(500), [ciRule()]), gated(http(403), [ciRule()]),
    ];
    for (const g of failures) { await expect(g.merge()).rejects.toThrow(); expect(g.calls.puts).toBe(0); }
    // The failure is never reported as a pass when only one source fails.
    const transport = client(url => { if (url.pathname.includes('/rules/')) throw new Error('down'); return strictClassic; });
    await expect(transport.requireProtectedBase('main', 'merge')).rejects.toThrow('request failed');
  });
  test('a transport failure on classic protection never merges, even with a passing ruleset', async () => {
    const down = () => { throw new Error('down'); };
    const g = gated(down, [ciRule()]);
    await expect(g.merge()).rejects.toMatchObject({ code: 'github_transport' }); expect(g.calls.puts).toBe(0);
  });
  test('a missing or null enforce_admins is malformed, not unprotected, even with a passing ruleset', async () => {
    for (const admins of [{}, { enforce_admins: null }]) {
      const g = gated({ required_status_checks: { strict: true, contexts: ['ci'] }, ...admins }, [ciRule()]);
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('refuses merge queues and disallowed merge methods', async () => {
    const queue = gated(strictClassic, [ciRule(), { type: 'merge_queue', parameters: {} }]);
    await expect(queue.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(queue.calls.puts).toBe(0);
    const squashOnly = gated(notProtected, [ciRule(), prRule(['squash'])]);
    await expect(squashOnly.merge('merge')).rejects.toMatchObject({ code: 'github_protection' }); expect(squashOnly.calls.puts).toBe(0);
    await squashOnly.merge('squash'); expect(squashOnly.calls.puts).toBe(1);
    const classicSquash = gated(strictClassic, [ciRule(), prRule(['squash'])]);
    await expect(classicSquash.merge('merge')).rejects.toMatchObject({ code: 'github_protection' }); expect(classicSquash.calls.puts).toBe(0);
    await classicSquash.merge('squash'); expect(classicSquash.calls.puts).toBe(1);
    const intersection = gated(notProtected, [ciRule(), prRule(['merge', 'squash']), prRule(['squash', 'rebase']), prRule()]);
    await expect(intersection.merge('merge')).rejects.toMatchObject({ code: 'github_protection' });
    await expect(intersection.merge('rebase')).rejects.toMatchObject({ code: 'github_protection' });
    await intersection.merge('squash'); expect(intersection.calls.puts).toBe(1);
    const unrestricted = gated(notProtected, [ciRule(), prRule(), { type: 'pull_request' }]);
    await unrestricted.merge('rebase'); expect(unrestricted.calls.puts).toBe(1);
    const impossible = gated(notProtected, [ciRule(), prRule([])]);
    await expect(impossible.merge('merge')).rejects.toMatchObject({ code: 'github_protection' });
  });
  test('keeps an empty method intersection empty and refuses repeated merge queues', async () => {
    const rules = [ciRule(), prRule(['merge']), prRule(['squash']), prRule(['merge'])];
    for (const strategy of ['merge', 'squash'] as const) {
      const g = gated(notProtected, rules);
      await expect(g.merge(strategy)).rejects.toMatchObject({ code: 'github_protection' }); expect(g.calls.puts).toBe(0);
    }
    const queues = gated(strictClassic, [ciRule(), { type: 'merge_queue' }, { type: 'merge_queue', parameters: {} }]);
    await expect(queues.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(queues.calls.puts).toBe(0);
  });
  test('a failing rules request is an HTTP failure even when classic protection passes', async () => {
    for (const [status, code] of [[404, 'github_http'], [401, 'github_auth']] as const) {
      const g = gated(strictClassic, () => new Response('{}', { status }));
      const err = await g.merge().catch(e => e);
      expect(err).toMatchObject({ code }); expect(err.code).not.toBe('github_protection'); expect(g.calls.puts).toBe(0);
    }
  });
  test('malformed classic bodies never merge, and non-boolean classic fields never count as protection', async () => {
    for (const body of [[], null, 'protected']) {
      const g = gated(body, [ciRule()]);
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
    }
    const weak: unknown[] = [
      { required_status_checks: { strict: 'yes', contexts: ['ci'] }, enforce_admins: { enabled: true } },
      { required_status_checks: { strict: true, contexts: ['ci'] }, enforce_admins: { enabled: 'yes' } },
      { required_status_checks: { strict: true, contexts: ['ci'] }, enforce_admins: {} },
      { required_status_checks: { strict: false, contexts: ['ci'] } },
    ];
    for (const classic of weak) {
      const viaRuleset = gated(classic, [ciRule()]); await viaRuleset.merge(); expect(viaRuleset.calls.puts).toBe(1);
      const alone = gated(classic, []);
      await expect(alone.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(alone.calls.puts).toBe(0);
    }
  });
  test('refuses malformed rule parameters and classic check lists under passing protection', async () => {
    const admins = { enforce_admins: { enabled: true } };
    const malformed = [
      gated(strictClassic, [ciRule(), { type: 'pull_request', parameters: null }]),
      gated(strictClassic, [ciRule(), { type: 'pull_request', parameters: { allowed_merge_methods: null } }]),
      gated(strictClassic, [ciRule(), prRule([5 as unknown as string])]),
      gated({ required_status_checks: null, ...admins }, [ciRule()]),
      gated({ required_status_checks: { strict: true, contexts: 'ci', checks: [{ context: 'ci' }] }, ...admins }, []),
      gated({ required_status_checks: { strict: true, contexts: ['ci'], checks: 'x' }, ...admins }, []),
    ];
    for (const g of malformed) { await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0); }
  });
  test('reads every rules page and encodes the branch', async () => {
    const filler = Array.from({ length: 100 }, () => ({ type: 'deletion' }));
    const pages: string[] = [];
    const g = gated(notProtected, (url: URL) => { pages.push(url.searchParams.get('page')!); return url.searchParams.get('page') === '1' ? filler : [ciRule()]; });
    await g.merge(); expect(pages).toEqual(['1', '2']); expect(g.calls.puts).toBe(1);
    expect(g.calls.paths).toContain('/repos/acme/repo/rules/branches/main?per_page=100&page=2');
    const late = gated(notProtected, (url: URL) => url.searchParams.get('page') === '1' ? filler : [{ type: 'merge_queue' }]);
    await expect(late.merge()).rejects.toMatchObject({ code: 'github_protection' });
    const paths: string[] = [];
    const slash = client(url => { paths.push(url.pathname); return url.pathname.endsWith('/protection') ? strictClassic : []; });
    await slash.requireProtectedBase('release/1.0', 'merge');
    expect(paths).toEqual(['/repos/acme/repo/branches/release%2F1.0/protection', '/repos/acme/repo/rules/branches/release%2F1.0']);
  });
  test('linear history alone never satisfies protection', async () => {
    const history = { required_linear_history: { enabled: true }, enforce_admins: { enabled: true } };
    for (const checks of [{ required_status_checks: { strict: false, contexts: ['ci'] } }, {}]) {
      const g = gated({ ...checks, ...history }, []);
      await expect(g.merge('squash')).rejects.toMatchObject({ code: 'github_protection' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('classic linear history never stands in for checks, strictness or administrator enforcement', async () => {
    const history = { required_linear_history: { enabled: true } };
    const admins = { enforce_admins: { enabled: true } };
    const cases: unknown[] = [
      { required_status_checks: { strict: true, contexts: [] }, ...admins, ...history },
      { required_status_checks: { strict: true, checks: [] }, ...admins, ...history },
      { required_status_checks: { strict: true }, ...admins, ...history },
      { required_status_checks: { strict: true, contexts: ['ci'] }, enforce_admins: { enabled: false }, ...history },
      { required_status_checks: { strict: true, checks: [{ context: 'ci' }] }, enforce_admins: { enabled: false }, ...history },
    ];
    for (const classic of cases) {
      const g = gated(classic, []);
      for (const strategy of ['squash', 'rebase'] as const) {
        const err = await g.merge(strategy).catch(e => e);
        expect(err).toMatchObject({ code: 'github_protection' }); expect(String(err.message)).toContain('required status check');
      }
      expect(g.calls.puts).toBe(0);
    }
  });
  test('refuses a merge queue whichever merge method is configured', async () => {
    for (const strategy of ['merge', 'squash', 'rebase'] as const) {
      for (const g of [gated(strictClassic, [ciRule(), { type: 'merge_queue', parameters: {} }]), gated(notProtected, [ciRule(), { type: 'merge_queue' }])]) {
        const err = await g.merge(strategy).catch(e => e);
        expect(err).toMatchObject({ code: 'github_protection' }); expect(String(err.message)).toContain('merge queue'); expect(g.calls.puts).toBe(0);
      }
    }
  });
  test('sends the configured strategy as the merge method', async () => {
    for (const strategy of ['merge', 'squash', 'rebase'] as const) {
      const sent: unknown[] = [];
      const gh = client((url, init) => { if (url.pathname.endsWith('/protection')) return strictClassic; if (url.pathname.includes('/rules/branches/')) return []; if (url.pathname.endsWith('/branches/main')) return { commit: { sha: B } }; if (url.pathname.endsWith('/merge')) { expect(init.method).toBe('PUT'); sent.push(JSON.parse(String(init.body))); return { merged: true, sha: B }; } return pull; });
      expect(await gh.merge(4, A, strategy, { base: 'main', baseHead: B })).toEqual({ sha: B });
      expect(sent).toEqual([{ sha: A, merge_method: strategy }]);
    }
  });
  test('null classic fields are malformed, never tolerated, even when a ruleset check would pass', async () => {
    const admins = { enforce_admins: { enabled: true } };
    for (const classic of [
      { required_status_checks: { strict: true, contexts: null }, ...admins },
      { required_status_checks: { strict: true, contexts: ['ci'], checks: null }, ...admins },
      { required_status_checks: { strict: true, checks: null }, ...admins },
      { ...strictClassic, required_linear_history: { enabled: null } },
    ]) {
      for (const strategy of ['merge', 'squash'] as const) {
        const g = gated(classic, [ciRule()]);
        await expect(g.merge(strategy)).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
      }
    }
  });
  test('rejects look-alike merge strategies before any request', async () => {
    const g = gated(strictClassic, []);
    for (const strategy of ['merge-ff', 'Merge', 'squash ', 'rebase-merge', '']) {
      await expect(g.gh.merge(4, A, strategy as Strategy, { base: 'main', baseHead: B })).rejects.toMatchObject({ code: 'github_input' });
    }
    expect(g.calls.paths).toEqual([]); expect(g.calls.puts).toBe(0);
  });
  test('rejects an invalid merge strategy before any request', async () => {
    const g = gated(strictClassic, []);
    // @ts-expect-error deliberately outside the strategy union
    await expect(g.gh.merge(4, A, 'fast-forward', { base: 'main', baseHead: B })).rejects.toMatchObject({ code: 'github_input' });
    expect(g.calls.paths).toEqual([]); expect(g.calls.puts).toBe(0);
  });
});

describe('GitHub ruleset bypass and linear history', () => {
  const ciIn = (id: unknown) => ({ ...ciRule(), ruleset_id: id });
  const linear = { type: 'required_linear_history' };
  test('accepts a ruleset that this account can never bypass and reads its detail', async () => {
    const g = gated(notProtected, [ciRule()]);
    await g.merge(); expect(g.calls.puts).toBe(1); expect(g.calls.paths).toContain('/repos/acme/repo/rulesets/1');
  });
  test('refuses a ruleset this account can bypass, naming the reported value', async () => {
    for (const value of ['always', 'pull_requests_only', 'exempt']) {
      const g = gated(notProtected, [ciRule()], bypass(value));
      const err = await g.merge().catch(e => e);
      expect(err).toMatchObject({ code: 'github_protection' }); expect(String(err.message)).toContain('bypass'); expect(String(err.message)).toContain(value); expect(g.calls.puts).toBe(0);
    }
  });
  test('refuses unreadable ruleset details', async () => {
    for (const detail of [{}, bypass(undefined), bypass(null), bypass(true), bypass(1), [], null, 'never']) {
      const g = gated(notProtected, [ciRule()], detail);
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
    }
    for (const status of [404, 500, 403]) {
      const g = gated(notProtected, [ciRule()], () => new Response('{}', { status }));
      await expect(g.merge()).rejects.toMatchObject({ code: status === 403 ? 'github_auth' : 'github_http' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('passes when any check-supplying ruleset cannot be bypassed', async () => {
    const detail = (id: string) => bypass(id === '2' ? 'never' : 'always');
    const g = gated(notProtected, [ciIn(1), ciIn(2)], detail);
    await g.merge(); expect(g.calls.puts).toBe(1);
    const none = gated(notProtected, [ciIn(1), ciIn(2)], bypass('always'));
    await expect(none.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(none.calls.puts).toBe(0);
    const failing = gated(notProtected, [ciIn(1), ciIn(2)], (id: string) => id === '1' ? bypass('never') : new Response('{}', { status: 500 }));
    await expect(failing.merge()).rejects.toMatchObject({ code: 'github_http' }); expect(failing.calls.puts).toBe(0);
  });
  test('a ruleset this account cannot bypass counts whatever its order among bypassable ones', async () => {
    for (const order of [['never', 'always'], ['always', 'never']]) {
      const g = gated(notProtected, [ciIn(1), ciIn(2)], (id: string) => bypass(order[Number(id) - 1]));
      await g.merge(); expect(g.calls.puts).toBe(1); expect(g.calls.rulesets).toEqual(['1', '2']);
    }
  });
  test('ignores rulesets that supply no check and requests each id once', async () => {
    const g = gated(notProtected, [ciIn(3), ciIn(3), ciRule({ required_status_checks: [] }), { ...prRule(), ruleset_id: 9 }]);
    await g.merge(); expect(g.calls.rulesets).toEqual(['3']);
    const two = gated(notProtected, [ciIn(5), ciIn(6), ciIn(5)], bypass('always'));
    await expect(two.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(two.calls.rulesets).toEqual(['5', '6']);
  });
  test('does not fetch rulesets when classic protection already satisfies', async () => {
    const g = gated(strictClassic, [ciRule()], bypass('always'));
    await g.merge(); expect(g.calls.puts).toBe(1); expect(g.calls.paths.some(p => p.includes('/rulesets/'))).toBe(false);
  });
  test('refuses rule items without a usable ruleset id', async () => {
    const { ruleset_id: _gone, ...noId } = ciRule();
    for (const rule of [noId, ciIn('x'), ciIn(0), ciIn(1.5), ciIn(null)]) {
      for (const classic of [notProtected, strictClassic]) {
        const g = gated(classic, [rule]);
        await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
      }
    }
  });
  test('a transport failure on ruleset detail never merges', async () => {
    const g = gated(notProtected, [ciRule()], () => { throw new Error('down'); });
    await expect(g.merge()).rejects.toMatchObject({ code: 'github_transport' }); expect(g.calls.puts).toBe(0);
  });
  test('reads organization rulesets by id with inherited rulesets included, and never treats a failed lookup as no bypass', async () => {
    const orgRule = { ...ciRule(), ruleset_source_type: 'Organization', ruleset_source: 'acme', ruleset_id: 77 };
    const org = (value: string) => ({ source_type: 'Organization', enforcement: 'active', current_user_can_bypass: value });
    const ok = gated(notProtected, [orgRule], org('never'));
    await ok.merge(); expect(ok.calls.puts).toBe(1);
    const detail = ok.calls.paths.filter(p => p.includes('/rulesets/'));
    expect(detail).toHaveLength(1); expect(detail[0]!.split('?')[0]).toBe('/repos/acme/repo/rulesets/77'); expect(detail[0]).not.toContain('includes_parents=false');
    const missing = gated(notProtected, [orgRule], () => new Response('{}', { status: 404 }));
    await expect(missing.merge()).rejects.toMatchObject({ code: 'github_http' }); expect(missing.calls.puts).toBe(0);
    const open = gated(notProtected, [orgRule], org('always'));
    await expect(open.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(open.calls.puts).toBe(0);
    const mixed = gated(notProtected, [ciIn(1), orgRule], (id: string) => id === '77' ? new Response('{}', { status: 404 }) : bypass('never'));
    await expect(mixed.merge()).rejects.toMatchObject({ code: 'github_http' }); expect(mixed.calls.puts).toBe(0);
  });
  test('protects a non-main base by its own encoded name', async () => {
    const g = gated(notProtected, [ciRule()], bypass('never'), 'release/1.0');
    expect(await g.gh.merge(4, A, 'merge', { base: 'release/1.0', baseHead: B })).toEqual({ sha: B }); expect(g.calls.puts).toBe(1);
    expect(g.calls.paths).toContain('/repos/acme/repo/branches/release%2F1.0/protection');
    expect(g.calls.paths).toContain('/repos/acme/repo/rules/branches/release%2F1.0?per_page=100&page=1');
    expect(g.calls.paths).toContain('/repos/acme/repo/branches/release%2F1.0');
    expect(g.calls.paths.filter(p => p.includes('/main'))).toEqual([]);
  });
  test('counts a ruleset only while it is active', async () => {
    for (const enforcement of ['disabled', 'evaluate']) {
      const g = gated(notProtected, [ciRule()], bypass('never', enforcement));
      const err = await g.merge().catch(e => e);
      expect(err).toMatchObject({ code: 'github_protection' }); expect(String(err.message)).toContain(enforcement); expect(g.calls.puts).toBe(0);
    }
    const mixed = (id: string) => id === '1' ? bypass('never', 'disabled') : bypass('never', 'active');
    const g = gated(notProtected, [ciIn(1), ciIn(2)], mixed);
    await g.merge(); expect(g.calls.puts).toBe(1); expect(g.calls.rulesets).toEqual(['1', '2']);
    const inactive = gated(notProtected, [ciIn(1), ciIn(2)], (id: string) => bypass('never', id === '1' ? 'disabled' : 'evaluate'));
    await expect(inactive.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(inactive.calls.puts).toBe(0);
  });
  test('refuses ruleset details without a string enforcement', async () => {
    for (const detail of [{ current_user_can_bypass: 'never' }, bypass('never', undefined), bypass('never', null), bypass('never', true), bypass('never', 1), bypass('never', {})]) {
      const g = gated(notProtected, [ciRule()], detail);
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('refuses the merge method when classic protection requires linear history', async () => {
    const withLinear = (linearHistory: unknown) => ({ ...strictClassic, ...(linearHistory === undefined ? {} : { required_linear_history: linearHistory }) });
    const g = gated(withLinear({ enabled: true }), []);
    const err = await g.merge('merge').catch(e => e);
    expect(err).toMatchObject({ code: 'github_protection' }); expect(String(err.message)).toContain('linear history'); expect(g.calls.puts).toBe(0);
    await g.merge('squash'); await g.merge('rebase'); expect(g.calls.puts).toBe(2);
    // Classic linear history applies even when classic does not satisfy the check requirement.
    const weak = gated({ required_status_checks: { strict: false, contexts: ['ci'] }, required_linear_history: { enabled: true } }, [ciRule()]);
    await expect(weak.merge('merge')).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('linear history') }); expect(weak.calls.puts).toBe(0);
    await weak.merge('squash'); expect(weak.calls.puts).toBe(1);
    for (const value of [{ enabled: false }, undefined, {}]) {
      const ok = gated(withLinear(value), []); await ok.merge('merge'); expect(ok.calls.puts).toBe(1);
    }
  });
  test('refuses malformed classic linear history', async () => {
    for (const value of ['yes', null, [], { enabled: 'yes' }, { enabled: 1 }]) {
      const g = gated({ ...strictClassic, required_linear_history: value }, []);
      await expect(g.merge('squash')).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('refuses the merge method under required linear history', async () => {
    for (const classic of [notProtected, strictClassic]) {
      const g = gated(classic, [ciRule(), linear]);
      const err = await g.merge('merge').catch(e => e);
      expect(err).toMatchObject({ code: 'github_protection' }); expect(String(err.message)).toContain('linear history'); expect(g.calls.puts).toBe(0);
      await g.merge('squash'); await g.merge('rebase'); expect(g.calls.puts).toBe(2);
    }
    const plain = gated(notProtected, [ciRule()]); await plain.merge('merge'); expect(plain.calls.puts).toBe(1);
  });
  test('rule types are honoured regardless of rule order or whether a check rule is present', async () => {
    const queue = { type: 'merge_queue' };
    const cases: [string, unknown[], Strategy][] = [
      ['queue', [queue], 'merge'], ['restricted methods', [prRule(['squash'])], 'merge'], ['linear history', [linear], 'merge'],
    ];
    for (const [label, rules, strategy] of cases) {
      const variants = [gated(strictClassic, rules), gated(notProtected, [...rules, ciRule()]), gated(notProtected, [ciRule(), ...rules])];
      for (const [i, g] of variants.entries()) {
        const err = await g.merge(strategy).catch(e => e);
        expect({ label, i, code: err.code }).toEqual({ label, i, code: 'github_protection' }); expect(g.calls.puts).toBe(0);
      }
    }
  });
  test('unknown or oddly cased bypass and enforcement values never pass', async () => {
    for (const detail of [bypass('Never'), bypass('sometimes'), bypass(''), bypass('never', 'Active'), bypass('never', 'enabled'), bypass('never', '')]) {
      const g = gated(notProtected, [ciRule()], detail);
      const err = await g.merge().catch(e => e);
      expect(['github_protection', 'github_response']).toContain(err.code); expect(g.calls.puts).toBe(0);
    }
  });
  test('refuses check rules missing required parameters or a ruleset id, even under passing classic protection', async () => {
    const without = (key: string) => { const rule = ciRule(); delete (rule.parameters as Record<string, unknown>)[key]; return rule; };
    const { ruleset_id: _gone, ...noIdEmpty } = ciRule({ required_status_checks: [] });
    const cases: [unknown, unknown][] = [
      [strictClassic, without('strict_required_status_checks_policy')], [strictClassic, without('required_status_checks')],
      [strictClassic, noIdEmpty], [notProtected, noIdEmpty],
    ];
    for (const [classic, rule] of cases) {
      const g = gated(classic, [rule]);
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('refuses empty check names in classic protection and rulesets', async () => {
    const admins = { enforce_admins: { enabled: true } };
    for (const g of [
      gated({ required_status_checks: { strict: true, contexts: [''] }, ...admins }, []),
      gated({ required_status_checks: { strict: true, checks: [{ context: '' }] }, ...admins }, []),
      gated(notProtected, [ciRule({ required_status_checks: [{ context: '' }] })]),
      gated(strictClassic, [ciRule({ required_status_checks: [{ context: '' }] })]),
    ]) { await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0); }
  });
  test('a pull_request rule without allowed merge methods does not stop later rules being read', async () => {
    const queue = { type: 'merge_queue' };
    for (const open of [prRule(), { type: 'pull_request' }, { type: 'pull_request', parameters: {} }]) {
      for (const classic of [notProtected, strictClassic]) {
        const queued = gated(classic, [open, ciRule(), queue]);
        await expect(queued.merge()).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('merge queue') }); expect(queued.calls.puts).toBe(0);
        const history = gated(classic, [open, ciRule(), linear]);
        await expect(history.merge('merge')).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('linear history') }); expect(history.calls.puts).toBe(0);
        await history.merge('squash'); expect(history.calls.puts).toBe(1);
        const restricted = gated(classic, [open, ciRule(), prRule(['squash'])]);
        await expect(restricted.merge('merge')).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('merge method') }); expect(restricted.calls.puts).toBe(0);
        await restricted.merge('squash'); expect(restricted.calls.puts).toBe(1);
      }
    }
  });
  test('repeated required linear history rules still refuse the merge method', async () => {
    for (const classic of [notProtected, strictClassic]) {
      const g = gated(classic, [ciRule(), { ...linear, ruleset_source_type: 'Repository' }, { ...linear, ruleset_source_type: 'Organization' }]);
      await expect(g.merge('merge')).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('linear history') }); expect(g.calls.puts).toBe(0);
      await g.merge('squash'); await g.merge('rebase'); expect(g.calls.puts).toBe(2);
      const three = gated(classic, [linear, ciRule(), linear, linear]);
      await expect(three.merge('merge')).rejects.toMatchObject({ code: 'github_protection' }); expect(three.calls.puts).toBe(0);
    }
  });
  test('honours rules from every page of a multi-page rules list', async () => {
    const fill = (...head: unknown[]) => [...head, ...Array.from({ length: 100 - head.length }, () => ({ type: 'deletion' }))];
    const paged = (record: string[], ...pages: unknown[][]) => (url: URL) => { const page = url.searchParams.get('page')!; record.push(page); return pages[Number(page) - 1] ?? []; };
    const seen: string[] = [];
    const queued = gated(notProtected, paged(seen, fill({ type: 'merge_queue' }), fill(), [ciRule()]));
    await expect(queued.merge()).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('merge queue') }); expect(queued.calls.puts).toBe(0);
    expect(seen).toEqual(['1', '2', '3']);
    const restricted = gated(notProtected, paged([], fill(prRule(['squash'])), fill(), [ciRule()]));
    await expect(restricted.merge('merge')).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('merge method') }); expect(restricted.calls.puts).toBe(0);
    await restricted.merge('squash'); expect(restricted.calls.puts).toBe(1);
    const history = gated(notProtected, paged([], fill(linear), fill(), [ciRule()]));
    await expect(history.merge('merge')).rejects.toMatchObject({ code: 'github_protection', message: expect.stringContaining('linear history') }); expect(history.calls.puts).toBe(0);
    // A check supplied only on page 3 counts, and a queue only on page 3 still refuses.
    const third = gated(notProtected, paged([], fill(), fill(), [ciRule()]));
    await third.merge(); expect(third.calls.puts).toBe(1);
    const lateQueue = gated(strictClassic, paged([], fill(), fill(), [{ type: 'merge_queue' }]));
    await expect(lateQueue.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(lateQueue.calls.puts).toBe(0);
    const lateMethods = gated(strictClassic, paged([], fill(), fill(), [prRule(['squash'])]));
    await expect(lateMethods.merge('merge')).rejects.toMatchObject({ code: 'github_protection' }); expect(lateMethods.calls.puts).toBe(0);
  });
  test('a failing ruleset detail or classic read blocks, whether malformed or unauthorised', async () => {
    const badJson = gated(notProtected, [ciRule()], () => new Response('not json'));
    await expect(badJson.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(badJson.calls.puts).toBe(0);
    const unauthorised = gated(notProtected, [ciRule()], () => new Response('{}', { status: 401 }));
    await expect(unauthorised.merge()).rejects.toMatchObject({ code: 'github_auth' }); expect(unauthorised.calls.puts).toBe(0);
    // Classic would otherwise be treated as unprotected, and the ruleset check passes, so only the failure itself can block.
    const classic = gated(() => new Response('{}', { status: 401 }), [ciRule()]);
    await expect(classic.merge()).rejects.toMatchObject({ code: 'github_auth' }); expect(classic.calls.puts).toBe(0);
    const classicAlone = gated(() => new Response('{}', { status: 401 }), []);
    await expect(classicAlone.merge()).rejects.toMatchObject({ code: 'github_auth' }); expect(classicAlone.calls.puts).toBe(0);
  });
  test('a numeric-string ruleset id is rejected, not coerced', async () => {
    for (const id of ['1', '77', ' 1']) {
      for (const classic of [notProtected, strictClassic]) {
        const g = gated(classic, [ciIn(id)]);
        await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0); expect(g.calls.rulesets).toEqual([]);
      }
    }
  });
  test('bypass values merely containing "never" never pass', async () => {
    for (const value of ['not_never', 'never_ever', 'nevernot', 'never ', ' never', 'never,always', 'NEVER']) {
      const g = gated(notProtected, [ciRule()], bypass(value));
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('an empty merge method name is malformed, not a restriction', async () => {
    for (const methods of [[''], ['merge', ''], ['', 'squash']]) {
      for (const classic of [notProtected, strictClassic]) {
        const g = gated(classic, [ciRule(), prRule(methods)]);
        await expect(g.merge('squash')).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
      }
    }
  });
  test('a classic protection read failing with any non-404 HTTP status blocks, even with a passing ruleset', async () => {
    for (const status of [400, 410, 422, 429]) {
      const g = gated(() => new Response('{}', { status }), [ciRule()]);
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_http' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('any failure on a later rules page blocks with its own kind and never returns the partial list', async () => {
    const filler = Array.from({ length: 100 }, () => ({ type: 'deletion' }));
    const status = (code: number) => () => new Response('{}', { status: code });
    const failures: [string, () => unknown, string][] = [
      ['transport error', () => { throw new Error('down'); }, 'github_transport'],
      ['non-JSON body', () => new Response('not json'), 'github_response'],
      ['object body', () => ({}), 'github_response'],
      ['null body', () => null, 'github_response'],
      ...[400, 404, 410, 422, 429, 500].map(code => [`HTTP ${code}`, status(code), 'github_http'] as [string, () => unknown, string]),
      ...[401, 403].map(code => [`HTTP ${code}`, status(code), 'github_auth'] as [string, () => unknown, string]),
    ];
    for (const failing of [2, 3]) {
      for (const [label, fail, code] of failures) {
        // Earlier pages alone would pass, so only the failing later page can block.
        const rules = (url: URL) => {
          const page = Number(url.searchParams.get('page'));
          if (page === failing) return fail();
          return page === 1 ? [ciRule(), ...filler.slice(1)] : filler;
        };
        for (const classic of [strictClassic, notProtected]) {
          const g = gated(classic, rules);
          const err = await g.merge().catch(e => e);
          expect(err, `${label} on page ${failing}`).toMatchObject({ code }); expect(g.calls.puts).toBe(0);
          expect(g.calls.paths).toContain(`/repos/acme/repo/rules/branches/main?per_page=100&page=${failing}`);
        }
      }
    }
  });
  test('every item of a check list is validated wherever it sits', async () => {
    const admins = { enforce_admins: { enabled: true } };
    const lists: [string, (items: unknown[]) => ReturnType<typeof gated>][] = [
      ['classic contexts', items => gated({ required_status_checks: { strict: true, contexts: items }, ...admins }, [])],
      ['classic checks', items => gated({ required_status_checks: { strict: true, checks: items.map(i => i === 'ci' ? { context: 'ci' } : { context: i }) }, ...admins }, [])],
      ['rule checks', items => gated(notProtected, [ciRule({ required_status_checks: items.map(i => i === 'ci' ? { context: 'ci' } : { context: i }) })])],
      ['rule checks beside classic', items => gated(strictClassic, [ciRule({ required_status_checks: items.map(i => i === 'ci' ? { context: 'ci' } : { context: i }) })])],
    ];
    const positions: [string, (bad: unknown) => unknown[]][] = [
      ['first', bad => [bad, 'ci', 'ci']], ['middle', bad => ['ci', bad, 'ci']], ['last', bad => ['ci', 'ci', bad]],
    ];
    for (const [list, build] of lists) {
      for (const [position, items] of positions) {
        for (const bad of [5, null]) {
          const g = build(items(bad));
          await expect(g.merge(), `${list}, ${bad} at ${position}`).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
        }
      }
    }
    // The same lists with every item valid are accepted, so the rejections above come from the bad item alone.
    for (const [, build] of lists) { const g = build(['ci', 'ci', 'ci']); await g.merge(); expect(g.calls.puts).toBe(1); }
  });
  test('a null inside a required status checks rule is malformed, not empty', async () => {
    for (const rule of [ciRule({ required_status_checks: null }), { ...ciRule(), parameters: null }]) {
      for (const classic of [notProtected, strictClassic]) {
        const g = gated(classic, [rule]);
        await expect(g.merge()).rejects.toMatchObject({ code: 'github_response' }); expect(g.calls.puts).toBe(0);
      }
    }
  });
  test('enforcement values merely resembling "active" never pass', async () => {
    for (const enforcement of ['inactive', 'activated', 'active ', ' active', 'active,evaluate', 'not_active']) {
      const g = gated(notProtected, [ciRule()], bypass('never', enforcement));
      await expect(g.merge()).rejects.toMatchObject({ code: 'github_protection' }); expect(g.calls.puts).toBe(0);
    }
  });
  test('stops reading rules at the pagination limit', async () => {
    const g = gated(strictClassic, () => Array.from({ length: 100 }, () => ({ type: 'deletion' })));
    await expect(g.merge()).rejects.toMatchObject({ message: expect.stringContaining('pagination limit') }); expect(g.calls.puts).toBe(0);
  });
});

describe('GitHub markReady', () => {
  const draftPull = { ...pull, node_id: 'PR_node4', draft: true };
  const success = { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } };
  test('converts a draft with its node id through GraphQL only', async () => {
    let draft = true, sent: { query: string; variables: unknown } | undefined;
    const requests: string[] = [];
    const gh = client((url, init) => {
      requests.push(`${init.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/graphql') { sent = JSON.parse(String(init.body)); draft = false; return success; }
      return { ...draftPull, draft };
    });
    const result = await gh.markReady(4, A);
    expect(result.changed).toBe(true); expect(result.pull.draft).toBe(false);
    expect(sent?.query).toMatch(/markPullRequestReadyForReview\s*\(\s*input/); expect(sent?.variables).toEqual({ pullRequestId: 'PR_node4' });
    expect(sent?.query).toMatch(/\$pullRequestId:\s*ID!/); expect(sent?.query).toMatch(/pullRequestId:\s*\$pullRequestId/); expect(sent?.query).toMatch(/pullRequest\s*\{\s*isDraft\s*\}/);
    expect(requests.filter(r => r.startsWith('PATCH'))).toEqual([]);
  });
  test('is a no-op without a mutation when the pull is not a draft', async () => {
    let posts = 0;
    const gh = client((url, init) => { if (init.method === 'POST') posts++; return pull; });
    expect((await gh.markReady(4, A)).changed).toBe(false); expect(posts).toBe(0);
  });
  test('refuses state or head mismatch and a missing node id before mutating', async () => {
    let posts = 0;
    const count = (init: RequestInit) => { if (init.method === 'POST') posts++; };
    await expect(client((_u, i) => { count(i); return { ...draftPull, state: 'closed' }; }).markReady(4, A)).rejects.toThrow('not eligible');
    await expect(client((_u, i) => { count(i); return { ...draftPull, merged: true, state: 'closed' }; }).markReady(4, A)).rejects.toThrow('not eligible');
    await expect(client((_u, i) => { count(i); return { ...draftPull, merged: true }; }).markReady(4, A)).rejects.toThrow('not eligible');
    await expect(client((_u, i) => { count(i); return draftPull; }).markReady(4, B)).rejects.toThrow('not eligible');
    await expect(client((_u, i) => { count(i); return { ...pull, draft: true }; }).markReady(4, A)).rejects.toThrow('Malformed');
    await expect(client((_u, i) => { count(i); return { ...draftPull, node_id: '' }; }).markReady(4, A)).rejects.toThrow('Malformed');
    await expect(client((_u, i) => { count(i); return { ...draftPull, node_id: 123 }; }).markReady(4, A)).rejects.toThrow('Malformed');
    expect(posts).toBe(0);
  });
  test('refuses error responses and conversions that are not confirmed', async () => {
    const errored = client(url => url.pathname === '/graphql' ? { ...success, errors: [{ message: 'denied' }] } : draftPull);
    await expect(errored.markReady(4, A)).rejects.toThrow('Cannot mark pull request ready');
    // The first pull is a draft; the REST re-pull afterwards reports ready, so only the mutation response says it is still a draft.
    let converted = false;
    const stillDraft = client(url => {
      if (url.pathname === '/graphql') { converted = true; return { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: true } } } }; }
      return converted ? pull : draftPull;
    });
    await expect(stillDraft.markReady(4, A)).rejects.toThrow('still a draft');
    const unconfirmed = client(url => url.pathname === '/graphql' ? success : draftPull);
    await expect(unconfirmed.markReady(4, A)).rejects.toThrow('not marked ready');
    const malformed = client(url => url.pathname === '/graphql' ? { data: null } : draftPull);
    await expect(malformed.markReady(4, A)).rejects.toThrow('Malformed');
  });
});
