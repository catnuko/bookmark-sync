import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = 'catnuko/bookmark-sync';
const pending = {
  number: 86,
  author: { is_bot: true, login: 'app/github-actions' },
  headRefOid: '3ce1d47ac1d031283154cac111b3c3066ca57f40',
  headRepository: { nameWithOwner: repo },
  isCrossRepository: false,
  isDraft: false,
  files: [
    { path: 'package.json' },
    { path: '.release-please-manifest.json' },
    { path: 'CHANGELOG.md' },
  ],
};

function run(prs: unknown[], mergeExit = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'bsync-release-test-'));
  try {
    const output = join(dir, 'output');
    const log = join(dir, 'calls');
    writeFileSync(output, '');
    writeFileSync(log, '');
    writeFileSync(
      join(dir, 'gh'),
      '#!/bin/bash\n' +
        'if [[ "$1 $2" == "pr list" ]]; then printf "%s\\n" "$MOCK_PRS"; exit 0; fi\n' +
        'if [[ "$1 $2" == "pr merge" ]]; then printf "%s\\n" "$*" >> "$MOCK_LOG"; exit "$MOCK_MERGE_EXIT"; fi\n' +
        'exit 1\n',
      { mode: 0o755 },
    );
    const result = spawnSync('bash', ['.github/scripts/merge-release-pr.sh'], {
      env: {
        ...process.env,
        PATH: dir + ':' + process.env.PATH,
        GITHUB_OUTPUT: output,
        GH_REPO: repo,
        MOCK_PRS: JSON.stringify(prs),
        MOCK_LOG: log,
        MOCK_MERGE_EXIT: String(mergeExit),
      },
      encoding: 'utf8',
    });
    return {
      status: result.status,
      output: readFileSync(output, 'utf8'),
      calls: readFileSync(log, 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('release PR auto-merge recovery', () => {
  it('does nothing if there is no pending release PR', () => {
    expect(run([])).toEqual({ status: 0, output: 'merged=false\n', calls: '' });
  });

  it('merges an existing pending version PR with a head-SHA guard', () => {
    expect(run([pending])).toEqual({
      status: 0,
      output: 'merged=true\n',
      calls:
        'pr merge --merge 86 --delete-branch=false --match-head-commit ' +
        pending.headRefOid +
        '\n',
    });
  });

  it('refuses a PR containing unexpected code changes or a non-bot author', () => {
    for (const pr of [
      { ...pending, files: [...pending.files, { path: 'src/sync.ts' }] },
      { ...pending, author: { is_bot: false, login: 'catnuko' } },
      { ...pending, isCrossRepository: true },
    ]) {
      const result = run([pr]);
      expect(result.status).not.toBe(0);
      expect(result.calls).toBe('');
      expect(result.output).toBe('');
    }
  });

  it('does not dispatch the next release run after a failed merge', () => {
    const result = run([pending], 1);
    expect(result.status).not.toBe(0);
    expect(result.output).toBe('');
  });
});
