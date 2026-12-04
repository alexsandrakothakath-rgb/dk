const fs = require('fs');
const path = require('path');
const os = require('os');
const core = require('@actions/core');
const github = require('@actions/github');
const { DefaultArtifactClient } = require('@actions/artifact');

const client = new DefaultArtifactClient();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function collectFiles(root) {
  const files = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      core.warning(`Could not read ${dir}: ${err.message}`);
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).replace(/\\/g, '/');
      const lower = relative.toLowerCase();

      // Skip reparse points/symlinks to avoid loops and data outside the profile.
      if (entry.isSymbolicLink()) continue;

      // Temporary files and live Windows registry hives are not safely portable.
      if (
        lower === 'appdata/local/temp' ||
        lower.startsWith('appdata/local/temp/') ||
        lower === 'appdata/local/crashdumps' ||
        lower.startsWith('appdata/local/crashdumps/') ||
        /^ntuser\.dat($|\.|_)/i.test(entry.name) ||
        /^usrclass\.dat($|\.|_)/i.test(entry.name)
      ) {
        continue;
      }

      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          if (fs.statSync(full).isFile()) files.push(full);
        } catch (err) {
          core.warning(`Skipping unreadable file ${full}: ${err.message}`);
        }
      }
    }
  }

  walk(root);
  return files;
}

async function findLatestBackup(octokit, owner, repo, prefix) {
  const artifacts = await octokit.paginate(
    octokit.rest.actions.listArtifactsForRepo,
    { owner, repo, per_page: 100 }
  );

  return artifacts
    .filter(a =>
      a.name &&
      a.name.startsWith(`${prefix}-`) &&
      !a.expired &&
      a.workflow_run &&
      a.workflow_run.id
    )
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0] || null;
}

async function restore() {
  const token = core.getInput('token', { required: true });
  const profile = path.resolve(core.getInput('profile-path', { required: true }));
  const prefix = core.getInput('artifact-prefix') || 'win11-rdp-backup';
  const { owner, repo } = github.context.repo;

  fs.mkdirSync(profile, { recursive: true });

  const octokit = github.getOctokit(token);
  core.info('Searching this repository for the newest non-expired RDP backup...');
  const latest = await findLatestBackup(octokit, owner, repo, prefix);

  if (!latest) {
    core.info('No previous backup found. Starting with a fresh profile.');
    return;
  }

  core.info(`Restoring ${latest.name} from workflow run ${latest.workflow_run.id}.`);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-restore-'));

  try {
    await client.downloadArtifact(latest.id, {
      path: temp,
      findBy: {
        token,
        workflowRunId: latest.workflow_run.id,
        repositoryOwner: owner,
        repositoryName: repo
      }
    });

    // Artifact paths are relative to C:\Users\RDP; merge them into the profile.
    fs.cpSync(temp, profile, { recursive: true, force: true });
    core.info('Previous RDP profile files have been restored.');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function uploadSnapshot(profile, prefix, label) {
  if (!fs.existsSync(profile)) {
    core.warning(`Profile path does not exist yet: ${profile}`);
    return;
  }

  const files = collectFiles(profile);
  if (files.length === 0) {
    core.warning('No profile files found; skipping this snapshot.');
    return;
  }

  const runId = process.env.GITHUB_RUN_ID || 'run';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${prefix}-${runId}-${label}-${stamp}`;

  core.info(`Uploading ${files.length} profile files as ${name}...`);
  // @actions/artifact v2 expects rootDirectory as the third argument.
  // Passing the options object here made the library treat it as a path,
  // producing: "The provided rootDirectory [object Object] does not exist".
  const result = await client.uploadArtifact(name, files, profile, {
    retentionDays: 30,
    compressionLevel: 1
  });

  core.info(`Backup uploaded. Artifact ID: ${result.id}; size: ${result.size} bytes.`);
}

async function session() {
  const profile = path.resolve(core.getInput('profile-path', { required: true }));
  const prefix = core.getInput('artifact-prefix') || 'win11-rdp-backup';
  const duration = Math.max(1, Number(core.getInput('duration-minutes') || 330));
  const interval = Math.max(5, Number(core.getInput('interval-minutes') || 40));

  core.info(`RDP session will run for about ${duration} minutes.`);
  core.info(`A full profile snapshot will be uploaded every ${interval} minutes.`);

  const started = Date.now();
  const endAt = started + duration * 60 * 1000;
  let snapshotNumber = 0;

  let nextSnapshotAt = started + interval * 60 * 1000;

  while (nextSnapshotAt < endAt) {
    const waitMs = Math.max(0, nextSnapshotAt - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    if (Date.now() >= endAt) break;

    snapshotNumber++;
    try {
      await uploadSnapshot(profile, prefix, `periodic-${snapshotNumber}`);
    } catch (err) {
      core.warning(`Periodic backup failed: ${err.stack || err.message}`);
    }

    nextSnapshotAt += interval * 60 * 1000;
  }

  core.info('Session window finished; uploading the final profile snapshot.');
  await uploadSnapshot(profile, prefix, 'final');
  core.info('Final backup step completed.');
}

async function main() {
  const mode = core.getInput('mode', { required: true }).toLowerCase();

  if (mode === 'restore') {
    await restore();
  } else if (mode === 'session') {
    await session();
  } else {
    throw new Error(`Unknown mode "${mode}". Use "restore" or "session".`);
  }
}

main().catch(err => {
  core.setFailed(err.stack || err.message || String(err));
});
