const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FILES, updatePin, updateYtdlp } = require('../scripts/update-ytdlp');

const env = { UPDATE_API_URL: 'https://gitea.example/api/v1', UPDATE_REPOSITORY: 'Scholz/yt-dlp-webui', UPDATE_TOKEN: 'test-job-token' };
const version = '2026.12.12';
const content = pin => ({
  'docker/Dockerfile': `FROM node:20-bookworm-slim\nARG YTDLP_VERSION=${pin}\nARG DENO_VERSION=2.9.8\n`,
  'docker/docker-compose.yml': `services:\n  app:\n    build:\n      args:\n        YTDLP_VERSION: ${pin}\n        DENO_VERSION: 2.9.8\n`
});

function fixture(options = {}) {
  const writes = [];
  const calls = [];
  const files = content(options.current || '2026.10.26');
  const request = async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    const reply = (value, status = 200) => new Response(JSON.stringify(value), { status });
    if (parsed.hostname === 'api.github.com') {
      assert.equal(init.headers.Authorization, undefined, 'no Gitea token sent upstream');
      return reply({ tag_name: version, draft: false, prerelease: false, ...options.release }, options.upstreamStatus || 200);
    }
    assert.equal(init.headers.Authorization, `token ${env.UPDATE_TOKEN}`);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const endpoint = parsed.pathname.replace('/api/v1/repos/Scholz/yt-dlp-webui', '');
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      writes.push({ endpoint, body });
      if (options.writeStatus) return reply({}, options.writeStatus);
      if (endpoint === '/contents') return reply({}, 201);
      if (endpoint === '/pulls') return reply({ number: 123 }, 201);
      throw new Error(`Unexpected write: ${endpoint}`);
    }
    if (endpoint === '') return reply({ default_branch: 'main' });
    if (endpoint === '/branches/main') return reply({ commit: { id: 'main-sha' } });
    if (endpoint.startsWith('/branches/automation')) return options.branch ? reply({ commit: { id: 'existing-sha' } }) : reply({}, 404);
    if (endpoint === '/pulls') return reply(options.pulls?.[Number(parsed.searchParams.get('page')) - 1] || []);
    if (endpoint.startsWith('/contents/')) {
      const file = endpoint.slice('/contents/'.length);
      const source = parsed.searchParams.get('ref') === 'existing-sha' ? content(options.branchVersion || version)[file] : files[file];
      return reply({ encoding: 'base64', content: Buffer.from(source).toString('base64'), sha: `blob-${file}` });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  return { request, writes, calls };
}

test('updater creates one atomic commit on a new branch, then a Gitea PR', async () => {
  const mock = fixture();
  assert.match(await updateYtdlp(env, mock.request), /PR #123/);
  assert.equal(mock.writes.length, 2);
  const commit = mock.writes[0].body;
  assert.equal(commit.branch, 'main');
  assert.equal(commit.new_branch, `automation/yt-dlp-${version}`);
  assert.equal(commit.force_push, undefined);
  assert.equal(commit.files.length, 2);
  for (const file of commit.files) {
    assert.equal(file.operation, 'update');
    assert.ok(file.sha);
    assert.equal(Buffer.from(file.content, 'base64').toString(), content(version)[file.path]);
  }
  assert.equal(mock.writes[1].body.head, commit.new_branch);
  assert.equal(mock.writes[1].body.base, 'main');
});

test('current version makes no writes', async () => {
  const mock = fixture({ current: version });
  assert.match(await updateYtdlp(env, mock.request), /already pinned/);
  assert.deepEqual(mock.writes, []);
});

test('downgrades and invalid upstream releases fail before any writes', async () => {
  for (const options of [
    { current: '2027.01.01' }, { release: { tag_name: 'nightly' } },
    { release: { draft: true } }, { release: { prerelease: true } },
    { release: { tag_name: '2026.12.12\nmalicious' } }, { upstreamStatus: 429 }
  ]) {
    const mock = fixture(options);
    await assert.rejects(updateYtdlp(env, mock.request));
    assert.deepEqual(mock.writes, []);
  }
});

test('existing open or closed PR is reused, including later pages', async () => {
  for (const state of ['open', 'closed']) {
    const mock = fixture({ pulls: [Array.from({ length: 50 }, () => ({ head: { ref: 'other' } })), [{
      number: 99, state, head: { ref: `automation/yt-dlp-${version}`, repo: { full_name: env.UPDATE_REPOSITORY } }, base: { ref: 'main' }
    }]] });
    assert.match(await updateYtdlp(env, mock.request), new RegExp(`#99.*${state}`));
    assert.deepEqual(mock.writes, []);
  }
});

test('same branch name in a fork does not suppress the update', async () => {
  const mock = fixture({ pulls: [[{ head: { ref: `automation/yt-dlp-${version}`, repo: { full_name: 'fork/yt-dlp-webui' } }, base: { ref: 'main' } }]] });
  await updateYtdlp(env, mock.request);
  assert.equal(mock.writes.length, 2);
});

test('recovers PR creation after a prior successful branch commit', async () => {
  const mock = fixture({ branch: true });
  await updateYtdlp(env, mock.request);
  assert.deepEqual(mock.writes.map(write => write.endpoint), ['/pulls']);
});

test('divergent automation branch is never overwritten', async () => {
  const mock = fixture({ branch: true, branchVersion: '2026.11.23' });
  await assert.rejects(updateYtdlp(env, mock.request), /review it manually/);
  assert.deepEqual(mock.writes, []);
});

test('failed atomic write does not create a PR', async () => {
  const mock = fixture({ writeStatus: 409 });
  await assert.rejects(updateYtdlp(env, mock.request), /HTTP 409/);
  assert.deepEqual(mock.writes.map(write => write.endpoint), ['/contents']);
});

test('pin editing detects missing or duplicate values and preserves CRLF and other runtimes', () => {
  for (const file of FILES) {
    const source = content('2026.10.26')[file.path].replaceAll('\n', '\r\n');
    assert.equal(updatePin(source, file, version).content, content(version)[file.path].replaceAll('\n', '\r\n'));
    assert.throws(() => updatePin(source + source, file, version), /exactly one/);
    assert.throws(() => updatePin('missing', file, version), /exactly one/);
  }
});

test('repository version pins stay consistent', () => {
  const pins = FILES.map(file => {
    const source = fs.readFileSync(path.join(__dirname, '..', file.path), 'utf8');
    const matches = [...source.matchAll(file.pattern)];
    assert.equal(matches.length, 1);
    return matches[0][2];
  });
  assert.equal(pins[0], pins[1]);
});

test('missing configuration and GitHub API destination are rejected before network calls', async () => {
  for (const config of [{}, { ...env, UPDATE_API_URL: 'https://api.github.com/api/v1' }, { ...env, UPDATE_API_URL: 'https://gitea.example/api/v1?token=bad' }]) {
    await assert.rejects(updateYtdlp(config, () => { assert.fail('must not fetch'); }));
  }
});
