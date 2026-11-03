import { afterEach, expect, test } from 'bun:test';
import { ciStopped, idOf, round, type Config, type State, type Target } from '../check';

const servers: { stop: (force: boolean) => void }[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.stop(true)));
const serve = (fetch: (req: Request) => Response | Promise<Response>) => {
	const server = Bun.serve({ port: 0, fetch });
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
};

function setup(respond: (path: string, nth: number) => Response) {
	const counts: Record<string, number> = {};
	const site = serve((req) => {
		const { pathname } = new URL(req.url);
		counts[pathname] = (counts[pathname] ?? 0) + 1;
		return respond(pathname, counts[pathname]);
	});
	const pages: { body: string; priority: string | null }[] = [];
	const ntfy = serve(async (req) => {
		pages.push({ body: await req.text(), priority: req.headers.get('priority') });
		return new Response('{}');
	});
	const logs: string[] = [];
	const run = (targets: Target[], state: State = { down: [] }, over: Partial<Config> = {}) =>
		round(
			{
				targets,
				state,
				ntfyUrl: ntfy,
				dryRun: false,
				recheckMs: 1,
				timeoutMs: 2000,
				log: (l) => logs.push(l),
				...over
			},
			'key'
		);
	return { site, pages, logs, run };
}

const ok = () => new Response('hello');

test('all up: no page, no state', async () => {
	const { site, pages, run } = setup(ok);
	expect(await run([{ url: `${site}/` }])).toEqual({ down: [] });
	expect(pages).toEqual([]);
});

test('a blip that clears on the recheck pages nobody', async () => {
	const { site, pages, run } = setup((_, nth) =>
		nth === 1 ? new Response('', { status: 502 }) : ok()
	);
	expect(await run([{ url: `${site}/` }])).toEqual({ down: [] });
	expect(pages).toEqual([]);
});

test('down twice: one priority 5 page with the name', async () => {
	const { site, pages, run } = setup(() => new Response('', { status: 502 }));
	const url = `${site}/health`;
	expect(await run([{ url }])).toEqual({ down: [idOf(url, 'key')] });
	expect(pages).toHaveLength(1);
	expect(pages[0]!.priority).toBe('5');
	expect(pages[0]!.body).toContain('/health (502)');
});

test('a dead app redirects to r01.no: 3xx is down', async () => {
	const { site, pages, run } = setup(
		() => new Response(null, { status: 302, headers: { location: 'https://r01.no/' } })
	);
	await run([{ url: `${site}/` }]);
	expect(pages[0]!.body).toContain('(302)');
});

test('an expected redirect passes only when it goes to the right place', async () => {
	const { site, pages, run } = setup(
		() => new Response(null, { status: 301, headers: { location: 'https://r01.no/' } })
	);
	await run([{ url: `${site}/`, status: 301, location: 'https://r01.no' }]);
	expect(pages).toEqual([]);
	await run([{ url: `${site}/`, status: 301, location: 'https://other.example' }]);
	expect(pages[0]!.body).toContain('wrong redirect');
});

test('an expected 401 counts as up, wrong content as down', async () => {
	const { site, pages, run } = setup(() => new Response('Please log in.', { status: 401 }));
	await run([{ url: `${site}/`, status: 401, contains: 'Please log in' }]);
	expect(pages).toEqual([]);
	await run([{ url: `${site}/`, status: 401, contains: 'something else' }]);
	expect(pages[0]!.body).toContain('wrong content');
});

test('no answer is down', async () => {
	const { pages, run } = setup(ok);
	await run([{ url: 'http://127.0.0.1:1/' }]);
	expect(pages[0]!.body).toContain('no answer');
});

test('still down: stays quiet. Recovered: one low page', async () => {
	const { site, pages, run } = setup((path) =>
		path === '/bad' ? new Response('', { status: 500 }) : ok()
	);
	const url = `${site}/bad`;
	const state = await run([{ url }]);
	expect(pages).toHaveLength(1);
	expect(await run([{ url }], state)).toEqual(state);
	expect(pages).toHaveLength(1);
	expect(await run([{ url: `${site}/fine` }], state)).toEqual({ down: [] });
	expect(pages).toHaveLength(2);
	expect(pages[1]!.priority).toBe('3');
});

test('page priority is the highest of what went down', async () => {
	const { site, pages, run } = setup(() => new Response('', { status: 500 }));
	await run([{ url: `${site}/a`, priority: 3 }]);
	expect(pages[0]!.priority).toBe('3');
	await run([{ url: `${site}/a`, priority: 3 }, { url: `${site}/b` }]);
	expect(pages[1]!.priority).toBe('5');
});

test('dry run never pages and leaves state alone', async () => {
	const { site, pages, run } = setup(() => new Response('', { status: 500 }));
	const state = { down: ['old'] };
	expect(await run([{ url: `${site}/` }], state, { dryRun: true })).toBe(state);
	expect(pages).toEqual([]);
});

test('logs hold counts and ids, never names', async () => {
	const { logs, run } = setup(ok);
	await run([{ url: 'http://127.0.0.1:1/secret-client' }]);
	expect(logs.join()).not.toContain('secret-client');
	expect(logs.join()).not.toContain('127.0.0.1');
});

test('a failed page throws, so state is not saved and the next round tries again', async () => {
	const { site, run } = setup(() => new Response('', { status: 500 }));
	const ntfyUrl = serve(() => new Response('', { status: 500 }));
	await expect(run([{ url: `${site}/` }], { down: [] }, { ntfyUrl })).rejects.toThrow('ntfy');
});

test('CI watch: old commit without a run pages, the rest stay quiet', async () => {
	const old = new Date(Date.now() - 3_600_000).toISOString();
	const world = { date: old, runs: 0, files: [{ filename: 'scripts/a.ts' }] };
	const api = serve((req) =>
		new URL(req.url).pathname.includes('/actions/runs')
			? Response.json({ total_count: world.runs })
			: Response.json({
					sha: 'abc',
					files: world.files,
					commit: { committer: { date: world.date } }
				})
	);
	const check = () => ciStopped('o/r', 't', 'key', api);
	expect(await check()).toHaveLength(1);
	world.runs = 1;
	expect(await check()).toEqual([]);
	world.runs = 0;
	world.files = [{ filename: 'docs/a.md' }];
	expect(await check()).toEqual([]);
	world.files = [{ filename: 'scripts/a.ts' }];
	world.date = new Date().toISOString();
	expect(await check()).toEqual([]);
});
