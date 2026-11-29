import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./claude-guard.mjs', import.meta.url));

function runGuard(cwd, command) {
  return spawnSync(process.execPath, [guard], {
    input: JSON.stringify({ cwd, tool_input: { command } }),
    encoding: 'utf8',
  });
}

test('blocks protected operations and allows topic-branch work', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'eve-claude-guard-'));
  try {
    const init = spawnSync('git', ['init', '--initial-branch=trunk', cwd], { encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    for (const command of [
      'git push --force origin feature/example',
      'git push --force-with-lease origin feature/example',
      'git push --force-with-lease=refs/heads/feature/example origin feature/example',
      'git push --force-if-includes origin feature/example',
      'git push -uf origin feature/example',
      'env git push -f',
      'GIT_X=1 git push -f',
      'env GIT_X=1 sudo command exec git push -f',
      'bash -c "git push -f"',
      'bash -c "sh -c \\"git tag x\\""',
      'sh -c "git push -f"',
      'cmd /c git push -f',
      'powershell -c "git tag x"',
      'pwsh -Command git tag x',
      'git push origin +HEAD:feature/example',
      'git push -o ci.skip origin trunk',
      'git push --repo=origin HEAD:refs/heads/trunk',
      'git push origin --delete trunk',
      'git -C C:\\ push origin trunk',
      'git push origin --mirror',
      'git push',
      'git push origin HEAD',
      'git push origin @',
      'git.exe reset --hard HEAD',
      'git status && git tag v0.1',
      'git -c core.quotePath=false tag v0.1',
      'git tag -d v0.1',
      'git tag --list --force v0.1',
      'git tag --sort=refname v0.1',
      '& "C:\\Program Files\\Git\\cmd\\git.exe" push origin "HEAD:trunk"',
      'gh release create v0.1',
      'gh release upload v0.1 asset',
      'gh release delete v0.1',
      'gh release delete-asset v0.1 installer.exe --yes',
      'gh release edit v0.1',
    ]) {
      const result = runGuard(cwd, command);
      assert.equal(result.status, 2, command);
      assert.ok(result.stderr.trim(), command);
    }

    const switchBranch = spawnSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/topic/check'], {
      cwd, encoding: 'utf8',
    });
    assert.equal(switchBranch.status, 0, switchBranch.stderr);
    for (const command of [
      'git push origin :',
      'git push origin "refs/heads/*:refs/heads/*"',
      'git push origin "*:*"',
      'git push --all origin',
      'git push --mirror origin',
    ]) {
      const result = runGuard(cwd, command);
      assert.equal(result.status, 2, command);
      assert.match(result.stderr, /can update trunk/);
    }
    for (const command of [
      'git switch trunk && git reset --hard HEAD~1',
      'git checkout trunk; git reset --hard',
      'cd other && git reset --hard',
      'ChDiR other; git reset --hard',
      'SL other; git reset --hard',
      'Set-Location other; git reset --hard',
      'pushd other; git reset --hard',
      'Push-Location other; git reset --hard',
      'git -C other status && git reset --hard',
      'git switch trunk && bash -c "git reset --hard"',
    ]) {
      const result = runGuard(cwd, command);
      assert.equal(result.status, 2, command);
      assert.match(result.stderr, /as its own command/);
    }
    for (const command of [
      'git switch trunk && git push origin HEAD',
      'git checkout trunk && git push origin @',
      'cd other && git push',
      'sl other; git push origin',
      'chdir other; git push origin topic/check',
      'Set-Location other; git push origin refs/heads/topic/check',
      'pushd other; git push origin HEAD',
      'Push-Location other; git push origin HEAD',
      'git -C other status && git push origin HEAD',
    ]) {
      const result = runGuard(cwd, command);
      assert.equal(result.status, 2, command);
      assert.match(result.stderr, /Run git push as its own command/);
    }
    for (const command of [
      'git push origin --tags',
      'git push --follow-tags',
      'git push origin tag custom-release',
      'git push origin refs/tags/custom-release',
      'git push origin HEAD:refs/tags/custom-release',
      'git push origin v1.2.3',
      'git push origin HEAD:v1.2.3',
    ]) {
      const result = runGuard(cwd, command);
      assert.equal(result.status, 2, command);
      assert.match(result.stderr, /Publishing Git tags/);
    }
    for (const command of [
      'git push',
      'git push origin',
      'git push -u origin HEAD',
      'git switch trunk && git push origin HEAD:refs/heads/topic/check',
      'git push origin HEAD:refs/heads/v1.2.3',
      'git push origin trunk:review/trunk',
      'git push origin HEAD:feature/trunk',
      'git reset --hard HEAD',
      'git -C . reset --hard HEAD',
      'git checkout -- source.txt && git reset --hard HEAD',
      'git tag',
      'git tag -l "v0.*"',
      'git tag --list "v0.*"',
      'git tag -n',
      'git tag -n3',
      'git tag --contains HEAD',
      'git tag --points-at=HEAD',
      'git tag --sort -version:refname',
      'git tag --list --sort=refname "v0.*"',
      'powershell -Command "git tag --list"',
      'gh release view',
      'gh release list',
      'gh release download v0.1',
      'echo "git push origin trunk"',
    ]) {
      assert.equal(runGuard(cwd, command).status, 0, command);
    }

    const git = (...args) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git('-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Guard fixture');
    git('update-ref', 'refs/tags/custom-release', 'HEAD');
    const tagPush = runGuard(cwd, 'git push origin custom-release');
    assert.equal(tagPush.status, 2);
    assert.match(tagPush.stderr, /Publishing Git tags/);
    for (const refspec of ['custom-release:custom-release', 'custom-release:refs/heads/x',
      'tags/custom-release:custom-release', 'tags/custom-release']) {
      const sourcePush = runGuard(cwd, `git push origin ${refspec}`);
      assert.equal(sourcePush.status, 2, refspec);
      assert.match(sourcePush.stderr, /Publishing Git tags/);
    }
    assert.equal(runGuard(cwd, 'git push origin topic/check:topic/check').status, 0);
    git('update-ref', 'refs/heads/custom-release', 'HEAD');
    const ambiguousPush = runGuard(cwd, 'git push origin custom-release');
    assert.equal(ambiguousPush.status, 2);
    assert.match(ambiguousPush.stderr, /matches a branch and a tag/);
    assert.equal(runGuard(cwd, 'git push origin refs/heads/custom-release').status, 0);
    assert.equal(runGuard(cwd, 'git push origin topic/check').status, 0);
    git('branch', 'v1.2.3');
    assert.equal(runGuard(cwd, 'git push origin refs/heads/v1.2.3').status, 0);
    assert.match(runGuard(cwd, 'git push origin v1.2.3').stderr, /Publishing Git tags/);
    git('update-ref', 'refs/tags/v1.2.3', 'HEAD');
    assert.match(runGuard(cwd, 'git push origin refs/tags/v1.2.3').stderr, /annotated local tag/);
    git('-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.invalid',
      '-c', 'tag.gpgSign=false', 'tag', '-f', '-a', 'v1.2.3', '-m', 'Guard fixture');
    assert.equal(runGuard(cwd, 'git push origin refs/tags/v1.2.3').status, 0);
    assert.equal(runGuard(cwd, 'git push origin refs/heads/v1.2.3').status, 0);
    assert.match(runGuard(cwd, 'git push origin v1.2.3').stderr, /Publishing Git tags/);

    git('config', 'push.followTags', 'true');
    assert.match(runGuard(cwd, 'git push origin refs/tags/v1.2.3').stderr, /Turn off push.followTags/);
    assert.equal(runGuard(cwd, 'git -c push.followTags=false push origin refs/tags/v1.2.3').status, 0);
    git('config', '--unset', 'push.followTags');

    git('remote', 'add', 'origin', '.');
    git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    git('update-ref', 'refs/remotes/origin/topic/check', 'HEAD');
    git('branch', '--set-upstream-to=origin/trunk');
    const revParse = ['rev-parse', '--abbrev-ref', '--symbolic-full-name'];

    git('config', 'push.default', 'upstream');
    assert.equal(git(...revParse, '@{push}'), 'origin/trunk');
    for (const command of ['git push', 'git push origin']) {
      const result = runGuard(cwd, command);
      assert.equal(result.status, 2, command);
      assert.match(result.stderr, /push resolves to trunk/);
    }

    git('config', 'push.default', 'simple');
    assert.equal(git(...revParse, '@{upstream}'), 'origin/trunk');
    assert.notEqual(spawnSync('git', [...revParse, '@{push}'], { cwd }).status, 0);
    assert.match(runGuard(cwd, 'git push origin').stderr, /push resolves to trunk/);

    git('config', 'push.default', 'current');
    assert.equal(git(...revParse, '@{push}'), 'origin/topic/check');
    assert.equal(runGuard(cwd, 'git push origin').status, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const sha = '0123456789abcdef0123456789abcdef01234567';
let repo;

// A repository with annotated release tags, a lightweight release-shaped tag, and a
// branch named like a release tag. The hook never sees these fixture commands.
before(() => {
  repo = mkdtempSync(join(tmpdir(), 'eve-claude-guard-release-'));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '--initial-branch=topic/check', '.');
  git('commit', '--allow-empty', '-m', 'Guard fixture');
  for (const tag of ['v1.2.3', 'v1.2.3-alpha.4', 'v1.2.3-beta.2', 'v1.2.3-rc.1']) {
    git('tag', '-a', tag, '-m', `Eve ${tag}`);
  }
  git('tag', 'v1.2.4');
  git('branch', 'v9.9.9');
});

after(() => rmSync(repo, { recursive: true, force: true }));

function expectAllowed(commands) {
  for (const command of commands) {
    const result = runGuard(repo, command);
    assert.equal(result.status, 0, `${command}\n${result.stderr}`);
  }
}

function expectBlocked(commands, message) {
  for (const command of commands) {
    const result = runGuard(repo, command);
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, message, command);
  }
}

test('allows annotated release tags with a full SHA and an explicit message', () => {
  expectAllowed([
    `git tag -a v1.2.3 ${sha} -m release`,
    `git tag -a v1.2.3-alpha.4 -m "Eve alpha release" ${sha}`,
    `git -C "C:/source/Eve worktree" tag -a "v1.2.3-beta.2" "${sha.toUpperCase()}" -m "Eve beta"`,
    `git -c core.quotePath=false tag -a 'v1.2.3-rc.1' -m 'Review; final' '${sha}'`,
    `git status && git tag -a v1.2.3 ${sha} -m "draft & ready"`,
    `git fetch origin; git tag -a v1.2.3 ${sha} -m release | Out-Null`,
    `bash -c "git tag -a v1.2.3 ${sha} -m release"`,
    `pwsh -Command "git tag -a v1.2.3 ${sha} -m 'Eve beta'"`,
    `git tag -a v1.2.3 ${sha} -m 'Costs $5, (beta)'`,
  ]);
});

test('blocks other Git tag mutations', () => {
  expectBlocked([
    'git tag v1.2.3',
    `git tag v1.2.3 ${sha}`,
    `git tag -a refs/tags/v1.2.3 ${sha} -m release`,
    `git tag -a v1.2 ${sha} -m release`,
    `git tag -a v1.2.3-preview.4 ${sha} -m release`,
    `git tag -a v1.2.3-beta ${sha} -m release`,
    `git tag -a v1.2.3-beta.4x ${sha} -m release`,
    `git tag -a v1.2.3+build.1 ${sha} -m release`,
    `git tag -a V1.2.3 ${sha} -m release`,
    'git tag -a v1.2.3 -m release',
    'git tag -a v1.2.3 HEAD -m release',
    'git tag -a v1.2.3 origin/trunk -m release',
    `git tag -a v1.2.3 ${sha.slice(0, 39)} -m release`,
    `git tag -a v1.2.3 ${sha}0 -m release`,
    `git tag -a v1.2.3 ${sha.slice(0, 39)}g -m release`,
    `git tag -a v1.2.3 ${sha}`,
    `git tag -a v1.2.3 ${sha} -m`,
    `git tag -a v1.2.3 ${sha} -m release extra`,
    `git tag --annotate v1.2.3 ${sha} --message release`,
    'git tag -d v1.2.3',
    'git tag --delete v1.2.3',
    `git tag -f -a v1.2.3 ${sha} -m release`,
    `git tag -a v1.2.3 ${sha} -m release --force`,
    `git tag -a v1.2.3 ${sha} -m release --list`,
    `git tag -s v1.2.3 ${sha} -m release`,
    `git tag -u signing-key v1.2.3 ${sha} -m release`,
    `git tag --local-user=signing-key v1.2.3 ${sha} -m release`,
    `git -C "C:/source/Eve worktree" tag -a v1.2.3 ${sha} -m release; git tag -d v1.2.3`,
    `git tag -a v1.2.3 ${sha} -m release && git tag -f v1.2.3`,
    // Expansions can split into extra options such as -d or -f.
    `git tag -a v1.2.3 ${sha} -m $MESSAGE`,
    `git tag -a v1.2.3 ${sha} -m "$(git log -1 --format=%s)"`,
    `git tag -a v1.2.3 $SHA -m release`,
    `git -C $dir tag -a v1.2.3 ${sha} -m release`,
    `git tag -a v1.2.3 ${sha} -m @args`,
    `git tag -a v1.2.3 ${sha} -m release (echo -f)`,
    `git tag -a v1.2.3 ${sha} -m release,-f`,
    `cmd /c git tag -a v1.2.3 ${sha} -m 'a -f b'`,
  ], /Git tag changes require/);
});

test('allows one full annotated release tag ref to origin', () => {
  expectAllowed([
    'git push origin refs/tags/v1.2.3',
    'git -C . push "origin" "refs/tags/v1.2.3-alpha.4"',
    'git -c core.quotePath=false push origin \'refs/tags/v1.2.3-beta.2\'',
    'git push origin refs/tags/v1.2.3-rc.1',
    `git tag -a v1.2.3 ${sha} -m release && git push origin refs/tags/v1.2.3`,
    'git status; git push origin refs/tags/v1.2.3',
    'bash -c "git push origin refs/tags/v1.2.3"',
    // A branch named like a tag is pushed by its full branch ref.
    'git push origin refs/heads/v9.9.9',
  ]);
});

test('blocks tag push options, alternate refspecs, and mixed pushes', () => {
  expectBlocked([
    'git push origin v1.2.3',
    'git push origin v9.9.9',
    'git push origin tag v1.2.3',
    'git push origin tags/v1.2.3',
    'git push origin refs/tags/v1.2.3-preview.4',
    'git push upstream refs/tags/v1.2.3',
    'git push --repo=origin refs/tags/v1.2.3',
    'git push -u origin refs/tags/v1.2.3',
    'git push origin refs/tags/v1.2.3 --tags',
    'git push origin --follow-tags refs/tags/v1.2.3',
    'git push --follow-tags origin refs/tags/v1.2.3',
    'git push origin --tag',
    'git push origin --follow-tag refs/heads/topic/check',
    'git push origin --delete refs/tags/v1.2.3',
    'git push origin -d v1.2.3',
    'git push origin :refs/tags/v1.2.3',
    'git push origin :tags/v1.2.3',
    'git push origin refs/heads/topic/check:tags/v1.2.3',
    'git push origin HEAD:refs/tags/v1.2.3',
    'git push origin refs/tags/v1.2.3:refs/tags/v1.2.3',
    'git push origin refs/tags/v1.2.3:refs/heads/trunk',
    'git push origin "refs/tags/v*"',
    'git push origin "refs/tags/*:refs/tags/*"',
    'git push origin refs/tags/v1.2.3 refs/tags/v1.2.4',
    'git push origin refs/tags/v1.2.3 refs/tags/v1.2.3',
    'git push origin refs/tags/v1.2.3 refs/heads/topic/check',
    'git push origin refs/heads/trunk refs/tags/v1.2.3',
    'git push origin "refs/tags/$TAG"',
    'git push origin refs/tags/v1.2.3 (echo --tags)',
    'cmd /c git push origin refs/tags/v1.2.3',
  ], /Publishing Git tags/);
  expectBlocked([
    'git push --force origin refs/tags/v1.2.3',
    'git push origin +refs/tags/v1.2.3',
    'git -C . push --force-with-lease origin "refs/tags/v1.2.3"',
  ], /Force pushes/);
  expectBlocked([
    'git -c push.followTags=true push origin refs/tags/v1.2.3',
    'git -c push.followtags=yes push origin refs/tags/v1.2.3',
  ], /Turn off push.followTags/);
  expectBlocked([
    'git -c remote.origin.mirror=true push origin refs/tags/v1.2.3',
    'git -c remote.origin.push=refs/tags/v1.2.3:refs/heads/trunk push origin refs/tags/v1.2.3',
  ], /Unset remote.origin.mirror and remote.origin.push/);
  expectBlocked([
    'git push origin refs/tags/v1.2.4',
    'git push origin refs/tags/v2.0.0',
    'git push origin refs/tags/v9.9.9',
  ], /annotated local tag/);
  expectBlocked([
    'GIT_CONFIG_COUNT=1 git push origin refs/tags/v1.2.3',
    'export GIT_DIR=../other.git; git push origin refs/tags/v1.2.3',
    '$env:GIT_CONFIG_COUNT = 1; git push origin refs/tags/v1.2.3',
    'set GIT_CONFIG_PARAMETERS=x && git push origin refs/tags/v1.2.3',
  ], /without Git environment overrides/);
  expectBlocked([
    'cd ../other && git push origin refs/tags/v1.2.3',
    'git -C ../other status; git push origin refs/tags/v1.2.3',
    'git switch trunk && git push origin refs/tags/v1.2.3',
  ], /Run git push as its own command/);
  expectBlocked([
    'git push origin refs/tags/v1.2.3 && git push origin refs/heads/trunk',
  ], /Pushes to trunk/);
});

test('allows GitHub draft creation and additive asset uploads for release tags', () => {
  expectAllowed([
    'gh release create v1.2.3 --draft',
    'gh release new v1.2.3 --draft',
    'gh release create "v1.2.3-beta.2" "Eve installer.exe" --draft --verify-tag --prerelease',
    'gh release create v1.2.3-rc.1 --notes "Test; verify & promote" --latest=false --draft',
    'gh release --repo "owner/repo" create v1.2.3-alpha.4 -F "release notes.md" -t"Eve Alpha" --draft',
    'gh release create v1.2.3 --draft --notes \'Costs $5, (beta)\'',
    'gh release upload v1.2.3 "Eve installer.exe#Windows installer" checksums.txt --repo owner/repo',
    'gh release upload v1.2.3-beta.2 -Rowner/repo artifact.exe',
    'gh release upload v1.2.3 "C:\\dist\\Eve Setup.exe" dist/latest.yml',
    'gh release upload v1.2.3 -- --clobber',
    'gh release create v1.2.3 --draft && gh release upload v1.2.3 "release asset.zip"',
    'bash -c "gh release create v1.2.3 --draft"',
  ]);
});

test('blocks publishing releases and replacing or deleting assets', () => {
  expectBlocked([
    'gh release create v1.2.3',
    'gh release new v1.2.3',
    'gh release create v1.2.3 --prerelease',
    'gh release create "refs/tags/v1.2.3" --draft',
    'gh release create v1.2.3-preview.4 --draft',
    'gh release create --draft v1.2.3',
    'gh release create v1.2.3 --notes "--draft"',
    'gh release create v1.2.3 -t --draft',
    'gh release create v1.2.3 --notes=--draft',
    'gh release create v1.2.3 -- --draft',
    'gh release create v1.2.3 --draft=false',
    'gh release create v1.2.3 -d',
    'gh release create v1.2.3 --draft --draft=false',
    'gh release new v1.2.3 --draft --draft=false',
    'gh release create v1.2.3 --draft -d=false',
    'gh release create v1.2.3 --draft -pd=false',
    'gh release create v1.2.3 # --draft',
    'gh release create v1.2.3 <# --draft #>',
    'gh release create v1.2.3 artifact\\ --draft',
    'gh release create v1.2.3 --notes > --draft note',
    'gh release -R release create v1.2.3',
    'gh --repo release release create v1.2.3',
    // Expansions and splatting can add --draft=false after the literal --draft.
    'gh release create v1.2.3 --draft $(echo --draft=false)',
    'gh release create v1.2.3 --draft --notes $NOTES',
    'gh release create v1.2.3 --draft --notes "$NOTES"',
    'gh release create v1.2.3 --draft @flags',
    'gh release create v1.2.3 --draft (Get-Flags)',
    'gh release create v1.2.3 --draft notes.md,--draft=false',
    'gh release create v1.2.3 --draft *',
    'gh release create v1.2.3 --draft {--draft=false,x}',
    'cmd /c gh release create v1.2.3 --draft \'x --draft=false\'',
    'gh release upload v1.2.3',
    'gh release upload v1.2.3 --repo owner/repo',
    'gh release upload refs/tags/v1.2.3 artifact.exe',
    'gh release upload v1.2.3 artifact.exe --clobber',
    'gh release upload v1.2.3 artifact.exe "--clobber=true"',
    'gh release upload v1.2.3 artifact.exe --clobber=false',
    'gh release upload v1.2.3 $(ls dist)',
    'gh release delete v1.2.3 --yes',
    'gh release delete-asset v1.2.3 artifact.exe --yes',
    'gh release edit v1.2.3 --draft=false',
    'gh release create v1.2.3 --draft; gh release upload v1.2.3 file.zip --clobber',
  ], /GitHub release changes require/);
});
