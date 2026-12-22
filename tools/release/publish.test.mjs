import { describe, expect, it } from 'vitest';
import {
  classify,
  MAX_PUBLISHES,
  publishAll,
  publishOrder,
  registryHas,
  versionUrl,
  workspaceDeps,
} from './publish.mjs';

/** A package at 0.1.1; `deps` are workspace packages it depends on. */
function pkg(name, deps = []) {
  const dependencies = Object.fromEntries(deps.map((dep) => [dep, 'workspace:*']));
  return {
    dir: `packages/${name}`,
    path: `/repo/packages/${name}`,
    manifest: { name, version: '0.1.1', dependencies },
  };
}

/**
 * A fake registry. `held` names what it shows from the start; `appears` maps a name to the number of
 * reads after which it shows up, which is how npm behaves while it processes a publish.
 */
function registry({ held = [], appears = {} } = {}) {
  const shown = new Set(held);
  const reads = new Map();
  return {
    shown,
    has: async (name) => {
      reads.set(name, (reads.get(name) ?? 0) + 1);
      if (name in appears && reads.get(name) > appears[name]) shown.add(name);
      return shown.has(name);
    },
  };
}

/**
 * A fake publish: `results` maps a name to the outputs of its successive failed publishes. A success
 * shows on the registry at once unless `landsOnSuccess` is false; `shownAtPublish` records, per publish,
 * which names the registry showed at that moment.
 */
function publisher(reg, { results = {}, landsOnSuccess = true } = {}) {
  const calls = [];
  const shownAtPublish = [];
  return {
    calls,
    shownAtPublish,
    publish: (p) => {
      const name = p.manifest.name;
      calls.push(name);
      shownAtPublish.push([name, [...reg.shown]]);
      const next = results[name]?.shift();
      if (next !== undefined) return { ok: false, output: next };
      if (landsOnSuccess) reg.shown.add(name);
      return { ok: true, output: '' };
    },
  };
}

async function run(packages, reg, pub, { waitSeconds = 60 } = {}) {
  let out = '';
  let err = '';
  const code = await publishAll(packages, {
    has: reg.has,
    publish: pub.publish,
    sleep: async () => {},
    out: (t) => (out += t),
    err: (t) => (err += t),
    waitSeconds,
  });
  return { code, out, err };
}

const TLOG =
  'npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (409) an equivalent entry already exists in the transparency log';
const STAGED =
  'npm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/@agent-nexus%2fdriftbench-space - Cannot publish over previously staged version "0.1.1".';

describe('publishAll', () => {
  it('skips what the registry holds and publishes only the rest', async () => {
    const reg = registry({ held: ['a', 'c'] });
    const pub = publisher(reg);
    const result = await run([pkg('a'), pkg('b'), pkg('c')], reg, pub);
    expect(pub.calls).toEqual(['b']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('skip a@0.1.1');
  });

  it('waits for a staged version instead of publishing it again (v0.1.1 attempt 2)', async () => {
    const reg = registry({ appears: { space: 3 } });
    const pub = publisher(reg, { results: { space: [STAGED] } });
    const result = await run([pkg('space')], reg, pub);
    expect(pub.calls).toEqual(['space']);
    expect(result.code).toBe(0);
  });

  it('counts a transparency-log conflict as done when the registry holds the version', async () => {
    const reg = registry({ appears: { vitest: 1 } });
    const pub = publisher(reg, { results: { vitest: [TLOG] } });
    const result = await run([pkg('vitest')], reg, pub);
    expect(pub.calls).toEqual(['vitest']);
    expect(result.code).toBe(0);
  });

  it('publishes again after a transparency-log conflict only when the registry lacks the version', async () => {
    const reg = registry();
    const pub = publisher(reg, { results: { vitest: [TLOG] } });
    const result = await run([pkg('vitest')], reg, pub);
    expect(pub.calls).toEqual(['vitest', 'vitest']);
    expect(result.code).toBe(0);
  });

  it('stops after MAX_PUBLISHES transparency-log conflicts and names the package', async () => {
    const reg = registry();
    const pub = publisher(reg, { results: { vitest: Array(MAX_PUBLISHES + 1).fill(TLOG) } });
    const result = await run([pkg('a'), pkg('vitest')], reg, pub);
    expect(pub.calls.filter((n) => n === 'vitest')).toHaveLength(MAX_PUBLISHES);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`vitest@0.1.1: transparency-log conflict ${MAX_PUBLISHES} times`);
    expect(result.err).not.toContain('a@0.1.1');
  });

  it('never retries any other failure, finishes the other packages and names it at the end', async () => {
    const reg = registry();
    const pub = publisher(reg, { results: { a: ['npm error code E401'] } });
    const result = await run([pkg('a'), pkg('b')], reg, pub);
    expect(pub.calls).toEqual(['a', 'b']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('1 of 2 packages are not published');
    expect(result.err).toContain('a@0.1.1: npm publish failed');
  });

  it('fails, naming the package, when a published version never appears', async () => {
    const reg = registry();
    const pub = publisher(reg, { landsOnSuccess: false });
    const result = await run([pkg('a')], reg, pub, { waitSeconds: 30 });
    expect(result.code).toBe(1);
    expect(result.err).toContain('a@0.1.1: not on the registry after 30s');
  });

  it('publishes nothing for a package whose registry read fails', async () => {
    const reg = {
      has: async () => {
        throw new Error('HTTP 503');
      },
    };
    const pub = publisher({ shown: new Set() });
    const result = await run([pkg('a')], reg, pub);
    expect(pub.calls).toEqual([]);
    expect(result.code).toBe(1);
    expect(result.err).toContain('a@0.1.1: the registry could not be read');
  });
});

describe('dependency order', () => {
  it('publishes a package after every workspace package it depends on', async () => {
    // Folder order puts cli first; it needs core, which needs stats.
    const reg = registry();
    const pub = publisher(reg);
    const result = await run([pkg('cli', ['core']), pkg('core', ['stats']), pkg('stats')], reg, pub);
    expect(pub.calls).toEqual(['stats', 'core', 'cli']);
    expect(result.code).toBe(0);
  });

  it('publishes in dependency order, blocks the dependents of a failure, and never waits on a dependency', async () => {
    // Folder order puts cli first. Each accepted version shows only after a few reads, as npm does while it
    // processes a publish; bad fails, so judges, which needs it, must not go out.
    const reg = registry({ appears: { core: 2, users: 2, cli: 2 } });
    const pub = publisher(reg, { results: { bad: ['npm error code E401'] }, landsOnSuccess: false });
    const packages = [
      pkg('cli', ['users']),
      pkg('core'),
      pkg('judges', ['bad']),
      pkg('bad'),
      pkg('users', ['core']),
    ];
    const result = await run(packages, reg, pub);
    expect(pub.calls).toEqual(['core', 'bad', 'users', 'cli']);
    // users went out before the registry showed core: the end-of-run wait is the visibility check.
    expect(pub.shownAtPublish.find(([name]) => name === 'users')[1]).not.toContain('core');
    expect(result.code).toBe(1);
    expect(result.err).toContain('2 of 5 packages are not published');
    expect(result.err).toContain('judges@0.1.1: not published, because it needs bad@0.1.1');
  });

  it('does not publish the dependents of a package that failed, however far down', async () => {
    const reg = registry();
    const pub = publisher(reg, { results: { core: ['npm error code E401'] } });
    const packages = [pkg('core'), pkg('users', ['core']), pkg('cli', ['users']), pkg('stats')];
    const result = await run(packages, reg, pub);
    expect(pub.calls).toEqual(['core', 'stats']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('3 of 4 packages are not published');
    // The failure is the reason, never a wait for a version that will not come.
    expect(result.err).toContain('core@0.1.1: npm publish failed');
    expect(result.out).not.toContain('waiting for the registry');
    expect(result.err).toContain('users@0.1.1: not published, because it needs core@0.1.1');
    expect(result.err).toContain('cli@0.1.1: not published, because it needs users@0.1.1');
  });

  it('reads dependencies, peer and optional dependencies, never dev dependencies', () => {
    const manifest = {
      dependencies: { a: 'workspace:*', zod: '^3' },
      peerDependencies: { b: 'workspace:^' },
      optionalDependencies: { c: 'workspace:*' },
      devDependencies: { d: 'workspace:*' },
    };
    expect(workspaceDeps(manifest)).toEqual(['a', 'b', 'c']);
  });

  it('refuses a dependency cycle', () => {
    expect(() => publishOrder([pkg('a', ['b']), pkg('b', ['a'])])).toThrow(
      'workspace dependency cycle among a, b',
    );
  });
});

describe('classify', () => {
  it('reads the npm errors of the v0.1.1 run', () => {
    expect(classify(STAGED)).toBe('taken');
    expect(classify('npm error 403 You cannot publish over the previously published versions: 0.1.1.')).toBe(
      'taken',
    );
    expect(classify(TLOG)).toBe('tlog');
    expect(classify('npm error code E401')).toBe('other');
  });
});

describe('registryHas', () => {
  it('reads the exact version document, under a new address each time', async () => {
    const urls = [];
    const fetch = async (url) => {
      urls.push(url);
      return { status: 404 };
    };
    expect(await registryHas('@agent-nexus/driftbench-space', '0.1.1', { fetch })).toBe(false);
    expect(urls[0]).toMatch(
      /^https:\/\/registry\.npmjs\.org\/@agent-nexus%2fdriftbench-space\/0\.1\.1\?_=\d+$/,
    );
    expect(versionUrl('@a/b', '1.0.0', 'x')).toBe('https://registry.npmjs.org/@a%2fb/1.0.0?_=x');
  });

  it('answers true on 200 and throws when the registry cannot tell', async () => {
    expect(await registryHas('a', '1.0.0', { fetch: async () => ({ status: 200 }) })).toBe(true);
    await expect(registryHas('a', '1.0.0', { fetch: async () => ({ status: 503 }) })).rejects.toThrow(
      'could not read a@1.0.0 from the registry: HTTP 503',
    );
  });
});
