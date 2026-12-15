# Security

What the gateway's credential can do, where every secret lives, what the code does to keep them there, and how to report a problem. This is the operator's view; vulnerability reports go through [SECURITY.md](../SECURITY.md).

## What the gateway credential is

`init` stores one credential: the gateway's MQTT username and password from Connection Info. On the Synacl broker that credential is confined to the gateway's own topic prefix (`tenants/<account>/sources/gateway/<gateway id>/…`). With it, a process can:

- connect as this gateway and publish what a gateway publishes — its presence, its capability report, and for its devices: readings, status, alerts and command acknowledgements;
- receive what the platform sends this gateway: its device configuration and commands (read now, pause, set interval, Modbus writes, restart, diagnostics).

It cannot read or publish for other gateways or accounts (the broker refuses the subscriptions — that refusal is how `init` and `doctor` detect a mismatched line), sign in to the app, call the platform's REST API, or change anything on the account. Two things follow:

- **Whoever holds the password can impersonate the gateway**: publish fabricated readings, status and alerts for its devices, acknowledge commands in its name, and receive everything the platform sends it — the commands meant for it and its device configuration, which for a Local MQTT bridge device carries the local broker's username and password. Connecting with the gateway's id also disconnects the real gateway (the broker allows one session per client id).
- **Rotate it when in doubt.** An administrator rotates a gateway's credentials in the app; then run the new `init` line (`init` keeps your other settings) and restart the gateway. The old password stops working at once.

`login` obtains the same credential without anyone copying it. It shows a code; a person signed in to the app types that code at `app.synacl.com/link`, sees the machine's address and rough location (as the platform saw them) and what the machine reported about itself (host name, OS, version), and approves. Approving creates a new software gateway in that person's workspace, and the platform hands its credential to the waiting `login` once, over HTTPS (`login` refuses a plain `http://` API outside the local network). The machine sends nothing but its host name (or `--name`), OS, CPU architecture and version. Approve only a code you started yourself, just now: Synacl will never ask you to approve a code.

The code on the screen is the only link between the machine and the account: **anyone who sees a pending code can approve it into their own workspace**, and the machine would then report to them — see [what that account can make it do](#what-the-account-it-reports-to-can-make-it-do). So `login` prints, after the approval, the workspace and owner (a masked e-mail address) it was linked to — check that line; if it is not your account, run `login --force` (or delete `config.json`) and tell the person who approved it. `login` also does not take the platform's answers on trust for where they point: the pairing and status requests never follow a redirect; the link page must be `https://` and is flagged when it is not under the API's domain; the broker it receives must use TLS (`mqtts://` or `wss://`) unless it and the API are both local; and a broker or api outside the API's domain is not saved unless you pass `--allow-other-hosts`.

The account password `doctor` asks for is a different thing: it is your Synacl sign-in, used once to read what the platform sees. It is read with echo off (or from `SYNACL_PASSWORD`), the session token stays in memory for the duration of the command, and nothing of it is written anywhere. The sign-in is recorded on the account like any other.

## What the account it reports to can make it do

The account a gateway is linked to — by the `init` line or by `login` — sets up its devices in the app, and the gateway does what that set-up says. Whoever controls that account can make this machine:

- **read and write Modbus TCP registers and coils on any host and port this machine can reach.** A device's address and port come from the app; the gateway has no list of allowed hosts. A write moves whatever that device controls.
- **read and write Modbus registers and coils on the RS-485 devices behind a serial port `config.json` names** (`serial.ports`). A device's unit id, bus settings and register addresses come from the app; the port's path does not, and with no port set up nothing serial is opened at all. A write is one coil (FC05) or one holding register (FC06) and moves whatever that device controls.
- **connect to an MQTT broker this machine can reach and subscribe to topics on it** (a Local MQTT bridge device: the broker address, username, password and topic filters come from the app), and receive what arrives there. The bridge never publishes to that broker.
- **run the commands defined in this machine's `config.json` (`exec`), by name, and receive what they print.** It cannot define a command or change one.
- **read the state of any container on the Docker engine `config.json` names**, when `docker` is switched on there: running, health, restarts, exit code, CPU and memory — never a container's environment, labels or mounts. Switched on, the gateway also reports the names of the containers on that engine, and nothing else about them, unless `config.json` says `"reportContainers": false` (see [Docker](#docker-docker)).
- read this machine's own metrics (CPU, memory, disk, network rates, uptime); restart the gateway, reset its device configuration, switch simulation mode on, request a diagnostics snapshot or a five-minute tail of its log (redacted, as below); and use whatever protocol a driver listed in `drivers` adds.

Whether a device answers is reported too, so a linked gateway also shows that account which hosts and ports its networks reach. Link a gateway only to an account you trust with all of this, and after `login` check the account line it prints (`Linked to:` with the workspace and owner); if it is not yours, run `login --force` and tell the person who approved it. What the platform can send and how each command is handled is in [Commands from the platform](#commands-from-the-platform).

## Where secrets live

All under `$SYNACL_GATEWAY_HOME` (`~/.synacl-gateway`, mode `0700`; `/data` in the Docker image):

| File | Contains | Mode |
|---|---|---|
| `config.json` | the broker password, `tls.caFile` if set, the commands `exec` may run and the drivers to load | `0600`, written atomically (temp file + rename) so it is never half-written or briefly world-readable; its `exec` commands and `drivers` are refused if others can change it |
| `state/<gateway>-<hash>/config.raw` | the device configuration exactly as the platform sent it — including each **Local MQTT bridge** device's broker username and password, and anything else a device's connection settings hold | `0600`, directory `0700` |
| `state/<gateway>-<hash>/backfill/*.jsonl` | buffered readings (device id, timestamp, values) | `0600` |
| `state/<gateway>-<hash>/runtime.json`, `overrides.json`, `seq.json`, `run.lock` | operational state; no credentials | `0600` |
| `driver-data/<driver>/` | whatever a driver stores | `0700` |

`wrap` adds one more: `ping.json` holds heartbeat monitors' ping keys, `{"<name>": "<key>"}`. It must be `0600`: `wrap` does not use a `ping.json` that other users can read or change (the job still runs, unreported, and one line says to `chmod 600` it). A ping key can only report check-ins for its monitor — it cannot read anything or reach the account — but whoever has it can report a job as run, or as failed. On the command line (`--key`) the key is visible to other users of the machine in the process list (`ps`): prefer `--monitor <name>` (the key stays in `ping.json`) or `SYNACL_PING_KEY`. The job `wrap` runs gets `wrap`'s environment minus `SYNACL_PING_KEY`, `SYNACL_PASS` and `SYNACL_PASSWORD` (`SYNACL_PASS_FILE`, only a path, stays).

The systemd unit (`/etc/systemd/system/synacl-gateway.service`, `0644`) holds no secret — only the path of the home directory. Environment variables (`SYNACL_PASS`, `SYNACL_PASSWORD`) are visible to other processes of the same user through `/proc`; prefer `SYNACL_PASS_FILE` (a Docker secret) or `config.json`.

`run` warns when `config.json` is readable by other users; `doctor` reports it as a problem. On Windows file modes are not checked.

## Redaction

Credentials must never reach a log, the terminal, a diagnostics message or the wire. The rules, applied before a line is written anywhere:

1. The broker password, every local-broker password (from a bridge device's settings or its URL) and any string a driver registers with `log.redact()` are replaced by `***` wherever they appear — in messages and in fields, however deeply nested, including their URL-encoded and JSON-escaped forms.
2. A field whose key looks like a credential (`pass`, `secret`, `token`, `authorization`) is `***`.
3. User-info in URLs (`mqtt://user:pw@host`) is masked, so a URL is always safe to log.

The CLI wraps its own stdout and stderr in the same way for the `--pass` value and the `SYNACL_PASS`/`SYNACL_PASSWORD` environment variables, `wrap`'s key (`--key`, `SYNACL_PING_KEY` or the one read from `ping.json`) and the password `login` receives, so even an unexpected error message cannot echo them; `wrap` never prints a ping URL; error messages are written never to quote what you typed. `status --json` prints a fixed list of fields, never the raw state. The remote diagnostics the platform can request carry device ids and protocols only — never device names or connection settings — and log lines that have already been redacted.

## The network

- The gateway **opens no listening port**. It connects out: to the broker, to the local brokers and Modbus devices you configure, to the Docker engine when `config.json` switches the `docker` driver on (to list the container names at start-up and on a reload, and once a minute while a Docker device is configured, unless `reportContainers` is false; and for each Docker device's readings), and with an HTTPS `HEAD` to the platform API (`api.synacl.com`) at start-up and every six hours to check the clock. `doctor` additionally calls the platform's REST API with your sign-in; `login` calls its public `/platform/status` and pairing endpoints; `wrap` calls the ping address (`ping.synacl.com`, HTTPS only unless `SYNACL_PING_URL` points at this machine or the LAN).
- **What `wrap` sends**: the command's exit code, its run time and — by default only when the exit code is not 0 — the last 256 characters of its output with colours and control characters removed. `--output never` sends no output at all; `--output always` sends it on success too. Nothing else about the command, its arguments or its environment leaves the machine.
- **TLS to the broker is verified by default** against the system's certificate store. `init --ca <file>` pins a private CA for a self-hosted broker; `--insecure-tls` turns verification off and warns loudly — anything on the path could then impersonate the broker and read the password. `mqtt://` to a host outside the local network sends the password in clear text; `init` warns.
- **TLS to local brokers** (a bridge device on `mqtts://`) is verified too; `bridge.rejectUnauthorized: false` in `config.json` turns that off for the whole gateway.
- **Modbus TCP has no security of its own.** Anyone on the LAN can read and write a Modbus device; the gateway does not change that. Put Modbus devices on a network segment you control.
- The gateway publishes nothing while disconnected and never replays an outage on the live data topic, so a reconnect cannot be mistaken for a flood.

## Commands from the platform

The platform can command this gateway through its credential: read a tag now, pause or resume a device's reads, change its interval, write a Modbus coil or register (on a Modbus TCP device, or on an RS-485 device behind a serial port `config.json` names), restart, reset its configuration, request a diagnostics snapshot or a five-minute live log tail, and switch simulation mode on. Anything it does not recognise is ignored. A retained command left on the broker is ignored (a retained `restart` would otherwise loop forever). Macros are refused (`this gateway does not run macros`) and a firmware update request is logged and ignored — updates come from npm. A Modbus write moves real equipment; the app controls who may send one.

## Commands (`exec`)

The `exec` driver runs **only commands defined in this machine's `config.json`**. The platform — and anyone holding the gateway's credential — can pick one of those commands by name and receive what it prints; nothing more. It is not a remote shell: nothing in a device configuration or a command from the platform reaches a command's program, arguments, environment, working directory or input, and no command can be added from the app.

That moves the trust to the file: **whoever can write `config.json` decides what runs as the gateway's user.** The gateway therefore refuses the whole `exec` section — every exec tag reports `exec/config_insecure` — and every driver in `drivers` when `config.json` is writable by its group or by every user, or is owned by a user other than the gateway's own (or root), or when the directory holding it (and, for a symlink, the directory holding its target) is writable by its group or every user without the sticky bit, or owned by another user (not root). One line in the start-up log says why and how to fix it; `status` and `doctor` show it too. The check is made once, on the file as it was read — the descriptor the bytes came from — so a file swapped in afterwards changes nothing; directories above the one holding the file are not checked. `init` writes it with mode `0600`. After fixing the mode, restart the gateway: a reload re-reads only changed settings, and `chmod` changes none. On Windows the file's permissions are not checked; keep the gateway's home directory private to its user there. A configuration from environment variables alone (`SYNACL_BROKER` … with no file) has no commands and no drivers: they can only come from a file.

How a command runs: without a shell, from an absolute path; with only `PATH`, `HOME` and `LANG` in its environment (so the gateway password in `SYNACL_PASS` never reaches it); with standard input closed; with its output cut off at 64 KB and its error output discarded; at most once every 5 s however often the platform asks; and killed, together with everything it started, when it runs out of time. Its arguments and output are never written to the log, because log lines can be streamed to the platform (the live log tail). What a command prints on standard output is published — at most 256 characters as text — so do not point a command at a secret.

A command has the gateway user's permissions. Under the systemd unit it also runs with `NoNewPrivileges`, so `sudo` and every other setuid program fail inside it, and with the system and home directories read-only (`ProtectSystem=strict`, `ProtectHome=read-only`) and a private `/tmp`. Give each command one narrow job — a small script you have read — rather than a general-purpose tool.

## Serial ports (`modbus-rtu`)

**Which serial port may be opened is decided on this machine, not in the app.** `config.json` names the ports (`serial.ports.<name>.path`, written by `sgw serial add`); a device configuration from the platform can pick one of those by name and carries no path — a `port` or path-like value in it is never used to open anything. `init` writes the section empty, and a gateway with no port set up opens no serial device, does not list `rs485` in its capability report, and answers RS-485 devices with `serial/no_port`.

On a port that is set up, the linked account — and anyone holding the gateway's credential, for writes sent as commands — can make the gateway:

- **read** any coil, discrete input, holding or input register of any unit id (1–247) on that line, at the bus settings the device configuration gives;
- **write one coil (FC05) or one holding register (FC06)** per command to any unit on that line. A write moves real equipment. It is sent once and never repeated by the gateway; it is dropped, and acknowledged as not sent, when it could not go out in time for its reply to arrive within the platform's 10 s; and it is acknowledged as done only when the unit's own reply matched it — on an adapter that echoes what it sends, the echo alone is not taken for that reply. A coil takes exactly 0 or 1.

**The port's path does not leave the machine.** Reasons, write acknowledgements and the gateway's log lines — which the linked account can read through the debug report and the live log — name a port by its configured name; where the operating system's own error text contains the path (in any case, with or without Windows' `\\.\` prefix) or another `/dev/…` name, the port's name is put in its place before the text is shortened. Paths are printed only by `sgw serial` and `sgw doctor`, locally. Values from the platform (a unit id, a parity, a register type, a write value) are checked by type before use, looked up without reaching object prototypes, and cut short wherever they are repeated in a reason or a log line.

What it cannot be made to do: open a port `config.json` does not name; send to unit 0 (broadcast, which every device on the line would act on); write several registers or coils in one request (FC15/FC16); scan the bus for devices; or send any other function code or raw bytes. The read functions and the two single writes are the only frames the driver can build.

Reading a register is not always harmless on every device (a few clear a counter or a latched alarm when read), and the app decides who may send a write. Put only equipment on a gateway's line that the linked account is meant to control, and keep safety functions — an emergency stop, an interlock — in hardware, never behind a register.

The gateway's user needs the port's group (usually `dialout`), which gives it every serial device of that group on the machine; the configuration still limits it to the ports named. The systemd unit does not hide devices (`PrivateDevices` is not set), so a port works under the service as it does in a terminal. The serial library has a native part, loaded the first time a port is set up — see [Supply chain](#supply-chain).

## Docker (`docker`)

**Access to the Docker socket is equivalent to root on the machine**: anything that can use it can start a privileged container that mounts the host's filesystem. Giving the socket to the gateway means trusting the gateway process — and every third-party driver it loads — with that.

**The driver is off unless `config.json` switches it on** by naming the engine (`docker.socketPath` or `docker.host`). There is no default socket: `init` writes `"docker": {}`, a gateway with that does not list `docker` in its capability report, and its Docker devices read `docker/no_socket`. So a gateway user who happens to be in the `docker` group — or a container that happens to have the socket mounted — never by that alone lets the platform read containers; someone with write access to this machine's `config.json` has to decide it.

What the `docker` driver does with it: `GET` requests to four read-only paths (a container's state, its one-shot stats, the container list, `/_ping`), every other request refused before it is sent; a container name checked against a strict pattern before it is placed in a path; and of each answer only the state fields it publishes, and the names in the container list — never the container's environment (`Config.Env`), labels or mounts. The platform chooses which container is read, nothing else; where the engine is comes only from `config.json`. See [drivers](drivers.md#what-the-driver-asks-the-engine).

**Container names are reported once Docker is switched on.** The gateway puts the names of the containers the engine has — running and stopped, as `docker ps -a` shows them, at most 100 — in its capability report, so the app can offer them when someone adds a Docker device. Nothing else about them: no ids, images, labels, environment or state; a container's state is read only for a Docker device that names it. The list is taken at start-up and on a reload, and once a minute while a Docker device is configured; the report is sent again only when the names changed ([drivers](drivers.md#the-container-names)). To keep the names on this machine, add `"reportContainers": false` to the `docker` section — `"docker": { "socketPath": "/var/run/docker.sock", "reportContainers": false }` — and reload: the gateway then asks the engine for nothing until a Docker device needs it, and in the app you type the container's name, as before.

That restraint is in the gateway's code, not in the socket. Two consequences:

- **`:ro` on the socket mount does not make the API read-only.** `-v /var/run/docker.sock:/var/run/docker.sock:ro` only stops the socket file from being replaced; every request, including the ones that create and start containers, still goes through.
- **The safer set-up is a socket proxy that forwards only reads** of containers (for example `tecnativa/docker-socket-proxy` with `CONTAINERS=1` and `POST=0`), on a network only the gateway can reach, with `docker.host` pointing at it. Then even a compromised gateway can read container state and nothing else. [docs/docker.md](docker.md#docker-devices-giving-the-container-the-socket) shows it in Compose.

On a host, socket access usually means adding the gateway's user to the `docker` group; `NoNewPrivileges` in the systemd unit does not change what that group allows.

## Drivers are code

A third-party driver from `config.json` is loaded in-process, as your user, with everything the gateway process can do — the network, the filesystem, `config.json`. Its code runs the moment it is imported. The gateway wraps a driver to keep the wire contract honest (it drops unusable values, caps reasons, tracks handles), not to contain it. Install only drivers you would run as yourself, pin their versions, and read the source of anything small.

Two guards sit in front of that: no driver is loaded from a `config.json` that someone other than the gateway's user could change (see Commands above), and a driver does not take over a protocol a built-in driver serves — `modbus-tcp`, `rs485`, `exec`, `docker`, … — unless `config.json` lists that protocol in `driverOverrides`.

## Under systemd

The unit `service install` writes runs the gateway as your user (not root — `service` warns if you try), with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=read-only` except the gateway's own directory, `PrivateTmp`, `ProtectControlGroups`, `RestrictSUIDSGID` and `LockPersonality`. A user unit (`--user`) keeps the options the kernel enforces without privileges.

## Supply chain

Releases are published to npm with provenance from this repository's release workflow (npm trusted publishing) and the Docker image with provenance and an SBOM; the workflows pin every action by commit. `npm audit signatures` verifies the package. The four runtime dependencies are `mqtt`, `modbus-serial`, `systeminformation` and `ajv`; Dependabot proposes updates weekly. `modbus-serial` brings `serialport` as an optional dependency, whose `@serialport/bindings-cpp` ships prebuilt native code for each platform; the gateway loads it only when `config.json` sets up a serial port (or `sgw serial` is run), and an install without it (`--omit=optional`) works for everything but RS-485, which then reports `serial/unavailable`.

## Reporting a problem

Use GitHub's private vulnerability reporting on this repository, or write to support@synacl.com. Details and what to expect are in [SECURITY.md](../SECURITY.md). Problems with the platform, the broker or the app go to support@synacl.com directly.
