const fs = require('node:fs/promises');
const path = require('node:path');

const RELEASE_URL = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const VERSION_PATTERN = /^\d{4}\.\d{2}\.\d{2}$/;
const FILES = [
  { path: 'docker/Dockerfile', pattern: /^(ARG YTDLP_VERSION=)([^\r\n]+)$/gm },
  { path: 'docker/docker-compose.yml', pattern: /^(\s*YTDLP_VERSION: )([^\r\n]+)$/gm }
];

function updatePin(content, file, version) {
  if (!VERSION_PATTERN.test(version)) throw new Error('Invalid stable yt-dlp version.');
  const matches = [...content.matchAll(file.pattern)];
  if (matches.length !== 1 || !VERSION_PATTERN.test(matches[0][2])) {
    throw new Error(`Expected exactly one pinned YTDLP_VERSION in ${file.path}.`);
  }
  const current = matches[0][2];
  if (current > version) throw new Error(`Refusing yt-dlp downgrade in ${file.path}.`);
  return { current, content: content.replace(file.pattern, (_match, prefix) => `${prefix}${version}`) };
}

async function latestRelease(request) {
  // The Gitea job token must never be sent to GitHub.
  const response = await request(RELEASE_URL, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'yt-dlp-webui-updater' },
    signal: AbortSignal.timeout(30000), redirect: 'error'
  });
  if (!response.ok) throw new Error(`Upstream release lookup failed: HTTP ${response.status}`);
  const release = await response.json();
  if (release.draft !== false || release.prerelease !== false || !VERSION_PATTERN.test(release.tag_name || '')) {
    throw new Error('Upstream did not return a stable dated yt-dlp release.');
  }
  return release.tag_name;
}

async function checkLocal(request = fetch, root = path.join(__dirname, '..')) {
  const version = await latestRelease(request);
  const pins = await Promise.all(FILES.map(async file => {
    const result = updatePin(await fs.readFile(path.join(root, file.path), 'utf8'), file, version);
    return `${file.path}: ${result.current} -> ${version}`;
  }));
  return pins.join('\n');
}

async function updateYtdlp(env = process.env, request = fetch) {
  const { UPDATE_API_URL, UPDATE_REPOSITORY, UPDATE_TOKEN } = env;
  if (!UPDATE_API_URL || !/^[\w.-]+\/[\w.-]+$/.test(UPDATE_REPOSITORY || '') || !UPDATE_TOKEN) {
    throw new Error('Missing Gitea updater configuration.');
  }
  const apiUrl = new URL(UPDATE_API_URL);
  if (!['http:', 'https:'].includes(apiUrl.protocol) || apiUrl.username || apiUrl.password ||
      apiUrl.search || apiUrl.hash || !/^\/api\/v1\/?$/.test(apiUrl.pathname) ||
      ['github.com', 'api.github.com'].includes(apiUrl.hostname)) {
    throw new Error('UPDATE_API_URL must point to the Gitea /api/v1 endpoint.');
  }
  const base = `${UPDATE_API_URL.replace(/\/$/, '')}/repos/${UPDATE_REPOSITORY}`;
  async function api(endpoint, options = {}, allowMissing = false) {
    const response = await request(`${base}${endpoint}`, {
      ...options,
      headers: { Authorization: `token ${UPDATE_TOKEN}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30000), redirect: 'error'
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error(`Gitea updater API ${options.method || 'GET'} ${endpoint}: HTTP ${response.status}`);
    return response.json();
  }
  const version = await latestRelease(request);
  const repo = await api('');
  const baseBranch = repo.default_branch;
  if (!baseBranch) throw new Error('Repository has no default branch.');
  const branch = `automation/yt-dlp-${version}`;
  const head = await api(`/branches/${encodeURIComponent(baseBranch)}`);
  const changes = await Promise.all(FILES.map(async file => {
    const source = await api(`/contents/${file.path}?ref=${encodeURIComponent(head.commit.id)}`);
    if (source.encoding !== 'base64' || typeof source.content !== 'string' || !source.sha) {
      throw new Error(`Invalid Gitea file response: ${file.path}`);
    }
    const content = Buffer.from(source.content, 'base64').toString('utf8');
    const result = updatePin(content, file, version);
    return { operation: 'update', path: file.path, sha: source.sha,
      content: Buffer.from(result.content).toString('base64'), changed: content !== result.content };
  }));
  if (changes.every(file => !file.changed)) return `yt-dlp ${version} is already pinned on ${baseBranch}.`;

  // Include closed PRs so a deliberately rejected version isn't reopened every day.
  for (let page = 1; ; page++) {
    const pulls = await api(`/pulls?state=all&limit=50&page=${page}`);
    const existing = pulls.find(pr => pr.head?.ref === branch && pr.head?.repo?.full_name === UPDATE_REPOSITORY && pr.base?.ref === baseBranch);
    if (existing) return `yt-dlp ${version}: PR #${existing.number} already exists (${existing.state}).`;
    if (pulls.length < 50) break;
  }

  const existingBranch = await api(`/branches/${encodeURIComponent(branch)}`, {}, true);
  if (existingBranch) {
    // Recover if the commit succeeded but PR creation failed. Never reset a branch.
    for (const change of changes) {
      const source = await api(`/contents/${change.path}?ref=${encodeURIComponent(existingBranch.commit.id)}`);
      if (source.encoding !== 'base64' || Buffer.from(source.content, 'base64').toString('base64') !== change.content) {
        throw new Error(`Existing ${branch} differs from the proposed update; review it manually.`);
      }
    }
  } else {
    await api('/contents', {
      method: 'POST',
      body: JSON.stringify({
        branch: baseBranch, new_branch: branch,
        message: `chore: update yt-dlp to ${version}`,
        files: changes.filter(file => file.changed).map(({ changed, ...file }) => file)
      })
    });
  }
  const pr = await api('/pulls', {
    method: 'POST',
    body: JSON.stringify({
      base: baseBranch, head: branch, title: `chore: update yt-dlp to ${version}`,
      body: `Updates the pinned yt-dlp release in Dockerfile and Compose.\n\nUpstream: https://github.com/yt-dlp/yt-dlp/releases/tag/${version}\n\nCI must pass before review and merge. Build the merged commit and deploy its fixed sha image manually through Portainer; this PR does not change the running service.`
    })
  });
  return `Created yt-dlp ${version} update PR #${pr.number}.`;
}

module.exports = { FILES, updatePin, latestRelease, checkLocal, updateYtdlp };
if (require.main === module) {
  const args = process.argv.slice(2);
  const run = args.length === 0 ? updateYtdlp : args.length === 1 && args[0] === '--check' ? checkLocal : null;
  if (!run) {
    console.error('Usage: node scripts/update-ytdlp.js [--check]');
    process.exitCode = 1;
  } else {
    run().then(console.log).catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}
