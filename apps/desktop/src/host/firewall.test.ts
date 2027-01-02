// The firewall commands, with a stand-in for PowerShell. Where there is a real one (Windows), the
// commands are also run with every firewall cmdlet replaced by a function that only says what it was
// asked, and with no module allowed to load: nothing here can read or change a firewall, and nothing
// asks Windows for more rights.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTarget, createFirewall, elevateScript, encodeCommand, powershellPath, PROGRAM_BYTES_LIMIT, readScript, ruleScript, type FirewallTarget } from './firewall';
import { runProcess, type Run, type RunResult } from './run';

const PROGRAM = 'C:\\Users\\Sam Example\\AppData\\Local\\Programs\\redcolumn\\resources\\assistant\\node.exe';
const TARGET: FirewallTarget = { port: 47321, program: PROGRAM };

const decode = (base64: string) => Buffer.from(base64, 'base64').toString('utf16le');
/** The values a script decodes before using them. */
const carried = (script: string) => [...script.matchAll(/FromBase64String\('([A-Za-z0-9+/=]*)'\)/g)].map((m) => Buffer.from(m[1]!, 'base64').toString('utf8'));
/** The command `elevateScript` hands to the elevated PowerShell. */
const elevated = (script: string) => decode(/-EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(script)![1]!);

type Answer = Partial<RunResult> | 'throws';
function fake(...answers: Answer[]) {
  const calls: { file: string; args: string[]; script: string; timeoutMs: number }[] = [];
  const run: Run = async (file, args, { timeoutMs }) => {
    calls.push({ file, args, script: decode(args.at(-1)!), timeoutMs });
    const answer = answers.shift() ?? { code: 1 };
    if (answer === 'throws') throw new Error('not found');
    return { code: 0, stdout: '', stderr: '', ...answer };
  };
  return { calls, firewall: createFirewall({ run, env: { SystemRoot: 'D:\\Win' } }) };
}
const says = (rule: string, blocked = false, publicNetwork = false, policy = false): Answer => {
  const yes = (v: boolean) => (v ? 'True' : 'False');
  return { code: 0, stdout: `${rule}|${yes(blocked)}|${yes(publicNetwork)}|${yes(policy)}\r\n` };
};

test('PowerShell is run by its whole path in System32, with the command encoded', async () => {
  const { calls, firewall } = fake(says('none'));
  await firewall.read(TARGET);
  assert.equal(calls[0]!.file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(calls[0]!.args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.equal(calls[0]!.args.at(-1), encodeCommand(readScript(TARGET)));
  assert.equal(powershellPath({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

test('the port and the program are carried as data, never as part of the command', () => {
  // A name Windows allows that would be code if it were pasted into the command.
  const hostile = { port: 47322, program: "C:\\Users\\x';Remove-Item x\\ -Recurse;$(calc)`\\assistant\\node.exe" };
  for (const script of [readScript(hostile), ruleScript(hostile)]) {
    assert.deepEqual(carried(script), [hostile.program, '47322']);
    assert.ok(!script.includes('calc'), 'the path is not in the text');
    assert.ok(!script.includes('47322'));
  }
  assert.equal(elevated(elevateScript(hostile)), ruleScript(hostile));
});

test('the elevated command adds one rule for this program and port on Domain and Private, and takes this program’s block rules away', () => {
  const script = ruleScript(TARGET);
  assert.match(script, /^New-NetFirewallRule -DisplayName 'redcolumn host' -Direction Inbound -Action Allow -Protocol TCP -LocalPort \$port -Program \$program -Profile Domain,Private \| Out-Null$/m);
  assert.match(script, /ExpandEnvironmentVariables\(\$_\.Program\) -eq \$program \} \| Get-NetFirewallRule \| Where-Object \{ .*-eq 'Inbound' -and .*-eq 'Block' \}/);
  assert.match(script, /^\$env:PSModulePath = "\$PSHOME\\Modules"$/m, 'no module of the user’s is loaded');
  // Nothing sets the network's profile or switches the firewall off.
  assert.ok(!/Set-Net|Public/.test(script));
  const ask = elevateScript(TARGET);
  assert.match(ask, /^\$start\.FileName = "\$PSHOME\\powershell\.exe"$/m);
  assert.match(ask, /^\$start\.Verb = 'runas'$/m);
  assert.ok(!/-File|\.ps1/.test(ask + script), 'no script on disk');
  // Windows limits a command line to 32767 characters.
  assert.ok(encodeCommand(ask).length < 30_000, String(encodeCommand(ask).length));
});

test('a port or a program that is not one of ours is refused before anything is run', async () => {
  for (const port of [0, 80, 1023, 65_536, 47321.5, Number.NaN, '47321' as unknown as number]) assert.throws(() => checkTarget({ port, program: PROGRAM }), String(port));
  for (const program of [
    '',
    'node.exe',
    '\\\\server\\share\\node.exe',
    'C:\\a\\..\\node.exe',
    'C:\\a\\*\\node.exe',
    'C:\\a?\\node.exe',
    'C:\\a"\\node.exe',
    'C:\\a\nb\\node.exe',
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\a\\node.exe.bat',
    `C:\\${'a'.repeat(1000)}\\node.exe`,
    'C:/a/node.exe',
  ]) assert.throws(() => checkTarget({ port: 47321, program }), JSON.stringify(program));
  const { calls, firewall } = fake();
  await assert.rejects(firewall.allow({ port: 47321, program: 'node.exe' }));
  await assert.rejects(firewall.read({ port: 1, program: PROGRAM }));
  assert.equal(calls.length, 0);
});

test('what Windows says is read back, and anything else is not an answer', async () => {
  assert.deepEqual(await fake(says('stale', true, false, true)).firewall.read(TARGET), { rule: 'stale', blocked: true, publicNetwork: false, policy: true });
  for (const answer of [{ code: 1 }, { code: 0, stdout: 'ok|yes|no|no' }, { code: null }, 'throws'] as Answer[]) assert.equal(await fake(answer).firewall.read(TARGET), null);
});

test('allow: every answer Windows can give', async () => {
  const none = says('none');
  const cases: [Answer[], string, number][] = [
    // Read, ask, read back.
    [[none, { code: 0 }, says('ok')], 'allowed', 3],
    [[says('stale'), { code: 0 }, says('ok')], 'allowed', 3],
    [[says('ok', true), { code: 0 }, says('ok')], 'allowed', 3],
    // Nothing to do, so no prompt.
    [[says('ok')], 'allowed', 1],
    // Never asked for on a Public network or where policy would ignore it.
    [[says('none', false, true)], 'public_network', 1],
    [[says('ok', false, true)], 'public_network', 1],
    [[says('none', false, false, true)], 'policy', 1],
    [[{ code: 1 }], 'failed', 1],
    [[none, { code: 20 }], 'refused', 2],
    [[none, { code: 21 }], 'needs_admin', 2],
    [[none, { code: 22 }], 'elevation_blocked', 2],
    [[none, { code: null }], 'timeout', 2],
    [[none, { code: 3 }], 'failed', 2],
    [[none, 'throws'], 'failed', 2],
    // It said it worked, but the rule is not there.
    [[none, { code: 0 }, none], 'failed', 3],
    [[none, { code: 0 }, says('ok', false, false, true)], 'policy', 3],
    [[none, { code: 0 }, says('ok', true)], 'failed', 3],
  ];
  for (const [answers, outcome, runs] of cases) {
    const { calls, firewall } = fake(...answers);
    assert.equal(await firewall.allow(TARGET), outcome, JSON.stringify(answers));
    assert.equal(calls.length, runs, outcome);
    if (runs > 1) {
      assert.equal(calls[1]!.script, elevateScript(TARGET));
      assert.equal(calls[1]!.timeoutMs, 180_000);
    }
  }
});

// Stands in for every cmdlet the commands use. What it says is set by these variables:
// RC_RULE and RC_BLOCK are the named rule and the program's block rule, empty for none, as
// `Enabled;Direction;Action;Profile;PolicyStoreSourceType`; RC_NET the networks; RC_LOCAL and
// RC_INBOUND the profile's AllowLocalFirewallRules and AllowInboundRules.
// The two modules that have nothing to do with a firewall, then no other: not even by accident.
const STUBS = `Import-Module Microsoft.PowerShell.Utility, Microsoft.PowerShell.Management
$PSModuleAutoLoadingPreference = 'None'
function Say { Add-Content -LiteralPath $env:RC_LOG -Value ($args -join ' ') }
function Rule($text) { $v = $text -split ';'; [pscustomobject]@{ Enabled = $v[0]; Direction = $v[1]; Action = $v[2]; Profile = $v[3]; PolicyStoreSourceType = $v[4] } }
function Get-NetFirewallApplicationFilter { param($PolicyStore, [Parameter(ValueFromPipeline)]$InputObject) process {
  if ($InputObject) { [pscustomobject]@{ Program = $env:RC_PROGRAM } } else { [pscustomobject]@{ Program = $null; Name = 'no program' }; [pscustomobject]@{ Program = $env:RC_PROGRAM.ToLower(); Name = 'block' }; [pscustomobject]@{ Program = 'C:\\other\\node.exe'; Name = 'other' } } } }
function Get-NetFirewallRule { param($PolicyStore, $DisplayName, [Parameter(ValueFromPipeline)]$InputObject) process {
  if ($DisplayName) { Say 'by name' $DisplayName; if ($env:RC_RULE) { Rule $env:RC_RULE } }
  elseif ($InputObject) { Say 'rules of' $InputObject.Name; if ($env:RC_BLOCK -and $InputObject.Name -eq 'block') { Rule $env:RC_BLOCK } } } }
function Get-NetFirewallPortFilter { param([Parameter(ValueFromPipeline)]$InputObject) process { [pscustomobject]@{ Protocol = 'TCP'; LocalPort = $env:RC_PORT } } }
function Get-NetConnectionProfile { param($ErrorAction) foreach ($n in $env:RC_NET -split ',') { [pscustomobject]@{ NetworkCategory = $n } } }
function Get-NetFirewallProfile { param($PolicyStore, $Name) Say 'profiles' ($Name -join ','); [pscustomobject]@{ AllowLocalFirewallRules = $env:RC_LOCAL; AllowInboundRules = $env:RC_INBOUND } }
function Remove-NetFirewallRule { param([Parameter(ValueFromPipeline)]$InputObject) process { Say 'remove' $InputObject.Action } }
function New-NetFirewallRule { param($DisplayName, $Direction, $Action, $Protocol, $LocalPort, $Program, $Profile) Say 'new' $DisplayName $Direction $Action $Protocol $LocalPort $Program ($Profile -join ',') }
`;

type Machine = { rule?: string; block?: string; net?: string; local?: string; inbound?: string; port?: number };
const OUR_RULE = 'True;Inbound;Allow;Domain, Private;Local';
const IT_RULE = 'True;Inbound;Allow;Domain, Private;GroupPolicy';
const BLOCK = 'True;Inbound;Block;Any;Local';

test('PowerShell understands the commands, with every firewall cmdlet stood in for', { skip: process.platform !== 'win32' && 'Windows PowerShell' }, async () => {
  const { readFile, rm } = await import('node:fs/promises');
  const path = await import('node:path');
  const { makeTempDir, removeTempDir } = await import('../safe');
  const dir = makeTempDir('rc-firewall-');
  const log = path.join(dir, 'log.txt');
  const target = { port: 47321, program: "C:\\Users\\O'Brien [1] $x\\assistant\\node.exe" };
  const real = async (script: string, { rule = OUR_RULE, block = '', net = 'Private,Public', local = 'NotConfigured', inbound = 'True', port = target.port }: Machine = {}) => {
    await rm(log, { force: true });
    // Run as the app runs it, with the stand-ins put before it.
    const result = await runProcess(powershellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(STUBS + script)], {
      env: { ...process.env, RC_LOG: log, RC_RULE: rule, RC_BLOCK: block, RC_NET: net, RC_LOCAL: local, RC_INBOUND: inbound, RC_PORT: String(port), RC_PROGRAM: target.program },
      timeoutMs: 60_000,
    });
    return { code: result.code, out: result.stdout.trim(), log: (await readFile(log, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean), error: result.stderr };
  };
  try {
    const ok = await real(readScript(target));
    assert.equal(ok.out, 'ok|False|False|False', ok.error);
    assert.deepEqual(ok.log, ['profiles Private', 'rules of block', 'by name redcolumn host']);
    // rule|blocked|public|policy
    const cases: [string, Machine, string][] = [
      ['a block rule', { block: BLOCK }, 'ok|True|False|False'],
      ['no rule', { rule: '' }, 'none|False|False|False'],
      ['for any network', { rule: 'True;Inbound;Allow;Any;Local' }, 'stale|False|False|False'],
      ['for one profile, made here', { rule: 'True;Inbound;Allow;Private;Local' }, 'stale|False|False|False'],
      ['for another port', { port: 47322 }, 'stale|False|False|False'],
      ['switched off', { rule: 'False;Inbound;Allow;Domain, Private;Local' }, 'stale|False|False|False'],
      ['outgoing', { rule: 'True;Outbound;Allow;Domain, Private;Local' }, 'stale|False|False|False'],
      ['a block of that name', { rule: 'True;Inbound;Block;Domain, Private;Local' }, 'stale|False|False|False'],
      // Public only where every network is.
      ['public', { net: 'Public,Public' }, 'ok|False|True|False'],
      // Policy.
      ['nothing is let in', { inbound: 'False' }, 'ok|False|False|True'],
      ['nothing is let in, with a rule from IT', { inbound: 'False', rule: IT_RULE }, 'ok|False|False|True'],
      ['rules made here are not used', { local: 'False' }, 'ok|False|False|True'],
      ['rules made here are not used, and IT brought one', { local: 'False', rule: IT_RULE }, 'ok|False|False|False'],
      ['the same, with an old block made here', { local: 'False', rule: IT_RULE, block: BLOCK }, 'ok|False|False|False'],
      ['IT’s rule for the profile in use', { local: 'False', net: 'DomainAuthenticated', rule: 'True;Inbound;Allow;Domain;GroupPolicy' }, 'ok|False|False|False'],
      ['IT’s rule for another profile', { local: 'False', rule: 'True;Inbound;Allow;Domain;GroupPolicy' }, 'stale|False|False|True'],
      ['IT’s rule for one of two profiles in use', { net: 'DomainAuthenticated,Private', rule: 'True;Inbound;Allow;Domain;GroupPolicy' }, 'stale|False|False|False'],
      ['IT’s rule for every profile', { local: 'False', rule: 'True;Inbound;Allow;Any;GroupPolicy' }, 'ok|False|False|False'],
      ['a block from IT', { block: 'True;Inbound;Block;Any;GroupPolicy' }, 'ok|True|False|True'],
      ['a block on public networks only', { block: 'True;Inbound;Block;Public;Local' }, 'ok|False|False|False'],
      ['a block on public and private', { block: 'True;Inbound;Block;Private, Public;Local' }, 'ok|True|False|False'],
    ];
    const got: [string, string][] = [];
    for (const [name, machine] of cases) got.push([name, (await real(readScript(target), machine)).out]);
    assert.deepEqual(got, cases.map(([name, , out]) => [name, out]));

    const added = await real(ruleScript(target), { block: BLOCK });
    assert.equal(added.code, 0, added.error);
    // Only this program's block rule, then the old rule of this name, then the new one.
    assert.deepEqual(added.log, ['rules of block', 'remove Block', 'by name redcolumn host', 'remove Allow', `new redcolumn host Inbound Allow TCP 47321 ${target.program} Domain,Private`]);
  } finally {
    removeTempDir(dir);
  }
});

test('a path too long for Windows’ command line is refused, and the longest taken still fits', async () => {
  const at = (bytes: number) => {
    const fill = bytes - Buffer.byteLength('C:\\\\node.exe');
    return `C:\\${'漢'.repeat(Math.floor(fill / 3))}${'a'.repeat(fill % 3)}\\node.exe`;
  };
  const longest = { port: 65_535, program: at(PROGRAM_BYTES_LIMIT) };
  assert.equal(Buffer.byteLength(longest.program), PROGRAM_BYTES_LIMIT);
  const length = encodeCommand(elevateScript(longest)).length;
  assert.ok(length < 30_000 && encodeCommand(readScript(longest)).length < 30_000, String(length));
  // Not so short a limit that real folders are turned away.
  assert.ok(PROGRAM_BYTES_LIMIT >= 600, String(PROGRAM_BYTES_LIMIT));
  assert.throws(() => checkTarget({ port: 65_535, program: at(PROGRAM_BYTES_LIMIT + 1) }));
  const { calls, firewall } = fake();
  await assert.rejects(firewall.allow({ port: 47321, program: at(3000) }));
  assert.equal(calls.length, 0);
});

test('Windows PowerShell can parse the elevating command (parsed only, never run)', { skip: process.platform !== 'win32' && 'Windows PowerShell' }, async () => {
  const script = elevateScript(TARGET);
  const data = Buffer.from(script, 'utf8').toString('base64');
  const parse = `$e = $null
$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}'))
[void][System.Management.Automation.Language.Parser]::ParseInput($t, [ref]$null, [ref]$e)
"errors: $($e.Count) $e"`;
  const result = await runProcess(powershellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(parse)], { timeoutMs: 60_000 });
  assert.equal(result.stdout.trim(), 'errors: 0', result.stderr);
});
