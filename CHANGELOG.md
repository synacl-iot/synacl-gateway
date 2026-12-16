# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-12-16

### Added

- `modbus-rtu` driver: serial Modbus RTU through a USB-RS485 adapter, serving the platform protocol `rs485` with the same device settings, tags and decoding as an ESP32 gateway. Holding and input registers, coils and discrete inputs, one request per tag; writes are one coil (FC05) or one register (FC06), sent once. **Off until `config.json` names a serial port** (`serial.ports.<name>` with `path` and an optional `timeoutMs`, 100–10 000, default 1000): the path lives only in that file, a device picks a port by name with `conn.serialPort` (or gets the only one), and nothing the platform sends is used as a path. One queue per port with one request in flight; the receive buffer is discarded before every request; a reply counts only when unit, function, length and CRC match; a timeout or CRC error keeps the port open, and it is reopened only when it fails, disappears (retried every read, so a replug recovers by itself) or the next device asks for other bus settings. A silent unit is retried once and then left alone for 5 × the timeout (10 s at most), so it cannot starve the other devices on the line, and a reply that arrives after its request was given up is thrown away instead of being taken for the next answer. A write is acknowledged only on the unit's own reply (never on an adapter's echo of the request), says whether it was not sent or may have been carried out when it fails, is dropped when it could not be sent in time for its reply to arrive within the platform's 10 s, is not held back by a lost poll, and at most 8 wait per port. The port's path appears in no reason, acknowledgement or log line. Unit 0 (broadcast), FC15/16 and stop bits 1.5 are refused. Reasons: `modbus/timeout`, `modbus/crc`, `modbus exception <n> (<name>) at <register>`, `serial/no_port`, `serial/port_missing`, `serial/permission_denied`, `serial/busy`, `serial/bad_settings`, `serial/unavailable`, `serial/error`.
- `serial` command: `sgw serial list` (the adapters on this machine by their stable `/dev/serial/by-id/…` path or COM name, USB ids, and whether this user may open them; on Linux without `udevadm` it looks in `/dev` itself), `sgw serial add <path> [--name main]` and `sgw serial remove <name>` (edit `config.json` in place, atomically, leaving every other section alone), and `sgw serial probe --id 1 --baud 9600 --parity N --data-bits 8 --stop-bits 1 --fc 3 --addr 0 --count 2 [--port <name|path>]`, which sends one read and prints the reply raw and decoded (exit 0 on a reply, 1 on none or an exception, 2 on bad arguments).
- `config.json` section `serial` (`init` writes it empty: the driver off).
- `doctor` checks, when a serial port is set up, that the serial library loads and that each port is there and opens (a port held by the running gateway is fine), names the group to join on Linux when the user may not open it, and reports whether RS-485 on software gateways is enabled for the account (`protocol_rs485_software`).
- Install on Windows without Node.js: `irm https://synacl.com/install.ps1 | iex` in PowerShell ([docs/install.md](docs/install.md#windows)). Each GitHub release also carries `sgw-<version>-win-x64.zip` (the official Node.js 24.24.0 `node.exe`, unmodified, in `runtime\`, which stays off `PATH`; `bin\sgw.cmd` and `bin\synacl-gateway.cmd`; the package as published with its production dependencies, including the Windows serial port binding) and `install.ps1` with the zip's checksum built in, both listed in `SHA256SUMS` and covered by the build provenance attestation.
- `install.ps1` works in Windows PowerShell 5.1 and PowerShell 7, needs no administrator rights, installs to `%LOCALAPPDATA%\synacl-gateway` and adds its `bin` folder to the user `PATH` only. It checks the checksum and that the new copy runs before swapping it in by renaming the folder, so a failed download or check leaves the installed version alone, and refuses to run while a gateway from that install is running. Running it again upgrades in place; `-Uninstall` keeps `%USERPROFILE%\.synacl-gateway`, `-Uninstall -Purge` removes it (parameters through `& ([scriptblock]::Create((irm https://synacl.com/install.ps1))) -Uninstall`). Windows on ARM and 32-bit Windows are refused with the npm line. It never prompts.
- A Task Scheduler recipe for running the gateway at sign-in or at start-up on Windows ([docs/install.md](docs/install.md#run-it-at-sign-in-or-start-up)); there is no Windows service.
- `docker`: once Docker is switched on in `config.json`, the capability report carries the names of the containers on the engine, running and stopped, as `sensorModels.docker`, so the app can offer them when a Docker device is added ([docs/drivers.md](docs/drivers.md#the-container-names)). Names only: without the leading `/`, only valid container names, de-duplicated, sorted, at most 100; never ids, images, labels or state. They come from the allowlisted `GET /containers/json?all=1` (2 s limit), taken at start-up and at every in-process restart (the first capability report waits for it, at most 2 s after start-up; an engine that cannot be read gives `docker` without names), on every `SIGHUP`, and once a minute while a Docker device is configured. An engine with no containers gives an empty list; a later failure keeps the last list.
- docker: a container device with no tags yet is checked too. It used to look healthy for ever because nothing
  was read; now the gateway looks for its container (at most every 10 s) and reports `docker/no_such_container`.
- `protocol/v1` synced with the platform (1.38.1): `rs485` on software gateways with `conn.serialPort`, `sensorModels.rs485` and `sensorModels.docker`, and a new example (`config-push.rs485-software`).
- `config.json` `docker.reportContainers` (default `true`): `false` keeps the container names out of the capability report, as before.

### Changed

- Wording found on the bench: `sgw serial probe` prints the device's reply time (it used to include opening the port); `sgw serial add` names the restart line for a per-user service as well as the system one; the installer says a new login may already have its folder on `PATH` before asking to add it; with no configuration, the hint leads with `sgw login`. On Windows, `sgw login`, `sgw doctor` and `sgw serial add` no longer suggest a systemd service: they point to `sgw run` and the Task Scheduler recipe.
- The capability report lists `rs485` only when `config.json` sets up a serial port and the serial library loads, with the port names as `sensorModels.rs485`.
- `SIGHUP` restarts the gateway in-process when the `serial` section changed.
- The capability report is built when it is sent, and sent again mid-run when what it says changes (the Docker container names), at most once a minute from the periodic check.
- `SIGHUP` that does not restart the gateway also lists the Docker containers again and re-sends the capability report when the names changed.
- `upgrade` on a copy installed by `install.ps1` prints `irm https://synacl.com/install.ps1 | iex`; on Windows it never suggests `sudo` or `systemctl`, and offers the PowerShell line for a fresh install.
- `service` on Windows says there is no service to install and points to the Task Scheduler recipe.
- `install.sh` run under Git Bash, MSYS or Cygwin names the PowerShell line.

## [0.2.0] - 2026-12-14

### Added

- Install without Node.js: `curl -fsSL https://synacl.com/install | sh` ([docs/install.md](docs/install.md)). Each GitHub release carries self-contained builds `sgw-<version>-<os>-<arch>.tar.gz` for `linux-x64`, `linux-arm64`, `linux-armv7l` (glibc 2.28 or newer), `darwin-arm64` and `darwin-x64` (macOS 13.5 or newer): the official Node.js binary, unmodified (24.24.0; 22.24.0 on `linux-armv7l`, where Node.js 24 has no build), the package as published with its production dependencies, and `sgw` / `synacl-gateway` launchers. Alongside them: `SHA256SUMS`, a build provenance attestation for every file (`gh attestation verify`), and `install.sh` with that release's checksums built in.
- `install.sh` installs for the user (`~/.local/lib/synacl-gateway`, links in `~/.local/bin`) or, as root or with `--system`, system-wide (`/opt/synacl-gateway`, `/usr/local/bin`). It checks the checksum and that the new copy runs before swapping it in by renaming the directory, restarts a running `synacl-gateway` service that uses it, never prompts and never runs `sudo`; `--uninstall` and `--purge` remove it again. Alpine/musl, glibc older than 2.28, ARMv6 and Windows are refused with the alternative (Docker or npm).
- `upgrade` prints the command that upgrades this copy for the way it was installed (install line, `npm i -g`, a project dependency, npx, the Docker image or a git checkout). It runs nothing.
- A driver copied into `$SYNACL_GATEWAY_HOME/drivers` can import `synacl-gateway/driver` without npm: when `config.json` lists drivers and `drivers/node_modules/synacl-gateway` is missing, the gateway links it to the running copy.
- `sgw`, a short name for the CLI (the same program; `package.json` `bin`). The top-level help names the program the way it was started (a wrapper script that starts the entry file by its own path says which name it was with `SYNACL_GATEWAY_ARGV0=sgw|synacl-gateway`; any other value is ignored).
- `login` — connect a machine without copying a password: it prints `Open <link page> and enter code XXXX-XXXX`, a person signed in to the app types the code and approves, which creates a new software gateway in their workspace, and `login` then writes the same `config.json` `init` writes and runs the same connection check. Polls at the interval the platform sets (5 s more after each `slow_down`), keeps waiting until the platform says the code expired, and saves nothing when it is denied, expires or Ctrl-C ends the wait. Refuses to replace an existing gateway without `--force`. `--name` suggests the gateway's name, `--api` / `SYNACL_API` the platform (https unless local). Works where the platform has terminal login turned on; elsewhere it says `terminal login is not available on this server yet; use the line from Gateways → Add gateway`. Exit 0 ok, 1 denied/expired/not available, 2 usage, 3 platform or broker unreachable, 130 cancelled.
- `wrap` — run a command and report it to a heartbeat monitor: `sgw wrap [--key <key> | --monitor <name>] [--output failure|always|never] [-q] -- <command> [args…]`. A start ping as the command starts, then its exit code and run time, with the last 256 characters of its output (colours and control characters removed) when it failed. The exit code is always the command's own (128+n after a signal, 127 not found, 126 not runnable), whatever happens to the report: 3 tries within about 20 s, then one line on stderr (`-q` silences it). The output passes through untouched; SIGINT, SIGTERM and SIGHUP are forwarded; no shell is involved. The key comes from `--key`, else `--monitor <name>` in `$SYNACL_GATEWAY_HOME/ping.json`, else `SYNACL_PING_KEY`, and is never printed; `SYNACL_PING_URL` overrides `https://ping.synacl.com`.
- `exec` driver: publishes what commands defined in `config.json` (`exec.commands.<name>`: `argv`, `parse` `number`/`json`/`exit`/`text`, `timeoutMs`, `minIntervalMs`) print; a tag names a command and may pick a value with a JSON path. The platform can only name a command, never define or change one. Commands run without a shell from an absolute path, with only `PATH`, `HOME` and `LANG`, no input, output capped at 64 KB, stderr discarded; on timeout their whole process group is killed; one run per command at a time, at most one every 5 s. The section is refused (`exec/config_insecure`) when `config.json` can be written by others. Reasons: `exec/unknown_command`, `exec/timeout`, `exec/exit_<n>`, `exec/parse`, `exec/config_insecure`.
- `docker` driver: a container's `running`, `health`, `restart_count`, `exit_code`, `uptime_s`, `cpu_pct`, `mem_used_pct`, `mem_bytes`, `oom_killed`, or the engine's `containers.running`/`stopped`/`unhealthy`, read-only through the Docker Engine API. **Off until switched on in `config.json`** with `docker.socketPath` (usually `/var/run/docker.sock`) or `docker.host`: there is no default socket, so access to Docker alone never lets the platform read containers; switched off, Docker devices read `docker/no_socket`. Four allowlisted `GET` requests, nothing else; the container environment, labels and mounts are never read out. Reasons: `docker/no_socket`, `docker/permission_denied`, `docker/no_such_container`, `docker/no_healthcheck`, `docker/api_error`.
- `config.json` sections `exec` and `docker` (`init` writes them empty: both drivers off).
- `doctor` reports whether `exec` and `docker` are enabled for the account (`protocol_exec`, `protocol_docker`).

### Changed

- `protocol/v1/` synced with [synacl.com/protocol/v1](https://synacl.com/protocol/v1/) (#6): 33 schemas (9 new: `gateway-cmd-ack`, `crash`, `bus-tap`, `bus-scan`, `bus-capture`, `blelink-audit`, `blelink-audit-entries`, `device-config-request`, `device-config-push`), 106 examples (41 new) and 36 topics (8 new); 10 files changed upstream, none removed. What the gateway sends and does is unchanged: the new topics and gateway commands belong to firmware features this gateway does not implement (bus port, crash reports, Bluetooth phone link, device twin, job acknowledgements), it ignores those commands as before, and the new `config/request` keys `mh` / `jh` are optional. `data` and `data-backfill` now state the platform's bounds — at most 256 values per message, tag names up to 128 characters, string values up to 1024 — so a reading outside them is reported as an invalid outbound message (the platform rejects such a message whole). The built-in drivers stay inside them.
- `protocol/v1/` synced again for the two new device types: `config-push` and `firmware-response` describe `exec` and `docker` (descriptions only; no field or rule changed), with 2 new examples (`config-push.exec-docker`, `firmware-response.software-gateway`), 108 in all.
- The capability report lists `exec` only when `config.json` defines a usable command (the command names are reported as `sensorModels.exec`), and `docker` only when `config.json` sets `docker.socketPath` or `docker.host`.
- `SIGHUP` restarts the gateway in-process when the `exec` or `docker` section changed.
- `service` help and its npx refusal name the install line next to `npm i -g`.
- `init` names the program the way it was started in its next steps and its usage hint (`Next: sgw run` when run as `sgw`), as `login` and `wrap` already did.

### Fixed

- `docker`: `containers.unhealthy` counts running containers only, as documented. The engine keeps the last health status of a container that exited, so containers that died long ago were counted as unhealthy (for example 4 unhealthy with none running); they now count as stopped only, which matches `docker ps --filter health=unhealthy`.
- A third-party driver can no longer produce a reading the platform rejects whole: the driver guard cuts string values to 1024 characters (never through a surrogate pair), leaves out a value whose tag name is longer than 128 characters (with a per-tag error), and publishes only the first 256 values of a reading (logged once per device). Before, such a reading was refused live, and offline it made the backfill drain skip a whole batch.

### Security

- `login` says whose account the machine was linked to. Anyone who sees a pending code can approve it into their own workspace, and the terminal used to say only `Approved: this machine is gateway "<name>"`. It now prints the workspace and owner (a masked e-mail address) from the platform's answer — or `Linked to an account on <api host>` from a server that does not send them — and `Not your account? Run: sgw login --force  (or delete <config path>) and tell the person who approved it.` Both strings are cleaned of control and escape characters and cut to 64 characters.
- `login` no longer trusts where the platform's answers point: the pairing calls and the status call (and `doctor`'s sign-in) refuse redirects instead of following them (a 307 would have re-sent the device code elsewhere); the link page must be `https://` (`http://` only when it and the API are local), is printed exactly as received, and gets a warning line before it when it is not under the API's domain; the approved broker must use TLS unless it and the API are both local; and a broker or api outside the API's domain is not saved — `login` prints the hosts and exits 1 — unless the new `--allow-other-hosts` is given. "Domain" is the last two labels of the host name (IP addresses and local names count as themselves; two local hosts always match), so self-hosted set-ups on one domain or on the LAN need no flag.
- `wrap` no longer passes `SYNACL_PING_KEY`, `SYNACL_PASS` or `SYNACL_PASSWORD` to the job it runs (`SYNACL_PASS_FILE`, only a path, still goes through).
- `wrap` refuses a `ping.json` that other users can read or change, instead of only warning: the job still runs, unreported, and one line says to `chmod 600` it (`-q` does not hide it).
- A `config.json` that someone other than the gateway's user could change no longer brings in third-party `drivers` either: before, `exec.commands` from such a file were refused but its `drivers` were still imported into the gateway — and could even replace the built-in `exec` driver. The file is now judged once, at start, and when it fails neither its `exec` commands nor its `drivers` are used; one log line names the problem and the fix, `status` shows it as `Config file` (`configRefused` in `--json`) and `doctor` as `config-trust`.
- That check now also covers the directory holding `config.json` (and, for a symlink, the directory holding its target): writable by its group or every user without the sticky bit, or owned by another user (not root), refuses as well. It is made on the file as it was read — the descriptor the bytes came from — instead of looking at the path again later, so a file swapped in between the two no longer passes. A configuration from environment variables alone has no file, and so no `exec` commands and no drivers.
- A driver listed in `drivers` no longer takes over a protocol a built-in driver serves (`host`, `mqtt-bridge`, `modbus-tcp`, `exec`, `docker`) unless `config.json` allows it with the new `"driverOverrides": ["<protocol>", …]`. Before, the later driver won with only a warning. Without the setting the built-in keeps the protocol, the package serves only its other protocols, and the log says how to allow it. Between two listed drivers the later one still wins, with a warning.
- `install.sh` runs the previous copy's `sgw --version` (for the `Upgraded from …` line) only when everything in that copy belongs to root or to the installing user and nothing in it is writable by group or others. Before, run as root it would run `/opt/synacl-gateway/bin/sgw` whoever had put it there. Otherwise it warns, does not run it, and says `Installed synacl-gateway <version> in <dir>, replacing the previous copy`.

## [0.1.1] - 2026-10-05

### Fixed

- `status` no longer reports a dead gateway as running after a container restart or a reboot. The lock file now records when its process started (on Linux from `/proc`, on macOS and BSD from `ps`), so a pid that was handed to a different process — the old gateway's pid 1 or 7 in a restarted container, any pid after a reboot — is recognized: `status` says `not running (stale lock file: pid N is now a different process)` and leaves the file for `run` to take over. The same check stops `run` from refusing to start (exit 6) behind such a lock, and `init` and `doctor` from calling the gateway running. A lock written by 0.1.0, or on Windows, keeps the previous pid-only check.
- `status` right after a restart no longer shows the previous run's uptime, version and connection as the new process's: until the new process writes its first snapshot it says `running (pid N, starting up)` and marks the values as the last run's. `status --json` adds `runtimeCurrent` and `staleLock`.

### Changed

- Release workflow: publishing the container image now needs the same `release` environment approval as publishing to npm.
- Dependencies: `systeminformation` 5.33.14.

## [0.1.0] - 2026-09-28

The first release: a complete gateway for the Synacl Gateway Protocol v1, with three drivers, a driver API, a CLI, and a conformance suite.

### Added

**Gateway core**
- One MQTT connection per gateway (client id = gateway id, clean session, keepalive 60 s, retained Last Will `{"online":false}`), over `mqtt://`, `mqtts://`, `ws://` or `wss://`, with TLS verified by default and a `--ca` option for private brokers.
- Reconnect with exponential backoff (1 s to 60 s, ±20 % jitter; 5 minutes after the broker rejects the credentials or a subscription), and detection of a second instance with the same gateway id (session takeover) and of a tenant/gateway mismatch (refused subscriptions).
- Device configuration sync: hash of the exact bytes received (FNV-1a), stored on disk, applied at boot before the connection is up, confirmed with the platform after every apply, opt-in chunked transfer for large configurations, unprompted pushes applied without a reconnect.
- Per-device scheduling on the platform's pacing rules: one message per interval, timestamps never closer than an interval, staggered start, backoff after repeated failures, a separate faster read interval for local alarm bands, and read-once handled outside the interval check.
- Commands: read now, set interval, pause (manual, timed, until restart) and resume — persisted across restarts —, Modbus coil and register writes, restart, configuration reset, simulation mode, diagnostics snapshot and live log tail with category mask and rate limit. Unknown commands and retained commands are ignored; macros are refused; firmware update requests are logged (updates come from npm).
- Presence: heartbeat every 60 s without a timestamp (a wrong clock can never make the gateway look offline), per-device retained status every 30 s and on every change, `{"online":false}` published on a clean stop.
- Store-and-forward: readings taken while offline (or while a device's live publish is backlogged) are appended to a disk buffer and replayed on `data/backfill` after the connection has been stable for 10 s — at most 40 records and 3 500 bytes per batch, one batch per second, oldest first, never on the live topic. Limits: 64 MiB and 7 days by default.
- Local alarm bands: each tag's threshold band evaluated at the edge in engineering units, edge-triggered (`THRESHOLD_VIOLATION` / `THRESHOLD_CLEARED`), reset on band change and on unreachability, queued while offline.
- Logging with categories, levels, JSON or text output, a diagnostics ring, and redaction of every registered secret, credential-looking field and URL user-info before a line is written anywhere.
- Clock-skew check against the platform API at start-up and every six hours; readings are not buffered while the clock is obviously unset.
- Single-instance lock per gateway id with safe takeover of locks left by another host or an earlier container.
- `SIGHUP` reload: re-reads `config.json`; changed connection settings restart the gateway in-process, otherwise the device configuration is requested again.

**Drivers**
- `host` — CPU temperature and load, load average, memory, disk (`host.diskPath`), uptime and network throughput of the machine the gateway runs on; unavailable metrics are left out rather than published as 0.
- `mqtt-bridge` — topics on a local broker (Tasmota, zigbee2mqtt, Home Assistant, …) mapped onto device tags with MQTT filters and dot-path JSON extraction; pooled connections per broker and credentials; own reconnect; `bridge/disconnected` and `bridge/no_message` reachability.
- `modbus-tcp` — holding and input registers, coils and discrete inputs; `u16`, `s16`, `u32`, `s32`, `f32` with big or little word order, decoded exactly as the ESP32 firmware does; one pooled, serialised connection per `ip:port`; one retry per tag; writes with FC05 and FC06.
- Driver API v1 (`synacl-gateway/driver`): `defineDriver`, `DriverError`, third-party packages loaded from `$SYNACL_GATEWAY_HOME/drivers` and listed in `config.json`, per-driver options and data directory, a guard that keeps sloppy results inside the wire contract.
- Driver test harness (`synacl-gateway/testing`): `assertDriver`, `testDriver`, `createMemoryLogger`, spec builders.
- An example driver (`examples/drivers/synacl-driver-example`, protocol `http`) with tests.

**CLI**
- `init` — writes `config.json` (mode 0600, atomic), validates every value without ever echoing the password, and proves the credentials and all seven subscriptions against the broker with a throwaway session. `--pass-stdin`, `--api`, `--ca`, `--insecure-tls`, `--no-verify`, `--config`.
- `run` — the gateway in the foreground; `--log-level`, `--log-format`; identity from the environment (`SYNACL_BROKER`, `SYNACL_TENANT`, `SYNACL_GATEWAY`, `SYNACL_USER`, `SYNACL_PASS` or `SYNACL_PASS_FILE`); `SYNACL_GATEWAY_HOME`.
- `status` — process, connection, configuration sync, buffer and per-device view from the gateway's state files, also while it is stopped; `--json`.
- `metrics` — what a Host metrics device on this machine would publish, with the source of each value and the reason for each missing one; `--watch`.
- `doctor` — checks Node, file permissions, the clock, the broker (reachability, TLS, credentials, subscriptions) and the local process; after signing in, the gateway record, configuration currency, capabilities, account features, every device's status and rate limits, and the last 24 hours of relevant events. Exit 5 on problems; `--skip-cloud`, `--json`.
- `conformance` — the protocol suite (`--offline`, `--scenario`) and driver contract checks (`--driver`).
- Exit codes: 0 ok, 1 runtime error, 2 usage, 3 connect/auth, 4 conformance failure, 5 doctor problems, 6 lock held. The password from `--pass` or the environment is scrubbed from everything the CLI prints.

**Service**
- `service print | install | uninstall | status` — a hardened systemd unit (runs as the invoking user, waits for network and time sync, restart on failure, 20 s stop grace, `SIGHUP` on reload, read-only system and home); `--user` for a per-user unit; `--dry-run`. Refuses to pin the npx cache.

**Docker**
- `ghcr.io/synacl-iot/synacl-gateway` for `linux/amd64` and `linux/arm64`: runs as `node`, state in `/data`, `SYNACL_HOST_DISK_PATH=/data`, `init` and `run` as container commands, `synacl-gateway` on the path for `docker exec`. A Compose example with secrets.

**Conformance**
- 23 scenarios (C01–C23) that run the real core against an in-memory broker, a scripted platform following the published behaviour, and a virtual clock: the connection sequence, full/unchanged/chunked/oversized/unprompted configuration, pacing over a simulated half hour, read-once, set-interval, pause, writes, gateway commands, firmware request, macros, a 20-minute outage with replay, Last Will, thresholds, refused subscriptions, unsupported protocols, and every vendored example against its schema. An end-to-end test over a real socket against an in-process broker with a platform-like ACL.

**Protocol**
- `protocol/v1/` vendored from synacl.com/protocol/v1 (24 schemas, 65 examples, the topic table); `npm run schemas:check` and `npm run schemas:sync`; a weekly drift check.

### Known limitations

- Local MQTT bridge devices are read-only; `cmdTopic` is reserved for writes in a later release.
- Modbus TCP writes are single-register and single-coil only (FC05, FC06); FC15/FC16 are refused with an error acknowledgement. Modbus RTU (serial) is not included.
- Macros do not run on this gateway; a run request is answered with an error status.
- The conformance suite has an offline mode only; there is no mode against the live platform yet.
- `synacl-gateway conformance --driver` checks a driver with a generic device (empty connection settings), so a driver that requires settings to open fails that check; `assertDriver` with real settings is the full test.
- `service` supports systemd only. On macOS and Windows the gateway runs in the foreground or in Docker.
- Host metrics in a container report the container's network interface unless the container uses the host network.
- Chunked configuration transfer is opt-in (`configCap`) and off by default.
