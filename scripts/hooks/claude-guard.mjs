import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const releaseTag = /^v\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const fullSha = /^[\da-f]{40}$/i;
const tagPushMessage = 'Publishing Git tags requires git push origin refs/tags/<release-tag> with exactly one ref.';
const releaseMessage = 'GitHub release changes require gh release create <release-tag> --draft --verify-tag'
  + ' [--target <40-hex-commit>], or gh release upload <release-tag> <files> to an existing draft'
  + ' without --clobber, or gh release edit <release-tag> --notes-file <file> to replace only the'
  + ' description, and no --repo. Publish through release.yml.';
const environmentMessage = 'Run release commands without changing Git or GitHub CLI environment variables'
  + ' in the same command.';

// Bash and PowerShell quote differently, for example `\"` and curly quotes, so every
// command is checked under both rules. Comments start only after whitespace or `;&|`.
const quotes = { single: "'‘’‚‛", double: '"“”„' };
// GitHub CLI endpoint placeholders stay inside their word, so `gh api` can parse them.
const placeholder = '\\{(?:owner|repo|branch)\\}';
const grammars = {
  bash: {
    separator: '[\\n;&|(){}`]',
    comment: '(?<![^\\s;&|])#[^\\r\\n]*',
    part: `${placeholder}|'[^']*'|"(?:\\\\[\\s\\S]|[^"\\\\])*"|\\\\[\\s\\S]|[^\\s;&|(){}'"\`\\\\]`,
    clean: /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g,
    unquote: (single, double, escaped) => single ?? escaped ?? double.replace(/\\([\\"$`\n])/g, '$1'),
  },
  pwsh: {
    separator: '[\\n;&|(){}]',
    comment: `(?<![^\\s;&|])(?:<#[\\s\\S]*?#>|#[^\\r\\n]*)`,
    part: `${placeholder}|[${quotes.single}](?:[${quotes.single}]{2}|[^${quotes.single}])*[${quotes.single}]`
      + `|[${quotes.double}](?:\`[\\s\\S]|[${quotes.double}]{2}|[^${quotes.double}\`])*[${quotes.double}]`
      + `|\`[\\s\\S]|[^\\s;&|(){}\`${quotes.single}${quotes.double}]`,
    clean: new RegExp(`[${quotes.single}]((?:[${quotes.single}]{2}|[^${quotes.single}])*)[${quotes.single}]`
      + `|[${quotes.double}]((?:\`[\\s\\S]|[${quotes.double}]{2}|[^${quotes.double}\`])*)[${quotes.double}]`
      + '|`([\\s\\S])', 'g'),
    unquote: (single, double, escaped) => escaped
      ?? single?.replace(new RegExp(`[${quotes.single}]{2}`, 'g'), "'")
      ?? double.replace(/`([\s\S])/g, '$1').replace(new RegExp(`[${quotes.double}]{2}`, 'g'), '"'),
  },
};

// Each word list also carries its raw tokens and the separator that ended it, so
// allowlisted release commands can reject expansions the tokenizer cannot see.
function* shellCommands(command, mode) {
  const grammar = grammars[mode];
  const pattern = new RegExp(`(?<comment>${grammar.comment})|(?<separator>${grammar.separator})`
    + `|(?<word>(?:${grammar.part})+)`, 'g');
  let words = [];
  let raw = [];
  const finish = (terminator) => Object.assign(words, { raw, terminator });
  for (const { groups } of command.replace(/(?:\\|`)\r?\n/g, '').matchAll(pattern)) {
    if (groups.comment !== undefined) continue;
    if (groups.separator !== undefined) {
      if (words.length) yield finish(groups.separator);
      words = [];
      raw = [];
    } else {
      raw.push(groups.word);
      words.push(groups.word.replace(grammar.clean, (_, single, double, escaped) =>
        grammar.unquote(single, double, escaped)));
    }
  }
  if (words.length) yield finish('');
}

// A literal word has no escapes or curly quotes anywhere, no expansion inside double
// quotes, and only plain characters outside quotes.
function isLiteralWord(raw) {
  if (/[\\`‘’‚‛“”„]/.test(raw)) return false;
  return (raw.match(/'[^']*'|"[^"]*"|[^'"]+/g) ?? []).every((part) => {
    if (part.startsWith("'")) return true;
    if (part.startsWith('"')) return !/[$%]/.test(part);
    return /^[\w./:=+#-]+$/.test(part);
  });
}

// An allowlisted release command must be plain: outside cmd.exe, which ignores single
// quotes; after no directory, branch, or environment change in the same command; not
// selecting another repository itself; not continued by a subexpression; and built from
// literal words.
function isPlainReleaseCommand(words, context, changedBefore) {
  return !context.cmd && !changedBefore && !context.environment
    && !words.some((word) => /^(?:-C|--git-dir|--work-tree)(?:=|$)/.test(word))
    && !['(', '{'].includes(words.terminator) && words.raw.every(isLiteralWord);
}

// A `git config` call is a read only when, after scope and format options, its first
// word selects a read and no write option appears anywhere. A trailing word such as
// `get` can be a value pattern of a write, e.g. `--replace-all key value get`.
const configScopeOptions = new Set([
  '--global', '--system', '--local', '--worktree', '--show-origin', '--show-scope',
  '-z', '--null', '--name-only', '--includes', '--no-includes',
]);
const configValueOptions = new Set(['--file', '-f', '--blob', '--type']);
const configReads = new Set([
  'get', 'list', '--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color',
  '--get-colorbool', '-l', '--list',
]);
const configWrites = /^(?:--(?:add|replace-all|unset|unset-all|rename-section|remove-section|edit)|-e)(?:=|$)/;
function isConfigRead(operands) {
  if (operands.some((arg) => configWrites.test(arg))) return false;
  let index = 0;
  while (index < operands.length) {
    const arg = operands[index];
    if (configScopeOptions.has(arg) || /^--(?:file|blob|type)=/.test(arg)) index += 1;
    else if (configValueOptions.has(arg)) index += 2;
    else break;
  }
  return configReads.has(operands[index]);
}

// `git remote` accepts -v/--verbose before its subcommand, so skip them first.
// Listing remotes, `show`, and `get-url` only read configuration.
function isRemoteWrite(operands) {
  const rest = operands.filter((arg) => arg !== '-v' && arg !== '--verbose');
  return rest.length > 0 && !['show', 'get-url'].includes(rest[0]);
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
  const [name, ...args] = operands;
  if (!releaseTag.test(name ?? '')) return false;

  // `gh release new` is an alias of `gh release create`.
  const create = operation !== 'upload';
  const valueOptions = new Set(create ? [
    '--discussion-category', '--notes', '-n', '--notes-file', '-F', '--notes-start-tag', '--title', '-t',
  ] : []);
  const createSwitch = /^(?:--(?:fail-on-no-commits|generate-notes|latest|notes-from-tag|prerelease)|-p)(?:=.*)?$/;
  let draft = false;
  let verifyTag = false;
  let hasFile = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      hasFile ||= index + 1 < args.length;
      break;
    }
    if (create && (arg === '--draft' || arg === '-d')) {
      draft = true;
    } else if (create && arg === '--verify-tag') {
      verifyTag = true;
    } else if (create && (arg === '--target' || arg.startsWith('--target='))) {
      // release.yml requires the exact commit as the draft target, never a branch.
      const target = arg === '--target' ? args[++index] : arg.slice('--target='.length);
      if (!fullSha.test(target ?? '')) return false;
    } else if (valueOptions.has(arg)) {
      if (args[++index] === undefined) return false;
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
  return create ? draft && verifyTag : hasFile;
}

// Replacing only a release's description is allowed on any release, including a
// published one: `gh release edit <tag> --notes-file <file>` with no other option. It
// cannot change the tag, target, draft or prerelease state, title, or assets.
function allowsReleaseNotesEdit(operands) {
  const [name, ...args] = operands;
  if (!releaseTag.test(name ?? '')) return false;
  const file = args.length === 2 && ['--notes-file', '-F'].includes(args[0]) ? args[1]
    : args.length === 1 && args[0].startsWith('--notes-file=') ? args[0].slice('--notes-file='.length)
      : undefined;
  // Device paths such as /dev/stdin or CON read the notes from standard input instead.
  return typeof file === 'string' && file.length > 0 && !file.startsWith('-') && isPlainNotesFile(file);
}

// The notes must come from an ordinary file, never standard input or a device. After
// normalizing, refuse rooted paths (/dev/stdin, /./proc/self/fd/0, \\.\CON, \\?\...),
// any `..` segment, and a final segment that is a Windows device name. A relative path
// or a drive-letter path such as E:/notes/beta.md stays allowed.
function isPlainNotesFile(file) {
  const normalized = posix.normalize(file.replace(/\\/g, '/'));
  if (normalized.startsWith('/')) return false;
  const segments = normalized.split('/');
  if (segments.includes('..')) return false;
  return !/^(?:con|conin\$|conout\$|nul|aux|prn|com\d|lpt\d)(?:\.|$)/i.test(segments.at(-1) ?? '');
}

const draftReleases = new Map();

// Fails closed: any gh error, timeout, or non-draft answer blocks the upload. It always
// runs gh from PATH, never the program the command names, which could be a wrapper.
function isDraftRelease(tag, cwd) {
  const key = `${cwd}\n${tag}`;
  if (!draftReleases.has(key)) {
    // Tests point this at a stub so they need no network access.
    const override = process.env.CLAUDE_GUARD_GH_COMMAND;
    const [command, ...prefix] = override ? JSON.parse(override) : ['gh'];
    const result = spawnSync(command, [...prefix, 'release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    });
    draftReleases.set(key, result.status === 0 && result.stdout.trim() === 'true');
  }
  return draftReleases.get(key);
}

// REST paths for releases, release assets, refs, and tag objects.
const releaseOrRefPath = /(?:^|\/)(?:releases|git\/(?:refs|tags))(?:[/?#]|$)/i;
// GraphQL mutation fields that change refs or releases. Other mutations, such as
// resolveReviewThread, stay allowed even when their text mentions releases.
// GraphQL ignores commas, so they may sit between the field name and its arguments.
const releaseOrRefMutation = /\b(?:createRef|updateRefs?|deleteRef|\w+Release\w*)(?:[\s,]|#[^\n]*(?:\n|$))*\(/;
const apiMessage = 'Mutating gh api calls on releases, tags, or refs are blocked. Publish through release.yml.';

// Shell expansion outside single quotes, or PowerShell splatting, makes a word unknown.
function isDynamicWord(raw) {
  return /[$`]/.test(raw.replace(/'[^']*'/g, '')) || raw.startsWith('@');
}

// Parses `gh api` like pflag, including combined short flags such as -iXDELETE, and
// blocks only mutations whose release or ref target is known or cannot be determined.
function blockedGitHubApi(words, top, context) {
  const args = words.slice(1);
  const raw = words.raw.slice(1);
  const valueShort = 'XHfFqtp';
  const valueLong = ['--method', '--header', '--field', '--raw-field', '--input', '--jq', '--template',
    '--preview', '--hostname', '--cache'];
  const switchLong = ['--include', '--paginate', '--silent', '--slurp', '--verbose'];
  // Unquoted `{owner}` placeholders or subexpressions split the command, so its later
  // words are unknown. Fall back to the whole command text with quotes removed.
  // A split call is allowed only as a plain read: any method or field flag anywhere in
  // the command fails closed, because expansions can hide the real path or query.
  if (['(', '{'].includes(words.terminator)) {
    return /(?:^|\s)-(?:[a-zA-Z]*[XfF]|-method|-field|-raw-field|-input)/.test(context.text)
      || /releases|git\/(?:refs|tags)|mutation/i.test(context.text.replace(/['"]/g, '')) ? apiMessage : undefined;
  }
  let unknown = false;
  let method;
  let methodDynamic = false;
  let body = false;
  let queryUnknown = false;
  const queries = [];
  const positional = [];
  const take = (flag, value, index) => {
    if (flag === 'X' || flag === '--method') {
      method = value;
      methodDynamic ||= isDynamicWord(raw[index]);
    } else if (['f', 'F', '--field', '--raw-field'].includes(flag)) {
      body = true;
      if (/^query=/.test(value)) {
        queries.push(value.slice('query='.length));
        // gh reads `-F key=@file` from a file, so its query text is unknown.
        queryUnknown ||= isDynamicWord(raw[index]) || raw[index].includes('\\')
          || (['F', '--field'].includes(flag) && value.startsWith('query=@'));
      }
    } else if (flag === '--input') {
      body = true;
      queryUnknown = true;
    }
  };
  for (let index = top + 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      positional.push(...args.slice(index + 1).map((_, offset) => index + 1 + offset));
      break;
    }
    if (arg.startsWith('--')) {
      const [name, ...inline] = arg.split('=');
      if (switchLong.includes(name)) continue;
      if (!valueLong.includes(name)) {
        unknown = true;
        continue;
      }
      if (inline.length) take(name, inline.join('='), index);
      else take(name, args[++index] ?? '', index);
    } else if (arg.length > 1 && arg.startsWith('-')) {
      for (let char = 1; char < arg.length; char++) {
        if (arg[char] === 'i') continue;
        if (!valueShort.includes(arg[char])) {
          unknown = true;
          break;
        }
        const inline = arg.slice(char + 1).replace(/^=/, '');
        if (inline) take(arg[char], inline, index);
        else take(arg[char], args[++index] ?? '', index);
        break;
      }
    } else {
      positional.push(index);
    }
  }
  method = method === undefined ? (body ? 'POST' : 'GET') : method.toUpperCase();
  if (!unknown && !methodDynamic && ['GET', 'HEAD'].includes(method)) return;

  // Backslashes mean different things in Bash and PowerShell, so the path is unknown.
  if (unknown || positional.length !== 1 || isDynamicWord(raw[positional[0]])
    || raw[positional[0]].includes('\\')) return apiMessage;
  let endpoint;
  try {
    endpoint = decodeURIComponent(args[positional[0]]);
  } catch {
    return apiMessage;
  }
  endpoint = endpoint.replace(/\\/g, '/').replace(/\/(?:\.\/)+/g, '/').replace(/\/{2,}/g, '/');
  // Any URL or path whose final path segment is graphql reaches the GraphQL API.
  if (/(?:^|\/)graphql\/?$/i.test(endpoint.replace(/[?#].*$/, ''))) {
    if (queryUnknown || queries.some((query) => /\bmutation\b/.test(query) && releaseOrRefMutation.test(query))) {
      return apiMessage;
    }
    return;
  }
  if (releaseOrRefPath.test(endpoint)) return apiMessage;
}

function blockedGitHubOperation(words, cwd, context, changedBefore) {
  const args = words.slice(1);
  const top = ghCommandIndex(args, 0);
  const subcommand = ghCommandIndex(args, top + 1);
  if (args[top] === 'alias' && ['set', 'import'].includes(args[subcommand])) {
    return 'GitHub CLI aliases can hide release changes. Run the full gh command instead.';
  }
  if (args[top] === 'api') return blockedGitHubApi(words, top, context);
  // `gh repo set-default` changes which repository later gh commands target.
  // Only the bare read-only form is exempt: a later --view=false would re-enable writing.
  if (args[top] === 'repo' && args[subcommand] === 'set-default'
    && !(args.length === subcommand + 2 && ['-v', '--view'].includes(args[subcommand + 1]))) {
    context.configChanged = true;
  }
  if (args[top] !== 'release') return;
  const operation = args[subcommand];
  if (!['create', 'new', 'upload', 'delete', 'delete-asset', 'edit'].includes(operation)) return;
  if (context.environment) return environmentMessage;
  // A remote or default-repository change earlier in the same command can redirect
  // the release command to another repository.
  if (context.configChanged) {
    return 'Run release commands as their own command after changing Git config, remotes, or the gh default repository.';
  }
  // Release commands always target the repository of the current checkout, so they take
  // no global flags such as --repo or -R before the subcommand.
  if (!isPlainReleaseCommand(words, context, changedBefore) || top !== 0 || subcommand !== 1
    || !['create', 'new', 'upload', 'edit'].includes(operation)
    || !(operation === 'edit'
      ? allowsReleaseNotesEdit(args.slice(subcommand + 1))
      : allowsGitHubRelease(operation, args.slice(subcommand + 1)))) {
    return releaseMessage;
  }
  if (operation === 'upload' && !isDraftRelease(args[subcommand + 1], cwd)) {
    return 'Assets can only be added to an existing draft release. gh release view <tag> must report a draft.';
  }
}

function commandName(program) {
  return program.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, '');
}

function blockedOperation(words, cwd, context) {
  const [program, ...args] = words;
  const executable = commandName(program);
  const changedBefore = context.changed;
  if (['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location', 'popd', 'pop-location']
    .includes(executable)) {
    context.changed = true;
    return;
  }
  if (executable === 'gh') return blockedGitHubOperation(words, cwd, context, changedBefore);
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
  // Aliases and included config can run any Git command under another name.
  const aliasKey = /^(?:--config-env=)?(?:alias|include|includeif)\./i;
  if (globalArgs.some((arg) => aliasKey.test(arg))) {
    return 'Git aliases can hide protected operations. Run the full git command instead.';
  }
  if (operation === 'config' && operands.some((arg) => aliasKey.test(arg))
    && !operands.some((arg) => ['--get', '--get-all', '--get-regexp', '-l', '--list', 'get', 'list'].includes(arg))) {
    return 'Git aliases can hide protected operations. Run the full git command instead.';
  }
  if (globalArgs.includes('-C') || operation === 'switch'
    || (operation === 'checkout' && operands[0] !== '--')) {
    context.changed = true;
  }
  // The hook reads Git config before the shell runs, so an earlier config write in the
  // same command makes that read stale. Only explicit reads leave config unchanged.
  if ((operation === 'config' && !isConfigRead(operands))
    || (operation === 'remote' && isRemoteWrite(operands))) {
    context.configChanged = true;
  }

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

  if (operation === 'tag' && !isTagListing(operands)) {
    // A blob or tree ID also has 40 hex digits; a release tag must point at a commit.
    const target = operands.find((arg, index) => fullSha.test(arg) && operands[index - 1] !== '-m');
    if (!isPlainReleaseCommand(words, context, changedBefore) || !isAnnotatedReleaseTag(operands)
      || readRef('cat-file', '-t', target) !== 'commit') {
      return 'Git tag changes require git tag -a <release-tag> <40-hex-commit> -m <message>.';
    }
    return;
  }
  if (operation !== 'push' && operation !== 'reset') return;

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
      if (changedBefore) {
        return 'Run git push as its own command after changing branches or directories.';
      }
      if (context.environment) return environmentMessage;
      if (context.configChanged) {
        return 'Run the release tag push as its own command after changing Git config.';
      }
      if (!isPlainReleaseCommand(words, context, changedBefore)) return tagPushMessage;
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
    if (changedBefore && (implicit || destinations.some((ref) => !ref))) {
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
  } else if (changedBefore) {
    return 'Run git reset --hard as its own command after changing branches or directories.';
  } else if (isTrunk(readRef('symbolic-ref', '--quiet', '--short', 'HEAD'))) {
    return 'Hard resets on trunk are blocked.';
  }
}

// Inline assignments, PowerShell's env: drive, .NET environment calls, and commands that
// set or load variables all count as environment changes.
const environmentProgram = /^(?:\$\{?)?env:|^\[environment\]/i;
const environmentCommands = ['export', 'declare', 'typeset', 'readonly', 'local', 'set', 'setx', 'unset',
  'source', '.', 'set-item', 'si', 'new-item', 'ni', 'remove-item', 'clear-item'];

function findBlockedOperation(command, cwd, context) {
  for (const tokens of shellCommands(command, context.mode)) {
    let start = 0;
    while (start < tokens.length) {
      const token = tokens[start];
      if (!/^[A-Za-z_]\w*=/.test(token) && token !== '--'
        && !['env', 'sudo', 'command', 'exec', 'builtin', 'nohup', 'time'].includes(commandName(token))) break;
      start++;
    }
    const words = Object.assign(tokens.slice(start), {
      raw: tokens.raw.slice(start),
      terminator: tokens.terminator,
    });
    // Only assignment positions count, so note text that mentions GIT_DIR does not.
    if (tokens.slice(0, start).some((token) => /^[A-Za-z_]\w*=/.test(token))
      || (words.length && (environmentCommands.includes(commandName(words[0]))
        || environmentProgram.test(words[0])))) {
      context.environment = true;
    }
    if (!words.length) continue;

    const [program, ...args] = words;
    const executable = commandName(program);
    let script;
    if (executable === 'bash' || executable === 'sh') {
      const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
      if (flag !== -1) script = args[flag + 1];
    } else {
      let nestedArgs;
      if (executable === 'cmd') {
        const flag = args.findIndex((arg) => arg.toLowerCase() === '/c');
        if (flag !== -1) nestedArgs = args.slice(flag + 1);
      } else if (executable === 'powershell' || executable === 'pwsh') {
        const flag = args.findIndex((arg) => /^-(?:c|command)$/i.test(arg));
        if (flag !== -1) nestedArgs = args.slice(flag + 1);
      } else if (['eval', 'iex', 'invoke-expression'].includes(executable)) {
        nestedArgs = args.filter((arg) => !/^-command$/i.test(arg));
      }
      if (nestedArgs?.length) script = nestedArgs.join(' ');
    }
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

function findBlockedCommand(command, cwd) {
  for (const mode of ['bash', 'pwsh']) {
    const message = findBlockedOperation(command, cwd, { changed: false, mode, text: command });
    if (message) return message;
  }
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const command = input.tool_input?.command;
  if (typeof command === 'string') {
    const message = findBlockedCommand(command, input.cwd);
    if (message) {
      console.error(message);
      process.exitCode = 2;
    }
  }
} catch {
  console.error('Claude Code Git guard could not read the hook input.');
  process.exitCode = 2;
}
