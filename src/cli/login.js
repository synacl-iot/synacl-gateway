// `sgw login` — pair this machine from the terminal, without copying a password:
//
//   sgw login [--api <url>] [--name <name>] [--force] [--allow-other-hosts] [--config <path>]
//
// The platform hands out a device code (ours, a credential: never printed) and a user code
// (the person's, shown as XXXX-XXXX). The person types the user code at <app>/link and
// approves; approving creates a new software gateway in their workspace, and the next poll
// carries that gateway's settings — once. From there this is `init`: the same config.json,
// written the same way, and the same connection check (saveIdentity in init.js).
//
// The broker password arrives in that answer. It is never printed (it joins the redaction net
// at once), which is also why the API must be https:// unless it is on this machine or LAN.
//
// Nothing in the platform's answers is trusted for where it points. The pairing and status calls
// never follow a redirect (a 307 would re-post the device code elsewhere). The link page must be
// https (http only when both it and the API are local), and is flagged when it is not under the
// API's domain. The approved broker must use TLS unless both it and the API are local, and a
// broker or api outside the API's domain is not saved without --allow-other-hosts. After the
// approval, login says which workspace and owner the machine was linked to: whoever saw the
// code could have approved it into their own account.
// Exit codes: 0 paired and connected · 1 denied, expired or not available · 2 usage ·
// 3 the platform or the broker could not be reached · 130 cancelled with Ctrl-C.

/** @typedef {import('../core/types.js').CliIO} CliIO */

import { isIP } from 'node:net';
import { hostname as osHostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { EXIT, GATEWAY_ID_RE, UsageError, checkIdentity, configPathFor, isLocalHost, parseCommandArgs, readConfigFile } from './args.js';
import { createOutput } from './output.js';
import { saveIdentity } from './init.js';
import { createCloudApi } from '../cloud/api.js';
import { version } from '../index.js';

export const DEFAULT_API = 'https://api.synacl.com';
export const NOT_AVAILABLE = 'terminal login is not available on this server yet; use the line from Gateways → Add gateway';
const EXIT_CANCELLED = 130;
const SLOW_DOWN_S = 5;
// The platform is the authority on expiry (it answers `expired`), and an approval in the last
// seconds re-arms the request for 120 s so a polling CLI still collects it. This local limit
// only ends a wait the platform can no longer answer.
const COLLECT_GRACE_S = 150;

const OPTIONS = {
  api: { type: 'string' },
  name: { type: 'string' },
  force: { type: 'boolean' },
  'allow-other-hosts': { type: 'boolean' },
  config: { type: 'string' },
};

export function usage(prog = 'synacl-gateway') {
  return `Usage: ${prog} login [--api <url>] [--name <name>] [--force] [--allow-other-hosts] [--config <path>]

Connects this machine to your Synacl account without copying a password: it shows a code,
you enter it in the Synacl app and approve, and the gateway's settings are saved to
$SYNACL_GATEWAY_HOME/config.json (default ~/.synacl-gateway) and checked against the
broker, exactly as init does. Approving creates a new software gateway in your workspace.

Options:
  --api <url>       the platform API (default ${DEFAULT_API}, or $SYNACL_API)
  --name <name>     the name to suggest for the new gateway (default: this machine's
                    host name); you can change it when you approve
  --force           pair as a new gateway even though this machine is already set up as one
  --allow-other-hosts
                    save the answer even when its broker or api is not under the domain
                    of the --api address (a self-hosted platform spread over domains);
                    without it, login stops and saves nothing
  --config <path>   write this file instead of $SYNACL_GATEWAY_HOME/config.json
  -h, --help        show this help

After the approval, login prints the workspace and owner the machine was linked to. If that is
not your account, run "${prog} login --force" (or delete the config file) and tell the person
who approved it.

Exit codes: 0 paired and connected · 1 denied, expired or not available · 2 usage error ·
3 the platform or the broker could not be reached
`;
}

/** As the platform stores a self-reported string: printable ASCII, no markup characters, ≤ 64. */
export function reportedString(v) {
  return String(v ?? '').replace(/[^\x20-\x7E]/g, '').replace(/[<>"'`&\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 64);
}

/** `bcdfghjk`, `BCDF-GHJK`, `bcdf ghjk` → `BCDF-GHJK`; anything else shown as letters only. */
export function formatUserCode(code) {
  const c = String(code ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c.slice(0, 16);
}

/**
 * A string from the platform, for the terminal: line breaks and tabs become spaces, other control
 * and format characters (escape sequences start with one, bidirectional overrides are one) are
 * removed, whitespace is collapsed, at most `max` characters. Unlike reportedString it keeps non-ASCII text (a workspace name, the "•" of a
 * masked e-mail address).
 */
export function serverText(v, max = 64) {
  const clean = String(v ?? '').replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, max).join('');
}

/**
 * Who controls a host, roughly: the last two labels of a name (api.synacl.com → synacl.com).
 * An IP address or a single-label name (localhost) is its own exact host.
 * A simplification, without a public-suffix list: under a multi-label public suffix
 * (example.co.uk, someone.github.io) unrelated owners share the last two labels and compare as
 * the same site, so there the check below is weaker — it never refuses what it should accept.
 */
export function siteOf(hostname) {
  const h = String(hostname ?? '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!h || isIP(h) || !h.includes('.')) return h;
  return h.split('.').slice(-2).join('.');
}

/** `host` is under the same registrable domain as `apiHost` (see siteOf), or both are local. */
export function sameSite(host, apiHost) {
  if (isLocalHost(host) && isLocalHost(apiHost)) return true;
  return siteOf(host) === siteOf(apiHost);
}

/**
 * The link page from the start answer: printable ASCII as received (it is printed exactly as
 * sent), no user name or password in it, https — or http when both it and the API are local.
 * @returns {{text: string, host: string} | null}
 */
function linkPage(v, apiHost) {
  const text = typeof v === 'string' ? v : '';
  if (!/^[\x21-\x7e]{1,2048}$/.test(text)) return null;
  let u;
  try { u = new URL(text); } catch { return null; }
  if (u.username || u.password) return null;
  if (u.protocol === 'https:' || (u.protocol === 'http:' && isLocalHost(u.hostname) && isLocalHost(apiHost))) return { text, host: u.hostname };
  return null;
}

/** `features.cli_login` is `{enabled, variant}` on /platform/status; a bare boolean is accepted too. */
function flagOn(f) {
  return f === true || (f !== null && typeof f === 'object' && f.enabled === true);
}

function apiBase(raw, source) {
  let u;
  try { u = new URL(String(raw)); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol)) throw new UsageError(`${source} must be an http(s) URL, e.g. ${DEFAULT_API}`);
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) {
    throw new UsageError(`${source} must use https://: the gateway's broker password comes back over this connection`);
  }
  if (u.username || u.password) throw new UsageError(`${source} must not contain credentials`);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

function aborted() {
  return Object.assign(new Error('cancelled'), { name: 'AbortError' });
}

/** Settles with `p`, or rejects as soon as `signal` aborts (the request itself is abandoned). */
function raceAbort(p, signal) {
  if (!signal) return p;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(aborted()); return; }
    const onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/**
 * @param {{
 *   fetch?: typeof fetch, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, clock?: () => number,
 *   signal?: AbortSignal, hostname?: () => string, platform?: string, arch?: string,
 *   verify?: Function, openState?: Function, now?: () => Date, argv1?: string,
 * }} [deps]  Injected in tests. `signal` replaces the Ctrl-C handler; verify/openState/now/argv1 go to init's flow.
 */
export function createLoginCommand(deps = {}) {
  const d = {
    fetch: globalThis.fetch,
    sleep: (ms, signal) => delay(ms, undefined, { signal }),
    clock: () => Date.now(),
    hostname: osHostname,
    platform: process.platform,
    arch: process.arch,
    ...deps,
  };

  /** @param {string[]} argv @param {CliIO} io */
  return async function login(argv, io) {
    // Hosts are printed only after URL parsing (ASCII); this keeps any odd one plain.
    const plainHost = (h) => String(h).replace(/[^\x21-\x7e]/g, '');
    const prog = io.prog ?? 'synacl-gateway';
    const out = createOutput(io);
    let values;
    try {
      ({ values } = parseCommandArgs(argv, OPTIONS));
    } catch (err) {
      out.error(err.message, `Run "${prog} login --help" for the flags.`);
      return EXIT.USAGE;
    }
    if (values.help) { io.stdout.write(usage(prog)); return EXIT.OK; }

    // ── Everything that can be refused without asking the platform ──
    let api;
    let name;
    try {
      const source = values.api !== undefined ? '--api' : io.env.SYNACL_API ? 'SYNACL_API' : null;
      api = apiBase(values.api ?? (io.env.SYNACL_API || DEFAULT_API), source ?? 'the API address');
      if (values.name !== undefined) {
        name = reportedString(values.name);
        if (!name) throw new UsageError('--name needs some printable letters or digits (ASCII)');
        if (name !== String(values.name).trim()) out.warn(`the name is sent as "${name}" (printable ASCII only, at most 64 characters)`);
      }
    } catch (err) {
      out.error(err.message);
      return EXIT.USAGE;
    }
    const path = configPathFor(io.home, values.config);
    let existing = null;
    try {
      existing = readConfigFile(path);
    } catch (err) {
      if (err.code === 'ECONFIGSCHEMA') { out.error(`${path} was written by a newer synacl-gateway — upgrade before running login`); return EXIT.USAGE; }
      existing = { unreadable: true };
    }
    const hasIdentity = existing && (existing.unreadable || ['broker', 'tenant', 'gateway', 'username', 'password'].some((k) => existing[k]));
    if (hasIdentity && !values.force) {
      const which = GATEWAY_ID_RE.test(String(existing.gateway ?? '')) ? `this machine is already set up as gateway ${existing.gateway} (${path})` : `${path} already exists`;
      out.error(which, `To pair it as a new gateway instead, run "${prog} login --force" (the old gateway stays in your account until you delete it). To keep it, start it with "${prog} run".`);
      return EXIT.USAGE;
    }

    // ── Is terminal login on? (public flag; off means every /pair/* route is a 404) ──
    const cloud = createCloudApi({ base: api, fetch: d.fetch, userAgent: `synacl-gateway/${version} login` });
    let status;
    try {
      status = await cloud.platformStatus();
    } catch (err) {
      if (err.code === 'EREDIRECT') return redirected();
      out.error(`cannot reach the platform at ${api} (${err.status ? `HTTP ${err.status}` : err.code ?? 'error'})`,
        err.status ? 'Check --api: it should be the platform API, e.g. https://api.synacl.com.' : 'Check this machine\'s internet connection, DNS and proxy.');
      return EXIT.CONNECT;
    }
    if (!flagOn(status?.features?.cli_login)) { out.error(NOT_AVAILABLE); return EXIT.RUNTIME; }

    // From here Ctrl-C ends the wait cleanly (the code simply expires on the platform).
    const ctl = new AbortController();
    const signal = d.signal ?? ctl.signal;
    const onSigint = () => ctl.abort();
    if (!d.signal) process.on('SIGINT', onSigint);
    let answer;
    try {
      answer = await pair();
    } finally {
      if (!d.signal) process.removeListener('SIGINT', onSigint);
    }
    if (typeof answer === 'number') return answer;

    // ── Approved: from here on this is init ──
    for (const s of [io.stdout, io.stderr]) s.addSecret?.(answer.password);
    const identity = { broker: answer.broker, tenant: answer.tenant, gateway: answer.gateway, username: answer.username, password: answer.password };
    try {
      checkIdentity(identity, { broker: 'broker', tenant: 'tenant', gateway: 'gateway', username: 'username', password: 'password' });
    } catch (err) {
      out.error(`the platform's answer cannot be used (${err.message})`, 'Nothing was saved. The gateway was created in your account: delete it there, then try again or use the line from Gateways → Add gateway.');
      return EXIT.RUNTIME;
    }
    const label = reportedString(answer.name);
    out.info(`Approved${label ? `: this machine is gateway "${label}"` : ''} (${answer.gateway}).`);

    // Whose account it went to: whoever saw the code could have approved it into theirs.
    const apiHost = new URL(api).hostname;
    const workspace = serverText(answer.workspace);
    const owner = serverText(answer.owner);
    const linked = workspace || owner
      ? [workspace ? `workspace "${workspace}"` : null, owner ? `owner ${owner}` : null].filter(Boolean).join(', ')
      : `an account on ${plainHost(new URL(api).host)}`;
    const notSaved = `Nothing was saved. The gateway was created in ${linked}: delete it there.`;

    // Where the answer points. The broker gets the gateway's password: TLS unless both it and the
    // API are local; and neither it nor the api may lead outside the API's domain unasked.
    const broker = new URL(answer.broker);
    const brokerLocal = isLocalHost(broker.hostname);
    if (!/^(mqtts|wss):$/i.test(broker.protocol) && !(brokerLocal && isLocalHost(apiHost))) {
      out.error(`the platform's answer names a broker without TLS (${broker.protocol}//${plainHost(broker.host)}): the gateway's password would cross the network in clear text`, notSaved);
      return EXIT.RUNTIME;
    }
    // The API the gateway keeps using (clock check, doctor): the platform's own answer when it
    // passes the same rule as --api, else the address this login used.
    let answerApi = api;
    try { if (typeof answer.api === 'string' && answer.api) answerApi = apiBase(answer.api, 'api'); } catch { /* keep ours */ }
    const others = [['broker', broker.hostname], ['api', new URL(answerApi).hostname]].filter(([, h]) => !sameSite(h, apiHost));
    if (others.length) {
      const which = others.map(([k, h]) => `${k} ${plainHost(h)}`).join(' and ');
      const where = `the platform at ${plainHost(apiHost)} answered with ${which}, not under ${plainHost(siteOf(apiHost))}`;
      if (!values['allow-other-hosts']) {
        out.error(`${where}; a login does not save other hosts without being told to`,
          `${notSaved} If these hosts are right (a platform spread over several domains), run "${prog} login --allow-other-hosts".`);
        return EXIT.RUNTIME;
      }
      out.warn(`${where} (saved because of --allow-other-hosts)`);
    }

    out.line();
    if (workspace || owner) {
      out.line('Linked to:');
      if (workspace) out.line(`  workspace  ${workspace}`);
      if (owner) out.line(`  owner      ${owner}`);
    } else {
      out.line(`Linked to ${linked}.`);
    }
    out.line(`Not your account? Run: ${prog} login --force  (or delete ${path}) and tell the person who approved it.`);
    out.line();
    return saveIdentity({
      broker: answer.broker,
      tenant: answer.tenant,
      gateway: answer.gateway,
      user: answer.username,
      pass: answer.password,
      api: answerApi,
      config: values.config,
    }, io, out, d, { prog, retry: `check again with "${prog} doctor"` });

    /** The pairing itself. Resolves to the approved answer, or to an exit code. */
    async function pair() {
      let start;
      try {
        start = await raceAbort(cloud.pairStart({
          hostname: name ?? (reportedString(d.hostname()) || undefined),
          platform: reportedString(d.platform),
          arch: reportedString(d.arch),
          version,
        }), signal);
      } catch (err) {
        if (signal.aborted) return cancelled();
        if (err.code === 'EREDIRECT') return redirected();
        if (err.status === 404) { out.error(NOT_AVAILABLE); return EXIT.RUNTIME; }
        if (err.status === 429) {
          const wait = err.retryAfter >= 120 ? `in about ${Math.ceil(err.retryAfter / 60)} minutes` : 'later';
          out.error(`too many login requests from this network; try again ${wait}`, 'Or use the line from Gateways → Add gateway in the app.');
          return EXIT.RUNTIME;
        }
        if (err.status) { out.error(`the platform could not start a login (HTTP ${err.status}); try again in a minute`); return EXIT.RUNTIME; }
        out.error(`cannot reach the platform at ${api} (${err.code ?? 'error'})`);
        return EXIT.CONNECT;
      }
      const deviceCode = typeof start?.device_code === 'string' ? start.device_code : '';
      const userCode = formatUserCode(start?.user_code);
      const apiHost = new URL(api).hostname;
      const page = linkPage(start?.verification_uri, apiHost);
      if (!deviceCode || !userCode) { out.error('the platform\'s answer to the login request cannot be used; try again later'); return EXIT.RUNTIME; }
      if (!page) {
        out.error('the platform\'s answer to the login request cannot be used: its link page is not a plain https:// address; try again later');
        return EXIT.RUNTIME;
      }
      const expiresIn = Number.isFinite(start.expires_in) && start.expires_in > 0 ? start.expires_in : 600;
      let interval = Number.isFinite(start.interval) ? Math.min(60, Math.max(1, start.interval)) : 5;

      if (!sameSite(page.host, apiHost)) {
        out.warn(`the link page below is on ${plainHost(page.host)}, not under ${plainHost(siteOf(apiHost))} like the platform at ${plainHost(apiHost)}: enter the code only if you expected that address`);
      }
      out.info(`Open ${page.text} and enter code ${userCode}`);
      out.info(`Waiting for you to approve it in the app (the code is valid for ${Math.max(1, Math.round(expiresIn / 60))} minutes; Ctrl-C cancels) …`);

      const deadline = d.clock() + (expiresIn + COLLECT_GRACE_S) * 1000;
      let unreachable = null;
      for (;;) {
        try {
          await d.sleep(interval * 1000, signal);
        } catch {
          return cancelled();
        }
        if (signal.aborted) return cancelled();
        if (d.clock() >= deadline) {
          if (unreachable) {
            out.error(`lost the connection to the platform (${unreachable}); nothing was saved`, `Run "${prog} login" again when this machine is back online.`);
            return EXIT.CONNECT;
          }
          return expired();
        }
        let r;
        try {
          r = await raceAbort(cloud.pairPoll(deviceCode), signal);
        } catch (err) {
          if (signal.aborted) return cancelled();
          if (err.code === 'EREDIRECT') return redirected();
          if (err.status === 429) { interval += SLOW_DOWN_S; continue; } // slow_down: +5 s from now on
          if (err.status === 404) { out.error(NOT_AVAILABLE); return EXIT.RUNTIME; }
          if (!err.status || err.status >= 500) { unreachable = err.status ? `HTTP ${err.status}` : err.code ?? 'network error'; continue; }
          out.error(`the platform refused the login (HTTP ${err.status}); nothing was saved`);
          return EXIT.RUNTIME;
        }
        unreachable = null;
        switch (r?.status) {
          case 'approved': return r;
          case 'denied':
            out.error('the login was denied in the app; nothing was saved');
            return EXIT.RUNTIME;
          case 'expired':
            return expired();
          default:
            // 'pending' — also briefly after an approval, while the platform records it.
        }
      }
    }

    function redirected() {
      out.error(`the platform at ${api} answered with a redirect, which login does not follow (it would send the login request elsewhere); nothing was saved`,
        'Check --api / SYNACL_API: it must be the platform API address itself, e.g. https://api.synacl.com.');
      return EXIT.RUNTIME;
    }

    function expired() {
      out.error('the code expired before it was approved; nothing was saved', `Run "${prog} login" again for a new code.`);
      return EXIT.RUNTIME;
    }

    function cancelled() {
      io.stderr.write('\ncancelled; nothing was saved\n');
      return EXIT_CANCELLED;
    }
  };
}

export default createLoginCommand();
