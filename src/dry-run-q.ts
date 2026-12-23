import { Octokit } from '@octokit/rest';
import ansiToSvg from 'ansi-to-svg';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PERMISSIONS_FILE_ORG, PERMISSIONS_FILE_PATH, PERMISSIONS_FILE_REPO } from './constants.js';
import { spawn } from 'child_process';
import { getPullRequestArtifactsOctokit } from './octokit.js';

let jobQueue = Promise.resolve();

const SHERIFF_DRY_RUN_CHECK_NAME = 'Sheriff Dry Run';
// Pull request artifacts are in public preview and documented against this API version.
const PULL_REQUEST_ARTIFACTS_API_VERSION = '2026-03-10';

function renderDryRunHtml(svg: string) {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${SHERIFF_DRY_RUN_CHECK_NAME}</title>`,
    '<style>body{margin:0}svg{display:block;width:100%;height:auto}</style>',
    '</head>',
    `<body>${svg}</body>`,
    '</html>',
  ].join('');
}

// Attaches the rendered dry run output to the pull request as an HTML artifact.
// Writing it under the same name each time adds a new version for the new head commit
// rather than piling up separate artifacts.
async function uploadDryRunArtifact(pullNumber: number, headSha: string, svg: string) {
  const octokit = await getPullRequestArtifactsOctokit(PERMISSIONS_FILE_ORG);
  await octokit.request('PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}', {
    owner: PERMISSIONS_FILE_ORG,
    repo: PERMISSIONS_FILE_REPO,
    pull_number: pullNumber,
    identifier: SHERIFF_DRY_RUN_CHECK_NAME,
    type: 'embedded_html',
    body: renderDryRunHtml(svg),
    commit_oid: headSha,
    headers: {
      'x-github-api-version': PULL_REQUEST_ARTIFACTS_API_VERSION,
    },
  });
}

export async function queueDryRun(
  octokit: Octokit,
  pullNumber: number,
  mergeSha: string | null,
  headSha: string,
) {
  if (!mergeSha) {
    await octokit.checks.create({
      repo: PERMISSIONS_FILE_REPO,
      owner: PERMISSIONS_FILE_ORG,
      name: SHERIFF_DRY_RUN_CHECK_NAME,
      head_sha: headSha,
      status: 'completed',
      conclusion: 'failure',
      completed_at: new Date().toISOString(),
      output: {
        title: 'Dry Run Not Possible',
        summary: 'No merge sha available',
      },
    });
    return;
  }
  await octokit.checks.create({
    repo: PERMISSIONS_FILE_REPO,
    owner: PERMISSIONS_FILE_ORG,
    name: SHERIFF_DRY_RUN_CHECK_NAME,
    head_sha: headSha,
    status: 'in_progress',
    started_at: new Date().toISOString(),
  });

  jobQueue = jobQueue
    .then(async () => {
      const configPath = path.resolve(os.tmpdir(), `sheriff-${mergeSha}-${headSha}.yaml`);
      const fileContent = await octokit.repos.getContent({
        repo: PERMISSIONS_FILE_REPO,
        owner: PERMISSIONS_FILE_ORG,
        ref: mergeSha,
        path: PERMISSIONS_FILE_PATH,
      });
      if (Array.isArray(fileContent.data)) {
        // Nah you bad
        throw new Error('wat');
      }

      await fs.promises.writeFile(
        configPath,
        // @ts-ignore - Octokit fails to type properties of ReposGetContentsResponse correctly.
        Buffer.from(fileContent.data.content || '', fileContent.data.encoding as any).toString(
          'utf8',
        ),
      );

      let out = '';
      const success = await new Promise<boolean>((resolve) => {
        const child = spawn(
          process.execPath,
          [path.resolve(import.meta.dirname, 'permissions', 'run.js')],
          {
            stdio: 'pipe',
            env: {
              ...process.env,
              PERMISSIONS_FILE_LOCAL_PATH: configPath,
              FORCE_COLOR: '2',
            },
          },
        );

        child.stdout.on('data', (d) => {
          out += d.toString();
        });
        child.stderr.on('data', (d) => {
          out += d.toString();
        });

        child.on('exit', (code, signal) => {
          if (signal !== null) return resolve(false); // Unknown error
          if (code === 0) return resolve(true); // We good
          resolve(false);
        });
      });

      const svg = ansiToSvg(out, {
        paddingTop: 16,
        paddingLeft: 16,
        paddingRight: 16,
        paddingBottom: 16,
      });
      let artifactUploaded = true;
      try {
        await uploadDryRunArtifact(pullNumber, headSha, svg);
      } catch (err) {
        console.error('Failed to attach dry run output to the pull request', err);
        artifactUploaded = false;
      }

      await octokit.checks.create({
        repo: PERMISSIONS_FILE_REPO,
        owner: PERMISSIONS_FILE_ORG,
        name: SHERIFF_DRY_RUN_CHECK_NAME,
        head_sha: headSha,
        status: 'completed',
        conclusion: success ? 'success' : 'failure',
        completed_at: new Date().toISOString(),
        output: {
          title: 'Dry Run Output',
          summary: success ? 'Looking good' : "Something isn't looking so hot",
          text: artifactUploaded
            ? `The full dry run output is attached to the pull request as the "${SHERIFF_DRY_RUN_CHECK_NAME}" artifact.`
            : 'The dry run output could not be attached to the pull request, check the Sheriff logs.',
        },
      });
    })
    .catch((err) => {
      console.error(err);
      return octokit.checks
        .create({
          repo: PERMISSIONS_FILE_REPO,
          owner: PERMISSIONS_FILE_ORG,
          name: SHERIFF_DRY_RUN_CHECK_NAME,
          head_sha: headSha,
          status: 'completed',
          conclusion: 'action_required',
          completed_at: new Date().toISOString(),
          output: {
            title: 'Dry Run Output',
            summary: 'Something went wrong :/',
          },
        })
        .catch(() => {})
        .then(() => {});
    });
}
