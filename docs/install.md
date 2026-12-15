# Install without Node.js

On Linux (glibc) and macOS, one line installs synacl-gateway with its own Node.js runtime. The machine needs no Node.js, npm or compiler (Windows: see [Windows](#windows)):

```sh
curl -fsSL https://synacl.com/install | sh
```

Then link the machine to your Synacl account and keep the gateway running:

```sh
sgw login
sgw service install     # Linux with systemd
```

`sgw` is the short name; `synacl-gateway` is the same program.

## What the installer does

1. Works out the machine: Linux or macOS, the processor (x64, arm64, or 32-bit ARMv7 — also a 32-bit system on a 64-bit kernel, like 32-bit Raspberry Pi OS on a Pi 4), and the C library. It stops with a message on anything it has no build for (see [Not supported](#not-supported)).
2. Downloads `sgw-<version>-<os>-<arch>.tar.gz` from the matching [GitHub release](https://github.com/synacl-iot/synacl-gateway/releases).
3. Checks the download's SHA-256 against the value written into the installer when the release was built. A mismatch stops it before anything is unpacked.
4. Unpacks it next to the install directory and runs the new copy once (`sgw --version`) to prove it works on this machine. Only then does it move the new version into place, by renaming the directory, and delete the previous one. It asks the previous copy for its version (to print `Upgraded from …`) only when everything in it belongs to root or to you and nothing in it is writable by group or others; otherwise it warns and replaces it without running it.
5. Links `sgw` and `synacl-gateway` into the bin directory, and tells you when that directory is not on your `PATH`, with the line to add.
6. If a `synacl-gateway` systemd service runs this install, restarts it so the new version takes over. As root it restarts the system service; as a normal user it restarts a user service (`service install --user`), and for a system service it prints `sudo systemctl restart synacl-gateway` for you to run.
7. Prints what to do next.

It never asks a question, never runs `sudo` by itself, and changes nothing outside the directories below. The whole script runs only once it has been downloaded completely, so a connection cut halfway does nothing.

## Where the files go

| | As a normal user | As root, or with `--system` |
|---|---|---|
| Program | `~/.local/lib/synacl-gateway/` | `/opt/synacl-gateway/` |
| Commands | `~/.local/bin/sgw`, `~/.local/bin/synacl-gateway` | `/usr/local/bin/sgw`, `/usr/local/bin/synacl-gateway` |

Settings, state and the store-and-forward buffer stay where they always are: `~/.synacl-gateway` of the user who runs the gateway (or `$SYNACL_GATEWAY_HOME`). The installer never touches them, except `--uninstall --purge`.

Inside the program directory:

| Path | What it is |
|---|---|
| `bin/node` | the official Node.js binary, unmodified: Node.js 24 LTS, or Node.js 22 LTS on 32-bit ARM (Node.js 24 has no 32-bit ARM build) |
| `bin/sgw`, `bin/synacl-gateway` | small `sh` launchers that run `lib/` with `bin/node` |
| `lib/` | the npm package exactly as published, with its production dependencies |
| `install-method`, `node-LICENSE` | how it was installed (read by `sgw upgrade`), and Node.js's license |

The bundled Node.js is used only by synacl-gateway: nothing called `node` is put on your `PATH`, and a Node.js you already have is left alone. `sgw service install` writes a unit that points at `bin/node` and `lib/` inside the program directory, a path that stays the same across upgrades.

## Options

Options go after `sh -s --`:

```sh
curl -fsSL https://synacl.com/install | sh -s -- --system           # /opt + /usr/local/bin (needs root)
curl -fsSL https://synacl.com/install | sudo sh                      # the same, as root
curl -fsSL https://synacl.com/install | sh -s -- --uninstall
curl -fsSL https://synacl.com/install | sh -s -- --uninstall --purge
```

| Option | |
|---|---|
| `--system` | install system-wide even when not root (needs write access to `/opt` and `/usr/local/bin`) |
| `--version <v>` | the version to install. Each installer carries the checksums of its own release only; for another version use that release's installer: `curl -fsSL https://github.com/synacl-iot/synacl-gateway/releases/download/v<v>/install.sh \| sh` |
| `--uninstall` | remove the program and its two links |
| `--purge` | with `--uninstall`: also remove `~/.synacl-gateway` (settings, state, buffered readings) |

## Upgrade

Run the install line again. It replaces the program in place and restarts a running service that uses it (see step 6 above). `sgw upgrade` prints the right command for however this copy was installed (install line, npm or Docker); it runs nothing itself.

The bundled Node.js is updated with synacl-gateway releases, so upgrading also picks up Node.js fixes. synacl-gateway does not update itself.

## Uninstall

```sh
sgw service uninstall                                         # first, if you installed the service (--user for a user service)
curl -fsSL https://synacl.com/install | sh -s -- --uninstall
```

The installer refuses to remove a program that a systemd unit still points at, and says which `service uninstall` to run. Your settings and state in `~/.synacl-gateway` are kept; add `--purge` to remove them too. For a system-wide install, run it as root (`| sudo sh -s -- --uninstall`); `--purge` then also removes the `~/.synacl-gateway` of the user who ran `sudo`. A directory named by `$SYNACL_GATEWAY_HOME` is never removed: delete it yourself.

## Check a download by hand

Every release lists `SHA256SUMS` and carries a build provenance attestation for each file, signed in the release workflow. To check before you run anything:

```sh
v=0.2.0 t=linux-arm64      # the version and your target: linux-x64, linux-arm64, linux-armv7l, darwin-arm64, darwin-x64 (Windows: below)
base=https://github.com/synacl-iot/synacl-gateway/releases/download/v$v
curl -fsSLO "$base/sgw-$v-$t.tar.gz" -O "$base/SHA256SUMS" -O "$base/install.sh"

sha256sum -c SHA256SUMS --ignore-missing                       # macOS: shasum -a 256 -c SHA256SUMS --ignore-missing
gh attestation verify "sgw-$v-$t.tar.gz" -R synacl-iot/synacl-gateway
gh attestation verify install.sh -R synacl-iot/synacl-gateway

less install.sh                                                # read it
sh install.sh                                                  # it downloads the same tarball and checks the same hash
```

`gh attestation verify` proves the file was built by this repository's release workflow from the tagged commit. The `install.sh` at `https://synacl.com/install` is a copy of the latest release's `install.sh`. On Windows the same works for `sgw-<v>-win-x64.zip` and `install.ps1`; without `sha256sum`, compare `(Get-FileHash sgw-<v>-win-x64.zip).Hash` with its line in `SHA256SUMS` (the case differs, the digits must not).

## Windows

On 64-bit x86 (x64) Windows 10 or newer, one line in PowerShell installs synacl-gateway with its own Node.js runtime. It needs no Node.js and no administrator rights:

```powershell
irm https://synacl.com/install.ps1 | iex
```

Then, in the same window or a new one:

```powershell
sgw login
sgw run
```

What it does:

1. Checks the processor. Only x64 has a build; Windows on ARM and 32-bit Windows are refused with the npm alternative (see [Not supported](#not-supported)).
2. Downloads `sgw-<version>-win-x64.zip` from the matching GitHub release and checks its SHA-256 against the value written into the installer when the release was built. A mismatch stops it before anything is unpacked.
3. Unpacks it next to the install folder, runs the new copy once (`sgw --version`), and only then swaps it in by renaming the folder. A failed download, check, unpack or swap leaves the installed version as it was. It refuses to start while a gateway from this install is running: stop it first.
4. Adds the `bin` folder to your **user** `PATH` (never the machine `PATH`) and to the PowerShell window it runs in, and warns when another `sgw` (an npm install) comes first on `PATH`.

It never asks a question. The script runs only once it has been downloaded completely: everything is inside one function that the last line calls.

| | |
|---|---|
| Program | `%LOCALAPPDATA%\synacl-gateway\` |
| Commands | `sgw.cmd` and `synacl-gateway.cmd` in `%LOCALAPPDATA%\synacl-gateway\bin\`, which is on your user `PATH` |
| Settings, state and buffer | `%USERPROFILE%\.synacl-gateway` (or `%SYNACL_GATEWAY_HOME%`), as with any other install |

The program folder holds `bin\node.exe` (the official Node.js 24 binary, unmodified), the two `.cmd` launchers, `lib\` (the npm package as published, with its production dependencies), `install-method` and `node-LICENSE`. Because `bin` is on your `PATH`, a terminal without another Node.js earlier on `PATH` finds this `node.exe` when you type `node` (there is no `npm` beside it).

Parameters need the scriptblock form, since `| iex` cannot pass any:

```powershell
& ([scriptblock]::Create((irm https://synacl.com/install.ps1))) -Uninstall          # keeps %USERPROFILE%\.synacl-gateway
& ([scriptblock]::Create((irm https://synacl.com/install.ps1))) -Uninstall -Purge   # removes it too
```

A downloaded copy takes the same parameters: `powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall`.

**Upgrade:** stop the gateway, run the install line again, start it again. `sgw upgrade` prints the line.

**Uninstall:** stop the gateway and remove its scheduled task first, if you made one (the uninstaller reminds you). It removes the program folder and the `PATH` entry; `-Purge` also removes `%USERPROFILE%\.synacl-gateway` (settings, state, buffered readings). A folder named by `SYNACL_GATEWAY_HOME` is never removed.

### Run it at sign-in or start-up

There is no Windows service (`sgw service` is for Linux with systemd). Task Scheduler keeps `sgw run` going instead. To start it when you sign in, as you, without administrator rights (it runs in a console window while you are signed in):

```powershell
$action   = New-ScheduledTaskAction -Execute "$env:LOCALAPPDATA\synacl-gateway\bin\sgw.cmd" -Argument run
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName synacl-gateway -Action $action -Trigger $trigger -Settings $settings
Start-ScheduledTask -TaskName synacl-gateway
```

`-ExecutionTimeLimit ([TimeSpan]::Zero)` matters: without it Task Scheduler stops the task after 72 hours. To start it at start-up instead, before anyone signs in, run the same lines in a PowerShell opened as administrator **by the account that ran `sgw login`**, with these two in place of `$trigger` and `Register-ScheduledTask`:

```powershell
$trigger   = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U
Register-ScheduledTask -TaskName synacl-gateway -Action $action -Trigger $trigger -Settings $settings -Principal $principal
```

`S4U` runs it as that account without a window and without storing a password (it cannot open Windows file shares, which the gateway does not need). There is no log window then: `sgw status` shows what the gateway is doing.

```powershell
Get-ScheduledTask -TaskName synacl-gateway | Get-ScheduledTaskInfo   # last run time and result
Stop-ScheduledTask -TaskName synacl-gateway                          # before an upgrade; Start-ScheduledTask after it
Unregister-ScheduledTask -TaskName synacl-gateway -Confirm:$false    # before uninstalling
```

## Not supported

| Where | Use instead |
|---|---|
| Windows on ARM (arm64), 32-bit Windows | npm: install [Node.js](https://nodejs.org) 20.11 or newer, then `npm i -g synacl-gateway` |
| Alpine and other musl-based systems | the [Docker image](docker.md), or the distribution's Node.js and `npm i -g synacl-gateway` |
| Linux with glibc older than 2.28 (Debian 9, Ubuntu 18.04, CentOS 7) | the [Docker image](docker.md) |
| macOS older than 13.5 | npm with a Node.js that supports your macOS |
| 32-bit ARMv6: Raspberry Pi 1, Zero, Zero W | not supported: Node.js publishes no build for it |
| OpenWrt | not supported natively; the [Docker image](docker.md) where the device runs Docker |
| Synology, QNAP and other NAS systems | the [Docker image](docker.md) (Container Manager, Container Station) |
| 32-bit x86 | npm with a Node.js built for it |

Third-party drivers: a driver installed by package name still needs npm (`npm i --prefix ~/.synacl-gateway/drivers <package>`, see [drivers.md](drivers.md)). A driver copied into `~/.synacl-gateway/drivers/` works without npm: the gateway links itself there, so the driver's `import 'synacl-gateway/driver'` resolves to the running copy.
