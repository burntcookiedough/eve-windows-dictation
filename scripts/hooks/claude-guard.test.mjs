import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./claude-guard.mjs', import.meta.url));

// A gh stand-in for `gh release view <tag> --json isDraft --jq .isDraft`: v1.2.3 and
// v1.2.3-beta.2 are drafts, v0.1.0-beta.1 is published, and anything else is missing.
const ghStubDir = mkdtempSync(join(tmpdir(), 'eve-claude-guard-gh-'));
const ghStub = join(ghStubDir, 'gh-stub.mjs');
writeFileSync(ghStub, `
const [command, view, tag, ...rest] = process.argv.slice(2);
if (command !== 'release' || view !== 'view' || rest.join(' ') !== '--json isDraft --jq .isDraft') process.exit(2);
const state = { 'v1.2.3': 'true', 'v1.2.3-beta.2': 'true', 'v0.1.0-beta.1': 'false' }[tag];
if (!state) { console.error('release not found'); process.exit(1); }
console.log(state);
`);
after(() => rmSync(ghStubDir, { recursive: true, force: true }));

// Fixture commands and the hook's own Git probes ignore the developer's global and
// system Git config, such as a global push.followTags=true.
const emptyGitConfig = join(ghStubDir, 'empty.gitconfig');
writeFileSync(emptyGitConfig, '');
process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';

function runGuard(cwd, command) {
  return spawnSync(process.execPath, [guard], {
    input: JSON.stringify({ cwd, tool_input: { command } }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_GUARD_GH_COMMAND: JSON.stringify([process.execPath, ghStub]) },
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

let sha;
let blob;
let repo;

// A repository with annotated release tags, a lightweight release-shaped tag, a branch
// named like a release tag, and a blob. The hook never sees these fixture commands.
before(() => {
  repo = mkdtempSync(join(tmpdir(), 'eve-claude-guard-release-'));
  const git = (args, input) => {
    const result = spawnSync('git', ['-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8', input });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(['init', '--initial-branch=topic/check', '.']);
  git(['commit', '--allow-empty', '-m', 'Guard fixture']);
  sha = git(['rev-parse', 'HEAD']);
  blob = git(['hash-object', '-w', '--stdin'], 'not a commit\n');
  for (const tag of ['v1.2.3', 'v1.2.3-alpha.4', 'v1.2.3-beta.2', 'v1.2.3-rc.1']) {
    git(['tag', '-a', tag, '-m', `Eve ${tag}`]);
  }
  git(['tag', 'v1.2.4']);
  git(['branch', 'v9.9.9']);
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

const releaseBlocked = /GitHub release changes require/;
const environmentBlocked = /without changing Git or GitHub CLI environment variables/;

test('allows annotated release tags with a full SHA and an explicit message', () => {
  expectAllowed([
    `git tag -a v1.2.3 ${sha} -m release`,
    `git tag -a v1.2.3-alpha.4 -m "Eve alpha release" ${sha}`,
    `git tag -a "v1.2.3-beta.2" "${sha.toUpperCase()}" -m "Eve beta"`,
    `git tag -a v1.2.3 ${sha} -m "Document GIT_DIR and env:PATH handling"`,
    `git -c core.quotePath=false tag -a 'v1.2.3-rc.1' -m 'Review; final' '${sha}'`,
    `git status && git tag -a v1.2.3 ${sha} -m "draft & ready"`,
    `git fetch origin; git tag -a v1.2.3 ${sha} -m release | Out-Null`,
    `bash -c "git tag -a v1.2.3 ${sha} -m release"`,
    `pwsh -Command "git tag -a v1.2.3 ${sha} -m 'Eve beta'"`,
    `git tag -a v1.2.3 ${sha} -m 'Costs $5, (beta)'`,
    `git tag -a v1.2.3 ${sha} -m "Eve's release, fixes #123"`,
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
    // Backslashes and curly quotes change token boundaries between shells.
    `git tag -a v1.2.3 ${sha} -m 'C:\\path'`,
    `git tag -a v1.2.3 ${sha} -m ‘release’`,
    // Directory and environment changes earlier in the chain.
    `cd ../other; git tag -a v1.2.3 ${sha} -m release`,
    `popd; git tag -a v1.2.3 ${sha} -m release`,
    `$env:GIT_DIR = 'x'; git tag -a v1.2.3 ${sha} -m release`,
    // A `#` that does not follow whitespace or a separator is not a comment in Bash.
    'echo {#; git tag -d v1.0.0',
    // The target must be an existing commit in the current checkout.
    `git tag -a v1.2.3 ${blob} -m release`,
    'git tag -a v1.2.3 0123456789abcdef0123456789abcdef01234567 -m release',
    `git -C "C:/source/Eve worktree" tag -a v1.2.3 ${sha} -m release`,
    `git --git-dir=../other/.git tag -a v1.2.3 ${sha} -m release`,
    `git --work-tree ../other tag -a v1.2.3 ${sha} -m release`,
  ], /Git tag changes require/);
});

test('allows one full annotated release tag ref to origin', () => {
  expectAllowed([
    'git push origin refs/tags/v1.2.3',
    'git push "origin" "refs/tags/v1.2.3-alpha.4"',
    'git config --get push.followTags; git push origin refs/tags/v1.2.3',
    'git -c core.quotePath=false push origin \'refs/tags/v1.2.3-beta.2\'',
    'git push origin refs/tags/v1.2.3-rc.1',
    'git status; git push origin refs/tags/v1.2.3',
    'bash -c "git push origin refs/tags/v1.2.3"',
    'git push origin refs/tags/v1.2.3 # publish the beta tag',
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
    'git push origin "refs/tags/v1.2.3\\"',
    'git -C . push origin refs/tags/v1.2.3',
    'git --git-dir=.git push origin refs/tags/v1.2.3',
  ], /Publishing Git tags/);
  expectBlocked([
    'git push --force origin refs/tags/v1.2.3',
    'git push origin +refs/tags/v1.2.3',
    'git -C . push --force-with-lease origin "refs/tags/v1.2.3"',
    // The tokenizer must not hide these behind a comment or an escaped quote.
    'echo }#; git push --force origin trunk',
    'git push origin "x\\\\" trunk:trunk --force "y"',
    'echo `git push --force origin trunk`',
    'eval "git push --force origin trunk"',
    'iex "git push --force origin trunk"',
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
    // The hook checks before the shell runs, so a tag created earlier in the same
    // command does not exist yet.
    `git tag -a v7.7.7 ${sha} -m release && git push origin refs/tags/v7.7.7`,
  ], /annotated local tag/);
  expectBlocked([
    'git config push.followTags true; git push origin refs/tags/v1.2.3',
    'git config --unset remote.origin.push && git push origin refs/tags/v1.2.3',
    'git config set push.followTags true; git push origin refs/tags/v1.2.3',
    'git remote set-url origin ../elsewhere.git; git push origin refs/tags/v1.2.3',
  ], /as its own command after changing Git config/);
  expectBlocked([
    'GIT_CONFIG_COUNT=1 git push origin refs/tags/v1.2.3',
    'export GIT_DIR=../other.git; git push origin refs/tags/v1.2.3',
    'export "GIT_DIR"=/x; git push origin refs/tags/v1.2.3',
    '$env:GIT_CONFIG_COUNT = 1; git push origin refs/tags/v1.2.3',
    'Set-Item env:GIT_DIR C:\\x; git push origin refs/tags/v1.2.3',
    'New-Item -Path env:GIT_DIR -Value x; git push origin refs/tags/v1.2.3',
    "[Environment]::SetEnvironmentVariable('GIT_DIR', 'x'); git push origin refs/tags/v1.2.3",
    'set GIT_CONFIG_PARAMETERS=x && git push origin refs/tags/v1.2.3',
    'source ./release.env; git push origin refs/tags/v1.2.3',
  ], environmentBlocked);
  expectBlocked([
    'cd ../other && git push origin refs/tags/v1.2.3',
    'builtin cd /x && git push origin refs/tags/v1.2.3',
    'popd; git push origin refs/tags/v1.2.3',
    'git -C ../other status; git push origin refs/tags/v1.2.3',
    'git switch trunk && git push origin refs/tags/v1.2.3',
  ], /Run git push as its own command/);
  expectBlocked([
    'git push origin refs/tags/v1.2.3 && git push origin refs/heads/trunk',
  ], /Pushes to trunk/);
});

test('allows GitHub draft creation and additive uploads to draft releases', () => {
  expectAllowed([
    'gh release create v1.2.3 --draft --verify-tag',
    'gh release new v1.2.3 --verify-tag --draft',
    'gh release create v1.2.3 -d --verify-tag',
    'gh release create v1.2.3 --draft --verify-tag --notes "Document GIT_DIR handling"',
    // Flag-like text inside a value is not a flag.
    'gh release create v1.2.3 --draft --verify-tag --notes "--repo and --draft=false are not used"',
    'gh release create v1.2.3 --draft --verify-tag -t "-R is not a repo here"',
    // The draft check runs gh from PATH even when the command names another binary.
    './tools/gh release upload v1.2.3 x.exe',
    `gh release create v1.2.3 --draft --verify-tag --target ${sha}`,
    `gh release create v1.2.3 --draft --verify-tag --target=${sha}`,
    'gh release create "v1.2.3-beta.2" "Eve installer.exe" --draft --verify-tag --prerelease',
    'gh release create v1.2.3-rc.1 --notes "Test; verify & promote" --latest=false --draft --verify-tag',
    'gh release create v1.2.3-alpha.4 -F "release notes.md" -t"Eve Alpha" --draft --verify-tag',
    'gh release create v1.2.3 --draft --verify-tag --notes \'Costs $5, (beta)\'',
    'gh release create v1.2.3 --draft --verify-tag --notes "Eve\'s beta, fixes #123"',
    'gh release upload v1.2.3 "Eve installer.exe#Windows installer" checksums.txt',
    'gh release upload v1.2.3-beta.2 artifact.exe',
    'gh release upload v1.2.3 "C:/dist/Eve Setup.exe" dist/latest.yml',
    'gh release upload v1.2.3 -- --clobber',
    'gh release create v1.2.3 --draft --verify-tag && gh release upload v1.2.3 "release asset.zip"',
    'bash -c "gh release create v1.2.3 --draft --verify-tag"',
  ]);
});

test('blocks publishing releases and replacing or deleting assets', () => {
  expectBlocked([
    'gh release create v1.2.3',
    'gh release new v1.2.3',
    'gh release create v1.2.3 --draft',
    'gh release create v1.2.3 --verify-tag',
    'gh release create v1.2.3 --prerelease --verify-tag',
    'gh release create "refs/tags/v1.2.3" --draft --verify-tag',
    'gh release create v1.2.3-preview.4 --draft --verify-tag',
    'gh release create --draft --verify-tag v1.2.3',
    'gh release create v1.2.3 --verify-tag --notes "--draft"',
    'gh release create v1.2.3 --verify-tag -t --draft',
    'gh release create v1.2.3 --verify-tag --notes=--draft',
    'gh release create v1.2.3 --verify-tag -- --draft',
    'gh release create v1.2.3 --verify-tag --draft=false',
    'gh release create v1.2.3 --verify-tag --draft --draft=false',
    'gh release new v1.2.3 --verify-tag --draft --draft=false',
    'gh release create v1.2.3 --verify-tag --draft -d=false',
    'gh release create v1.2.3 --verify-tag --draft -pd=false',
    'gh release create v1.2.3 --draft --verify-tag=false',
    'gh release create v1.2.3 --draft --verify-tag --verify-tag=false',
    // A branch target creates the tag at that branch's head if it is missing.
    'gh release create v1.2.3 --draft --verify-tag --target trunk',
    'gh release create v1.2.3 --draft --verify-tag --target=trunk',
    `gh release create v1.2.3 --draft --verify-tag --target ${sha.slice(0, 12)}`,
    'gh release create v1.2.3 --verify-tag # --draft',
    'gh release create v1.2.3 --verify-tag <# --draft #>',
    'gh release create v1.2.3 --verify-tag artifact\\ --draft',
    'gh release create v1.2.3 --verify-tag --notes > --draft note',
    'gh release -R release create v1.2.3',
    'gh --repo release release create v1.2.3',
    // Expansions and splatting can add --draft=false after the literal --draft.
    'gh release create v1.2.3 --draft --verify-tag $(echo --draft=false)',
    'gh release create v1.2.3 --draft --verify-tag --notes $NOTES',
    'gh release create v1.2.3 --draft --verify-tag --notes "$NOTES"',
    'gh release create v1.2.3 --draft --verify-tag @flags',
    'gh release create v1.2.3 --draft --verify-tag (Get-Flags)',
    'gh release create v1.2.3 --draft --verify-tag notes.md,--draft=false',
    'gh release create v1.2.3 --draft --verify-tag *',
    'gh release create v1.2.3 --draft --verify-tag {--draft=false,x}',
    'cmd /c gh release create v1.2.3 --draft --verify-tag \'x --draft=false\'',
    // PowerShell has no \" escape, Bash reads \\ as one backslash, and PowerShell
    // treats curly quotes as quotes.
    'gh release create v1.2.3 --draft --verify-tag --notes "\\" --draft=false --notes x #"',
    'gh release create v1.2.3 --draft --verify-tag --notes "x\\\\" --draft=false --notes "y"',
    'gh release upload v1.2.3 "a\\\\" --clobber "b"',
    'gh release create v1.2.3 --draft --verify-tag --notes \'a’ --draft=false --notes ‘b\'',
    'gh release create v1.2.3 --draft --verify-tag --notes “a” --draft=false',
    'echo }#; gh release delete v1.0.0 --yes',
    // Releases always target the current checkout's repository.
    'gh release upload v1.2.3 x.exe --repo someone/else',
    'gh release upload v1.2.3 x.exe --repo=someone/else',
    'gh release upload v1.2.3 x.exe -Rsomeone/else',
    'gh --repo someone/else release create v1.2.3 --draft --verify-tag',
    'gh -R someone/else release upload v1.2.3 x.exe',
    'cd ../other; gh release create v1.2.3 --draft --verify-tag',
    'gh release upload v1.2.3',
    'gh release upload refs/tags/v1.2.3 artifact.exe',
    'gh release upload v1.2.3 artifact.exe --clobber',
    'gh release upload v1.2.3 artifact.exe "--clobber=true"',
    'gh release upload v1.2.3 artifact.exe --clobber=false',
    'gh release upload v1.2.3 $(ls dist)',
    'gh release delete v1.2.3 --yes',
    'gh release delete-asset v1.2.3 artifact.exe --yes',
    'gh release edit v1.2.3 --draft=false',
    'gh release create v1.2.3 --draft --verify-tag; gh release upload v1.2.3 file.zip --clobber',
  ], releaseBlocked);
  expectBlocked([
    'GH_REPO=someone/else gh release create v1.2.3 --draft --verify-tag',
    '$env:GH_REPO = "someone/else"; gh release upload v1.2.3 x.exe',
    "$env:GIT_DIR='x'; gh release create v1.2.3 --draft --verify-tag",
  ], environmentBlocked);
  expectBlocked([
    'gh release upload v0.1.0-beta.1 extra.exe',
    'gh release upload v1.2.3-rc.1 extra.exe',
    './gh release upload v0.1.0-beta.1 extra.exe',
  ], /existing draft release/);
});

test('allows replacing only a release description from a notes file', () => {
  expectAllowed([
    'gh release edit v1.2.3 --notes-file notes.md',
    'gh release edit v0.1.0-beta.1 --notes-file "E:/release notes/beta.md"',
    'gh release edit v1.2.3-beta.2 -F notes.md',
    'gh release edit v1.2.3 --notes-file=notes.md',
  ]);
  expectBlocked([
    'gh release edit v1.2.3',
    'gh release edit v1.2.3 --notes "new text"',
    'gh release edit v1.2.3 --notes-file notes.md --draft=false',
    'gh release edit v1.2.3 --notes-file notes.md --prerelease=false',
    'gh release edit v1.2.3 --notes-file notes.md --latest',
    'gh release edit v1.2.3 --notes-file notes.md --tag v9.9.9',
    'gh release edit v1.2.3 --notes-file notes.md --target trunk',
    'gh release edit v1.2.3 --notes-file notes.md -t "New title"',
    'gh release edit v1.2.3 --draft=false --notes-file notes.md',
    'gh release edit v1.2.3 --notes-file -',
    'gh release edit v1.2.3 --notes-file /dev/stdin',
    'gh release edit v1.2.3 --notes-file /dev/fd/0',
    'gh release edit v1.2.3 --notes-file /proc/self/fd/0',
    'gh release edit v1.2.3 --notes-file CON',
    'gh release edit v1.2.3 -F conin$',
    'gh release edit v1.2.3 --notes-file=NUL.txt',
    'gh release edit v1.2.3 --notes-file /./dev/stdin',
    'gh release edit v1.2.3 --notes-file //dev/stdin',
    'gh release edit v1.2.3 --notes-file notes/../../../../dev/stdin',
    'gh release edit v1.2.3 --notes-file docs/CON',
    'gh release edit v1.2.3 --notes-file conout$',
    'gh release edit v1.2.3 --notes-file --draft=false',
    'gh release edit v1.2.3 --notes-file=',
    'gh release edit v1.2.3 -Fnotes.md',
    'gh release edit v1.2.3 --notes-file',
    'gh release edit refs/tags/v1.2.3 --notes-file notes.md',
    'gh release edit latest --notes-file notes.md',
    'gh release edit v1.2.3 --notes-file notes.md --repo someone/else',
    'gh -R someone/else release edit v1.2.3 --notes-file notes.md',
    'gh release edit v1.2.3 --notes-file $NOTES',
    'gh release edit v1.2.3 --notes-file "$NOTES"',
    'gh release edit v1.2.3 --notes-file $(echo notes.md --draft=false)',
    'gh release edit v1.2.3 --notes-file @args',
    'cd ../other; gh release edit v1.2.3 --notes-file notes.md',
    'cmd /c gh release edit v1.2.3 --notes-file notes.md',
  ], releaseBlocked);
  expectBlocked([
    'GH_REPO=someone/else gh release edit v1.2.3 --notes-file notes.md',
  ], environmentBlocked);
  expectBlocked([
    'git remote set-url origin https://github.com/example/other.git; gh release edit v1.2.3 --notes-file notes.md',
    'git config remote.origin.url https://github.com/example/other.git && gh release edit v1.2.3 --notes-file notes.md',
    'gh repo set-default example/other; gh release edit v1.2.3 --notes-file notes.md',
    'gh repo set-default example/other; gh release create v1.2.3 --draft --verify-tag',
    'gh repo set-default example/other --view --view=false; gh release edit v1.2.3 --notes-file notes.md',
    'gh repo set-default --view example/other; gh release edit v1.2.3 --notes-file notes.md',
    'git remote -v set-url origin https://github.com/example/other.git; gh release edit v1.2.3 --notes-file notes.md',
    'git remote --verbose add other https://github.com/example/other.git; gh release edit v1.2.3 --notes-file notes.md',
    'git config --replace-all remote.origin.url https://github.com/example/other.git get; gh release edit v1.2.3 --notes-file notes.md',
    'git config remote.origin.url https://github.com/example/other.git --get; gh release edit v1.2.3 --notes-file notes.md',
    'git config --get remote.origin.url --unset; gh release edit v1.2.3 --notes-file notes.md',
    'git config --local --add remote.origin.url https://github.com/example/other.git list; gh release edit v1.2.3 --notes-file notes.md',
  ], /after changing Git config, remotes, or the gh default repository/);
  expectAllowed([
    'gh repo set-default --view; gh release edit v1.2.3 --notes-file notes.md',
    'git remote -v; gh release edit v1.2.3 --notes-file notes.md',
    'git remote; gh release edit v1.2.3 --notes-file notes.md',
    'git remote -v show origin; gh release edit v1.2.3 --notes-file notes.md',
    'git remote get-url origin; gh release edit v1.2.3 --notes-file notes.md',
    'gh repo set-default -v; gh release edit v1.2.3 --notes-file notes.md',
    'git config --get remote.origin.url; gh release edit v1.2.3 --notes-file notes.md',
    'git config --local --get-all remote.origin.url; gh release edit v1.2.3 --notes-file notes.md',
    'git config --file .git/config --list; gh release edit v1.2.3 --notes-file notes.md',
    'git config get remote.origin.url; gh release edit v1.2.3 --notes-file notes.md',
    'gh release edit v1.2.3 --notes-file docs/dev-notes.md',
  ]);
});

test('blocks GitHub API release mutations and aliases', () => {
  expectBlocked([
    'gh api -X PATCH repos/o/r/releases/1 -F draft=false',
    'gh api repos/o/r/releases/1 --method=PATCH -f draft=false',
    'gh api --method patch repos/o/r/releases/1 --input body.json',
    'gh api -XDELETE repos/o/r/git/refs/tags/v1.0.0',
    'gh api repos/o/r/git/refs -f ref=refs/tags/v1.0.0 -f sha=abc',
    'gh api repos/o/r/releases/1/assets/2 -X DELETE',
    'gh api repos/{owner}/{repo}/releases/1 -X PATCH -F draft=false',
    'gh api graphql -f query=\'mutation { deleteRef(input: {refId: "x"}) { clientMutationId } }\'',
    // Combined short flags, quote splicing, encoded paths, and full URLs.
    'gh api -iXDELETE repos/o/r/releases/123',
    'gh api -iX DELETE repos/o/r/releases/123',
    "gh api -X DELETE repos/o/r/rel''eases/123",
    `gh api -X POST repos/o/r/git/re''fs -f ref=refs/tags/v9.9.9 -f sha=${sha}`,
    "gh api -X 'DEL''ETE' repos/o/r/releases/1",
    'gh api -X DELETE repos/o/r/rel%65ases/1',
    'gh api -X DELETE repos/o/r//releases/1',
    'gh api -X DELETE repos/o/r/./releases/1',
    'gh api --method=DELETE https://api.github.com/repos/o/r/releases/1',
    'gh api --method DELETE -- repos/o/r/releases/1',
    'gh api -X POST repos/o/r/git/tags -f tag=v9.9.9 -f object=abc',
    "gh api graphql -f query='mut''ation { deleteRef(input: {refId: \"x\"}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { x: createRef(input: {}) { ref { name } } }'",
    "gh api graphql -f query='mutation { updateRefs(input: {}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { deleteRef # note\n (input: {}) { clientMutationId } }'",
    // Unknown query text, methods, endpoints, or flags in a mutating call.
    'gh api graphql -F query=@q.graphql',
    'gh api graphql --field=query=@q.graphql',
    'gh api graphql --input query.json',
    'gh api graphql -f query="$QUERY"',
    'gh api -X $METHOD repos/o/r/releases/1',
    'gh api -X DELETE $RELEASE_URL',
    'gh api -X DELETE @endpoint',
    'gh api -X DELETE repos/o/r/releases/1 --unknown-flag',
    'gh api -Z repos/o/r/releases/1',
    // Final re-check probes: expansions and backslashes that hide the path or query.
    'gh api -X DELETE repos/o/r/rel$(printf e)ases/1',
    `gh api -X POST repos/o/r/git/$(echo refs) -f ref=refs/tags/v9.9.9 -f sha=${sha}`,
    'gh api graphql -f query=$(cat q)',
    'gh api -X DELETE repos/{owner}/{repo}/rel\\eases/1',
    'gh api -X DELETE repos/o/r/rel\\eases/1',
    'gh api -X DELETE "repos/o/r/rel\\eases/1"',
    'gh api -X DELETE repos/o/r/rel`echo e`ases/1',
    "gh api graphql -f query='mutation { deleteRef(input: {refId: \\\"x\\\"}) { clientMutationId } }'",
    // Other spellings of the GraphQL endpoint.
    "gh api https://api.github.com/graphql -f query='mutation { deleteRef(input: {refId: \"x\"}) { clientMutationId } }'",
    "gh api 'graphql?x=1' -f query='mutation { deleteRef(input: {refId: \"x\"}) { clientMutationId } }'",
    "gh api /graphql/ -f query='mutation { deleteRef(input: {refId: \"x\"}) { clientMutationId } }'",
    // GraphQL ignores commas between a field name and its arguments.
    "gh api graphql -f query='mutation { deleteRef,(input: {refId: \"x\"}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { deleteRef , # note\n ,(input: {refId: \"x\"}) { clientMutationId } }'",
  ], /Mutating gh api calls/);
  expectBlocked([
    "gh alias set pub 'release edit v1.0.0 --draft=false'; gh pub",
    'gh alias import aliases.yml',
  ], /GitHub CLI aliases/);
  expectBlocked([
    "git -c alias.t='tag -d v1.0.0' t",
    'git -c include.path=release.cfg status',
    'git --config-env=alias.t=ALIAS t',
    'git config alias.pub "push --force origin trunk"',
    "git config --global alias.t 'tag -d v1.0.0'",
    "git config set alias.t 'tag -d v1.0.0'",
  ], /Git aliases/);
});

test('allows ordinary commands near the release rules', () => {
  expectAllowed([
    'git commit -m "fix #123"',
    'git commit -m "Eve\'s release"',
    "git commit -m 'C:\\path'",
    'git status # git push --force origin trunk',
    'echo hi;# git tag -d v1.0.0',
    'git commit -m "Document GIT_DIR and GH_REPO"',
    'gh pr create --title "Fix GIT_DIR handling" --body "Uses $env:GIT_DIR"',
    'gh api repos/o/r/releases',
    "gh api repos/o/r/releases --jq '.[].tag_name'",
    'gh api -X GET repos/o/r/git/refs/tags',
    'gh api repos/o/r/git/refs/tags -X GET -f per_page=100',
    "gh api graphql -f query='query { viewer { login } }'",
    'gh api -X PATCH repos/o/r/issues/1 -f state=closed',
    'gh api -iX GET repos/o/r/releases',
    'gh api repos/o/r/releases --paginate --jq \'.[].tag_name\'',
    "gh api graphql -f query='query { repository(owner: \"o\", name: \"r\") { releases(first: 1) { nodes { tagName } } } }'",
    // Review-thread and issue-comment mutations stay allowed, even when they mention
    // releases or refs.
    "gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: \"PRRT_x\"}) { thread { isResolved } } }'",
    "gh api graphql -f query='mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { id } } }' -f id=PRRT_x -f body=\"Fixed before the next release (refs/tags/v1.2.3)\"",
    'gh api -X POST repos/o/r/issues/1/comments -f body="see the releases page"',
    'gh api repos/o/r/issues/1/comments -f body="git/refs and releases are ready"',
    'gh api -X POST repos/o/r/issues/1/comments -f body="$BODY"',
    'gh api -X POST repos/o/r/pulls/1/comments/2/replies -f body="Moved to the release checklist"',
    "gh api https://api.github.com/graphql -f query='mutation { resolveReviewThread(input: {threadId: \"PRRT_x\"}) { thread { isResolved } } }'",
    'gh api repos/{owner}/{repo}/pulls/1',
    'gh api repos/{owner}/{repo}/releases',
    'gh api repos/{owner}/{repo}/releases/latest --jq .tag_name',
    'gh api -X GET repos/{owner}/{repo}/git/refs/tags',
    'gh alias list',
    'git config --get alias.st',
    'git config user.name',
    'git -c core.quotePath=false status',
    'gh release view v1.2.3',
    'gh release list',
    'gh release download v1.2.3',
  ]);
});

test('.claude/settings.json denies Artifact and keeps the PreToolUse guard hook', () => {
  const settings = JSON.parse(readFileSync(new URL('../../.claude/settings.json', import.meta.url), 'utf8'));
  assert.ok(settings.permissions?.deny?.includes('Artifact'));
  assert.deepEqual(settings.hooks?.PreToolUse, [{
    matcher: 'Bash|PowerShell',
    hooks: [{
      type: 'command',
      command: 'node',
      args: ['${CLAUDE_PROJECT_DIR}/scripts/hooks/claude-guard.mjs'],
    }],
  }]);
});
