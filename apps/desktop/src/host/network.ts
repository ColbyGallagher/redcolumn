// Whether others on the network can use this computer's server, and the step that lets them (plan
// 4.8, 6.2 step 4). The server listens on this computer only until the person has chosen to let
// others in and Windows Firewall has the rule for it: listening before that makes Windows ask by
// itself, and can leave rules that block. No Electron imports, so it runs under node --test.
import type { HostOthers } from './bridge';
import type { HostConfig } from './config';
import { rightRule, RULE_NAME, type AllowOutcome, type Firewall, type FirewallState, type FirewallTarget } from './firewall';
import type { HostPhase } from './lifecycle';

/**
 * A look at the firewall takes seconds, and the page asks whenever hosting changes. Kept briefly, so
 * that coming back to the window sees a network that was changed meanwhile.
 */
const LOOK_KEPT_MS = 3_000;

/** What the page is told: no path and no rule text. */
export interface HostNetworkView {
  /** The server is running and others on the network are told where it is. */
  listening: boolean;
  /** The person chose to let others in. */
  chosen: boolean;
  /** Another device has signed in at some time. */
  deviceSeen: boolean;
  rule: FirewallState['rule'] | 'unknown';
  blocked: boolean;
  publicNetwork: boolean;
  policy: boolean;
}

export interface AllowAnswer {
  result: AllowOutcome | 'busy';
  network: HostNetworkView;
}

/** `not_applied`: the choice is saved, but the server could not be started again. */
export type OnlyOutcome = 'done' | 'busy' | 'not_saved' | 'not_applied';

export interface OnlyAnswer {
  result: OnlyOutcome;
  network: HostNetworkView;
}

export interface HostNetworkOptions {
  firewall: Firewall;
  /** The program the server runs as. */
  program: string;
  config: () => Promise<HostConfig | null>;
  updateConfig: (change: (config: HostConfig) => HostConfig) => Promise<unknown>;
  state: () => { phase: HostPhase; elsewhere?: boolean };
  onChange: (listener: () => void) => unknown;
  /** Whether the running server gives its address to other computers. */
  listening: () => boolean;
  /** Stops and starts hosting where needed, so that the server listens on the network or not, as said. */
  restart: (listen: boolean) => Promise<void>;
  /** Hosted data is being restored or moved: who may connect is not changed meanwhile. */
  busy?: () => boolean;
  /** A look at the firewall changed what others() says. */
  looked?: () => void;
  now?: () => number;
  log?: (event: string) => void;
}

const running = (phase: HostPhase) => phase === 'running' || phase === 'backing-up';
/** No server, or one on its way down: the next one to start reads the choice. */
const down = (phase: HostPhase) => phase === 'stopping' || phase === 'stopped' || phase === 'failed' || phase === 'not-set-up';

export function createHostNetwork(options: HostNetworkOptions) {
  const { firewall, program, now = Date.now, log } = options;
  let looked: { at: number; port: number; state: Promise<FirewallState | null> } | undefined;
  const look = (target: FirewallTarget) => {
    if (!looked || looked.port !== target.port || now() - looked.at >= LOOK_KEPT_MS) {
      looked = { at: now(), port: target.port, state: firewall.read(target).catch(() => null) };
    }
    return looked.state;
  };

  let noted = false;
  let last: HostNetworkView | undefined;
  let lastPhase: HostPhase | undefined;
  options.onChange(() => {
    // Looked at as hosting comes up, so that the notification area knows without the window.
    const { phase } = options.state();
    const cameUp = running(phase) && !(lastPhase && running(lastPhase));
    lastPhase = phase;
    if (cameUp) void view();
    if (noted || !options.state().elsewhere) return;
    noted = true;
    void options.updateConfig((config) => ({ ...config, deviceConnected: true })).catch(() => {
      noted = false;
      log?.('setting_not_saved');
    });
  });

  /**
   * How things stand for someone who wants others in, as far as it is known. A look that failed says
   * nothing against an open server.
   */
  const others = (): HostOthers | undefined => {
    if (!options.listening()) return 'local';
    if (!last) return undefined;
    if (last.publicNetwork || last.policy || (last.rule !== 'unknown' && (last.rule !== 'ok' || last.blocked))) return 'shut';
    if (last.deviceSeen || options.state().elsewhere) return 'nobody';
    return last.rule === 'unknown' ? 'unsure' : 'waiting';
  };
  let said: HostOthers | undefined;

  let views = 0;
  let newest = 0;
  const view = async (): Promise<HostNetworkView> => {
    const turn = ++views;
    const config = await options.config().catch(() => null);
    const state = config ? await look({ port: config.port, program }) : null;
    // Begun before what is known now was found: a slow answer does not undo a later one.
    if (turn < newest) return last!;
    newest = turn;
    last = {
      listening: running(options.state().phase) && options.listening(),
      chosen: config?.allowNetwork === true,
      deviceSeen: config?.deviceConnected === true || options.state().elsewhere === true,
      rule: state?.rule ?? (config ? 'unknown' : 'none'),
      blocked: state?.blocked ?? false,
      publicNetwork: state?.publicNetwork ?? false,
      policy: state?.policy ?? false,
    };
    const now = others();
    if (now !== said) {
      said = now;
      options.looked?.();
    }
    return last;
  };

  const letIn = async (): Promise<AllowOutcome> => {
    const config = await options.config().catch(() => null);
    if (!config) return 'failed';
    const result = await firewall.allow({ port: config.port, program }).catch(() => 'failed' as const);
    looked = undefined;
    if (result !== 'allowed') return result;
    try {
      await options.updateConfig((c) => ({ ...c, allowNetwork: true }));
    } catch {
      log?.('setting_not_saved');
      return 'failed';
    }
    // A server that is still starting may have been told already not to listen.
    if (!down(options.state().phase) && !options.listening()) await options.restart(true).catch(() => log?.('restart_failed'));
    return result;
  };

  const shut = async (): Promise<OnlyOutcome> => {
    try {
      await options.updateConfig(({ allowNetwork: _, ...config }) => config);
    } catch (err) {
      if ((err as { code?: unknown }).code === 'busy') return 'busy';
      log?.('setting_not_saved');
      return 'not_saved';
    }
    looked = undefined;
    if (down(options.state().phase)) return 'done';
    try {
      await options.restart(false);
    } catch {
      log?.('restart_failed');
      return 'not_applied';
    }
    // Stopped by the person meanwhile is done too.
    const { phase } = options.state();
    return options.listening() && phase !== 'stopping' && phase !== 'stopped' ? 'not_applied' : 'done';
  };

  let allowing: Promise<AllowOutcome> | undefined;
  let shutting: Promise<OnlyOutcome> | undefined;
  return {
    view,
    others,
    /**
     * "Only this computer". Nothing is asked of Windows: the rule may stay, as nothing listens on the
     * network, and then letting others in again asks nothing either.
     */
    async onlyThisComputer(): Promise<OnlyAnswer> {
      // What Windows answers would undo the choice.
      if (allowing || options.busy?.()) return { result: 'busy', network: await view() };
      shutting ??= shut().finally(() => (shutting = undefined));
      const result = await shutting;
      return { result, network: await view() };
    },
    /** "Allow on this network". A second press while Windows is asking waits for the first. */
    async allow(): Promise<AllowAnswer> {
      // Before Windows is asked: a rule made now could not be followed by saving the choice.
      if (options.busy?.()) return { result: 'busy', network: await view() };
      // Not an await where there is nothing to wait for: the press is taken at once.
      if (shutting) await shutting;
      allowing ??= letIn().finally(() => (allowing = undefined));
      const result = await allowing;
      return { result, network: await view() };
    },
    /** Asked as the server starts: whether it may listen on the network. */
    async listenAllowed(): Promise<boolean> {
      const config = await options.config().catch(() => null);
      if (config?.allowNetwork !== true) return false;
      looked = undefined;
      const state = await look({ port: config.port, program });
      return rightRule(state) && !state!.publicNetwork;
    },
    /** What someone who looks after computers needs to know, as text to copy; `null` before setup. */
    async details(t: (english: string) => string, download: string): Promise<string | null> {
      const config = await options.config().catch(() => null);
      if (!config) return null;
      return [
        t('redcolumn hosting on this computer: details for IT'),
        '',
        `${t('Program:')} ${program}`,
        `${t('Port:')} TCP ${config.port}`,
        `${t('Windows Firewall rule:')} ${RULE_NAME} (${t('incoming')})`,
        `${t('Network profiles:')} Domain, Private`,
        t('The rule is accepted when it has exactly this name, program and port, allows incoming connections, and covers the network this computer is on.'),
        t('People connect from the local network. Hosted projects are kept on this computer and are not sent to an outside service.'),
        `${t('The database program (PostgreSQL) is downloaded from:')} ${download}`,
        t('Managed policy names that matter here: DisabledFeatures (server.host takes hosting away), AllowedServers (which servers redcolumn may connect to), DisableAutoUpdate.'),
      ].join('\r\n');
    },
  };
}
export type HostNetwork = ReturnType<typeof createHostNetwork>;
