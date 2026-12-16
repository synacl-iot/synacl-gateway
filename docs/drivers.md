# Built-in drivers

synacl-gateway ships with six drivers (`exec` and `docker` came in 0.2, `modbus-rtu` after it). Each serves one platform protocol; the protocol is what you pick when you add a device in the Synacl app. This page lists, for each driver, the device settings (`conn`) and tag settings it reads, what it publishes, what "reachable" means for it, and every `reason` it can report.

Two things are true for every driver:

- **Values go out raw.** The scale factor and offset you set on a tag are applied by the platform. The gateway uses them only to evaluate the tag's alarm band locally.
- **A value the driver could not read is left out** of the reading. Nothing is ever published as `0` or `null` in its place. A reading with no values at all is not published.

The words in **bold** below are the labels in the app's *Add device* form; the code names in `monospace` are the keys the gateway receives in its configuration.

| App protocol | Driver name | `protocol` | Writes |
|---|---|---|---|
| Host metrics | `host` | `host` | no |
| Local MQTT bridge | `mqtt-bridge` | `mqtt-bridge` | not in 0.1 |
| Modbus TCP | `modbus-tcp` | `modbus-tcp` | FC05 / FC06 |
| RS-485 (Modbus RTU) | `modbus-rtu` | `rs485` | FC05 / FC06 |
| `exec` (0.2) | `exec` | `exec` | no |
| `docker` (0.2) | `docker` | `docker` | no |

`exec`, `docker` and `rs485` are **off until you switch them on in this gateway's `config.json`** (`exec`: define a command; `docker`: say where the engine is; `rs485`: name a serial port). Only then does the gateway list them in its capability report, and the app offers them only for a gateway that lists them, and only once the platform has enabled them for your account.

A device whose protocol no driver serves gets a retained status of `reachable: false` with the reason `unsupported protocol: <name>` and never publishes data. `synacl-gateway doctor` lists the protocols this gateway reported and the ones enabled for your account.

## Host metrics (`host`)

Reads the machine the gateway runs on. There is no address and no wiring: if the gateway is running, its host is running, so the device is **always reachable** and reports no reason.

### Device settings

| App label | Key | Meaning |
|---|---|---|
| **Sample Interval (ms)** | `sampleIntervalMs` | How often a reading is published. Default 10 000 ms; clamped to at least `minIntervalMs` from `config.json` (1 000 ms) and at most one hour. |

### Tag settings

| App label | Key | Meaning |
|---|---|---|
| **Metric** | `metric` | Which measurement this tag carries, from the table below. An empty metric falls back to the tag's name. |

The tag name is yours to choose; it becomes the key the value is published under.

### Metrics

| Metric | Unit | Where it comes from | Not available when |
|---|---|---|---|
| `cpu.temp` | °C | the CPU temperature sensor the OS exposes | no sensor is exposed (most VMs, many laptops, some containers) |
| `cpu.load` | % | CPU utilisation since the previous sample | — |
| `load.1m` | — | 1-minute load average | on Windows |
| `mem.used_pct` | % | (total − available) / total | — |
| `disk.used_pct` | % | space used on the filesystem holding `host.diskPath` (`/`, `C:` on Windows, `/data` in the Docker image) | no filesystem is found for the path |
| `uptime_s` | s | seconds since boot, whole seconds | — |
| `net.rx_bps` | bit/s | receive rate of the default network interface | there is no default interface, or on the very first sample |
| `net.tx_bps` | bit/s | transmit rate of the default network interface | as above |

Values are rounded to two decimals. `cpu.load` and `net.*` are rates: the driver takes a baseline when the device is opened, so the first scheduled reading is already a real figure — except the network rates, which can be missing from the first reading after a start and appear from the next one.

A metric that is unavailable on this machine is left out of the readings and logged once (`host: cpu.temp is unavailable on this machine (no CPU temperature sensor exposed on this machine); it is left out of the readings`). An unknown metric key is left out and logged once with the list of known keys. Run `synacl-gateway metrics` before adding the device: it prints each metric with its value, unit and source, or the reason it cannot be provided.

Per-tag errors (visible in the diagnostics snapshot and in a read-once acknowledgement) have the form `<metric>: <reason>`, for example `cpu.temp: no CPU temperature sensor exposed on this machine`, `load.1m: load average is not reported on Windows`, `net.rx_bps: needs a second sample`, `disk.used_pct: no filesystem found for /mnt/x`, `bogus: unknown host metric`.

`SYNACL_HOST_DISK_PATH` overrides `host.diskPath` (the Docker image sets it to `/data`).

## Local MQTT bridge (`mqtt-bridge`)

Subscribes to topics on a broker you already run — Tasmota, Shelly, zigbee2mqtt, Home Assistant, a PLC — and maps values from the messages onto a device's tags. Nothing changes on the local side.

### Device settings

| App label | Key | Meaning |
|---|---|---|
| **Local broker URL** | `brokerUrl` | `mqtt://host:1883`, `mqtts://host:8883`, `ws://…` or `wss://…` on your network. This is *not* the Synacl broker. Credentials in the URL (`mqtt://user:pw@host`) are accepted. |
| **Username** (optional) | `username` | Broker username. |
| **Password** (optional) | `password` | Broker password. It is registered with the log redactor before anything is logged. |
| **Sample Interval (ms)** | `sampleIntervalMs` | How often the latest values are forwarded to Synacl. Default 10 000 ms, same clamping as above. |
| — | `clientId` | MQTT client id on the local broker. Default `synacl-<gateway id>-<last 6 characters of the id of the first device that opened this connection>`. Not shown in the app. |
| — | `staleMs` | Report the device unreachable when nothing arrived on any of its topics for this long. `0` = never. Default `max(3 × interval, 300 000)` — five minutes is Tasmota's default telemetry period, so a plug on factory settings never flaps. Not shown in the app. |

One connection is opened per distinct (broker URL, username, password, client id) and shared by every device that points at it, so a fleet of plugs on one broker costs one local connection. The connection is clean-session; the driver reconnects itself with a backoff from 1 s to 30 s. TLS on the local broker is verified unless `bridge.rejectUnauthorized` is `false` in `config.json`.

### Tag settings

| App label | Key | Meaning |
|---|---|---|
| **Topic** | `topic` | The subscription filter on the local broker. `+` and `#` are allowed (`tele/+/SENSOR`). Tags of one device may listen on different topics. |
| **JSON Path** | `jsonPath` | Dot path into a JSON payload: `ENERGY.Power`, `sensors.0.temp` (a numeric segment indexes an array). Empty = the whole payload. |
| — | `cmdTopic` | Reserved for writes in a later release; ignored in 0.1. |

Unless you pick a catalog type for the tag, the app derives the tag name from topic and path (`tele/plug1/SENSOR` + `ENERGY.Power` → `tele_plug1_SENSOR_ENERGY_Power`). Either way the tag name is the key the value is published under.

### How values are picked

For every message that matches a tag's filter:

1. With a JSON path, the payload must be a JSON object or array; the value at the path is taken. A payload that is not JSON, or a path that is not in it, skips the message.
2. Without a path, a bare JSON number, string or boolean, or a plain-text payload such as Tasmota's `ON`, is taken as-is. A JSON object without a path is skipped — set a path to pick a field.
3. The value is normalised so the platform can store it and rules can compare it: `true`/`false` and `ON`/`OFF`/`true`/`false` in any case become `1`/`0`; numeric strings become numbers; other strings pass through, cut to 256 characters; objects, arrays and `null` are skipped.

Each skip is logged once per tag with a hint, for example `mqtt-bridge: tag "power" (device …, topic tele/plug1/SENSOR): the payload is a JSON object — set a JSON path to pick a field; skipping it`.

### When a reading is published

The driver is push-style: it keeps the latest value per tag as messages arrive. On each sample interval it publishes the tags that received a message since the previous interval. A tag that received nothing is left out; when no tag received anything, no reading is published at all, and the device stays reachable. A chatty local device is therefore throttled to the sample interval, never suspended. A **Read now** in the app answers from the latest value without waiting for a new message.

### Reachability and reasons

Reachability comes from the driver's own view of the local broker, checked on every read and every 30 s status:

| Reason | Meaning | Fix |
|---|---|---|
| `bridge/disconnected` | The local broker has been unreachable for more than 10 s (or the device was closed). | Check the broker URL, port and that the broker is up. The log line `mqtt-bridge: <url>: <error>` says what the connection attempt hit. |
| `bridge/no_message` | Nothing arrived on any of the device's topics for `staleMs`. | Check the topics (case, wildcards) with `mosquitto_sub -v -t '#'` on the broker; raise `staleMs` for a device that publishes rarely, or set it to `0`. |
| `mqtt-bridge device <id>: conn.brokerUrl is missing` / `… is not a valid URL` / `… scheme <x> is not supported (use mqtt:, mqtts:, ws: or wss:)` | The device could not be opened. | Fix the **Local broker URL** in the app. |

Per-tag problems: a filter that is not valid MQTT (`"#" must be the last level on its own`, `"+" must occupy a whole level`, `topic filter is empty`) leaves the tag unsubscribed, logged once; a read-once on a tag that has not received anything yet is acknowledged with `no message received yet on <topic>`; a subscription the broker refuses (its ACL) is logged once as `mqtt-bridge: <url> refused the subscription to "<filter>" (check the broker's ACL for this user)`.

### Limitations in 0.1

- One-way. Writes are not supported: a write command is acknowledged with `actuator writes are not supported for protocol "mqtt-bridge"` (or `modbus writes …`). `cmdTopic` is reserved for this.
- `staleMs` and `clientId` cannot be set in the app's device form in this release; the defaults above apply.
- Two devices with the same broker and credentials share one connection and one client id. Setting a `clientId` that another client on the broker already uses makes the broker disconnect them in turn.

## Modbus TCP (`modbus-tcp`)

Polls holding and input registers, coils and discrete inputs on Modbus TCP devices — PLCs, meters, and TCP-to-RTU bridges that front several serial units behind one IP address.

### Device settings

| App label | Key | Meaning |
|---|---|---|
| **Device IP Address** | `ip` | IP address or host name on the gateway's network. |
| **Device Port** | `port` | TCP port, default 502. |
| **Modbus Device ID** | `modbusId` | The unit (slave) id the device answers on, default 1. The driver accepts 0–255. Behind a bridge, each unit needs its own device with the same IP and its own id. |
| **Publish Interval (ms)** | `tickDuration` | How often a reading is published. Default 10 000 ms, same clamping as above. (`sampleIntervalMs` is accepted too.) |
| **Read Interval (ms)** | `readIntervalMs` | Optional. When shorter than the publish interval, the device is also read this often in between (not below 250 ms). Those extra reads feed the alarm bands and reachability only; they publish nothing. |

One TCP connection is opened per `ip:port` and shared by every device behind it; the unit id is set per request. Exactly one transaction is in flight at a time on a connection, because many devices and bridges handle one request at a time and drop or garble the rest. Each request is bounded by 3 s (the TCP connect too). After an error that is not a Modbus exception the connection is closed and the next transaction opens a fresh one.

### Tag settings

| App label | Key | Values | Meaning |
|---|---|---|---|
| **Modbus Address** | `mbAddress` | 0–65535 | The protocol address, used as-is (0-based). A register documented as `40001` is address `0`. |
| **Register Type** | `registerType` | `holding` (FC03), `input` (FC04), `coil` (FC01), `discrete` (FC02) | Which table to read. Default `holding`. Coils and discrete inputs read as `1`/`0`. |
| **Format** | `mbFormat` | `u16` (default), `s16`, `u32`, `s32`, `f32` | How the register value is encoded. The 32-bit formats read two consecutive registers. |
| **Word order** | `mbWordOrder` | `big` (default), `little` | For 32-bit formats: `big` (ABCD) is the Modbus convention, the register at the lower address is the high word; `little` (CDAB) is what some meters (e.g. the PZEM-004T) send. |

Decoding matches Synacl's ESP32 firmware bit for bit, so a tag configured once reads the same on either gateway, with two deliberate improvements: `u32`/`s32` are exact integers, and an `f32` that decodes to NaN or ±Infinity is left out of the reading instead of being published (the platform would drop the whole message). An `f32` is rounded to 7 significant digits, so `230.5000030517578` is published as `230.5`.

### How a read proceeds

The tags are read one by one over the shared connection. A tag that times out is retried once; an exception, a failed connect or a configuration error is not retried, because it would repeat itself. After a tag has timed out twice the remaining tags of that round are skipped (`skipped: the device did not answer an earlier tag`), so one dead unit cannot hold the shared connection for tags × 2 × 3 s. The driver logs only on change: one warning when tags start failing (`modbus-tcp: 192.168.1.50:502 unit 1 (device …): 2/5 tags failed (modbus/timeout)`) and one line when all of them read again.

### Reachability and reasons

The device is **reachable when at least one tag answered** in the last read. Otherwise the reason is the first of:

| Reason | Meaning | Fix |
|---|---|---|
| `TCP connect failed to <ip>:<port> (<code>)` | The connection was refused (`ECONNREFUSED`), the host is unreachable (`EHOSTUNREACH`), the name did not resolve (`ENOTFOUND`), … | Check the IP and port from a machine on the same LAN: `nc -vz <ip> 502`. A ping proves the device is on the network, not that a Modbus server listens on that port. |
| `modbus/timeout` | The TCP connect or a request got no answer within 3 s. The platform raises its own `modbus/timeout` event for this. | Usually a wrong port (the broker's `8883` is MQTT, not Modbus) or a wrong unit id behind a bridge; then the network path. |
| `modbus exception <n> (<name>) at <register>` | The device answered with an exception, e.g. `modbus exception 2 (illegal data address) at hr40`. | Check the address, register type and format against the device's register map. Names: 1 illegal function, 2 illegal data address, 3 illegal data value, 4 server device failure, 6 server device busy, 10 gateway path unavailable, 11 gateway target device failed to respond. |
| `no tag could be read` | Every tag failed for a reason that fits none of the above. | Look at the per-tag errors in the diagnostics snapshot. |
| `modbus-tcp device <id>: no valid device IP configured` / `port … is not a TCP port (1..65535)` / `modbusId … is not a unit id (0..255)` | The device could not be opened. | Fix the setting in the app. An unset address can only ever time out, so the driver says what is wrong instead. |

Register labels in reasons and logs are `hr<addr>` (holding), `ir<addr>` (input), `co<addr>` (coil), `di<addr>` (discrete) — the same labels the ESP32 firmware logs.

Per-tag errors: `<label>: address <n> is outside 0..65535`, `<label>: unknown register type "<x>"`, `<label>: f32 value is not a finite number (NaN or infinity)`, `skipped: the device did not answer an earlier tag`, `read cancelled` (the gateway was stopping).

### Writes

The app can command a write through this gateway; a write is acknowledged to the platform with the value written or an error.

| Command | Function | Accepted value |
|---|---|---|
| coil write | FC05 | any number; non-zero switches the coil on. The ack carries `1` or `0`. |
| holding register write | FC06 | one integer from −32768 to 65535; negatives are sent as two's complement. |

Not supported in 0.1: multi-register writes (FC15, FC16, an array value) — acknowledged with `multi-register writes not supported`; writes to input registers or discrete inputs — `<type> registers are read-only; only coil and holding can be written`; actuator-style writes — `actuator writes are not supported for protocol "modbus-tcp"`. A write that gets no answer is acknowledged with `no reply from <ip>:<port> unit <id> writing <label> (modbus/timeout)`.

### Trying it without hardware

A checkout of this repository includes a small Modbus TCP device: `node scripts/modbus-sim.js` listens on `127.0.0.1:1502`, answers every unit id, prints a ready-to-use tag list at start-up, moves the values a little every second, and prints writes as they arrive. Add a Modbus TCP device at that address in the app (the gateway and the simulator must run on the same machine, or use the machine's LAN address with `--host`). The script is not part of the npm package.

## RS-485 / Modbus RTU (`modbus-rtu`)

Reads serial Modbus RTU devices — energy meters, drives, PLCs, sensors — through a USB-RS485 adapter plugged into this machine. It serves the platform protocol **`rs485`**: the same device form, tags and catalog entries as on a Synacl ESP32 gateway, so a device can be moved between the two.

### Setting up a serial port (`config.json`)

The driver is **off until `config.json` names a serial port**. `init` writes `"serial": { "ports": {} }`, which means off: `rs485` is not in the capability report and the app does not offer it for this gateway.

```sh
sgw serial list                    # the adapters on this machine, and the path to use for each
sgw serial add /dev/ttyUSB0        # saved as the port named "main"
sudo systemctl restart synacl-gateway
```

`serial add` writes this into `config.json`, leaving everything else in the file as it was:

```json
"serial": { "ports": { "main": { "path": "/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0" } } }
```

`timeoutMs` is not written by `serial add`; add it by hand next to `path` when a device needs longer than a second to answer.

| Key | Meaning |
|---|---|
| port name (`main`) | 1–32 characters of `a-z`, `0-9`, `_` and `-`. This is what the app knows a port by. |
| `path` | The device path: `/dev/serial/by-id/…` or `/dev/ttyUSB0` on Linux, `/dev/cu.usbserial-…` on macOS, `COM3` on Windows. |
| `timeoutMs` | Optional, added by hand: `{ "path": "…", "timeoutMs": 2000 }`. How long a device may stay silent after a request before it counts as no reply: 100–10 000, default 1000. Set it above the slowest device on the line (see [Slow devices](#slow-devices-and-late-replies)). |

**The path lives only in this file.** A device set up in the app can pick one of these ports by its *name* and never by path, and with one port set up it does not have to pick at all. The gateway reports the names in its capability report (`sensorModels.rs485`), which is how the app can offer a choice when there are two.

On Linux, use the `/dev/serial/by-id/…` path. `/dev/ttyUSB0` is handed out in the order adapters are found, so it can become `ttyUSB1` after a restart or a replug; the `by-id` path belongs to the adapter. `serial list` prints it and `serial add /dev/ttyUSB0` saves it for you. Two adapters with identical chips and no serial number (many CH340 ones) share a `by-id` name: use `/dev/serial/by-path/…`, which names the USB socket instead.

A changed `serial` section takes effect on `sudo systemctl reload synacl-gateway` (or `kill -HUP <pid>`): the gateway restarts in-process and logs `modbus-rtu: serial port set up: main`. The gateway's log names a port by its name and never by its path: log lines can be read from the platform (the debug report and the live log), the path cannot. `sgw serial list` and `sgw doctor` print paths, on this machine only.

### Permission to open the port (Linux)

A serial port belongs to a group, usually `dialout` (`uucp` on Arch). The gateway's user must be in it:

```sh
sudo usermod -aG dialout "$USER"       # then log out and in again
sudo systemctl restart synacl-gateway  # the service picks the group up when it starts
```

Until then RS-485 devices read `serial/permission_denied`. `sgw serial list` shows `ACCESS NO` for such a port and `sgw doctor` names the group to join. The systemd unit from `service install` needs no change. **One program per port**: a serial monitor, ModemManager or a second gateway holding the port gives `serial/busy`.

### Trying a device before adding it

```sh
sgw serial probe --id 1 --baud 9600 --parity N --data-bits 8 --stop-bits 1 --fc 3 --addr 0 --count 2
```

sends one read and prints the request, the reply, each register as hex, `u16` and `s16`, and each pair of registers as `u32`, `s32` and `f32` in both word orders. `--fc` is 1 (coils), 2 (discrete inputs), 3 (holding registers) or 4 (input registers); `--addr` is the 0-based protocol address; `--parity` is `N`, `E` or `O`. `--port <name|path>` may be left out when exactly one port is set up or exactly one adapter is plugged in. It exits `0` when the device replied, `1` on no reply, an exception or a port that could not be opened, `2` on bad arguments. The Modbus RTU tester at synacl.com copies out exactly this line. Stop the gateway first when it is using the same port.

### Device settings

| App label | Key | Meaning |
|---|---|---|
| **Modbus Device ID** | `modbusId` | The unit (slave) id, 1–247, default 1: a whole number, or one written in plain digits (`"7"`). `0` is the broadcast address and is refused. |
| **Baud Rate** | `baudRate` | Default 9600. |
| **Data Bits** | `dataBits` | Default 8 (Modbus RTU needs 8). |
| **Stop Bits** | `stopBits` | 1 (default) or 2. `1.5` is refused with `serial/bad_settings`: no USB adapter does it with 8 data bits. |
| **Parity** | `parity` | `0` none (default), `1` even, `2` odd. |
| **Serial port** | `serialPort` | Optional: the name of a port from this gateway's `config.json`. Left out, the device uses the gateway's only port. |
| **Publish Interval (ms)** | `tickDuration` | How often a reading is published. Default 10 000 ms, same clamping as the other drivers. |

Every device on one RS-485 line has its own unit id and normally the same baud rate, data bits, stop bits and parity. The settings arrive exactly as the app saved them, so numbers may be strings (`"19200"`) and keys that belong to other protocols may be present; those are ignored, and a TCP `port` in particular is never read.

Tag settings are the Modbus TCP ones — [address, register type, format and word order](#tag-settings-2) — and decode the same way.

### How the line is shared

An RS-485 line carries one request at a time, and Modbus RTU has no way to tell which request a reply answers. So each port has **one queue with one request in flight**, whatever the number of devices on it:

- Devices are read one tag at a time and take turns tag by tag. There is no batching: each tag is one request.
- Whatever is still in the receive buffer is thrown away before every request. A reply counts only when its unit id, function, length and CRC all match the request; the 3.5-character silence between frames is kept.
- No reply within `timeoutMs` is retried once, with the same request. A damaged reply is retried once too.
- A unit that left a request unanswered is **asked nothing else for 5 × `timeoutMs`** (10 s at most), or until its late reply has arrived and been thrown away. Its device reads `modbus/timeout` meanwhile, at no cost to the line; the other units are read as usual. See [Slow devices](#slow-devices-and-late-replies) for why.
- A device that said nothing at all gets one attempt, not two, when it is asked again. A dead unit therefore costs the line two timeouts when it goes silent and one per 5 × `timeoutMs` after that.
- After one tag got no intact reply, the remaining tags of that round get one attempt each; after a second, the rest of the round is skipped (`skipped: the device did not answer earlier tags`).
- A timeout or a damaged reply does **not** close the port. It is reopened only when it fails or disappears — the open is then retried on every read, so a replugged adapter is picked up by itself — or when the next device asks for other bus settings. Devices on one port that disagree about the settings make the port reopen between them and are warned about once.

A unit's settings (`conn`) and a tag's register type come from the platform as they were typed. Anything that is not a valid value is refused with a reason and nothing is sent: a unit id that is not a whole number, a baud rate with a decimal point, a parity or register type that is not one of the listed ones. Values repeated in a reason or a log line are cut short.

Each read has `min(0.8 × interval, 10 s)` in all, queueing included. With many devices on one line at 9600 baud, a request and its reply typically take a few tens of milliseconds through a USB adapter, so 100 tags take seconds. Give a long line a longer publish interval rather than a shorter timeout.

### Reachability and reasons

The device is **reachable when at least one tag answered** in the last read. (A round in which nothing could be asked, because the unit still owes a late reply, reports the unit as it was last heard on that line, by any device on that unit id: reachable if it sent an intact reply within about one quarantine, unreachable otherwise. That round's tags read `modbus/timeout`.) Otherwise the reason is the first of:

| Reason | Meaning | Fix |
|---|---|---|
| `serial/no_port` | No serial port is set up in `config.json`, the device names one that is not there, or the gateway has several and the device does not say which. | `sgw serial add <path>`, then restart; or pick the port on the device in the app. The gateway's log names the ports that are set up. |
| `serial/port_missing` | The path is not there: the adapter is unplugged, or `/dev/ttyUSB0` became another number. | Plug it in; use the `/dev/serial/by-id/…` path. Reading resumes by itself. |
| `serial/permission_denied` | This user may not open the port. | [Join the port's group](#permission-to-open-the-port-linux) and restart the service. |
| `serial/busy` | Another program has the port open. On Windows this is what `Access denied` on a COM port means. | Close the other program; `sudo systemctl disable --now ModemManager` if it grabs USB serial devices. |
| `serial/bad_settings` | Baud rate, data bits, stop bits or parity that are not valid (stop bits `1.5` included) or that the adapter refused. | Fix the device's settings in the app. |
| `serial/unavailable` | The serial library did not load on this machine. It is an optional dependency with a native part. | Install without `--omit=optional`, or use the installer from synacl.com; `sgw doctor` shows the cause. |
| `serial/error` | The system refused to open or use the port for a reason that is none of the above, or the open did not finish within 5 s. | The gateway's log has the system's own words (`modbus-rtu: cannot open port "main": …`, with the port's name where the system said its path); `sgw doctor` tries the port too. The open is retried on every read. |
| `modbus/timeout` | The port is fine and the unit said nothing in time — or it is being left alone after an unanswered request. The platform raises its own `modbus/timeout` event for this. | Wiring first (A and B swapped is the usual cause), then the unit id, then baud rate and parity. `sgw serial probe` tests one read. If the log says the unit `answered after the reply timeout`, raise `timeoutMs`. |
| `modbus/crc` | Bytes arrived but no intact reply: a wrong CRC, or a reply cut short. | Usually the wrong baud rate or parity. On a long line: missing termination, or two devices with the same unit id answering at once. |
| `modbus exception <n> (<name>) at <register>` | The device answered with an exception, e.g. `modbus exception 2 (illegal data address) at hr40`. Same wording as Modbus TCP. | Check the address, register type and format against the device's register map. |
| `modbusId … is not a unit id (1..247)` | The unit id is 0, above 247 or not a whole number. | Fix it in the app. |
| `no tag could be read` | Every tag failed for a reason that fits none of the above. | Look at the per-tag errors in the diagnostics snapshot. |

The driver logs on change only: one line when a device starts failing (`modbus-rtu: port "main" unit 3 (device …): 2/5 tags failed (modbus/timeout)`), one when a port cannot be opened, and one when either works again.

### Slow devices and late replies

A Modbus RTU reply carries no id. A reply that arrives after its request was given up looks exactly like the answer to the next request for a register of the same kind, and would be published under the wrong tag. The driver therefore keeps track of what each unit still owes:

- A unit that left a request unanswered is asked nothing else until that reply has arrived (it is thrown away, also when it arrives in the middle of another request) or the quarantine has passed. **The quarantine is 5 × `timeoutMs`, capped at 10 s**: 5 s at the default, but only 2 × the timeout at `timeoutMs` 5000 and 1 × at 10 000. A reply later than timeout plus quarantine is beyond what the driver can guard against: set `timeoutMs` above the slowest device.
- The one request still allowed is the same one again, straight away (the retry): whichever of the two replies comes back is a right answer for that tag. One reply may then still be on its way, so the unit stays closed until it has been seen and thrown away, or a full quarantine has passed; the device's remaining tags read `modbus/timeout` at once for that round, which returns with the values it has, and the device stays reachable. A single lost frame therefore costs that device's other tags one quarantine.
- Writes are held back only by an owed **write** reply. A late reply to a read has another function code than a write's acknowledgement and cannot be taken for it, so a command to a healthy unit goes out even when a poll was just lost.
- The first late reply seen from a unit is logged once: `unit 3 on port "main" answered after the reply timeout (1000 ms) … raise "timeoutMs"`. A unit a little slower than the timeout delivers only the first tag of each round (on the retry); one slower than twice the timeout reads `modbus/timeout`. Either way, raise `timeoutMs`.

**A register the unit ignores.** Most devices refuse an address they do not have with an exception, which is an answer and costs nothing. Some say nothing instead. Because every unanswered request closes the unit for 5 × `timeoutMs`, such a tag is treated specially once the unit has answered its other tags in the same round: it is asked last, with one attempt, in the next round; after a second miss it is asked again a minute later and then every five minutes, and reads `modbus/timeout` in between without being sent. The log says once `tag "…" gets no answer while the unit answers its other tags`. Each time it is asked, the device's other tags miss the rounds that fall into the following 5 × `timeoutMs`; the device stays reachable. Remove the tag, or correct its address.

### Writes

As on Modbus TCP: a coil write is FC05 and takes exactly `0`/`1` (or `false`/`true`); a holding register write is FC06 with one integer from −32768 to 65535; the acknowledgement carries the value written or an error. Multi-register writes (FC15, FC16) and writes to unit 0 (broadcast) are refused.

A write is **sent once**. The acknowledgement tells the two kinds of failure apart:

- `… was not sent`: nothing went onto the line, and the write can be repeated safely. This is said when the unit did not answer the read made first (below), when the unit still owes the reply to an earlier write, when the line was not free in time (`bus busy: port "main" was not free within 8.5 s`), or when 8 writes were already waiting on that port (`bus busy: 8 writes are already waiting`).
- `… the write may or may not have been carried out`: it was sent and no intact acknowledgement came back (`no reply from unit 3 on port "main" after writing hr10 (modbus/timeout): …`). The gateway never repeats it by itself: read the register back, or send it again knowingly.

The unit's acknowledgement of a write is the request itself, byte for byte — and so is what an RS-485 adapter that hears its own transmissions (many two-wire ones) delivers back. The driver learns from every read whether the adapter does this, since a read's reply never equals its request. Until it knows (after the port was opened or replugged, before any read), **a write is preceded by one read of the same register** (FC03 for a holding register, FC01 for a coil): no reply to it and the write is not sent; a reply or an exception settles the question. If the unit still owes read replies at that moment, this read waits for them inside the write's deadline. On an echoing adapter a write counts only when the frame comes back twice; an echo seen once counts as the adapter's nature until the port is lost, so one damaged echo cannot make a later write trust a single copy (the result is then `may or may not have been carried out`, never ok). One limit remains: an adapter that shows no echo on reads but does echo a write would have that write acknowledged even when the unit is dead; no hardware known to us behaves this way. A device whose registers change when they are read (a few clear a counter that way) sees that one extra read at most once per time the port is opened.

A write goes ahead of the reads that are waiting, but writes and reads alternate while both wait, so a burst of commands cannot stop the polling. The platform gives a write up after 10 s, and a write must not be answered by the unit after that. So a write (and the read before it) waits for its reply `min(timeoutMs, 4 s)`, and it may be sent no later than 10 s minus that wait minus 0.5 s after the gateway received it — 8.5 s at the default `timeoutMs`, 5.5 s at 4000 and above. The deadline is checked just before the frame is sent: a command that waited too long is dropped and acknowledged as not sent, never carried out late.

### In the gateway's container

Give the container the device and the group that owns it on the host (the image runs as `node`, uid 1000, not root):

```sh
docker run -d --init --restart unless-stopped -v synacl:/data \
  --device /dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0:/dev/ttyRS485 \
  --group-add "$(stat -c %g /dev/ttyUSB0)" \
  --name synacl-gateway ghcr.io/synacl-iot/synacl-gateway
docker exec synacl-gateway synacl-gateway serial add /dev/ttyRS485
docker restart synacl-gateway
```

`--device` maps the adapter to a fixed name inside the container, where there is no `/dev/serial/by-id`. Docker resolves the path when the container is created, so after the adapter was unplugged the container has to be recreated (or restarted with the adapter back in) before the port works again. Without `--group-add` the reads fail with `serial/permission_denied`; without `--device`, `serial/port_missing`. With the identity in environment variables and no `config.json` yet, `serial add` creates one that holds only the `serial` section. In Compose: `devices: ["/dev/serial/by-id/…:/dev/ttyRS485"]` and `group_add: ["20"]` with the group's number from `stat -c %g`.

### Windows and macOS

On Windows the path is the COM port (`COM3`); `sgw serial list` shows it, and the adapter needs its driver before it gets one. Windows usually installs it by itself shortly after the adapter is plugged in; if `serial list` shows nothing, look in Device Manager for a **USB Serial Port** with a warning mark under **Other devices**, choose **Update driver** on it or **Action → Scan for hardware changes** (`pnputil /scan-devices` from an administrator prompt does the same), and install the chip maker's driver if Windows finds none (FTDI and CH340 adapters each have their own). On macOS use the `/dev/cu.usbserial-…` or `/dev/tty.usbserial-…` name `serial list` prints. Neither has a group to join.

### Trying it without hardware

With `socat` installed, two linked pseudo-terminals stand in for the line: `socat -d -d pty,raw,echo=0,link=/tmp/ttyA pty,raw,echo=0,link=/tmp/ttyB`, a Modbus RTU simulator on `/tmp/ttyB`, and `sgw serial probe --port /tmp/ttyA`.

## Command output (`exec`)

Runs commands that you define in this gateway's `config.json` and publishes what they print: a backup's age, a queue length, a disk's free space, whether a check script succeeded. The app can only pick a command **by its name**; which program runs, with which arguments, is decided on this machine and nowhere else. It is not a remote shell — see [security](security.md#commands-exec).

### Defining commands (`config.json`)

```json
"exec": {
  "commands": {
    "backup_age_h": { "argv": ["/usr/local/bin/backup-age", "--hours"], "parse": "number", "minIntervalMs": 60000 },
    "root_used_pct": { "argv": ["/usr/bin/df", "--output=pcent", "/"], "parse": "number" },
    "nightly_ok": { "argv": ["/usr/local/bin/check-nightly"], "parse": "exit", "timeoutMs": 30000 },
    "queue": { "argv": ["/usr/local/bin/queue-stats", "--json"], "parse": "json" }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| the command's name | — | 1–64 characters: lowercase letters, digits, `_` and `.`. This is what the app offers and what a tag's `metric` names. |
| `argv` | required | The program and its arguments. `argv[0]` must be an **absolute path**: there is no shell and no `PATH` lookup for the program, so `\|`, `>`, `$VAR`, `~` and `*` are passed to it literally. For shell features, write a script and name the script (or use `["/bin/sh", "-c", "…"]` — the line still lives only in this file). |
| `parse` | `number` | How the output becomes a value — see below. |
| `timeoutMs` | `10000` | 100 to 300 000. A command still running after this is killed, with everything it started. |
| `minIntervalMs` | `5000` | The command runs at most once per this many milliseconds, never more often than every 5 s (a smaller value is raised to 5000, with a warning). |

A command with a problem (a relative path, an unknown `parse`, a name the app could not use) is logged at start-up (`exec command "x" is not usable: …`) and left out; the others work. Keys other than these four (`env`, `cwd`, `shell`, …) are ignored with a warning. Edit the file, then `sudo systemctl reload synacl-gateway` (or `kill -HUP <pid>`): a changed `exec` section restarts the gateway in-process, and it reports the new command list to the platform when it reconnects. On start the log says `exec: 4 commands available: backup_age_h, root_used_pct, nightly_ok, queue`.

### Parsing the output

| `parse` | The value | No value (tag error) when |
|---|---|---|
| `number` | The first number in what the command printed: `load: 0.42` → `0.42`, `Use%\n 41%` → `41`, `1.5e3` → `1500`. | there is no number: `exec/parse` |
| `json` | The output parsed as JSON; the tag's **JSON path** picks the value, in the same dot notation as the MQTT bridge (`disk.free_gb`, `items.0.value`). `true`/`false` become `1`/`0`, numeric strings become numbers, other strings are kept (at most 256 characters). Several tags may pick different values from one command. | the output is not JSON, nothing is at the path, or the path leads to an object, array or `null`: `exec/parse` |
| `exit` | The exit code, as a number (`0` = success). The output is not read at all. | the program could not be started: `exec/exit_127` / `exec/exit_126` |
| `text` | The output with surrounding whitespace removed, cut to 256 characters. | the output is empty: `exec/parse` |

With `number`, `json` and `text`, a non-zero exit code is an error (`exec/exit_<n>`), never a value. With `exit` it *is* the value. A command ended by a signal exits with 128 + the signal number (`143` for SIGTERM), as in a shell.

### How a command runs

- **No shell**, the program at the absolute path in `argv[0]`, with exactly the arguments in `argv`.
- **Environment**: only `PATH`, `HOME` and `LANG`, taken from the gateway's own environment (plus `SystemRoot` on Windows, without which Windows programs do not start). Nothing else is passed — in particular not `SYNACL_PASS`. A command that needs more sets it itself, in a script.
- **Working directory**: the driver's own directory, `$SYNACL_GATEWAY_HOME/driver-data/exec`.
- **Input**: none — standard input is closed, so a command that waits for input ends at once.
- **Output**: standard output is read up to 64 KB; a command that prints more is killed and the tag gets `exec/parse`. Standard error is discarded: it is never logged or published (run the command by hand to see its messages).
- **Process group** (Linux, macOS, BSD): each command runs in a group of its own. On timeout the whole group is killed, and when the command exits anything it left running in the group is killed too, so nothing outlives a run. On Windows only the command's own process is killed on timeout; programs it started may keep running.
- **Permissions**: the gateway's own user. Under the systemd unit (`NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=read-only`, `PrivateTmp`) a command cannot gain privileges — `sudo` inside it fails —, cannot write outside the gateway's directory, and has its own `/tmp`.

### When a command runs

One run per command at a time: every tag that names it, on any device, shares that run. A command runs at most once per `minIntervalMs`, counted from the end of its previous run; inside that window a read — including **Read now** — gets the last result again (a failure too), so a burst of requests never starts a burst of processes. The gateway gives up waiting on a read after 80 % of the interval (at most 10 s; 5 s for Read now); that does not kill the command, which runs to its own `timeoutMs`, and the next read gets its result.

### Device settings

| Key | Meaning |
|---|---|
| `sampleIntervalMs` | How often a reading is published. Default 10 000 ms; the platform accepts 5 000 ms and up. A command still runs no more often than its `minIntervalMs`. |

### Tag settings

| Key | Meaning |
|---|---|
| `metric` | The name of a command in this gateway's `config.json`. The app offers the names the gateway reported. |
| `jsonPath` | With `parse: json`, the dot path of the value. Ignored (logged once) for the other modes. |

### The capability report

`exec` is listed in this gateway's capability report — and therefore offered in the app — **only when `config.json` defines at least one usable command**, and the report carries the command names (`sensorModels.exec`) so the app can offer them. A gateway without commands does not list `exec`; a device configured earlier still gets an answer (`exec/unknown_command`).

### Reachability and reasons

The device is reachable when at least one tag got a value; otherwise its reason is the first failing tag's.

| Reason | Meaning | Fix |
|---|---|---|
| `exec/unknown_command` | The tag names a command this gateway's `config.json` does not define (or no command). | Add the command, or pick one of the names the gateway reports. The log lists the known ones. |
| `exec/timeout` | The command did not finish within `timeoutMs` and was killed (also reported when the gateway was stopping, or a read was cancelled before the command finished). | Raise `timeoutMs`, or make the command faster. |
| `exec/exit_<n>` | The command exited with code `n` (with `parse` `number`, `json` or `text`). `127`: the program was not found; `126`: it cannot be run (not executable, no permission). | Run it by hand as the gateway's user: `sudo -u <user> /usr/local/bin/…`. |
| `exec/parse` | The output did not give a value: no number, not JSON, nothing at the JSON path, no output, or more than 64 KB. | Check what the command prints, and the tag's JSON path. |
| `exec/config_insecure` | `config.json` can be changed by someone other than the gateway's user: it is writable by its group or by every user, or owned by another user (not root); or the directory holding it (for a symlink, also the directory holding its target) is writable by its group or every user without the sticky bit, or owned by another user (not root). Every command is refused — and so is every driver listed in `drivers` — and the gateway says so in one line at start-up (`…/config.json: refusing its exec commands …`); `status` and `doctor` show it too. The check is made on the file as it was read, not on whatever is at the path later. | Run the fix the line names — `chmod 600` the file (owned by the gateway's user), or `chmod go-w` its directory — then **restart** the gateway (`sudo systemctl restart synacl-gateway`): a reload is not enough, because `chmod` leaves the file's contents unchanged and a reload acts only on changed settings. On Windows nothing is checked. A configuration from environment variables alone has no file, so it has no commands: exec devices report `exec/unknown_command`. |

Per-tag errors are the reason, sometimes followed by a detail: `exec/parse: nothing at "disk.free"`, `exec/exit_127: program not found`, `exec/timeout: killed after 10000 ms`. They never contain the command's output or arguments. A failing command is logged once when it starts failing (`exec: command "backup_age_h" exited with code 2 (exec/exit_2)`) and once when it works again; its arguments and output never appear in the log, which can be streamed to the platform.

## Docker containers (`docker`)

Reads the state of one container — or counts of all containers — from the Docker Engine API on this machine. It is **read-only**: it cannot start, stop, create or exec into anything, and it does not read container logs.

### Switching it on (`config.json`)

The driver is **off until `config.json` says where the engine is**. `init` writes `"docker": {}`, which means off: there is no default socket, so access to Docker on this machine — membership of the `docker` group, say — never by itself lets the platform read containers. To switch it on, set the socket (usually `/var/run/docker.sock`; `//./pipe/docker_engine` on Windows):

```json
"docker": { "socketPath": "/var/run/docker.sock" }
```

or, for an engine or a socket proxy reached over TCP, `"docker": { "host": "http://127.0.0.1:2375" }`. Only plain HTTP is supported for `host`; TLS to the engine (port 2376) is not. With both set, `socketPath` is used and a warning logged. The address comes only from this file, never from the app. Then `sudo systemctl reload synacl-gateway` (or `kill -HUP <pid>`): a changed `docker` section restarts the gateway in-process, and the log says `docker: reading the Docker engine at /var/run/docker.sock`.

Switched on, `docker` is listed in the capability report, and so offered in the app, together with the names of the containers (below). Switched off, it is not listed and no names are reported; a Docker device configured earlier still gets an answer, `docker/no_socket` with the detail `Docker is not switched on in config.json`.

The gateway's user needs access to the socket — normally membership of the `docker` group (`sudo usermod -aG docker <user>`, then restart the gateway's service). **That access is equivalent to root on the machine**: read [security](security.md#docker-docker) first; a socket proxy that allows only reads is the safer set-up. For the gateway's own container image, see [Docker](docker.md#docker-devices-giving-the-container-the-socket).

### The container names

Switched on, the gateway reports the names of the containers on the engine — running and stopped, as `docker ps -a` shows them — in its capability report (`sensorModels.docker`), so the app can offer them when you add a Docker device; you can still type any name. Names only, without the leading `/`, sorted, at most 100, and only names a device could use (see `container` under Device settings); never ids, images, labels, environment or state. The list comes from the same request the engine summary uses, `GET /containers/json?all=1`, with a 2 s limit, and is taken:

- at start-up and at every in-process restart (a reload that changes `config.json`, a restart from the app). The first capability report waits for it, at most 2 s after start-up; start-up and the devices do not. When the engine cannot be reached or does not answer in time, the report lists `docker` without names, and the log says `docker: could not list the containers (…); reporting docker without container names` once;
- on every reload (`sudo systemctl reload synacl-gateway`, or `kill -HUP <pid>`);
- once a minute while the gateway is online and has at least one Docker device. Without a Docker device the gateway asks the engine nothing between start-up and a reload.

The report is sent again only when the names changed. When a later list fails, the last one stays reported. An engine with no containers gives an empty list.

To keep the names on this machine, opt out and reload:

```json
"docker": { "socketPath": "/var/run/docker.sock", "reportContainers": false }
```

`docker` is still listed and Docker devices still read; the app offers no list, and you type the container's name, as before. `reportContainers` is `true` when left out; a value other than `true` or `false` is read as `false`, with a warning.

### Device settings

| Key | Meaning |
|---|---|
| `container` | The container's name or id, as `docker ps` shows it (`nginx`, `3f2a9c1e7b41`): 1–128 characters, letters, digits, `_`, `.` and `-`, starting with a letter or digit. **Empty** for the engine summary. |
| `sampleIntervalMs` | How often a reading is published. Default 10 000 ms; the platform accepts 10 000 ms and up. |

### Metrics — a container

| Metric | Unit | Value |
|---|---|---|
| `running` | 1/0 | `1` when the engine reports the container *running*; `0` when it is stopped (exited, created, dead), paused or restarting. |
| `health` | 1/0 | The healthcheck's verdict: `1` healthy, `0` unhealthy, and `0` while the container is not running. Left out while the check is still *starting*. A container without a healthcheck gives the tag error `docker/no_healthcheck`. |
| `restart_count` | — | How many times the engine has restarted the container under its restart policy. |
| `exit_code` | — | The exit code of the last run (`0` while it is running). |
| `uptime_s` | s | Seconds since the container started; `0` when it is not running. |
| `cpu_pct` | % | CPU use averaged since this device's previous reading, computed as `docker stats` does: 100 % is one CPU fully used, so up to N × 100 % on N CPUs. Missing from the first reading after the device is opened or the container (re)starts: a one-shot stats answer has no earlier sample to compare with, so the driver keeps its own. `0` when the container is not running. Computed for Linux containers. |
| `mem_used_pct` | % | Memory in use as a share of the container's limit (of the machine's memory when it has none), as `docker stats` shows it. `0` when not running. |
| `mem_bytes` | bytes | Memory in use: the usage minus the inactive file cache (`total_inactive_file` with cgroup v1, `inactive_file` with v2), as `docker stats` computes it. `0` when not running. |
| `oom_killed` | 1/0 | `1` when the kernel killed the container's last run for running out of memory. |

The stats request is made only when the device has a `cpu_pct`, `mem_used_pct` or `mem_bytes` tag. Percentages are rounded to two decimals.

### Metrics — the engine summary (no container)

| Metric | Value |
|---|---|
| `containers.running` | Containers the engine reports running. |
| `containers.stopped` | Containers neither running nor paused — exited, created, restarting, dead —, the same split as `docker info`. |
| `containers.unhealthy` | Running containers whose healthcheck says unhealthy. |

A container metric on an engine-summary device, an engine metric on a container device, or an unknown metric is a tag error that says so.

### What the driver asks the engine

Exactly these requests, all `GET`; any other is refused before it is sent:

| Request | When |
|---|---|
| `/containers/<container>/json` | every read of a container device |
| `/containers/<container>/stats?stream=false&one-shot=true` | only with a CPU or memory tag, and only while the container runs |
| `/containers/json?all=1` | every read of an engine-summary device; and for [the container names](#the-container-names) |
| `/_ping` | diagnostics only |

From the answers the driver reads only the state fields behind the metrics above, and the names in the container list — never the container's environment (`Config.Env`), labels or mounts, which are not logged or published either. An answer over 4 MiB, or no answer within 5 s, is `docker/api_error`.

### Reachability and reasons

A container device is reachable when the engine answered for the container: a stopped container is reachable and reads `running = 0`; a missing one is unreachable. An engine-summary device is reachable when the engine answered.

| Reason | Meaning | Fix |
|---|---|---|
| `docker/no_socket` | The engine cannot be reached: the driver is not switched on (`config.json` sets neither `docker.socketPath` nor `docker.host`), no socket at the path (Docker is not installed, or the socket is not mounted into the gateway's container), the daemon is not running, the TCP host refused, or the `docker` section of `config.json` is invalid (logged at start-up). | [Switch it on](#switching-it-on-configjson); `docker info` as the gateway's user; check `docker.socketPath`. |
| `docker/permission_denied` | The socket is there but the gateway's user may not use it (`EACCES`), or a socket proxy refused the request (HTTP 401/403). | Add the user to the `docker` group and restart the service; on a proxy, allow reading containers. |
| `docker/no_such_container` | The engine knows no container by that name or id (removed, renamed, a typo), or the configured value is not a valid name. | `docker ps -a`. Use the name rather than the id: Compose keeps names when it recreates a container. |
| `docker/no_healthcheck` | (tag error on `health`) The container has no healthcheck. | Add a `HEALTHCHECK` to the image or `healthcheck:` in Compose, or remove the tag. |
| `docker/api_error` | Anything else: an HTTP error from the engine, an answer that is not JSON or is over 4 MiB, no answer within 5 s, or a figure the engine did not report. | The engine's own log (`journalctl -u docker`). |

Per-tag errors are the reason, sometimes followed by a detail (`docker/no_healthcheck: the container has no healthcheck`, `docker/api_error: memory limit not reported by the engine`), plus two notes that are not failures: `cpu_pct needs a second reading …` and `health: the healthcheck has not reported yet (starting)`. A device that starts failing is logged once (`docker: device … (container nginx): cannot reach the Docker engine at /var/run/docker.sock (ENOENT) (docker/no_socket)`) and once when it reads again.
