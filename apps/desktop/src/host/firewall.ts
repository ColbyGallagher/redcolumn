// Windows Firewall, for hosting (plan 4.8): reading what is there, without elevation, and the one
// elevated command that adds the rule. No Electron imports, so it runs under node --test.
//
// Every command is fixed text given to PowerShell as -EncodedCommand. The port and the program are
// checked, then carried as base64 and decoded by the command itself, so that neither is ever code.
// No script is written to disk: there is no file another program could change before it is run.
// Module paths are set to PowerShell's own, so that a module in the user's folders is not loaded
// into the elevated process.
import path from 'node:path';
import { runProcess, type Run } from './run';

export const RULE_NAME = 'redcolumn host';
const READ_LIMIT_MS = 30_000;
/** Long enough to read the prompt, or to fetch someone with an administrator's password. */
export const ALLOW_LIMIT_MS = 180_000;
/**
 * The longest program path taken, in UTF-8. The elevated command is carried inside another, each
 * encoded, so a path comes to about nine times its size on the command line, which Windows limits to
 * 32767 characters.
 */
export const PROGRAM_BYTES_LIMIT = 700;

export interface FirewallTarget {
  port: number;
  /** The server's program, as the rule names it. */
  program: string;
}

export interface FirewallState {
  /** `stale`: there is a rule of that name, for another port, program or profile, or switched off. */
  rule: 'ok' | 'none' | 'stale';
  /** A rule blocks the program, and a block beats an allow. */
  blocked: boolean;
  /** Every network this computer is on is set to Public. */
  publicNetwork: boolean;
  /**
   * The organisation's settings stand in the way: nothing is let in, a rule of theirs blocks the
   * program, or rules made on this computer are not used and they brought none that allows it.
   */
  policy: boolean;
}

/**
 * `refused`: the person said no to Windows. `needs_admin`: it asked for an administrator and there
 * was none. `elevation_blocked`: this computer does not let a program ask.
 */
export type AllowOutcome = 'allowed' | 'public_network' | 'policy' | 'refused' | 'needs_admin' | 'elevation_blocked' | 'timeout' | 'failed';

/** Throws for anything that is not a port this app can have chosen and a whole path to a node.exe. */
export function checkTarget({ port, program }: FirewallTarget): FirewallTarget {
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) throw new Error('Not a port hosting uses.');
  // A drive path and nothing clever: no share, no `..`, nothing a path cannot hold.
  if (typeof program !== 'string' || Buffer.byteLength(program) > PROGRAM_BYTES_LIMIT || !/^[A-Za-z]:\\[^\u0000-\u001f"<>|*?:/]+$/.test(program) || program.includes('\\..\\') || !program.toLowerCase().endsWith('\\node.exe'))
    throw new Error('Not the server’s program.');
  return { port, program };
}

export const powershellPath = (env: NodeJS.ProcessEnv = process.env): string => path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export const encodeCommand = (script: string): string => Buffer.from(script, 'utf16le').toString('base64');
const data = (value: string) => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, 'utf8').toString('base64')}'))`;

const PRELUDE = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = "$PSHOME\\Modules"
`;

const values = (target: FirewallTarget) => {
  const { port, program } = checkTarget(target);
  return `$program = ${data(program)}
$port = [int](${data(String(port))})
`;
};

const SAME_PROGRAM = `Where-Object { [Environment]::ExpandEnvironmentVariables($_.Program) -eq $program }`;

/**
 * Prints `rule|blocked|public|policy`.
 *
 * Rules are those in force (ActiveStore). Where policy says that rules made on this computer are not
 * used, they may still be listed there, so what counts then is told apart by where each rule is from.
 * A rule the organisation made may be for only the profiles in use; ours is for Domain and Private.
 * Not seen: a block rule for every program or for a range of ports.
 */
export function readScript(target: FirewallTarget): string {
  return `${PRELUDE}try {
${values(target)}$networks = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { "$($_.NetworkCategory)" })
$public = $networks.Count -gt 0 -and @($networks | Where-Object { $_ -ne 'Public' }).Count -eq 0
$profiles = @($networks | ForEach-Object { if ($_ -eq 'DomainAuthenticated') { 'Domain' } elseif ($_ -eq 'Private') { 'Private' } })
if (-not $profiles.Count) { $profiles = @('Private') }
$settings = @(Get-NetFirewallProfile -PolicyStore ActiveStore -Name $profiles)
$closed = @($settings | Where-Object { "$($_.AllowInboundRules)" -eq 'False' }).Count -gt 0
$noLocal = @($settings | Where-Object { "$($_.AllowLocalFirewallRules)" -eq 'False' }).Count -gt 0
$mine = @(Get-NetFirewallApplicationFilter -PolicyStore ActiveStore | ${SAME_PROGRAM})
$blocks = @()
if ($mine.Count) { $blocks = @($mine | Get-NetFirewallRule | Where-Object { "$($_.Direction)" -eq 'Inbound' -and "$($_.Action)" -eq 'Block' -and "$($_.Enabled)" -eq 'True' -and ("$($_.Profile)" -eq 'Any' -or @("$($_.Profile)" -split ', ' | Where-Object { $profiles -contains $_ }).Count) }) }
$theirs = @($blocks | Where-Object { "$($_.PolicyStoreSourceType)" -ne 'Local' })
if ($noLocal) { $blocks = $theirs }
$blocked = $blocks.Count -gt 0
$named = @(Get-NetFirewallRule -PolicyStore ActiveStore -DisplayName '${RULE_NAME}' -ErrorAction SilentlyContinue)
$rule = 'none'
if ($named.Count) { $rule = 'stale' }
$brought = $false
foreach ($r in $named) {
  if ("$($r.Enabled)" -ne 'True' -or "$($r.Direction)" -ne 'Inbound' -or "$($r.Action)" -ne 'Allow') { continue }
  $ours = "$($r.PolicyStoreSourceType)" -eq 'Local'
  $for = "$($r.Profile)" -split ', '
  if ($ours) { if ("$($r.Profile)" -ne 'Domain, Private') { continue } }
  elseif ("$($r.Profile)" -ne 'Any' -and @($profiles | Where-Object { $for -notcontains $_ }).Count) { continue }
  $at = $r | Get-NetFirewallPortFilter
  $app = $r | Get-NetFirewallApplicationFilter
  if ("$($at.Protocol)" -eq 'TCP' -and "$($at.LocalPort)" -eq "$port" -and [Environment]::ExpandEnvironmentVariables($app.Program) -eq $program) {
    $rule = 'ok'
    if (-not $ours) { $brought = $true }
  }
}
$policy = $closed -or $theirs.Count -gt 0 -or ($noLocal -and -not $brought)
"$rule|$blocked|$public|$policy"
exit 0
} catch { exit 1 }
`;
}

/** What runs elevated: the program's block rules and any old rule of this name go, and one is added. */
export function ruleScript(target: FirewallTarget): string {
  return `${PRELUDE}try {
${values(target)}$blocks = @(Get-NetFirewallApplicationFilter | ${SAME_PROGRAM} | Get-NetFirewallRule | Where-Object { "$($_.Direction)" -eq 'Inbound' -and "$($_.Action)" -eq 'Block' })
if ($blocks.Count) { $blocks | Remove-NetFirewallRule }
Get-NetFirewallRule -DisplayName '${RULE_NAME}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName '${RULE_NAME}' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -Program $program -Profile Domain,Private | Out-Null
exit 0
} catch { exit 3 }
`;
}

const EXIT = { refused: 20, needsAdmin: 21, blocked: 22 } as const;

/** Not elevated: asks Windows to run `ruleScript`, and says how that went. */
export function elevateScript(target: FirewallTarget): string {
  return `${PRELUDE}$admin = @([Security.Principal.WindowsIdentity]::GetCurrent().Claims | Where-Object { $_.Value -eq 'S-1-5-32-544' }).Count -gt 0
try {
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = "$PSHOME\\powershell.exe"
$start.Arguments = '-NoProfile -NonInteractive -EncodedCommand ${encodeCommand(ruleScript(target))}'
$start.Verb = 'runas'
$start.UseShellExecute = $true
$start.WindowStyle = 'Hidden'
$elevated = [Diagnostics.Process]::Start($start)
$elevated.WaitForExit()
exit $elevated.ExitCode
} catch {
$e = $_.Exception
while ($e -and -not ($e -is [ComponentModel.Win32Exception])) { $e = $e.InnerException }
if (-not $admin) { exit ${EXIT.needsAdmin} }
if ($e -and $e.NativeErrorCode -eq 1223) { exit ${EXIT.refused} }
exit ${EXIT.blocked}
}
`;
}

export interface Firewall {
  /** `null` when Windows would not say. */
  read(target: FirewallTarget): Promise<FirewallState | null>;
  /** Adds the rule where one can help, asking the person through Windows. Never on a Public network. */
  allow(target: FirewallTarget): Promise<AllowOutcome>;
}

export const rightRule = (state: FirewallState | null): boolean => !!state && state.rule === 'ok' && !state.blocked && !state.policy;

export function createFirewall(options: { run?: Run; env?: NodeJS.ProcessEnv } = {}): Firewall {
  const { run = runProcess, env = process.env } = options;
  const powershell = (script: string, timeoutMs: number) =>
    run(powershellPath(env), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(script)], { env, timeoutMs });

  const read = async (target: FirewallTarget): Promise<FirewallState | null> => {
    const script = readScript(target);
    const result = await powershell(script, READ_LIMIT_MS).catch(() => null);
    const said = result?.code === 0 ? /^(ok|none|stale)\|(True|False)\|(True|False)\|(True|False)\s*$/m.exec(result.stdout) : null;
    if (!said) return null;
    return { rule: said[1] as FirewallState['rule'], blocked: said[2] === 'True', publicNetwork: said[3] === 'True', policy: said[4] === 'True' };
  };

  return {
    read,
    async allow(target) {
      const script = elevateScript(target);
      const before = await read(target);
      if (!before) return 'failed';
      if (before.publicNetwork) return 'public_network';
      if (before.policy) return 'policy';
      if (rightRule(before)) return 'allowed';
      let code: number | null;
      try {
        ({ code } = await powershell(script, ALLOW_LIMIT_MS));
      } catch {
        return 'failed';
      }
      if (code === EXIT.refused) return 'refused';
      if (code === EXIT.needsAdmin) return 'needs_admin';
      if (code === EXIT.blocked) return 'elevation_blocked';
      // Ended at the time limit. The prompt may still be answered; the next look finds the rule.
      if (code === null) return 'timeout';
      if (code !== 0) return 'failed';
      // Believed only as far as it can be read back.
      const after = await read(target);
      return rightRule(after) ? 'allowed' : after?.policy ? 'policy' : 'failed';
    },
  };
}
