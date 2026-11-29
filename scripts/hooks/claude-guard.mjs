import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const releaseTag = /^v\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const fullSha = /^[\da-f]{40}$/i;
const tagPushMessage = 'Publishing Git tags requires git push origin refs/tags/<release-tag> with exactly one ref.';

// Each word list also carries its raw tokens and the separator that ended it, so
// allowlisted release commands can reject expansions the tokenizer cannot see.
function* shellCommands(command) {
  const tokens = command.replace(/(?:\\|`)\r?\n/g, '')
    .match(/<#[\s\S]*?#>|#[^\r\n]*|(?:'[^']*'|"(?:\\"|[^"])*"|[^\s;&|()'"{}])+|[\n;&|(){}]/g) ?? [];
  let words = [];
  let raw = [];
  const finish = (terminator) => Object.assign(words, { raw, terminator });
  for (const token of tokens) {
    if (token.startsWith('#') || token.startsWith('<#')) {
      continue;
    } else if (/^[\n;&|(){}]$/.test(token)) {
      if (words.length) yield finish(token);
      words = [];
      raw = [];
    } else {
      raw.push(token);
      words.push(token.replace(/'([^']*)'|"((?:\\"|[^"])*)"/g,
        (_, single, double) => single ?? double.replace(/\\"/g, '"')));
    }
  }
  if (words.length) yield finish('');
}

// A literal word has no variables, splatting, globs, redirection, escapes, or array
// syntax in unquoted text, and no expansion inside double quotes.
function isLiteralWord(raw) {
  return (raw.match(/'[^']*'|"(?:\\"|[^"])*"|[^'"]+/g) ?? []).every((part) => {
    if (part.startsWith("'")) return true;
    if (part.startsWith('"')) return !/[$`%]/.test(part);
    return /^[\w./:=+#-]+$/.test(part);
  });
}

// An allowlisted release command must be plain: outside cmd.exe, which ignores
// single quotes; not continued by a subexpression; and built from literal words.
function isLiteralCommand(words, context) {
  return !context.cmd && !['(', '{'].includes(words.terminator) && words.raw.every(isLiteralWord);
}

function isTrunk(ref) {
  return ref === 'trunk' || ref === 'refs/heads/trunk';
}

function isTagListing(operands) {
  let list = false;
  let hasPattern = false;
  for (let index = 0; index < operands.length; index++) {
    const arg = operands[index];
    if (arg === '--') {
      hasPattern ||= index < operands.length - 1;
      break;
    }
    if (/^-(?:l|l?n\d*)$/.test(arg) || arg === '--list') {
      list = true;
    } else if (arg === '--sort' || arg.startsWith('--sort=')) {
      // A descending sort key starts with a dash, such as -version:refname.
      if (arg === '--sort') index++;
    } else if (/^--(?:contains|points-at)(?:=|$)/.test(arg)) {
      list = true;
      if (!arg.includes('=') && operands[index + 1] && !operands[index + 1].startsWith('-')) {
        index++;
      }
    } else if (arg.startsWith('-')) {
      return false;
    } else {
      hasPattern = true;
    }
  }
  return list || !hasPattern;
}

function isAnnotatedReleaseTag(operands) {
  const [annotation, name, third, fourth, fifth] = operands;
  if (operands.length !== 5 || annotation !== '-a' || !releaseTag.test(name)) return false;
  return third === '-m' ? fullSha.test(fifth) : fullSha.test(third) && fourth === '-m';
}

function ghCommandIndex(args, start) {
  let index = start;
  while (args[index]?.startsWith('-')) {
    if (args[index] === '--') break;
    index += ['--repo', '-R'].includes(args[index]) ? 2 : 1;
  }
  return index;
}

function allowsGitHubRelease(operation, operands) {
  if (!['create', 'new', 'upload'].includes(operation)) return false;
  const [name, ...args] = operands;
  if (!releaseTag.test(name ?? '')) return false;

  // `gh release new` is an alias of `gh release create`.
  const create = operation !== 'upload';
  const valueOptions = create ? new Set([
    '--repo', '-R', '--discussion-category', '--notes', '-n', '--notes-file', '-F',
    '--notes-start-tag', '--target', '--title', '-t',
  ]) : new Set(['--repo', '-R']);
  const createSwitch = /^(?:--(?:fail-on-no-commits|generate-notes|latest|notes-from-tag|prerelease|verify-tag)|-p)(?:=.*)?$/;
  // Redirection targets and escaped token boundaries can change which flags reach gh.
  const ambiguousToken = /^\d*[<>]|[\\`]$/;
  let draft = false;
  let hasFile = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      hasFile ||= index + 1 < args.length;
      break;
    }
    if (ambiguousToken.test(arg) || arg.startsWith('$')) return false;
    if (create && arg === '--draft') {
      draft = true;
    } else if (valueOptions.has(arg)) {
      const value = args[++index];
      if (value === undefined || ambiguousToken.test(value)) return false;
    } else if (valueOptions.has(arg.split('=')[0])
      || (arg.startsWith('-') && valueOptions.has(arg.slice(0, 2)))) {
      continue;
    } else if (create && createSwitch.test(arg)) {
      continue;
    } else if (arg.startsWith('-')) {
      return false;
    } else {
      hasFile ||= arg.length > 0;
    }
  }
  return create ? draft : hasFile;
}

function commandName(program) {
  return program.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, '');
}

function blockedOperation(words, cwd, context) {
  const [program, ...args] = words;
  const executable = commandName(program);
  if (['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location'].includes(executable)) {
    context.changed = true;
    return;
  }
  if (executable === 'gh') {
    const release = ghCommandIndex(args, 0);
    if (args[release] !== 'release') return;
    const subcommand = ghCommandIndex(args, release + 1);
    const operation = args[subcommand];
    if (!['create', 'new', 'upload', 'delete', 'delete-asset', 'edit'].includes(operation)) return;
    if (isLiteralCommand(words, context)
      && allowsGitHubRelease(operation, args.slice(subcommand + 1))) return;
    return 'GitHub release changes require a release-tag create with --draft or upload without --clobber. Publish through release.yml.';
  }
  if (executable !== 'git') return;

  const globalArgs = [];
  while (args[0]?.startsWith('-')) {
    const flag = args.shift();
    globalArgs.push(flag);
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(flag) && args.length) {
      globalArgs.push(args.shift());
    }
  }
  const [operation, ...operands] = args;
  const contextChangedBeforeCommand = context.changed;
  if (globalArgs.includes('-C') || operation === 'switch'
    || (operation === 'checkout' && operands[0] !== '--')) {
    context.changed = true;
  }
  if (operation === 'tag' && !isTagListing(operands)
    && !(isLiteralCommand(words, context) && isAnnotatedReleaseTag(operands))) {
    return 'Git tag changes require git tag -a <release-tag> <40-hex-commit> -m <message>.';
  }
  if (operation !== 'push' && operation !== 'reset') return;

  const runGit = (...args) => spawnSync(program, [...globalArgs, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 1000,
  });
  const readRef = (...args) => {
    const result = runGit(...args);
    return result.status === 0 ? result.stdout.trim() : '';
  };

  if (operation === 'push') {
    if (operands.some((arg) => /^--force(-|$)/.test(arg) || /^-[^-]*f/.test(arg) || arg.startsWith('+'))) {
      return 'Force pushes are blocked.';
    }
    if (operands.some((arg) => ['--all', '--branches', '--mirror'].includes(arg))) {
      return 'Pushing all refs can update trunk. Push a specific topic branch.';
    }
    const [remote, ref] = operands;
    if (operands.length === 2 && remote === 'origin' && ref.startsWith('refs/tags/')
      && releaseTag.test(ref.slice('refs/tags/'.length))) {
      if (contextChangedBeforeCommand) {
        return 'Run git push as its own command after changing branches or directories.';
      }
      if (context.gitEnvironment) return 'Push a release tag without Git environment overrides.';
      if (!isLiteralCommand(words, context)) return tagPushMessage;
      const unsetOrFalse = (key) => {
        const result = runGit('config', '--type=bool', '--get', key);
        return result.status === 1 || (result.status === 0 && result.stdout.trim() === 'false');
      };
      if (!unsetOrFalse('push.followTags')) {
        return 'Turn off push.followTags before pushing a single release tag.';
      }
      // A mirror remote pushes every ref, and a push refspec can remap the destination.
      if (!unsetOrFalse('remote.origin.mirror')
        || runGit('config', '--get-all', 'remote.origin.push').status !== 1) {
        return 'Unset remote.origin.mirror and remote.origin.push before pushing a release tag.';
      }
      if (readRef('for-each-ref', '--format=%(objecttype)', ref) !== 'tag') {
        return 'Only an existing annotated local tag can be pushed. Create it with git tag -a.';
      }
      return;
    }
    const positional = [];
    let hasRemoteOption = false;
    for (let index = 0; index < operands.length; index++) {
      const arg = operands[index];
      if (arg === '--repo' || arg.startsWith('--repo=')) hasRemoteOption = true;
      if (['--repo', '-o', '--push-option', '--receive-pack', '--exec'].includes(arg)) {
        index++;
      } else if (!arg.startsWith('-')) {
        positional.push(arg);
      }
    }
    const refs = hasRemoteOption ? positional : positional.slice(1);
    const tagOptions = ['--tags', '--follow-tags'];
    if (operands.some((arg) => arg.length > 3 && tagOptions.some((flag) => flag.startsWith(arg)))
      || refs.includes('tag') || refs.some((ref) => ref.split(':').some((part) =>
        part.startsWith('refs/tags/') || part.startsWith('tags/') || /^v[^/]*$/.test(part)))) {
      return tagPushMessage;
    }
    if (refs.some((ref) => ref === ':' || ref.includes('*'))) {
      return 'Matching or wildcard refspecs can update trunk. Push a specific topic branch.';
    }
    const implicit = refs.length === 0;
    const destinations = refs.map((ref) => ref.split(':')[1]);
    if (contextChangedBeforeCommand && (implicit || destinations.some((ref) => !ref))) {
      return 'Run git push as its own command after changing branches or directories.';
    }
    if (refs.some((ref) => isTrunk(ref.split(':').at(-1)))) {
      return 'Pushes to trunk are blocked. Open a pull request from a topic branch.';
    }
    for (const refspec of refs) {
      // Check the source side of `src:dst` too: an unqualified tag source publishes the tag.
      const ref = (refspec || '').replace(/^\+/, '').split(':')[0];
      if (!ref || ref.startsWith('refs/') || ref === 'HEAD' || ref === '@') continue;
      if (runGit('show-ref', '--verify', '--quiet', `refs/tags/${ref}`).status !== 0) continue;
      if (runGit('show-ref', '--verify', '--quiet', `refs/heads/${ref}`).status === 0) {
        return 'This name matches a branch and a tag. Push the branch by its full refs/heads/ name.';
      }
      return tagPushMessage;
    }
    if (!implicit && !refs.some((ref) => ref === 'HEAD' || ref === '@')) return;

    if (isTrunk(readRef('symbolic-ref', '--quiet', '--short', 'HEAD'))) {
      return 'Pushes to trunk are blocked. Open a pull request from a topic branch.';
    }
    if (implicit) {
      const revParse = ['rev-parse', '--abbrev-ref', '--symbolic-full-name'];
      const destination = readRef(...revParse, '@{push}') || readRef(...revParse, '@{upstream}');
      if (destination.endsWith('/trunk')) {
        return 'This push resolves to trunk. Push a specific topic branch.';
      }
    }
  } else if (!operands.includes('--hard')) {
    return;
  } else if (contextChangedBeforeCommand) {
    return 'Run git reset --hard as its own command after changing branches or directories.';
  } else if (isTrunk(readRef('symbolic-ref', '--quiet', '--short', 'HEAD'))) {
    return 'Hard resets on trunk are blocked.';
  }
}

function findBlockedOperation(command, cwd, context = { changed: false }) {
  for (const tokens of shellCommands(command)) {
    let start = 0;
    while (start < tokens.length) {
      const token = tokens[start];
      if (!/^[A-Za-z_]\w*=/.test(token) && token !== '--'
        && !['env', 'sudo', 'command', 'exec'].includes(commandName(token))) break;
      start++;
    }
    // Inline, exported, or PowerShell-assigned Git variables can redirect config and refs.
    if (tokens.raw.some((token) => /^(?:\$env:)?GIT_\w*(?:=|$)/i.test(token))) {
      context.gitEnvironment = true;
    }
    const words = Object.assign(tokens.slice(start), {
      raw: tokens.raw.slice(start),
      terminator: tokens.terminator,
    });
    if (!words.length) continue;

    const [program, ...args] = words;
    const executable = commandName(program);
    let commandFlag = -1;
    if (executable === 'bash' || executable === 'sh') {
      commandFlag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
    } else if (executable === 'cmd') {
      commandFlag = args.findIndex((arg) => arg.toLowerCase() === '/c');
    } else if (executable === 'powershell' || executable === 'pwsh') {
      commandFlag = args.findIndex((arg) => /^-(?:c|command)$/i.test(arg));
    }
    const nestedArgs = commandFlag === -1 ? [] : args.slice(commandFlag + 1);
    const script = ['bash', 'sh'].includes(executable) || nestedArgs.length < 2
      ? nestedArgs[0]
      : nestedArgs.join(' ');
    let message;
    if (script) {
      const outerCmd = context.cmd;
      context.cmd ||= executable === 'cmd';
      message = findBlockedOperation(script, cwd, context);
      context.cmd = outerCmd;
    } else {
      message = blockedOperation(words, cwd, context);
    }
    if (message) return message;
  }
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const command = input.tool_input?.command;
  if (typeof command === 'string') {
    const message = findBlockedOperation(command, input.cwd);
    if (message) {
      console.error(message);
      process.exitCode = 2;
    }
  }
} catch {
  console.error('Claude Code Git guard could not read the hook input.');
  process.exitCode = 2;
}
