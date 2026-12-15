// `docker` driver — container state and an engine summary, read-only, from the Docker Engine API.
//
// conn: {container?, sampleIntervalMs}   tag: {metric}
//   container set   → running · health · restart_count · exit_code · uptime_s · cpu_pct ·
//                     mem_used_pct · mem_bytes · oom_killed
//   container empty → containers.running · containers.stopped · containers.unhealthy
// config.json: "docker": {"socketPath": "/var/run/docker.sock"}  or  {"host": "http://127.0.0.1:2375"}
//              (+ "reportContainers": false to keep the container names out of the capability report)
//
// Access to the Docker socket is root-equivalent, so this driver is OFF until config.json says
// where the engine is: with neither key set there is no default socket, `docker` is left out of
// the capability report, and a device configured earlier reads `docker/no_socket` — being in the
// `docker` group alone never lets the platform read containers. It is deliberately narrow: where the
// engine is comes only from config.json (never from a pushed configuration); every request goes
// through ONE function that sends a GET and refuses any path that is not on the allowlist below;
// the container name is checked against a strict pattern before it is placed in a path; and of
// the answers only the fields this driver publishes are read — never the environment
// (`Config.Env`), labels or mounts, which are not logged or published either. Answers are capped
// in size and time. A failure is a per-tag error and the value is left out — never published as 0.
//
// Switched on, the driver also gives the registry a `discover` step: the NAMES of the containers
// the engine has (running and stopped), from the same container list, go in the capability report
// as `sensorModels.docker` so the app can offer them. Names only — never ids, images, labels or
// state — and none at all with `"reportContainers": false`.

import http from 'node:http';
import { isAbsolute } from 'node:path';
import { defineDriver, DriverError } from './api.js';

/** @typedef {import('../core/types.js').DriverContext} DriverContext */
/** @typedef {import('../core/types.js').TagSpec} TagSpec */
/** @typedef {import('../core/types.js').ReadResult} ReadResult */
/** @typedef {{socketPath: string, label: string} | {host: string, port: number, label: string}} DockerTarget */

/** A container name or id, as the platform validates it. Nothing else is ever put in a URL path. */
export const DOCKER_CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const DOCKER_CONTAINER_METRICS = Object.freeze(['running', 'health', 'restart_count', 'exit_code', 'uptime_s', 'cpu_pct', 'mem_used_pct', 'mem_bytes', 'oom_killed']);
export const DOCKER_ENGINE_METRICS = Object.freeze(['containers.running', 'containers.stopped', 'containers.unhealthy']);
export const DOCKER_REASONS = Object.freeze({
  noSocket: 'docker/no_socket',
  permissionDenied: 'docker/permission_denied',
  noSuchContainer: 'docker/no_such_container',
  noHealthcheck: 'docker/no_healthcheck',
  apiError: 'docker/api_error',
});
export const DOCKER_LIMITS = Object.freeze({ requestTimeoutMs: 5000, maxBodyBytes: 4 * 1024 * 1024 });
/** The container names in the capability report: how long the list may take, and how many names. */
export const DOCKER_NAME_REPORT = Object.freeze({ timeoutMs: 2000, maxNames: 100 });
/** A container device with no tags to read: how often its container is looked for. */
export const DOCKER_IDLE_CHECK_MS = 10000;
/** Where the engine usually listens — for messages and docs only: nothing is used unless configured. */
export const SUGGESTED_DOCKER_SOCKET = Object.freeze({ posix: '/var/run/docker.sock', win32: '//./pipe/docker_engine' });

/** The checked section, handed from `fromConfig` to `create` (module-private). */
const CHECKED = Symbol('docker: checked section');

const R = DOCKER_REASONS;
const STATS_METRICS = new Set(['cpu_pct', 'mem_used_pct', 'mem_bytes']);

// The whole API surface this driver may touch. Anything else is refused before a byte is sent.
const ID = '[A-Za-z0-9][A-Za-z0-9_.-]{0,127}';
const ALLOWED_PATHS = Object.freeze([
  /^\/_ping$/,
  /^\/containers\/json\?all=1$/,
  new RegExp(`^/containers/${ID}/json$`),
  new RegExp(`^/containers/${ID}/stats\\?stream=false&one-shot=true$`),
]);
const CONTAINER_PATH = /^\/containers\/[^/?]+\/(?:json|stats)/;
const WINDOWS_PIPE = /^(?:\\\\|\/\/)\.(?:\\|\/)pipe(?:\\|\/)[^\\/]+$/i;

/** True when `path` is one of the GET requests this driver may make. */
export function dockerPathAllowed(path) {
  return typeof path === 'string' && ALLOWED_PATHS.some((re) => re.test(path));
}

const fail = (reason, message, cause) => new DriverError(message, { reason, code: reason, cause });

/**
 * Where the engine is, from config.json's `docker` section. Neither `socketPath` nor `host` set
 * means Docker is switched off (`off: true`): there is no implicit default.
 * @param {Object} [options]
 * @param {string} [platform]  Only shapes the hint in the "switched off" message.
 * @returns {{target?: DockerTarget, error?: string, off?: true, notes: string[]}}
 */
export function dockerTarget(options, platform = process.platform) {
  const notes = [];
  const set = (v) => v !== undefined && v !== null && v !== '';
  const { socketPath, host } = options && typeof options === 'object' ? options : {};
  if (set(socketPath)) {
    if (set(host)) notes.push('both "docker.socketPath" and "docker.host" are set in config.json; using socketPath');
    if (typeof socketPath !== 'string' || !(isAbsolute(socketPath) || WINDOWS_PIPE.test(socketPath))) {
      return { error: '"docker.socketPath" in config.json must be an absolute path, e.g. /var/run/docker.sock', notes };
    }
    return { target: { socketPath, label: socketPath }, notes };
  }
  if (set(host)) {
    let url;
    try {
      url = new URL(String(host));
    } catch {
      return { error: '"docker.host" in config.json is not a URL; expected e.g. http://127.0.0.1:2375', notes };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'tcp:') {
      return { error: '"docker.host" in config.json must be http://<host>:<port> (TLS to the engine is not supported)', notes };
    }
    if (!url.hostname || url.username || url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) {
      return { error: '"docker.host" in config.json must be just http://<host>:<port>, with no credentials or path', notes };
    }
    const port = url.port ? Number(url.port) : 2375;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    return { target: { host: hostname, port, label: `${url.hostname}:${port}` }, notes };
  }
  const hint = platform === 'win32' ? SUGGESTED_DOCKER_SOCKET.win32 : SUGGESTED_DOCKER_SOCKET.posix;
  return { off: true, error: `Docker is not switched on in config.json: set "docker.socketPath" (usually ${hint}) or "docker.host"`, notes };
}

/**
 * dockerTarget, with what is wrong logged — once, at gateway start when the registry calls it,
 * else when the driver is created. Switched off is not a problem and logs nothing.
 * @param {Object} options
 * @param {{log?: import('../core/types.js').Logger, platform?: string}} [deps]
 */
function checkDockerSection(options, { log, platform } = {}) {
  const resolved = dockerTarget(options, platform);
  for (const n of resolved.notes) log?.warn(`docker: ${n}`);
  if (resolved.target) log?.info(`docker: reading the Docker engine at ${resolved.target.label}`);
  else if (!resolved.off) log?.error(`docker: ${resolved.error} — Docker devices report ${R.noSocket} until it is fixed`);
  return resolved;
}

function mapSocketError(err, target) {
  const code = err?.code;
  if (code === 'EACCES' || code === 'EPERM') {
    return fail(R.permissionDenied, `no permission to use the Docker engine at ${target.label} (${code})`, err);
  }
  if (['ENOENT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ENOTSOCK'].includes(code)) {
    return fail(R.noSocket, `cannot reach the Docker engine at ${target.label} (${code})`, err);
  }
  return fail(R.apiError, `Docker API request to ${target.label} failed (${code ?? err?.message ?? 'error'})`, err);
}

/**
 * The ONE function that talks to the engine: a GET to an allowlisted path, bounded in time and
 * size. Resolves to the parsed JSON (the text for `/_ping`); rejects with a DriverError whose
 * `reason` is one of DOCKER_REASONS.
 * @param {DockerTarget} target
 * @param {string} path
 * @param {{signal?: AbortSignal, clock: import('../core/types.js').Clock, timeoutMs?: number,
 *   maxBytes?: number, request?: typeof http.request}} opts
 * @returns {Promise<any>}
 */
export function dockerGet(target, path, { signal, clock, timeoutMs = DOCKER_LIMITS.requestTimeoutMs, maxBytes = DOCKER_LIMITS.maxBodyBytes, request = http.request }) {
  if (!dockerPathAllowed(path)) {
    return Promise.reject(fail(R.apiError, `refused a Docker API request that is not on the read-only allowlist: ${JSON.stringify(String(path).slice(0, 80))}`));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let req = null;
    const onAbort = () => {
      req?.destroy();
      done(fail(R.apiError, 'Docker API request cancelled'));
    };
    function done(err, value) {
      if (settled) return;
      settled = true;
      if (timer !== null) clock.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    }
    if (signal?.aborted) return onAbort();

    /** @type {http.RequestOptions} */
    const opts = { method: 'GET', path, agent: false, headers: { Accept: 'application/json' } };
    if ('socketPath' in target) opts.socketPath = target.socketPath;
    else Object.assign(opts, { host: target.host, port: target.port });
    try {
      req = request(opts);
    } catch (err) {
      return done(mapSocketError(err, target));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = clock.setTimeout(() => {
      req.destroy();
      done(fail(R.apiError, `the Docker engine at ${target.label} did not answer within ${timeoutMs} ms`));
    }, timeoutMs);
    req.on('error', (err) => done(mapSocketError(err, target)));
    req.on('response', (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > maxBytes) {
          res.destroy();
          req.destroy();
          done(fail(R.apiError, `the Docker engine answered with more than ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', (err) => done(mapSocketError(err, target)));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status === 200) {
          const text = Buffer.concat(chunks).toString('utf8');
          if (path === '/_ping') return done(null, text);
          try {
            return done(null, JSON.parse(text));
          } catch {
            return done(fail(R.apiError, 'the Docker engine answered with something that is not JSON'));
          }
        }
        if (status === 404 && CONTAINER_PATH.test(path)) return done(fail(R.noSuchContainer, 'no such container'));
        if (status === 401 || status === 403) return done(fail(R.permissionDenied, `the Docker API refused the request (HTTP ${status})`));
        return done(fail(R.apiError, `the Docker API answered HTTP ${status}`));
      });
    });
    req.end();
  });
}

const defaultClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) };

/**
 * Is the engine there and willing to talk to us? For diagnostics (`doctor`, a manual check).
 * @param {Object} [options]  config.json's `docker` section.
 * @param {{platform?: string, clock?: import('../core/types.js').Clock, request?: typeof http.request, signal?: AbortSignal}} [deps]
 * @returns {Promise<{ok: true, target: string} | {ok: false, target: string|null, reason: string, message: string}>}
 */
export async function pingDocker(options, { platform = process.platform, clock = defaultClock, request, signal } = {}) {
  const { target, error } = dockerTarget(options, platform);
  if (!target) return { ok: false, target: null, reason: R.noSocket, message: /** @type {string} */ (error) };
  try {
    await dockerGet(target, '/_ping', { clock, request, signal });
    return { ok: true, target: target.label };
  } catch (err) {
    return { ok: false, target: target.label, reason: err?.reason ?? R.apiError, message: err?.message ?? String(err) };
  }
}

/**
 * The container names from a `GET /containers/json?all=1` answer, as `docker ps -a` shows them:
 * without the leading "/", only those a device could name (DOCKER_CONTAINER_RE — which also drops
 * legacy link aliases such as "/web/db"), de-duplicated, sorted, at most `max`. Nothing else of an
 * entry is read.
 * @param {any} list
 * @param {number} [max]
 * @returns {string[]}
 */
export function pickContainerNames(list, max = DOCKER_NAME_REPORT.maxNames) {
  const names = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    for (const n of Array.isArray(c?.Names) ? c.Names : []) {
      if (typeof n !== 'string') continue;
      const name = n.startsWith('/') ? n.slice(1) : n;
      if (DOCKER_CONTAINER_RE.test(name)) names.add(name);
    }
  }
  return [...names].sort().slice(0, max);
}

/**
 * The names of the containers on the engine (pickContainerNames), with the list request capped at
 * DOCKER_NAME_REPORT.timeoutMs. Rejects with a DriverError like dockerGet.
 * @param {DockerTarget} target
 * @param {{clock: import('../core/types.js').Clock, signal?: AbortSignal, request?: typeof http.request, timeoutMs?: number}} opts
 * @returns {Promise<string[]>}
 */
export async function listContainerNames(target, { clock, signal, request, timeoutMs = DOCKER_NAME_REPORT.timeoutMs }) {
  const list = await dockerGet(target, '/containers/json?all=1', { clock, signal, request, timeoutMs });
  if (!Array.isArray(list)) throw fail(R.apiError, 'the container list is not a list');
  return pickContainerNames(list);
}

/**
 * `docker.reportContainers`: absent (or null) means true; anything but a boolean is logged and
 * read as false, so a mistyped opt-out ("false" in quotes) still keeps the names out.
 * @param {Object} options
 * @param {import('../core/types.js').Logger} [log]
 */
function reportsContainers(options, log) {
  const v = options && typeof options === 'object' ? options.reportContainers : undefined;
  if (v === undefined || v === null) return true;
  if (typeof v === 'boolean') return v;
  log?.warn('docker: "docker.reportContainers" in config.json must be true or false; not reporting container names');
  return false;
}

const int = (v) => (Number.isInteger(v) ? v : undefined);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const round2 = (v) => Math.round(v * 100) / 100;

/**
 * The only fields of `GET /containers/<id>/json` this driver reads. The rest of the answer —
 * Config.Env, labels, mounts — is never touched.
 * @param {any} body
 */
export function pickInspect(body) {
  const s = body && typeof body.State === 'object' && body.State ? body.State : {};
  const health = s.Health && typeof s.Health === 'object' && typeof s.Health.Status === 'string' ? s.Health.Status : undefined;
  return {
    status: typeof s.Status === 'string' ? s.Status : undefined,
    running: s.Running === true,
    paused: s.Paused === true,
    restarting: s.Restarting === true,
    oomKilled: s.OOMKilled === true,
    exitCode: int(s.ExitCode),
    startedAt: typeof s.StartedAt === 'string' ? s.StartedAt : undefined,
    health,
    restartCount: int(body?.RestartCount),
  };
}

/**
 * The only fields of a one-shot `GET /containers/<id>/stats` this driver reads, with memory in
 * use computed the way the docker CLI does: usage minus inactive file pages (cgroup v1
 * `total_inactive_file`, v2 `inactive_file`; old engines `cache`).
 * @param {any} body
 */
export function pickStats(body) {
  const c = body?.cpu_stats ?? {};
  const p = body?.precpu_stats ?? {};
  const m = body?.memory_stats ?? {};
  const total = num(c.cpu_usage?.total_usage);
  const system = num(c.system_cpu_usage);
  const online = num(c.online_cpus) || (Array.isArray(c.cpu_usage?.percpu_usage) ? c.cpu_usage.percpu_usage.length : 0);
  const preTotal = num(p.cpu_usage?.total_usage);
  const preSystem = num(p.system_cpu_usage);
  const usage = num(m.usage);
  const st = m.stats && typeof m.stats === 'object' ? m.stats : {};
  let used;
  if (usage !== undefined) {
    const inactive = [num(st.total_inactive_file), num(st.inactive_file), num(st.cache)].find((v) => v !== undefined && v < usage);
    used = inactive === undefined ? usage : usage - inactive;
  }
  return {
    cpu: total !== undefined && system !== undefined ? { total, system, online } : null,
    // One-shot stats leave precpu empty; a daemon that fills it gives a first reading at once.
    precpu: preTotal && preSystem ? { total: preTotal, system: preSystem } : null,
    memUsed: used,
    memLimit: num(m.limit),
  };
}

/** CPU % between two samples, as `docker stats` computes it: 100 % = one CPU fully used. */
export function cpuPercent(prev, cur) {
  if (!prev || !cur || !(cur.online > 0)) return undefined;
  const cpuDelta = cur.total - prev.total;
  const sysDelta = cur.system - prev.system;
  if (!(sysDelta > 0) || cpuDelta < 0) return undefined;
  return round2((cpuDelta / sysDelta) * cur.online * 100);
}

/** `running` = the engine's status is "running": not paused, not restarting, not stopped. */
const isRunning = (info) => (info.status !== undefined ? info.status === 'running' : info.running && !info.paused && !info.restarting);
/** A process exists (running or paused): there are live stats and an uptime. */
const isAlive = (info) => info.running && !info.restarting;

const unknownMetric = (m) => `${m ? `"${String(m).slice(0, 64)}"` : '(no metric)'} is not a docker metric — known: ${[...DOCKER_CONTAINER_METRICS, ...DOCKER_ENGINE_METRICS].join(', ')}`;

/**
 * Build the docker driver. `request` and `platform` are injectable for tests.
 * @param {{request?: typeof http.request, platform?: string}} [deps]
 */
export function createDockerDriver({ request = http.request, platform = process.platform } = {}) {
  return defineDriver({
    apiVersion: 1,
    name: 'docker',
    protocols: ['docker'],
    capabilities: {},

    /**
     * Called by the driver registry at gateway start (built-ins only): `docker` is listed in the
     * capability report only when config.json sets a usable `socketPath` or `host`. Then, unless
     * `reportContainers` is false, `discover` lists the containers' names for `sensorModels.docker`
     * (the registry runs it at start and when the gateway asks again).
     * @param {Object} options  The `docker` section.
     * @param {{log?: import('../core/types.js').Logger, clock?: import('../core/types.js').Clock}} [opts]
     */
    fromConfig(options, { log, clock = defaultClock } = {}) {
      const resolved = checkDockerSection(options, { log, platform });
      const out = { advertise: Boolean(resolved.target), capabilities: {}, options: { ...options, [CHECKED]: resolved } };
      if (!resolved.target || !reportsContainers(options, log)) return out;
      const target = resolved.target;
      let listed = null; // null: not tried yet · true: the last list worked · false: it failed
      out.discover = async ({ signal } = {}) => {
        try {
          const names = await listContainerNames(target, { clock, signal, request });
          if (listed !== true) log?.info(`docker: reporting the names of ${names.length} container${names.length === 1 ? '' : 's'} to the platform`);
          listed = true;
          return { sensorModels: { docker: names } };
        } catch (err) {
          // Said once when listing starts failing; the last good list (none at start) stays reported.
          if (listed !== false) log?.warn(`docker: could not list the containers (${err?.reason ?? R.apiError}: ${err?.message ?? err}); ${listed === null ? 'reporting docker without container names' : 'keeping the last list'}`);
          listed = false;
          throw err;
        }
      };
      return out;
    },

    /** @param {DriverContext} ctx */
    create(ctx) {
      const resolved = ctx.options?.[CHECKED] ?? checkDockerSection(ctx.options, { log: ctx.log, platform });
      const target = resolved.target ?? null;
      const get = (path, signal) => (target
        ? dockerGet(target, path, { signal, clock: ctx.clock, request })
        : Promise.reject(fail(R.noSocket, /** @type {string} */ (resolved.error))));

      // Log on change only: once when a device starts failing, once when it reads again.
      const note = (h, reason, message) => {
        if (h.logged === reason) return;
        const was = h.logged;
        h.logged = reason;
        const who = `docker: device ${h.deviceId}${h.container ? ` (container ${h.container})` : ' (engine summary)'}`;
        if (reason) ctx.log.warn(`${who}: ${message}`);
        else if (was) ctx.log.info(`${who}: reads again`);
      };
      const unreachable = (h, err, wanted, errors) => {
        const reason = err?.reason && String(err.reason).startsWith('docker/') ? err.reason : R.apiError;
        note(h, reason, `${err?.message ?? err} (${reason})`);
        for (const tag of wanted) errors[tag.name] = reason;
        return { values: {}, errors, reachable: false, reason };
      };

      async function readContainer(h, tags, signal) {
        /** @type {Object<string, number>} */
        const values = {};
        /** @type {Object<string, string>} */
        const errors = {};
        const wanted = [];
        for (const tag of tags) {
          const m = (tag.metric || '').trim();
          if (DOCKER_CONTAINER_METRICS.includes(m)) wanted.push(tag);
          else if (DOCKER_ENGINE_METRICS.includes(m)) errors[tag.name] = `${m} is an engine metric: it needs a Docker device with no container`;
          else errors[tag.name] = unknownMetric(m);
        }
        let info;
        try {
          info = pickInspect(await get(`/containers/${h.container}/json`, signal));
        } catch (err) {
          return unreachable(h, err, wanted, errors);
        }
        note(h, null, '');
        const alive = isAlive(info);
        const notReported = (what) => `${R.apiError}: ${what} not reported by the engine`;
        const statsTags = [];
        for (const tag of wanted) {
          const m = tag.metric.trim();
          switch (m) {
            case 'running': values[tag.name] = isRunning(info) ? 1 : 0; break;
            case 'oom_killed': values[tag.name] = info.oomKilled ? 1 : 0; break;
            case 'restart_count':
              if (info.restartCount !== undefined) values[tag.name] = info.restartCount;
              else errors[tag.name] = notReported('RestartCount');
              break;
            case 'exit_code':
              if (info.exitCode !== undefined) values[tag.name] = info.exitCode;
              else errors[tag.name] = notReported('ExitCode');
              break;
            case 'health':
              if (info.health === undefined || info.health === 'none') errors[tag.name] = `${R.noHealthcheck}: the container has no healthcheck`;
              else if (!alive) values[tag.name] = 0; // a stopped container is not healthy, whatever its last check said
              else if (info.health === 'healthy') values[tag.name] = 1;
              else if (info.health === 'unhealthy') values[tag.name] = 0;
              else if (info.health === 'starting') errors[tag.name] = 'health: the healthcheck has not reported yet (starting)';
              else errors[tag.name] = `${R.apiError}: unknown health status ${JSON.stringify(info.health.slice(0, 32))}`;
              break;
            case 'uptime_s': {
              if (!alive) { values[tag.name] = 0; break; }
              const started = info.startedAt ? Date.parse(info.startedAt) : NaN;
              if (Number.isFinite(started)) values[tag.name] = Math.max(0, Math.floor((ctx.clock.now() - started) / 1000));
              else errors[tag.name] = notReported('StartedAt');
              break;
            }
            default: statsTags.push(tag); // cpu_pct, mem_used_pct, mem_bytes
          }
        }
        if (statsTags.length) {
          if (!alive) {
            // No process, no usage: what `docker stats` shows for a stopped container.
            h.cpu = null;
            for (const tag of statsTags) values[tag.name] = 0;
          } else {
            let s = null;
            try {
              s = pickStats(await get(`/containers/${h.container}/stats?stream=false&one-shot=true`, signal));
            } catch (err) {
              const reason = err?.reason ?? R.apiError;
              for (const tag of statsTags) errors[tag.name] = `${reason}: stats: ${err?.message ?? err}`;
            }
            if (s) {
              // CPU is a rate: measured from the previous reading of this device (same container
              // start), or from precpu when the engine filled it.
              const base = h.cpu && h.cpu.startedAt === info.startedAt ? h.cpu : s.precpu;
              const pct = cpuPercent(base, s.cpu);
              h.cpu = s.cpu ? { ...s.cpu, startedAt: info.startedAt } : null;
              for (const tag of statsTags) {
                const m = tag.metric.trim();
                if (m === 'cpu_pct') {
                  if (pct !== undefined) values[tag.name] = pct;
                  else errors[tag.name] = s.cpu ? 'cpu_pct needs a second reading (the first after the device opened or the container started)' : notReported('CPU usage');
                } else if (s.memUsed === undefined) {
                  errors[tag.name] = notReported('memory usage');
                } else if (m === 'mem_bytes') {
                  values[tag.name] = s.memUsed;
                } else if (s.memLimit && s.memLimit > 0) {
                  values[tag.name] = round2((s.memUsed / s.memLimit) * 100);
                } else {
                  errors[tag.name] = notReported('memory limit');
                }
              }
            }
          }
        }
        return Object.keys(errors).length ? { values, errors, reachable: true } : { values, reachable: true };
      }

      async function readEngine(h, tags, signal) {
        /** @type {Object<string, number>} */
        const values = {};
        /** @type {Object<string, string>} */
        const errors = {};
        const wanted = [];
        for (const tag of tags) {
          const m = (tag.metric || '').trim();
          if (DOCKER_ENGINE_METRICS.includes(m)) wanted.push(tag);
          else if (DOCKER_CONTAINER_METRICS.includes(m)) errors[tag.name] = `${m} is a container metric: set the device's container`;
          else errors[tag.name] = unknownMetric(m);
        }
        let list;
        try {
          list = await get('/containers/json?all=1', signal);
          if (!Array.isArray(list)) throw fail(R.apiError, 'the container list is not a list');
        } catch (err) {
          return unreachable(h, err, wanted, errors);
        }
        note(h, null, '');
        let running = 0;
        let stopped = 0;
        let unhealthy = 0;
        for (const c of list) {
          // Only the state fields of each entry are read; names, labels and mounts are not.
          const state = typeof c?.State === 'string' ? c.State : '';
          if (state === 'running') running++;
          else if (state !== 'paused') stopped++; // as `docker info` counts: neither running nor paused
          // Running containers only: the engine keeps the last health of a container that exited
          // (months ago, maybe), and `docker ps --filter health=unhealthy` does not count those.
          if (state !== 'running') continue;
          const health = typeof c?.Health?.Status === 'string' ? c.Health.Status : undefined;
          if (health === 'unhealthy' || (health === undefined && typeof c?.Status === 'string' && /\(unhealthy\)/.test(c.Status))) unhealthy++;
        }
        const counts = { 'containers.running': running, 'containers.stopped': stopped, 'containers.unhealthy': unhealthy };
        for (const tag of wanted) values[tag.name] = counts[tag.metric.trim()];
        return Object.keys(errors).length ? { values, errors, reachable: true } : { values, reachable: true };
      }

      return {
        async open(device) {
          const c = device.conn?.container;
          const container = c === undefined || c === null || c === '' ? null : c;
          if (container !== null && (typeof container !== 'string' || !DOCKER_CONTAINER_RE.test(container))) {
            // Never echoed: it is not a name the engine could have.
            throw new DriverError(`docker device ${device.id}: conn.container is not a container name or id (letters, digits, "_", "." and "-", starting with a letter or digit, at most 128)`,
              { reason: R.noSuchContainer, code: 'bad-config' });
          }
          return { deviceId: device.id, container, cpu: null, logged: null, polled: false, checkedAt: null, checking: false };
        },

        /**
         * What the last read (or check) found. A container device that is never read — it has no
         * interval tags yet — would otherwise look healthy for ever, so for one of those this
         * also asks the engine whether the container exists, in the background and at most every
         * DOCKER_IDLE_CHECK_MS; the answer shows from the next call on. A device that is being
         * read costs no extra request.
         * @param {{deviceId: string, container: string|null, logged: string|null, polled: boolean, checkedAt: number|null, checking: boolean}} handle
         * @returns {{reachable: boolean, reason?: string}}
         */
        status(handle) {
          if (handle.container && !handle.polled && !handle.checking) {
            const now = ctx.clock.now();
            if (handle.checkedAt === null || now - handle.checkedAt >= DOCKER_IDLE_CHECK_MS) {
              handle.checkedAt = now;
              handle.checking = true;
              get(`/containers/${handle.container}/json`)
                .then(() => { if (!handle.polled) note(handle, null, ''); }, (err) => { if (!handle.polled) unreachable(handle, err, [], {}); })
                .finally(() => { handle.checking = false; });
            }
          }
          return handle.logged ? { reachable: false, reason: handle.logged } : { reachable: true };
        },

        /**
         * @param {{deviceId: string, container: string|null, cpu: any, logged: string|null}} handle
         * @param {TagSpec[]} tags
         * @param {{signal?: AbortSignal}} [opts]
         * @returns {Promise<ReadResult>}
         */
        async read(handle, tags, { signal } = {}) {
          if (tags.length) handle.polled = true;
          return handle.container ? readContainer(handle, tags, signal) : readEngine(handle, tags, signal);
        },

        async close() {
          // Nothing to release: every request uses its own connection.
        },
      };
    },
  });
}

/** The built-in docker driver. */
export const dockerDriver = createDockerDriver();
export default dockerDriver;
