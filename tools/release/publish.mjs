#!/usr/bin/env node
// Publishes every non-private package under packages/ to npm, one at a time, and finishes the job when
// it is run again: a package whose version the registry already holds is skipped, so rerunning a
// release that stopped halfway publishes only what is missing. Run from release.yml after the build.
//
//   node tools/release/publish.mjs             publish what the registry lacks, then wait for it
//   node tools/release/publish.mjs --wait 600  seconds to wait for one published version to appear
//
// Packages go out in dependency order, and a package is published only once every workspace package it
// depends on (dependencies, peerDependencies, optionalDependencies) shows on the registry at its
// version, because pnpm writes that exact version in place of workspace:*. A package whose dependency
// failed, or never showed, is not published and is named at the end, as are its own dependents.
// The price: a first release waits for npm to show each level of the dependency chain before the next.
//
// Two things make a plain `pnpm -r publish` unsafe to rerun, and both were seen on v0.1.1:
// - npm accepts a publish and shows it only minutes later ("Your package is being processed"). In that
//   window a read says the version is missing and a second publish fails with E409 "Cannot publish over
//   previously staged version". That error means the version is on its way, so this script waits for it.
// - The sigstore client can retry a transparency-log write that had landed and fail with
//   TLOG_CREATE_ENTRY_ERROR (409), before npm uploads anything. The registry is read again: a version it
//   holds is done, and a missing one is published again, which signs a new statement.
// A publish is never retried without a registry read that says the version is missing.
//
// The registry is read at /<name>/<version>, which the registry's CDN does not cache (cf-cache-status
// DYNAMIC). The full document at /<name>, which `npm view` and pnpm read, is cached for up to 300
// seconds, and a no-cache request header does not bypass that cache.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackages } from './check.mjs';

const REGISTRY = 'https://registry.npmjs.org';
/** Publishes of one package after transparency-log conflicts, the first one included. */
export const MAX_PUBLISHES = 3;
const POLL_SECONDS = 15;
const DEFAULT_WAIT_SECONDS = 1200;

/** The registry address of one exact version; the query makes every read a new address. */
export function versionUrl(name, version, nonce = `${Date.now()}`) {
  return `${REGISTRY}/${name.replace('/', '%2f')}/${version}?_=${nonce}`;
}

/** True when the registry holds name@version, false when it does not; throws when it cannot tell. */
export async function registryHas(name, version, { fetch = globalThis.fetch, attempts = 3 } = {}) {
  let last = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(versionUrl(name, version), {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      });
      if (response.status === 200) return true;
      if (response.status === 404) return false;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`could not read ${name}@${version} from the registry: ${last}`);
}

/** What a failed publish's output says: the version is taken, a transparency-log conflict, or other. */
export function classify(output) {
  if (/previously (published|staged)|cannot publish over|EPUBLISHCONFLICT/i.test(output)) return 'taken';
  if (/TLOG_CREATE_ENTRY_ERROR|equivalent entry already exists in the transparency log/i.test(output))
    return 'tlog';
  return 'other';
}

/** Runs `pnpm publish` in one package folder; pnpm turns workspace:* into the release version. */
function pnpmPublish(pkg) {
  const result = spawnSync('pnpm', ['publish', '--access', 'public', '--no-git-checks'], {
    cwd: pkg.path,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`;
  return { ok: result.status === 0, output };
}

/** Names of the workspace packages a manifest needs at install time. */
export function workspaceDeps(manifest) {
  const names = new Set();
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (String(spec).startsWith('workspace:')) names.add(name);
    }
  }
  return [...names];
}

/** The packages with each one after every package of the list it depends on; ties keep list order. */
export function publishOrder(packages) {
  const listed = new Set(packages.map((pkg) => pkg.manifest.name));
  const placed = new Set();
  const order = [];
  while (order.length < packages.length) {
    const next = packages.find(
      (pkg) =>
        !placed.has(pkg.manifest.name) &&
        workspaceDeps(pkg.manifest).every((dep) => placed.has(dep) || !listed.has(dep)),
    );
    if (!next) {
      const left = packages.filter((pkg) => !placed.has(pkg.manifest.name)).map((pkg) => pkg.manifest.name);
      throw new Error(`workspace dependency cycle among ${left.join(', ')}`);
    }
    placed.add(next.manifest.name);
    order.push(next);
  }
  return order;
}

async function tryHas(has, name, version) {
  try {
    return await has(name, version);
  } catch {
    return undefined;
  }
}

/**
 * Publishes the packages the registry lacks and waits until every one is readable. `has`, `publish`
 * and `sleep` are the registry read, one publish and a pause in seconds. Returns the exit code.
 */
export async function publishAll(packages, { has, publish, sleep, out, err, waitSeconds }) {
  const byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg.manifest]));
  const idOf = ({ name, version }) => `${name}@${version}`;
  const failed = new Map();
  const shown = new Set();
  // Seconds one wait may take; after a wait runs out the registry is not keeping up, so later ones read once.
  let patience = waitSeconds;
  const shows = async (manifest) => {
    const id = idOf(manifest);
    if (shown.has(id)) return true;
    for (let waited = 0; ; waited += POLL_SECONDS) {
      if ((await tryHas(has, manifest.name, manifest.version)) === true) {
        shown.add(id);
        return true;
      }
      if (waited >= patience) {
        patience = 0;
        return false;
      }
      out(`waiting for the registry to show ${id} (${waited}s)\n`);
      await sleep(POLL_SECONDS);
    }
  };

  for (const pkg of publishOrder(packages)) {
    const { name, version } = pkg.manifest;
    const id = `${name}@${version}`;
    const lacking = [];
    for (const dep of workspaceDeps(pkg.manifest)) {
      const manifest = byName.get(dep);
      if (!manifest) lacking.push(`${dep} (not published from this workspace)`);
      else if (failed.has(idOf(manifest))) lacking.push(idOf(manifest));
      else if (!(await shows(manifest))) {
        failed.set(idOf(manifest), `not on the registry after ${waitSeconds}s`);
        lacking.push(idOf(manifest));
      }
    }
    if (lacking.length > 0) {
      failed.set(id, `not published, because it needs ${lacking.join(', ')}`);
      continue;
    }
    const held = await tryHas(has, name, version);
    if (held === undefined) {
      failed.set(id, 'the registry could not be read, so it was not published');
      continue;
    }
    if (held) {
      shown.add(id);
      out(`skip ${id}: the registry holds it\n`);
      continue;
    }
    for (let attempt = 1; ; attempt += 1) {
      out(`publish ${id}\n`);
      const result = publish(pkg);
      if (result.ok) break;
      const kind = classify(result.output);
      if (kind === 'taken') {
        out(`${id}: npm already has this version, still processing it or done; waiting for it below\n`);
        break;
      }
      if (await tryHas(has, name, version)) {
        out(`${id}: the publish failed but the registry holds it, so it is done\n`);
        break;
      }
      if (kind === 'tlog' && attempt < MAX_PUBLISHES) {
        out(`${id}: transparency-log conflict and the registry lacks it; publishing again\n`);
        continue;
      }
      failed.set(id, kind === 'tlog' ? `transparency-log conflict ${attempt} times` : 'npm publish failed');
      break;
    }
  }

  for (const manifest of packages.map((pkg) => pkg.manifest)) {
    if (!failed.has(idOf(manifest)) && !(await shows(manifest)))
      failed.set(idOf(manifest), `not on the registry after ${waitSeconds}s`);
  }

  if (failed.size > 0) {
    err(
      `${failed.size} of ${packages.length} packages are not published:\n${[...failed]
        .map(([id, why]) => `  ${id}: ${why}\n`)
        .join('')}Rerun the job: it publishes only what the registry lacks.\n`,
    );
    return 1;
  }
  out(`all ${packages.length} packages are on the registry\n`);
  return 0;
}

export async function main(argv, io) {
  let waitSeconds = DEFAULT_WAIT_SECONDS;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--wait' && /^\d+$/.test(argv[i + 1] ?? '')) waitSeconds = Number(argv[++i]);
    else {
      io.err(`unknown option ${argv[i]}\n`);
      return 2;
    }
  }
  const packages = readPackages(io.cwd ?? process.cwd()).filter((pkg) => !pkg.manifest.private);
  if (packages.length === 0) {
    io.err('no publishable package under packages/\n');
    return 1;
  }
  return publishAll(packages, {
    has: io.has ?? registryHas,
    publish: io.publish ?? pnpmPublish,
    sleep: io.sleep ?? ((seconds) => new Promise((done) => setTimeout(done, seconds * 1000))),
    out: io.out,
    err: io.err,
    waitSeconds,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
