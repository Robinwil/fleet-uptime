// One uptime round. Targets and the alert topic are secrets, and this repo's logs are public, so
// logs hold counts and keyed ids only. No names, no public status board. See README.md.
export type Target = {
	url: string;
	/** Expected status. Default 200, and any other status counts as down. Redirects aren't followed. */
	status?: number;
	contains?: string;
	/** For an expected redirect. A dead Coolify app also redirects, so check where to. */
	location?: string;
	/** ntfy priority. Default 5. */
	priority?: number;
};

export type Failure = { id: string; label: string; priority: number };
export type State = { down: string[] };

export type Config = {
	targets: Target[];
	state: State;
	ntfyUrl: string;
	dryRun: boolean;
	recheckMs: number;
	timeoutMs: number;
	/** Extra check, such as CI having stopped. Returns what's wrong, if anything. */
	extra?: () => Promise<Failure[]>;
	log: (line: string) => void;
};

const USER_AGENT = 'r01-uptime/2';

/** Keyed so a public log can't be matched against guessed hostnames. */
export function idOf(url: string, key: string) {
	return new Bun.CryptoHasher('sha256', key).update(url).digest('hex').slice(0, 12);
}

export async function probe(target: Target, timeoutMs: number): Promise<string | undefined> {
	const wanted = target.status ?? 200;
	const res = await fetch(target.url, {
		redirect: 'manual',
		headers: { 'user-agent': USER_AGENT },
		signal: AbortSignal.timeout(timeoutMs)
	}).catch(() => undefined);
	if (!res) return 'no answer';
	if (res.status !== wanted) return String(res.status);
	if (target.location && !res.headers.get('location')?.startsWith(target.location)) {
		return `wrong redirect`;
	}
	if (target.contains && !(await res.text()).includes(target.contains)) return 'wrong content';
	return undefined;
}

async function failing(targets: Target[], key: string, timeoutMs: number) {
	const results = await Promise.all(
		targets.map(async (target) => {
			const why = await probe(target, timeoutMs);
			if (!why) return [];
			const { host, pathname } = new URL(target.url);
			return [
				{
					target,
					failure: {
						id: idOf(target.url, key),
						label: `${host}${pathname === '/' ? '' : pathname} (${why})`,
						priority: target.priority ?? 5
					}
				}
			];
		})
	);
	return results.flat();
}

async function send(url: string, message: string, priority: number, tag: string) {
	const res = await fetch(url, {
		method: 'POST',
		body: message,
		headers: { Title: 'r01 uptime', Priority: String(priority), Tags: tag }
	});
	if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
}

/** Runs one round. Returns the state to keep for the next one. */
export async function round(config: Config, key: string): Promise<State> {
	const { targets, state, log } = config;

	// Two failures apart, so a redeploy or a blip never pages anyone.
	let bad = await failing(targets, key, config.timeoutMs);
	if (bad.length) {
		await Bun.sleep(config.recheckMs);
		bad = await failing(
			bad.map((b) => b.target),
			key,
			config.timeoutMs
		);
	}

	const down: Failure[] = [...bad.map((b) => b.failure), ...((await config.extra?.()) ?? [])];
	const ids = new Set(down.map((f) => f.id));
	const fresh = down.filter((f) => !state.down.includes(f.id));
	const recovered = state.down.filter((id) => !ids.has(id));

	log(
		`checked ${targets.length}, down ${down.length}, new ${fresh.length}, back ${recovered.length}` +
			(down.length ? ` [${[...ids].join(' ')}]` : '')
	);
	if (config.dryRun) return state;

	// One page per incident, and one when it clears. Names aren't kept, so "back" is a count.
	if (fresh.length) {
		const priority = Math.max(...fresh.map((f) => f.priority));
		const message = `Down: ${fresh.map((f) => f.label).join(', ')}`;
		await send(config.ntfyUrl, message, priority, 'rotating_light');
	}
	if (recovered.length) {
		const still = down.length ? ` Still down: ${down.length}.` : ' All up.';
		await send(config.ntfyUrl, `Back up: ${recovered.length}.${still}`, 3, 'white_check_mark');
	}
	return { down: [...ids] };
}

/** Pages when main's newest code commit got no CI run. That's how running out of Actions minutes shows. */
export async function ciStopped(
	repo: string,
	token: string,
	key: string,
	api = 'https://api.github.com',
	maxAgeMs = 30 * 60_000
): Promise<Failure[]> {
	const get = async (path: string) => {
		const res = await fetch(`${api}/repos/${repo}/${path}`, {
			headers: { authorization: `Bearer ${token}`, 'user-agent': USER_AGENT },
			signal: AbortSignal.timeout(20_000)
		});
		if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
		return res.json() as Promise<any>;
	};
	const commit = await get('commits/main');
	if (Date.now() - new Date(commit.commit.committer.date).getTime() < maxAgeMs) return [];
	// The repo's CI skips docs-only pushes on purpose.
	const files: { filename: string }[] = commit.files ?? [];
	if (files.length && files.every((f) => f.filename.startsWith('docs/'))) return [];
	const runs = await get(`actions/runs?head_sha=${commit.sha}&per_page=1`);
	if (runs.total_count > 0) return [];
	return [
		{
			id: idOf(`ci:${repo}`, key),
			label: `CI has stopped: no run for main's newest commit in ${repo}. Out of Actions minutes?`,
			priority: 4
		}
	];
}

if (import.meta.main) {
	const env = process.env;
	const key = env.NTFY_TOPIC;
	if (!key || !env.TARGETS) throw new Error('NTFY_TOPIC and TARGETS must be set');
	const stateFile = Bun.file('state.json');
	const state: State = (await stateFile.exists()) ? await stateFile.json() : { down: [] };
	const { CI_WATCH_REPO: repo, CI_WATCH_TOKEN: token } = env;

	const next = await round(
		{
			targets: JSON.parse(env.TARGETS),
			state,
			ntfyUrl: `https://ntfy.sh/${key}`,
			dryRun: env.DRY_RUN === 'true',
			recheckMs: 90_000,
			timeoutMs: 20_000,
			// A failing GitHub API call must not stop the site checks.
			extra: repo && token ? () => ciStopped(repo, token, key).catch(() => []) : undefined,
			log: console.log
		},
		key
	);
	await Bun.write('state.json', JSON.stringify(next));
}
