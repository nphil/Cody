# Browser-hosted hardware (`lib/devices/`)

← Back to [AGENTS.md](../../AGENTS.md) · Full text of the sections AGENTS.md summarizes, moved verbatim; AGENTS.md keeps a short summary of each.

Sections in this file:
- Browser-hosted hardware (`lib/devices/`)
  - Server-side wireless Android
  - Operations, artifacts, and progress
  - Device trust: one permission per device (`lib/devices/trust*.ts`)
  - Devices panel layout (connect -> device -> actions)
  - ADB port forward and reverse
  - Trust-gated flashing and honest verification
  - Supported protocol boundaries
  - Evidence and the optional helper

### Browser-hosted hardware (`lib/devices/`)

The hardware is connected to the machine running Cody in the browser, not to the
server. The page owns the real `SerialPort`, `USBDevice`, or BLE
characteristic; the server only relays frames within that Cody session. Browser
grants are user-selected, secure-context capabilities. Do not claim, widen, or
re-use a grant across sessions.

An Android daemon can omit the checksum on its 20-byte authentication challenge before replying to Cody's connection request. Accept that zero field without treating it as version negotiation: the daemon's connection reply determines checksum handling for later packets. This does not change RSA authentication.
Fastboot `DATA` lengths are eight ASCII hex digits, optionally followed by one NUL byte on the wire. Never trim general whitespace or padding, or drop the exact requested-size check before sending an image.

- **Discover first.** `device_list` reports the current browser's secure-context
  and Serial/USB/Bluetooth capabilities plus its granted device IDs. If it has
  no device, ask the user to use the Devices panel's browser picker. Web Serial
  is unavailable on Android, where the WebUSB serial polyfill is used when
  available; browser/OS/driver support is reported rather than assumed.
- **A BLE UUID reaches the browser only as a full 128-bit string or an
  assigned name** (`canonicalBleUuid`, lib/devices/client.ts). Web Bluetooth
  accepts a 16/32-bit alias only as a NUMBER; the STRING `"0x18f0"` makes
  `BluetoothUUID.getService` throw, and Android Chrome fails the whole
  `requestDevice` picker on it ("Invalid Service name"). Every hex alias is
  expanded onto the Bluetooth base UUID before `requestDevice`,
  `getPrimaryService` or `getCharacteristic`, whatever form the agent or
  the user typed. Verified against headless Chromium's own `BluetoothUUID`.
- **Grants, identity, and leases are strict.** A device is owned by one session;
  raw requests and a high-level operation hold mutually exclusive leases.
  Re-adoption is limited to the same full USB VID/PID/serial identity. A device
  which re-enumerates into another identity or mode needs a fresh user grant in
  the browser's picker, then a new operation (the agent is asked afresh unless
  the unit was remembered: same vendor id and serial number, see "Device
  trust"). Do not retry or replay a write across disconnect, cancellation, or
  mode change. Cancel or a deadline stops waiting for USB setup, not the
  browser's native open or claim. The old handle stays reserved until the
  browser answers and Cody closes it. A new handle can be used after
  reconnect or regrant; if the picker returns the same object, Cody still
  waits for that object's old claim to finish. A replacement device host
  cancels its previous page's acquisitions and closes that page's idle raw
  USB handles, not the new host's handles. Raw USB setup is bounded (15
  seconds); raw USB IN/control-IN calls are bounded (five seconds by default)
  and an expired connection is invalidated.
- **One tablet, one card.** A USB entry whose device left the bus is kept (the
  registry marks it `needsNewGrant`) and `DeviceInfo.gone` says why:
  `restarted` when an operation of Cody's own announced the restart
  (`expectDeviceRestart` -> `HardwareTransportProvider.noteDeviceRestart`),
  else `unplugged`. `DeviceCard` shows "Unplugged" / "Restarted in another
  mode", never "Ready", and no actions (Forget and Disconnect only), unless an
  operation still runs on it. When the unit comes back as another USB device,
  `retireRestartedUsbEntries` (`client.ts`) drops the dead restarted entry once
  no operation holds it and a live entry of the same vendor, with a compatible
  serial (either side without one, or equal), was attached after the restart
  (5 min window). A plain unplug is never retired. Trust and grants never move
  between the two: the new entry is granted, and asked, on its own. The page
  tells the server only the live entries. A USB device with no product string
  in a download mode is named for its chip (`DOWNLOAD_MODES[..].deviceName`,
  chosen in `client.ts` `usbDeviceLabel`), not by its USB ids. Tests:
  `usb-restart-handoff.test.mjs`, `components/DeviceActivity.test.mjs`.
- **Use the raw tools only for discovery or a protocol Cody does not implement.**
  `device_open`, `device_read`, `device_write`, `device_close`,
  `usb_transfer`, and `ble_gatt` are available after a grant. Opening USB
  reports claimed interfaces, descriptors, and endpoints. With no named
  interface or alternate, a failed interface's row keeps the browser's
  original error while other interfaces can succeed. A named claim fails
  with the browser's error, interface number and alternate where available,
  and recovery steps. It is attempted once. Close competing Cody tabs or
  programs on that computer, or check the Windows driver (WebUSB requires
  WinUSB for that interface). If it remains stuck, unplug and reconnect or
  use Disconnect in Devices and grant again. Do not hand-roll packet loops in
  `eval` for an implemented protocol (ESP, ADB, fastboot, DFU, EDL, Gecko, STM32,
  or STK500).

#### Server-side wireless Android

Unlike USB, server-side wireless debugging continues after the browser closes.
`device_list` shows only the tablet the owner selected for this chat, without
showing its connection endpoint or devices from other chats. The omp tool
list follows the selection, not the tablet's momentary online status. ACP
uses the same tool handlers through the session-bound internal device route.

- `wireless_inspect`, `wireless_logcat` and `wireless_files` perform bounded,
  unprivileged diagnostics, log reads and shared-storage file work without
  repeated approval. Workspace transfers stay inside the chat's working
  directory, do not follow symlinks and never overwrite an existing file.
  Pushes reserve the exact authorized connection before opening the local file
  and never switch to a replacement connection. Pulls reserve capacity until
  the workspace file has been saved or the unfinished download cleaned up.
- `wireless_request_command` proposes one exact shell or root command. Only
  the person in Devices can approve it, once. `wireless_command_status`
  reports the decision and result; it cannot run or retry the command.
  Magisk may separately ask on the tablet for permission for the Android
  shell user. Use one-time permission, not “always allow”: Cody cannot
  control other ADB clients or programs running as its own OS user.
- There is no agent pairing, host ADB proxy or persistent root shell. Cody
  does not replay interrupted writes or approved commands on reconnect.
  If a result was lost, check what actually changed before trying again.

#### Operations, artifacts, and progress

Use high-level operation tools for supported work:
`device_detect`, `device_dump`, `device_flash`, `device_exec`,
`device_push`, `device_pull`, `device_sideload`, `device_install`,
`device_verify`, `device_monitor`, `device_monitor_send`, `device_forward`,
`device_reverse`, `device_tunnels`, `device_operation_status`, and
`device_operation_cancel`. Start requests name the exact browser `device`,
`protocol`, and where relevant target, offset, interface, and artifact
`fileId` with its displayed SHA-256. The operation runs independently in the
page. Read progress/status or cancel it; no argument can give or move the user's
trust (see "Device trust"). Phase/state/declared/terminal events are immediate; live
progress and output are coalesced at 200 ms. Status deliberately retains only
128 terminal records, each bounded to 256 events, 512 output lines, and 64 KiB
of output.

Pop-ups are for news, not progress. Every hardware `notice` frame comes from
`lib/devices/operation-notices.ts` (`noticeForOperation`, pure and tested alone):
a long (15 s) or bulk (flash, dump, pull, push, sideload, install) operation
finishing, a failure, and a cancel the system made. The trust question is NOT a
pop-up (it waits in the chat's input dock), nor is a countdown, and the operations
a Deny failed are not announced (`DECLINED_MESSAGE_PREFIX`): the person just said
no. Started/progress/output/state events and a routine read that succeeded
raise nothing, and a finish is news only as the step from running to finished
(`onOperation` hands the listener the snapshot it replaced): a page that re-sends
the finished operations it remembers to a restarted server announces none of them.
A run of failures is one pop-up plus one "N more" summary (`DeviceNoticeBatcher`,
5 s window). The frame carries `source: "device"` and a `dedupeKey`, and the
browser shows it as written (`shelfItemFor`), never through the engine-error
describer, so a repeat folds into one notice with a count. The Devices panel
does the same for its list (`lib/devices/activity-groups.ts`, `ActivityFeed`): a
finished agent command that declared no risk to the device (`riskDeclared`), is not a
flash/dump/transfer and saved no file is routine, and a burst of routine commands
on one device is one compact entry whose rows open to each command's full card.
Whatever is running, significant, or waiting for the person (a trust question, a
countdown) keeps its own card, and what waits for the person is listed first.
`operation-notice-wiring.test.mjs`
drives the whole chain (operation manager, frame validator, device bridge,
session wrapper); keep it passing when touching any link.

Engines launched through the MCP bridge (`displayMcpAcpServer()`,
`claudeDisplayMcpConfig()`) get their device tools from the hard-coded copy in
`bin/cody-display-mcp.js`, not from `DEVICE_OPERATION_TOOLS`. Adding or
changing an operation tool means changing both; `bin/cody-display-mcp.test.mjs`
starts the real bridge and fails when a tool is missing or takes different
arguments.

#### Device trust: one permission per device (`lib/devices/trust*.ts`)

Device trust is granted once per device in the chat. It is separate from approval of a specific Fastboot flash: after preflight, the granting browser asks about the concrete partition and image before any flash command. An agent cannot answer for the person. Other protocols keep their existing trust rules.

- **The gate** (`DeviceOperationManager.requireTrust`, operations.ts). An agent
  operation (`manager.start`) that is anything but read-only `detect`
  (`actionNeedsTrust`) waits until the person has trusted its device. The first one
  raises ONE question for that device (`trustRequests()`: one `DeviceTrustRequest`
  per device, its operations in state `awaiting-trust`); every later operation on the
  device queues behind it (`waiting` counts them) and nothing touches the device - no
  lease, no artifact read - until the answer. `answerTrust(requestId, { allow,
  remember })`: **Allow** lets every queued operation go on; **Deny** fails them all
  with `declinedMessage(label)` ("The user declined control of <device>; do not ask
  again until they reconnect it") and the agent is refused with that same sentence,
  raising no new question, until the device is disconnected (`deviceDisconnected`
  ends both a connection's trust and a refusal). The person's own operations
  (`startUser`: Devices-panel buttons and terminals) are never gated. An agent typing
  into a terminal (`send`) needs the device trusted at that moment too. An
  unanswered question has no time limit: it ends when answered, when the operations
  behind it are cancelled, or when the device leaves the bus (the cancel says why).
  The gate covers the high-level operation tools; the raw tools (`device_open`,
  `device_read`, `device_write`, `usb_transfer`, `ble_gatt`) are still governed only
  by the browser's own device grant, as before.
- **Who can give it.** Only `answerTrust`, which only the chat card's Allow reaches
  (`DeviceTrustCard` -> `respondToInput` -> `useDeviceTrustRequests` ->
  `deviceTrustHub`, lib/devices/trust-hub.ts, the registry each session's manager
  adds itself to, so a chat with no device never loads the bridge). No tool, request
  option, server frame or `PageOperationCommand` names it. The card latches with a
  ref so a double-click sends one answer, and neither button carries
  `data-input-choice`, so the dock's Enter and digit shortcuts can never consent to
  hardware control.
- **Remembering.** "Remember this device" (ticked by default, not rendered for a
  device without a serial number) makes the Allow last. The key (`deviceTrustKey`) is
  the USB vendor id plus the serial number and NOT the product id: one unit
  enumerates as adb, then fastboot, then recovery and stays trusted; a second unit
  of the same model has its own serial number and is asked about. A device with no
  serial number has no key and is trusted for the connection only (until unplug or
  reload). Remembered devices are stored per account on the server:
  `<accounts dir>/device-trust.json` (`trust-store.ts`, 0600, atomic write, keyed by
  user id, `__instance` on an open instance), through `GET/PUT/DELETE
  /api/devices/trust` (owner-scoped, 4 KB bodies, 100 devices per account). PUT
  refuses any request that carries an `Authorization` header, so an access token, a
  capability token or an agent's script can never remember a device; the key and the
  time are set by the server; DELETE only removes. The page's copy is
  `ServerTrustBook` (`pageTrustBook()`, trust-client.ts): the gate waits for its
  first read (`ready`, 4 s limit) before deciding about a keyed device, a hidden tab
  re-reads when it returns, and `remember()` is called from `answerTrust` alone. A
  save that fails leaves the device trusted for the connection and the chat says why.
- **Seeing and revoking it.** The device card shows a Trusted (or Trusted for now, or
  Agent blocked) chip, and **Forget** (device card, or Settings > Preferences >
  Trusted devices, `TrustedDevicesSetting`): `withdrawTrust` / the store's DELETE end
  the connection's trust and the remembered entry, cancel what the agent had running
  on the device (`TRUST_WITHDRAWN_REASON`; a question still waiting stays open) and
  the next operation asks again. Forget can only remove trust.
- **What stayed.** Backup before a write, readback verification, UNVERIFIED
  reporting, the hard refusals (eFuse burns, EDL boot0/boot1/rpmb, partitions that
  overlap a table) and the browser's own USB picker are unchanged, and the REQUEST
  still names an exact `options.protectedOverride` for a protected ESP/DFU/STM32/STK500
  range (named by whoever makes the request: the refusal says which, nothing is
  typed in a prompt). A flasher still calls `context.confirm(risk)`, but that now
  only DECLARES the exact action, target, range, digest and backup: the manager
  checks it against the request (`bindRisk`), writes `Starting <action> on
  <target>. Backup: ...` to the operation's log, emits a `declared` event, marks the
  snapshot `riskDeclared` and asks nobody. No extra prompt exists for bootloader or
  partition-table targets (they get a PROTECTED note in the declared details).
- **A visible wait before sending.** `options.sendDelaySeconds` (1-300, accepted by
  every start tool, checked in `requestFor` and `validateRequest`) is a countdown,
  not an approval. The manager strips the key before a flasher sees the request
  (several refuse option keys they do not know), so a protocol can neither read nor
  move the clock. Once the device is trusted and the flasher declares its first risk,
  the operation is in state `countdown` (`snapshot.countdown`: startedAt, releaseAt,
  the declared binding): the card reads "Starting in N s" with its own Cancel,
  nothing is sent, and the wait runs once, before the first command. At the due time
  `refuseRelease` checks once more that the page did not oversleep
  (`COUNTDOWN_SLACK_MS`), that the connection is the one it started on
  (`currentIdentity`, `transport.connected()`), and fails with "Not sent: ..."
  otherwise. Tests: `operation-trust.test.mjs` (the gate, remembering, Forget),
  `operation-countdown.test.mjs`, the route and store tests, `DeviceTrustCard.test.mjs`.

An agent can use `device_artifacts_import` with a workspace-relative path and expected SHA-256, then pass the returned ID and hash directly to an operation. `device_artifacts_list` discovers inputs and device outputs in this chat without a copied ID. `device_artifacts_save` archives device outputs with their hashes and manifest; `device_artifacts_export` places a finished backup in a project-relative directory without overwriting an existing file. Importing a factory image does not make it a device backup.

Input uploads (picker, drop, or an authorized local-path import) and device
outputs are browser-owned session artifacts. `DeviceArtifactStore` hashes each
Blob and waits for its IndexedDB commit in `cody-device-artifacts`; hydrate
restores that session's escrow after reload. Artifacts never become server files
or cross another session. Use the Devices panel's explicit download to retain an
important backup outside browser storage. An output backup is selectable as a new input without download/re-upload; selecting it does not itself restore anything, and there is no generic or automatic restore. The panel displays artifact hashes, output,
progress, cancellation, and the exact action each operation declared before it sent anything.

ADB shell access is covered by the device's trust like everything else: once the
device is trusted an agent `device_exec` streams arbitrary shell commands,
and `device_monitor` / `device_monitor_send` open and type into an ADB PTY. There
is no separate shell grant and no literal-diagnostics tier. `DeviceTerminal` is the
person's own terminal and is never gated; an agent may type into it only while the
device is trusted, and Forget, a disconnect or page replacement cancels the agent's
active ADB work and refuses its later input.

Serial consoles use protocol serial and the same user terminal surface as ADB.
Both use xterm for ANSI/control characters plus mobile input/line-ending controls.
Serial supports baud selection and DTR/RTS/break. Android can use the existing
CDC polyfill or a descriptor-bound raw WebUSB CDC data/control interface pair;
CDC Union descriptors disambiguate composite devices. Stalled/short USB writes
fail instead of reporting delivery. Prompt chunks appear without waiting for a
newline. Explicit disconnect waits for the borrowed operation lease to finish.

#### USB serial adapters, catch on power-on and Android hints

Chrome on Android has no Web Serial, and the tablet kernel only carries
`cdc_acm` and `ftdi_sio`. So FTDI, CP210x and CH340/CH341 adapters are driven
from WebUSB, written from the vendors' public notes (no GPL driver text):

- `lib/devices/usb-serial.ts` holds the shared shape (`UsbSerialDriver`: open,
  `setBaudRate`, `setSignals`, per-read framing) and the VID:PID rules
  (`USB_SERIAL_RULES`); `usbSerialTransport` wraps a raw USB transport into the
  same `kind: "serial"` `HardwareTransport` as `cdcSerialTransport` (lazy open,
  chunked abortable writes, FTDI status bytes stripped). The drivers are
  `usb-serial-ftdi.ts`, `usb-serial-cp210x.ts`, `usb-serial-ch34x.ts`.
- A candidate needs the listed VID:PID, interface class 0xff and a bulk pair
  (`usbProtocolCandidates` in `client.ts`); CDC-ACM keeps its class-0x0a rule.
  The adapter stays a `kind: "usb"` registry entry; `borrowUsbTransport` picks the
  wrapper at borrow time, so ESP, STM32, STK500, Gecko and the terminal work
  unchanged. The Serial picker offers CDC plus the adapter filters when the
  browser has no Web Serial; with Web Serial the OS driver and the native picker are used.
- Register values are UNVERIFIED on silicon (docs/hardware-checklist.md).

"Catch on power-on" (`lib/devices/catch.ts`, `components/devices/CatchOption.tsx`, `DeviceBridgeConnection.armCatch`
/ `cancelCatch` / `grantCatchDevice`): arming lasts 3 minutes by default (1 s to 10 min), shows a
countdown and Cancel, and listens for `navigator.usb` `connect`. A matching device
(`CATCH_TARGETS`: only `mtk`, `0e8d:0003` BootROM and `0e8d:2000` Preloader) is
registered and leased directly (BootROM has no serial number, so the normal
adoption path would skip it) and `startUser({protocol:"mtk", action:"detect",
options:{catch:true}})` runs within 100 ms; the MTK detect sends its handshake as
the first bulk transfer. Arming authorizes only that read-only detect: it is a user
operation, never trust-gated and never a write. The window stays open for later
arrivals (BootROM then Preloader) until expiry or Cancel; a second event for the same
device within 250 ms is ignored. The UI is not a card: `CatchOption` is one slim row under
the USB tile of the Add sheet ("Wait for a device that powers on"); while a catch is
armed one `CatchStatus` strip in the Devices list shows the countdown and Cancel. An info
toggle opens "How it works" (scope, grant) so the body text stays out of the panel. A caught
device is the ordinary job in Activity; only a catch that could not start adds an error row.
The Android hint is not shown by the catch: it appears only in a failed claim's error or on a
USB device that reports no serial number. "Choose device first" (inside "How it works") runs `requestDevice` with both
filters so Chrome has granted the device before power-on; a device picked while armed
counts as an arrival. To add a target, add a `CatchTarget` row with its protocol and
detect options; only `mtk` ships.

The agent can arm the same window, so the person never taps "Catch on power-on": `device_detect` with `protocol: "mtk"`,
`options.catch: true` and NO `device` (optional `options.catchSeconds`, whole seconds 1 to 600, default 180). Flow: the tool
(`armedCatch` in `operation-tools.ts`) calls `DeviceBridge.armCatchOperation`, which sends the page an `operation.catch` command
(`PageOperationCommand`); `DeviceBridgeConnection.armAgentCatch` opens the one `CatchController` window (so `CatchOption` shows the
countdown and Cancel exactly as for a click) and acknowledges. The tool call then waits. On the first arrival `startCatch` runs the
detect as THAT agent's operation (`origin: "agent"`, the id the server chose, `delegate.start`), closes the window (single-shot)
and the finished snapshot returns to the tool call as its result (identity, mode; also readable with `device_operation_status`).
Expiry, the panel's Cancel, the agent's hang-up (the MCP route passes `request.signal`; `cancelCatchOperation`), a closed page socket
or a detect that cannot start end the wait with a plain error through the `catch.ended` client frame
(`DeviceBridge.receiveCatchEnded`), for example "No MediaTek device appeared in 3 min; it was not caught. Nothing was sent."
One window per page: a second arm (agent or panel, either order) is refused with a plain error and never restarts the open window.
Same safety as a click: only the read-only detect, no trust grant, no write, no widened grant; Chrome must already hold the grant
(Latch's bridge, or the first-time "Choose device first" hint, which stays where it was). Tool visibility: the working device tools are
now published when a page that can reach USB is attached (`DeviceBridge.hardwareReachable`), not only once a device is granted, and the
MCP bridge's lazy mode keys off the same flag, because the catch is armed before the device exists. The MCP bridge
(`bin/cody-display-mcp.js`) keeps `device` optional only on `device_detect`, mirrors `DETECT_DESCRIPTION` and lengthens its HTTP
deadline to the window plus 70 s. Tests: `mtk-browser.test.mjs` (arm, plug, agent op with handshake byte first; expiry; refused second arm).

Android hints (`lib/devices/android-hints.ts`): `isAndroidBrowser`, `selectUsbHint`
and `androidClaimHint` tell the person to switch on Latch's Hardware bridge when a
claim is refused (`UsbInterfaceClaimError` in `usb-acquisition.ts`, message names
`cdc_acm`/`ftdi_sio`) or a device has no serial number, so trust cannot persist
(`DeviceCard` notice, i18n `devices.hintNoSerial`). Other platforms keep the generic guidance.
ADB, Fastboot and CDC need no Android-specific code: ADB is found by descriptor
(0xff/0x42/0x01, so `0e8d:201c` too), and Fastboot's commands are protocol-level.

For an agent-run TWRP command the device is trusted first (the one question in
the chat), then device_exec accepts protocol adb and the exact command without a
regex filter or per-command prompt. No total shell-command timeout is imposed;
a missing initial daemon response is bounded, but quiet established connections
stay alive. Output is streamed into bounded logs and nonzero exit status fails.
A reboot/disconnect before status arrives means unknown completion, not success.
Port rules, shells, pulls, detection, and terminals share one ADB connection per
device; push staging, sideload, reboot, and the TWRP script still need the device
lease alone, so they fail with a lease-busy error while any of those is open.

#### Devices panel layout (connect -> device -> actions)

`components/DevicePanel.tsx` reads top to bottom as the job does: what needs the
person (`NeedsYou`: trust questions and wireless root approvals, merged), what is
running, then the Devices list, Backups and History. From about 720 px of panel
width (a container query, `.device-panel`) the devices are the left column and
Backups and History the right one; below that it is one column, down to 300 px.
`DevicesSection` has ONE Add button (a sheet, `AddDevice`: USB, serial, Bluetooth,
Wi-Fi, what this browser can do, and the one slim "Wait for a device that powers on"
row, see "Catch on power-on" above; the same content is the empty state). Every
device is a row with the same header (`DeviceHead`: icon, name, one state word,
"Trusted", a ⋯ menu with Details, Forget, Disconnect). "Trusted for now" and the
full trust wording are in Details. A paired Wi-Fi tablet is one of those rows
(`WirelessDeviceCard`); pairing is a sheet. `DeviceCard` is one card per granted
device with tabs holding only the actions that mode has. `ArtifactPanel`
("Backups") lists backup sets first; loaders and firmware sit in a closed
disclosure. Forms that need room (write, erase, restore, the Details of a device,
the file picker) open as sheets over the panel (`PanelSheet.tsx`); the panel
behind a sheet is `inert`. Operations appear in the card of the device they ran
on; those of disconnected devices are listed in a closed disclosure at the bottom.

The Wi-Fi tablet rows (`WirelessCard.tsx`) are independent of the USB bridge. Use the connection port from
Android's main Wireless debugging screen and the separate pairing port from
its code popup. The masked code goes only in the pairing POST body and clears
on submission. The form, status and root approvals reset when the chat changes.
`WirelessRootRequests` shows the exact ordinary or root command above other
activity; only the signed-in chat owner can approve it, once, for that chat.
`WirelessShell` lets the owner review and confirm their own exact command;
it starts with ordinary permissions but can request root and modify files.
Commands, approvals, reconnect, disconnect and forget name the exact
selection shown; a stale page cannot act on a replacement connection.
Sensitive submissions require verified HTTPS or direct loopback. The custom
launcher checks the actual socket peer, strips caller-supplied origin proof,
and signs the expected origin for the wireless HTTP routes. A reverse proxy
needs `CODY_PUBLIC_ORIGIN` and `CODY_TRUSTED_PROXY_IP`; see the README's
Security notes for setup. Disconnect keeps the pairing and pauses automatic
reconnect. Removing the pairing deletes Cody's key; remove Cody on Android too.

`lib/devices/ui-model.ts` is the single table behind it: the mode from the USB
descriptors (`deviceMode`), the protocols offered (`offeredProtocols`), the
groups for those protocols (`availableGroups`) and which `(protocol, action)`
pairs each group exposes. A new flasher action MUST be added to a group there;
`ui-model.test.mjs` fails when any action a shipped flasher declares is
unreachable. Terminal-shaped actions (`adb` monitor, `serial` monitor,
`fastboot` exec) are covered by `DeviceTerminal` / `FastbootCommand`, and the download modes' (EDL, MediaTek,
Rockchip) exec, dump and flash by `DownloadModeCard` (Connect, which also reads the
partition table, a checklist of the partitions, write and erase of one partition,
the whole-disk backup offered only after a passing check, a backup set and its
restore), not by the generic `ActionForm`. What differs per protocol is a row of data in
`download-spec.ts`; a new download-mode protocol adds a row, not a card. A device in a mode Cody cannot read (`unknown-usb`),
or a card with "Show every protocol" on, offers every protocol. There is no
confirmation or armed card in `OperationList.tsx` any more: an operation
waiting for the trust answer says so on its card (`awaiting-trust`; the question
itself is in the chat), and one counting down shows `CountdownCard` ("Starting in
N s", the exact action and target, its own Cancel). `DeviceHead` shows
"Trusted" (remembered or for now) or "Agent blocked" with Forget in the ⋯ menu
(`useTrustLevel`); the whole wording is in the Details sheet (`TrustDetails`). The activity under each device is `ActivityFeed`, not a flat list.
Every control is at least 44 px (`components/devices/ui.tsx`); the panel is
used with a finger, and the right panel can be as narrow as 300 px, so layouts
wrap rather than scroll sideways.

#### ADB port forward and reverse

`device_forward` (`adb forward`), `device_reverse` (`adb reverse`), and
`device_tunnels` (`--list` / `--remove` / `--remove-all` for this session) are
real, relay-backed ADB features, not a local shell helper. The browser cannot
listen on a TCP port, and the server cannot reach the device, so the rule is
split: the page owns the authenticated ADB connection and the server owns the
TCP endpoint, joined by `{ type: "tunnel" }` frames on the existing device
socket (`lib/devices/tunnel.ts` vocabulary, `tunnel-host.ts` server half,
`tunnel-client.ts` page half, `adb.ts` forward/reverse).

- **"Host" means the machine running Cody.** A forward listens on
  `127.0.0.1:PORT` of the Cody server (what an agent calls `localhost`), never
  on the tablet or PC holding the device, and never on a LAN address. A reverse
  dials `127.0.0.1:PORT` of the Cody server. Browsers cannot listen or open raw
  TCP, so the tablet's own `localhost` is unreachable by design.
- **Grammar.** Forward device side: `tcp:`, `localabstract:`, `localreserved:`,
  `localfilesystem:`, `dev:`, `jdwp:`. Reverse device side: `tcp:` (also
  `tcp:0`), `localabstract:`, `localreserved:`, `localfilesystem:`. Host side is
  always `tcp:PORT` (forward: 1024+ or `tcp:0`). `;` and control characters are
  refused (`parseDeviceSpec` / `parseHostSpec`).
- **One rule = one long-running operation.** It follows the normal operation
  path: request -> the device's trust (the one question in the chat, if it has not
  been answered) -> the rule is declared (action `adb.forward` / `adb.reverse`,
  exact target, host port, who can then connect) -> running until
  `device_operation_cancel`, `device_tunnels remove`, the card's Cancel, a
  disconnect, or a lost connection. Nothing listens and the device is not
  touched before the trust answer. Cancelling removes the listener, closes every
  connection, and (reverse) asks the device to `killforward` before the
  connection is closed.
- **The server verifies; it does not trust the page blindly.** A `listen` or
  `reverse` claim is accepted only for an operation of this session whose
  snapshot is `running` and has declared its rule (`riskDeclared`); one rule per
  operation, 16 per session (both reserved before the listener binds, so
  concurrent claims cannot overshoot), 64 connections per rule; privileged ports and
  Cody's own port (`PORT`, `CODY_INTERNAL_DISPLAY_ORIGIN`) are refused for both
  listening and dialing; page-minted connection ids must start `p-`. Rules die
  with the page socket, a replacing page, the device's `gone`, or the
  operation's terminal snapshot (`TunnelHost.closeAll/closeDevice/closeOperation`).
- **One device listening address, one rule.** adbd rebinds silently, so a second
  reverse rule on the same `tcp:PORT` (or the same host port) on one connection
  is refused; otherwise cancelling the first would delete the second's listener.
  `tcp:0` always gets a fresh device port. Reverse registration is bounded
  (15 s) and cancellable; a rule that is installed after the operation gave up
  is removed again, and its device and host addresses stay reserved until that
  late answer has settled and been cleaned up, so a replacement rule cannot be
  deleted by it. Waiting for a closing ADB connection is cancellable too.
- **Directional EOF.** The device ending its stream and the host client closing
  are separate events; the page always hears the host side finish (`end` after
  an ordinary close, `reset` after an abrupt one), so short-lived requests do
  not leave connection objects in the browser.
- **Credit-based flow control**, not unbounded buffering: 48 KiB chunks, a
  512 KiB window per connection, acknowledged only after the far sink accepted
  the bytes. Half-close does not exist in ADB, so (like a PC) the first end
  closes the stream after the bytes already sent.
- **Shared ADB connection.** Forward/reverse, `detect`, `pull`/`dump`,
  `verify`, terminals and read/shell `exec` join the lease already held for the
  device (`DeviceOperationManager.acquireLease`, one real `borrowHardwareTransport`)
  and one authenticated session (`adb.ts` `AdbHold`): the connection is bound
  to the hold, not to one operation's signal, and torn down only when the last
  operation leaves or every remaining one is cancelled. A new operation waits
  for a closing or aborted connection to be fully gone before it authenticates,
  so two ADB sessions never overlap on one USB transport. Cancelling one rule
  never drops another. Anything that rewrites the device or connection (push
  staging/reacquire, sideload, reboot, TWRP script) keeps the exclusive lease.
- `device_exec` with `options.kind` `reverse-list`, `reverse-remove`, or
  `reverse-remove-all` manages rules *on the device* (including ones other
  programs made); remove and remove-all are declared like any other change.

ADB transfers hash in bounded chunks (`blob-stream.ts`). Pull/backup uses an OPFS
spool, commits the result to IndexedDB escrow, then removes the spool. Raw/symlink
push uses direct sync, offers a backup, and is declared for the exact path (no
typed `write:<path>`: the device's trust covers it). Regular-file
push retains verified staging/atomic replacement. `device_sideload` serves AOSP
`sideload-host` block requests; it reports the input SHA-256, not installation
verification.

#### Trust-gated flashing and honest verification

Caller options cannot supply authority, device geometry, or trust. Each structured mutation declares its target, digest and backup status. Fastboot flash also requires human approval of its prepared plan; a package update must not treat approval of one image as permission for a different image. Protected destinations are identified as such. A bootloader without partition readback cannot produce a device backup or a verified flash: Cody warns before the write and reports it as UNVERIFIED afterwards.
An ACK, progress counter, CRC or successful command is never readback proof.
A transport timeout is unknown completion, never permission to replay a write.

`device_operation_status` and the operation detail sheet report who asked for
a stop, when, why, and what step was in progress. The first stop request wins
and is visible even before cancellation finishes. A system stop also sets
`snapshot.error` at completion. Page-side automatic stops come from a browser
USB or serial disconnect (except an expected restart or `wait-for-device`),
Disconnect in Devices, withdrawal of the agent's device trust, or the browser
losing this session's hardware authority. Ending an agent turn or reconnecting
its websocket does not cancel an operation.

Status distinguishes opening the device from waiting on another ADB operation
that is opening it. It identifies the browser page and each connection attempt
(plus the native handle generation when available). Transport counts describe
outgoing requests and their submitted bytes, including protocol commands and
headers, not the size of a file or proof of a completed write. Rejected and
unfinished requests are unconfirmed; shared ADB counts cover the connection,
and raw serial writes via esptool cannot all be counted.

Cancel ends the operation's wait without waiting for the browser's native USB
open or claim. The old handle stays reserved while that step is unresolved.
If the provider returns before that cleanup, its error carries `usbCleanup`;
the operation can end, but its connection still shows as reserved until the
promise reports cleanup.
Any late lease is released unused, never handed to another operation; cleanup
does not touch a newer grant. If the step does not finish, cancel, unplug and
reconnect the device (or Disconnect in Devices and grant it again), and close
anything else holding it. Reload Cody only if needed. Verify the device before
trying a new write; Cody does not retry or replay a write on its own.

On loss of the browser connection, the server waits for fresh status from
the page that owns each unfinished operation. A new socket alone does not
establish that an old operation is still running. Missing jobs become
"completion is unknown"; a later real terminal result can correct that
status. Reconnecting never resubmits a hardware command.

Protocols with intrinsic erase geometry preserve and verify their whole erase
footprint. Fastboot addresses named partitions: when fetch is available it
backs up the whole partition and verifies raw bytes or sparse RAW/FILL extents;
sparse DONT_CARE bytes and bytes beyond the image are explicitly unverified.
Without fetch, boot recovery and use ADB device_verify with the raw image's
exact target path, byte length, and SHA-256. Sparse file hashes cannot be used
as expanded-image hashes.

#### Server-side wireless ADB trust boundary

Android's code-based pairing authorizes a **server identity**, not the
browser USB grant. Bind it to the signed-in owner and one session; never
transfer it to a fork, another account or an unowned chat. A pairing code
belongs only in the private form and the pairing protocol, never tool
arguments, logs, process arguments, storage or URLs. Forget removes Cody's
key; Android has its own **Forget** control. An agent cannot turn a request
for elevation into approval. Interrupted commands are never sent again.

Pair on a trusted network. Android authenticates the host key; matching the
paired device GUID is a consistency check, not cryptographic authentication
of the tablet to the host. Cody's session and approval controls apply to
its device integration; they are not an OS sandbox against a process with
the server user's file and process privileges.

Reconnect distinguishes the ADB host's exact authentication and connection
failure replies, an unready or unsupported ADB connection, and a failed
read-only identity check. It never shows native output. These failures keep
the pairing and allow reconnect. Only missing or invalid saved credentials
or a different valid GUID at the saved address enter `needs-pairing`.

A failed connect also names the step that failed (`daemon_start`,
`host_connect`, `devices`, `features`, `guid_probe`), the underlying cause and
the elapsed time, and logs one `[wireless-adb] connect failed ...` line with
only those fixed tokens. Connect daemons (never pairing daemons) run with
`ADB_TRACE=adb,transport,auth`; `wireless-diagnostic.ts` reads that stderr
incrementally into a fixed set of reasons (for example `key_not_recognized`,
`tls_stalled`, `no_device_hello`) and keeps no raw text, addresses, keys or
GUIDs. Each step has its own bound: AOSP waits up to 10 s inside
`host:connect`, so Cody allows 15 s there rather than cutting that wait short.

#### Supported protocol boundaries

- **ESP serial/SPI:** `detect`, `dump`, and verified `flash` are supported
  through esptool. Detected ESP targets accept exact caller offsets within detected capacity and
  `firmware`, `flash`, `factory`, or `spi-boot` targets; a 4 KiB
  leading/trailing read-modify-write plan preserves the whole erase footprint.
  ESP32 factory spans the intrinsic prefix/spi-boot/firmware range, and the
  ESP8266 offset-zero `0..0x10000` range is conservatively spi-boot
  protected; either needs exact `allow-spi-boot` when intersected. The flasher writes
  once, uses esptool device MD5, then reads the full footprint back and
  SHA-256-verifies it. `device_exec` takes esptool-style commands
  (`parseEspCommand`): read-only `chip_id`, `read_mac`, `flash_id`,
  `get_security_info`, `efuse_summary` and `efuse_dump`, and the stub-only
  `erase_flash` / `erase_region ADDRESS SIZE`. An erase refuses a ROM-only
  connection and any flash whose SPI ID does not map to a size esptool-js
  recognises, escrows every byte it will remove (checking the stub's read-digest
  frame), and declares itself in the log with no override asked: the SPI boot area
  it touches, a chip with secure boot or flash encryption burned, and an eFuse map
  that is not reviewed are all named in the declared details. It then proves the
  range blank with the device's own MD5. eFuse reads
  use the register maps in `lib/devices/esp-efuse.ts` (ESP32, S2, S3, C3, C2, C6,
  H2); `efuse_dump` declares itself first and keeps key-block contents out of the operation
  log. eFuse burns and `espsecure` are not offered (irreversible).
- **Fastboot:** detection, arbitrary getvar, streamed dump/backup, raw/sparse
  named-partition flash, volatile download/boot, set_active, erase, reboot modes,
  OEM/flashing commands, and arbitrary vendor commands are available. Missing
  fetch permits an UNVERIFIED flash after the warning; available fetch keeps full backup
  and image-defined readback. Boot-critical and partition-table targets
  (preloader/LK/TEE/RPMB/GPT/boot0/boot1/eFuse) and vendor/security commands are
  declared in the log with a PROTECTED note or the exact command; nothing is typed
  or asked. FastbootCommand uses the selected artifact for
  boot/flash/stage/update. `flash` reads `max-download-size` (decimal, or hex with
  `0x`) and resparses a larger image into sparse pieces (`sparse-image.ts`, at
  most 1 GiB each) that are flashed in turn; a failed piece stops with no retry.
  `stage` / `get_staged` move data to and from the bootloader's staging buffer.
  `update` / `flashall` flash the images of a package ZIP (`zip-archive.ts`,
  `android-info.ts`): its `android-info.txt` must be met by the device (it is
  read under its own bound, 64 KiB and 256 requirements, refused on its recorded
  size before it is opened; `partition-exists` also needs that image in the
  package, and like AOSP only its first value names the partition), stored and
  deflated members are CRC-checked when opened, every partition is backed up
  before ONE declared risk (the package digest and every partition's backup),
  and each partition is written once and read back before the next. A failed
  update names four states: written and verified, written but not verifiable,
  POSSIBLY MODIFIED (a `flash:` command was sent; with its backup id), and
  untouched. A cancel (Cancel, or the browser reporting the USB device gone,
  which cancels) leaves no error in the operation record, so the same accounting
  (preceded by one line naming every partition and the backup taken of it) is
  published line by line to the operation's retained output BEFORE the
  cancellation is rethrown (`updateFromPackage`'s catch). The loop also checks
  the signal after each partition is recorded: a cancel that lands while the
  last readback is only being compared locally (a raw image's `hashBlob`, a
  fill extent) throws nothing by itself and the manager discards the result of a
  cancelled run, so without that check the accounting would be lost. The tests
  drive it through `DeviceOperationManager` (`managedUpdate`, which can cancel
  from a progress report) and read `snapshot.output`). Logical
  partitions need fastbootd; bootloader/radio/super/userdata
  images, `-w`, and mode switches are not part of it. Host filesystem
  generation (format) is not implemented.
- **USB DFU:** `detect`, `dump`, verified `flash`, and `abort`/`clear_status`
  maintenance are descriptor-bound. Flash is allowed
  only for bcdDFU `0x011a` on the actual selected `@Internal Flash` DfuSe
  map, with contiguous readable/erasable/writable g-sectors inside the STM32
  program range; it requires target `internal-flash`, an explicit absolute
  offset, and raw binary (not a `.dfu` container). All internal flash is
  conservatively protected and needs exact `allow-bootloader`. Cody escrows,
  merges, writes, and exact-reads every touched sector without manifestation or
  reset before proof. Generic bcdDFU `0x0110` flash (`flashDfu11` in dfu.ts) is
  also supported: target is the exact selected alternate, offset 0, raw binary
  (a `.dfu` suffix is refused); the request must name `allow-unknown` (or the
  role the alternate's name implies); the current image is escrowed when the
  device can upload; the image is sent as numbered blocks plus the zero-length
  block; a manifestation-tolerant device is read back and SHA-256-compared, an
  intolerant one restarts itself and is reported UNVERIFIED. A backup the device
  uploaded but Cody could not save refuses the write; only a device that will
  not upload downgrades to the UNVERIFIED warning. `exec` also takes `reset`
  (USB reset through `HardwareTransport.reset`; a failed reset is an error
  unless `HardwareTransport.connected()` shows the device left the bus) and, for
  DfuSe, `leave ADDRESS` (`DfuSession.leave` validates the GETSTATUS that follows:
  an explicit DFU error, a reply that is not a six-byte status, or a failed read
  while the device is still connected is an error; only a device that left the
  bus may stay silent). Manifestation, leave and reset make the device leave the
  bus on purpose, and the browser reports that as a disconnect that would cancel
  the operation: each opens `context.expectDeviceRestart(DFU_DEPARTURE_WINDOW_MS)`
  just before the transfer that causes it (the zero-length block, the leaving
  download, the reset). Only an idle (tolerant) device ends the window; every
  other path leaves it to expire, because the browser's `disconnect` event can
  trail the transfer that failed and arrive while the operation is finishing.
  A disconnect during the download blocks and the user's Disconnect still
  cancel. Real-route tests: `dfu-browser-lifecycle.test.mjs`
  (`fakeUsbDfuDevice` in `usb-dfu.test-helper.mjs` over `fakeDfuDevice`, whose
  `onDeparture` hook tells the fake browser the device left). The Devices form
  offers `allow-unknown` for DFU through `flashOverrideChoices` (ui-model.ts).
  No caller descriptor option creates a capability.
- **ADB:** detection, shell/PTY, push, pull/dump, recovery sideload and raw-image
  readback verification use Cody's persistent browser IndexedDB RSA credential.
  A trusted device permits arbitrary shell, including mount/dd and recovery
  scripts; there is no shell grant and no separate literal-diagnostics tier.
  A user's terminal never grants the agent access by itself. Normal file push retains verified
  staged chunks and atomic replacement; direct block/symlink push instead offers
  a backup and is declared for the exact path. Pull streams into escrow.
  Reboot mode and queued TWRP OpenRecoveryScript remain the original bounded
  helpers in this checkpoint; arbitrary commands use the shell path.
  A new USB mode needs the user's new grant. `adb forward` / `adb reverse` are
  supported through the server relay (see "ADB port forward and reverse").
  `device_install` (`install` in adb.ts) stages an APK with the push path's
  verified chunks, runs `pm install` with validated flags on that exact file, and
  removes the copy and its staging files on every exit (copy failure, `pm`
  failure, and cancel: it keeps the connection for that cleanup, and
  `stagingIo(adb, capabilities, signal)` stops at the next step when cancelled).
  The retained lifetime belongs to the OPERATION, not the transport: the hold an
  operation entered is found through `contextHolds` (keyed by context), so the
  connection made on a replacement transport after a resumed copy (or a restart,
  or a wait reacquisition) lives and dies with the same hold, and a cancel after
  the resume still removes the files over it. Cancel also ends the subprocess in
  flight without touching that connection: `shellStatus(adb, command, signal)`
  spawns with a dependent signal (ya-webadb closes only that stream and rejects
  `exited`; its own `spawnWaitText` takes no signal, so it is not used), `pm
  install` and every staging step receive the operation's signal, and a cancelled
  operation is never classified as a connection failure (it would reconnect and
  close the connection the cleanup needs). ya-webadb waits for the daemon's
  acknowledgement of a subprocess's OPEN without any limit and looks at the
  signal only afterwards, so `untilAborted` races that wait against the signal
  (a stream that opens late is closed). `adbFor(context, { signal })` makes the
  AUTHENTICATION of a replacement connection (after a lost connection mid-copy)
  cancellable without tying an authenticated connection to the signal: the
  connection still lives as long as the hold, the signal stops reaching it once
  it is up. `removeRemote` is the cleanup: waiting for the connection, opening
  the stream and running `rm` are all under one limit (`adbLimits.cleanupMs`,
  10 s, exported only so tests can shorten it), it never starts a new
  authentication (no cached session means nothing to clean over), and when the
  limit passes the retained count is released so the lease comes back. The
  operation tells the operator `pm` may still finish installing. The sandbox
  device (`adb-device.test-helper.mjs`) can hold `pm` silent (`pm: () => undefined`),
  stay silent before an OPEN acknowledgement (`silentOpen`), speak the shell v2
  protocol (`features: "shell_v2"`), share storage between two connections
  (`root`) and report a lost connection (`syncFault: "disconnect"`);
  `mutedTransport()` is a daemon that answers nothing, not even the CONNECT.
  Replacement is off unless `options.replace`: `-R` on Android 9+ (API read from
  `ro.build.version.sdk`; unreadable counts as modern), nothing on older Android,
  where `-R` is an unknown option and refusing is already the default. The
  declared risk names the exact `pm install` command and the APK's SHA-256.
  `device_exec` `options.kind` `root`, `unroot`, `tcpip` (with `options.port`)
  and `usb` restart adbd, and the device usually leaves the USB bus. The flasher
  calls `context.expectDeviceRestart(windowMs)` after it declares the restart; while that
  window is open `DeviceOperationManager.deviceDisconnected` does not cancel THAT
  operation (the connection's trust still ends with the disconnect; `disconnectDevice` passes
  `"forgotten"` and still cancels everything), the manager waits up to 4 s to see
  the disconnect before reacquiring, and `reacquireTransport` retries (it needs no
  current lease: `OperationRecord.identity` says which device) until
  `options.timeoutSeconds` (default 45) for the SAME stable USB identity.
  `tcpip` and `usb` verify adbd's effective legacy listener with `adbTcpListeners`
  (fixed `service.adb.listen_addrs`, then `service.adb.tcp.port` even when `0`,
  then `persist.adb.tcp.port`), refuse before anything is declared or sent when fixed addresses make
  the request impossible, and report `verified: false` when a property overrides
  the result. Wireless debugging (`persist.adb.tls_server.enable`,
  `service.adb.tls.port`) is a SEPARATE TLS listener that `adb usb` leaves
  running: `adbTcpListeners().wireless` reports it, the `usb` declaration says
  whether it is on, and `usb` is `verified: false` ("not USB-only") while it is on
  even with the legacy port at `0`. Never write "no TCP listener" from the three
  legacy properties alone.
  `wait-for-device` (`adbWaitOptions`) uses ONE deadline for lease
  acquisition (`record.waitDeadline`, handed to the flasher as
  `context.deadline`), authentication (`adbFor(context, { deadline })`), queries
  and every reacquisition; a failed reacquisition leaves no lease and nothing is
  authenticated until one succeeds; `pause()` (pause.ts) makes every poll
  cancellable. A wait is never cancelled by its device leaving the bus
  (`DeviceOperationManager.departureExpected`: an announced restart window OR a
  `record.waitDeadline` still ahead; the connection's trust still ends with the departure, only the
  same granted identity is ever taken again, and `disconnectDevice`'s
  `"forgotten"` still cancels). `awaitLease` (operations.ts) races ordinary
  acquisition, a shared ADB connection opening, each `wait-for-device` poll,
  and reacquisition against Cancel and any applicable deadline (a
  reacquisition's backstop is `PROVIDER_TIMEOUT_GRACE_MS` later so the
  provider's own timeout can finish first). A lease that arrives after a
  waiter gave up is released unused. When all waiters on a shared opening
  give up, new operations no longer wait on that opening. The provider reports
  the native setup step and handle number through `onProgress`, stops starting
  new setup steps when its `signal` aborts, and rejects promptly. `usbCleanup`
  on an abandoned acquisition error resolves after that handle's late close;
  the lease book keeps the handle reserved until then. A refused
  `claimInterface` ends the wait or reconnect check without another claim.
  The server (`DeviceBridge.departedDevice`) remembers the ids of
  devices that left the page (15 min, 16 at most, cleared when another page takes
  over, never for a roster drop) and `device_exec` accepts them for
  `wait-for-device` by exact id only. Call `reacquireHardwareTransport` on its
  provider (`.call`): the browser implementation uses `this`. Tests:
  `operation-cancellation.test.mjs`, `adb-lifecycle.test.mjs` (manager level), and `adb-browser-lifecycle.test.mjs`,
  which drives the real `DeviceBridgeConnection` with `fakeBrowser()` /
  `fakeUsbAdbDevice()` from `usb-adb.test-helper.mjs` (a `disconnect` event, then
  the device returning as a NEW USB object with the same vendor/product/serial;
  a `device.open` replaced by a held promise for the slow-open cases).
  yume's `AdbBanner` has no string form: use `banner.state` (`bannerText` builds
  the `state::props` text). MediaTek MT6768 support is described below; see
  `docs/hardware-parity.md` for every tool's command-by-command status.
- **Qualcomm EDL (USB `05c6:9008`, `edl*.ts`) — read-only commands plus guarded `flash`, `erase`, backup sets, restore and the boot-drive change.** Implemented
  from the Sahara/Firehose wire format; the GPLv3 `edl` tool was read as a
  behavioural reference only and none of its code or tables are used (Cody is
  MIT). Cody ships no loader: the user chooses one as a session artifact.
  `usbProtocolCandidates` (client.ts) offers `edl` only for that vendor/product
  pair with a vendor-class interface that has one bulk IN and one bulk OUT
  endpoint (the 0xff/0xff/0xff triplet alone names far too many devices; the
  Sahara HELLO still decides). Layers: `edl-link.ts` (a buffered pipe over the
  lease: ONE constant 64 KiB bulk-IN request size, because the browser transport
  remembers the largest length ever asked and a smaller request can come back
  with MORE bytes; it also remembers where each USB transfer ended), `edl-sahara.ts`
  (the boot ROM: HELLO, command mode for chip serial / hardware id / public-key
  hash, image transfer of the loader, reset; a ROM needing Sahara above 2 is
  refused; rejections quote the status code), `edl-xml.ts` (Firehose answers come
  from a device nobody vouches for, so this is a bounded scanner, not a parser:
  no DOCTYPE/entities/CDATA, every dimension capped, control characters made
  harmless), `edl-firehose.ts`, `edl-gpt.ts` (CRC32, header and entry checks,
  `evaluateSpan`), `edl-session.ts` (what state is the device in: boot ROM or
  programmer, the recovery ladder, the declared loader upload), `edl-disk.ts`
  (shared reads/saves/hashes and partition lookup), `edl-protect.ts` (which names
  are refused, protected or ordinary), `edl-write.ts` (flash and erase),
  `edl-manifest.ts` (the backup-set manifest: format, strict parser, and every
  check a restore makes against the saved tables), `edl-backup.ts` (backup and
  restore) and `edl.ts` (the flasher). Components: `components/devices/DownloadModeCard.tsx`
  (Connect, which also reads the partition tables; a checklist of the partitions with
  a menu per partition; Back up all or the ticked ones, Restore, and in the bar's menu the whole
  disk after a passing check and Restart) and `DownloadModeSheets.tsx` (Write: the chosen file as
  the image with a pad choice; Erase; Restore a backup set from the manifests in the session). Nothing in these forms asks for a confirmation or an
  override: the person's own click, or the agent's trust, is the permission, and
  what each operation declares is in its log; `setbootablestoragedrive` has no form and is
  reached through the agent tools. `adviseFlash` (`download-plan.ts`) is the one decision the Write
  sheet makes (protected/refused name, size against the partition, pad); the
  flasher checks it all again.
  - **Writes only inside a grant.** Firehose commands exist only as the closed
    union `FirehoseCommand`, built from validated integers and fixed words, and
    `assertFirehoseXml` parses every document about to be sent. Reading
    (`nop`, `configure` for eMMC, `getstorageinfo`, `read`, `power reset`) needs
    nothing. `program`, `erase` and `setbootablestoragedrive` go out only under a
    `WriteGrant`, and a grant exists only after `grantWrites` declared the exact
    sector ranges (`context.confirm`: logged, and held for the visible countdown if one was asked
    for). The guard then refuses any
    write outside the declared merged ranges, of a kind not declared, in another
    sector size, or in a physical partition other than 0 (so the eMMC boot areas
    and RPMB cannot be addressed at all). patch, peek, poke, digests, `power`
    other than reset and unknown tags are refused under any grant; `patch` is
    deliberately not shipped (a same-unit GPT restore writes the saved sectors
    byte for byte, so nothing needs it). `parseEdlCommand` accepts connect,
    printgpt, check, erase, backup, restore, setbootablestoragedrive and reset.
  - **Flash and erase** (`edl-write.ts`). Target = exact GPT partition name. A
    flash needs an image of exactly the partition's size, or `options.pad`
    `zero`|`ff` to fill the rest (the partition is always written whole). Before
    anything is written the partition is saved, the saved file is checked to
    hold exactly those bytes and the partition is read a second time to agree
    with it (no saved copy = no write); one declaration carries
    the exact sectors and the backup, and the protected boot-chain / radio / identity /
    partition-table names (`edl-protect.ts`) add a PROTECTED note to it (no override, no prompt).
    Names like boot0/boot1/rpmb/mmcblk*boot* and partitions
    that overlap a partition table or another partition are refused with no
    override; where the backup table lives is read from the header in the last
    sector (`backupTableFloor`), not assumed from the primary header, and a header
    whose entry array sits somewhere implausible refuses the write. Writes run in blocks; a cancel lands BETWEEN blocks (the link rides
    a signal that follows the operation's only after `edlTimeouts.cancelGrace`),
    because a programmer left waiting for the rest of a block takes the next
    command for sector data. A failure once a block's data was attempted, even
    part of it, is reported as POSSIBLY MODIFIED with the saved copy's id
    (explicit stage tracking in the block hooks, not a byte count); "nothing was
    written" is said only when no data had gone out. The partition is read back
    and compared by SHA-256:
    a mismatch is reported as POSSIBLY MODIFIED with the id of the saved copy; a
    programmer that will not read back leaves the write UNVERIFIED. An erase
    reports what the partition reads as afterwards (all zero, all 0xFF,
    unchanged, mixed) and never claims a value. Neither sends a loader: run
    Connect first. Flash/erase are emulator-tested only.
  - **Boot drive** (`setBootableDrive` in `edl-write.ts`). `exec setbootablestoragedrive`
    takes the drive number 0-7 as its target (nothing else is accepted), needs a
    running programmer, and declares itself once. The declaration says plainly
    that there is no saved copy (the protocol cannot
    report the setting) and the result is always `verified: false` / UNVERIFIED: a
    NAK is quoted and means it was not applied, a verdict that never arrives after
    the command went out is POSSIBLY CHANGED. Emulator-tested only.
  - **Backup sets and restore** (`edl-backup.ts`, `edl-manifest.ts`). `exec backup`
    (no target; read-only) needs the span check to pass, then saves the primary
    table region (sectors 0 .. end of its entry array), every partition (one
    file each) and the backup table region at the end of the disk, each read a
    second time and required to hash the same, plus a JSON
    manifest that names each by SHA-256 and records the unit: chip serial,
    public-key hash (boot ROM only), eMMC serial and product, disk GUID, sector
    size, measured capacity. The result's SHA-256 is the manifest's: the set's
    id. A set taken while a programmer was already running has no public-key
    hash and says NOT RESTORABLE, as does one holding a partition Cody would
    never write. Bytes outside the tables and partitions, the eMMC boot areas
    and RPMB are not in a set. `exec restore` takes the LOADER as the request's
    file and the manifest as `options.manifestSha256` (a declared risk's digest
    must be the request's own, so the loader owns that slot). It finds every
    saved file with `context.findArtifact(sha256)` (`DeviceArtifactStore.findBySha256`),
    hashes each again, parses the saved tables and requires the manifest to agree
    with them, all before the device is touched. It needs a boot ROM it can
    identify in this very operation (a running programmer is refused): chip
    serial and public-key hash are compared before the loader is declared;
    after `configure` the eMMC serial and product, sector size, capacity and the
    disk GUID of an intact table on the device (primary, else backup; neither
    intact = refused) must match as well. Every region the set covers is then
    read and hashed; a region that already holds the set's bytes is left alone
    (the set is its copy), and what each of the others holds is saved (and must
    hash the same on the second read) before anything is written. ONE
    declaration carries the merged ranges,
    partitions are written in disk
    order, then the backup table, then the primary table last, and each region is
    read back and compared before the next starts. The first mismatch, or a
    programmer that will not read back, stops the restore and the tables are
    written only if every partition verified. An interruption names the regions
    that are done, the one in doubt and those never started. Saved copies of
    overwritten partitions can be flashed back; no command writes saved
    partition tables back. Emulator-tested only.
  - **Actions.** `detect` (Sahara identity; leaves the ROM's re-offered HELLO
    unread so the next operation finds an ordinary device), `exec connect`
    (loader only if the device is still in the boot ROM, after declaring
    the file's SHA-256; `configure`; storage), `exec printgpt` (primary
    AND the real backup table at the end of the disk, both saved byte for byte),
    `exec check` (table span vs. the capacity the programmer reports, the backup
    header in the last sector, the last sector readable), `exec reset`
    (declared; announces the departure), `dump NAME` (one GPT partition) and
    `dump user-area` (only with `options.sectors` equal to the verified count and
    only when the check passes IN THE SAME OPERATION).
  - **Data integrity.** Reads are segmented (16 MiB per `read`) and the raw bytes
    are counted exactly, and three independent guards decide whether a read can
    be trusted. (1) *Alignment* (`FirehoseSession.requireDataEnd`): the last
    byte of the data must coincide with the end of a USB transfer the link
    actually saw (a short packet, or the zero-length packet that follows a
    transfer that filled the read request), so the closing answer is a transfer
    of its own. Data that ends inside a transfer, or whose count was made up with
    the first bytes of the next one (white space in front of the answer, its XML
    declaration, a log line), is refused without looking at what the bytes say. A
    programmer that ends its data transfers with neither a short nor a
    zero-length packet cannot be read from (Cody asks for them with
    `ZLPAwareHost`), and the refusal says so. (2) *Programmer text taken for
    data* (`RawMessageWatch`): alignment cannot see text of the programmer's own
    that arrives as a transfer of its own and completes the byte count, because
    it ends on a transfer end (and it can repeat on every read). So a stretch
    between two ends of the device's transfers - the start and the end of the
    data count - refuses the read, wherever it sits and even when no disk byte
    arrived, when it is (a) nothing but complete documents (read with the
    reader's own rule for what may precede one, `leadBeforeDocument`), or, when
    it is shorter than one sector and its end was marked, (b) nothing but white
    space (the padding in front of an answer) or (c) the start of a document (an
    XML declaration, a tag). (b) and (c) rest on disk data arriving in whole
    sectors; NUL and 0xFF stretches (erased flash) and a sector or more of
    blanks stay data, and so does the same text inside a transfer of data.
    (3) *Two reads*: a copy that later justifies a write - the
    preflash and pre-erase copies, each region a restore overwrites, every region
    of a backup set - is read a second time and the two SHA-256s must agree
    before anything is declared (for a set: before the manifest is
    written); `readsDisagree` is the one refusal. A plain `dump` is read once.
    On top of that the SHA-256 is computed on the wire and compared with the
    artifact store's, and a failed or cancelled read saves nothing. A cancelled
    read leaves data in flight: the next operation's `discover` discards it.
  - **What only hardware can prove.** Everything is emulator evidence. Open
    questions are listed in `docs/hardware-checklist.md` ("Qualcomm EDL"): whether
    the ROM's HELLO survives Cody closing and re-opening the USB device, whether
    the programmer re-enumerates after it starts, the exact framing of XML versus
    raw data on the wire, whether the ROM accepts a reset from command mode,
    whether Android Chrome claims the 9008 interface, and whether browser storage
    can hold a 3.5 GB artifact. Not covered: UFS, NAND/SPI-NOR, other LUNs, the
    eMMC boot areas and RPMB, Sahara 3, memory-debug (900E).
- **MediaTek MT6768/MT6769 (protocol `mtk`, USB `0e8d:0003` BootROM and `0e8d:2000` Preloader, `mtk*.ts`) — detect, connect, reads, backup sets, restore, guarded `flash`/`erase`, reset.** One chip only
  (hardware code `0x0707`, eMMC, XFLASH download agent); every other hardware code is refused plainly. Implemented from the wire
  behaviour (Cody is MIT; mtkclient, GPLv3, was a behavioural reference only, no code or tables copied). Cody ships no Download Agent,
  no preloader and no exploit payload: the user chooses an all-in-one DA package (and, from the BootROM, their own preloader image,
  named by `options.preloaderSha256`) as session artifacts; the package is declared before sending, bound to its SHA-256, with
  "contains MT6768: yes/no". Layout: `mtk-brom.ts` (handshake, identity, DA upload, `mtkTimeouts`), `mtk-da-file.ts` (package and
  preloader parsing), `mtk-xflash.ts` (the agent's closed command tables, reads, writes), `mtk-session.ts` (`openAgent`, identity, `MTK_BACKEND`),
  `mtk-protect.ts` (`classifyMtkPartition`), `mtk-manifest.ts` and `mtk-backup.ts` (set and restore), `mtk.ts` (`mtkFlasher`, commands).
  It reuses the EDL modules (`edl-link.ts` pipe, `edl-gpt.ts`, `edl-disk.ts`, `edl-manifest.ts`, `edl-backup.ts` set/restore pieces,
  `edl-write.ts` `flashNamed`/`eraseNamed` through a `WriteBackend`, `edl-firehose.ts` write grants); the Devices panel reuses
  `DownloadModeCard` with the MediaTek row of `download-spec.ts`. The BootROM/preloader/agent CDC link arrives as the serial transport (`cdcSerialTransport`).
  Rules that differ from EDL: erase is a zero-fill through the write command (the agent's format command is never sent); a
  restore NEVER writes the refused-class partitions (`nvram`, `nvdata`, `nvcfg`, `protect1/2`, `persist`, `proinfo`, `otp`, `seccfg`; they are
  saved in a set but left as they are, and must already be in the device's table where the set has them); a set is bound to the chip's
  ME_ID, the eMMC CID and the disk GUID, the ME_ID is checked before the agent is even declared, and a set taken while an agent
  was already running has no ME_ID and is not restorable. A cut-off transfer marks the agent out of step: power-cycle and Connect again.
  **The handshake is once per power-on (real MT6768, Skylight Calendar 2, 2026-12-18).** After `0xA0 0x0A 0x50 0x05` the boot stage
  sits in its command loop and never answers a second `0xA0` with `0x5F`; the agent probe's packet header would be read there as
  boot-stage commands (`0xFE` is the version query). So `mtk-session.ts` remembers, per `HardwareTransport.connection` (Chrome's
  `USBDevice`, new on every stay on the bus, so a power cycle forgets it), that the handshake was taken (`rememberBootStage`, set right
  after the handshake in `openAgent` and `inspectDevice`). The next detect/Connect/backup/flash on that connection sends neither probe
  nor handshake: it drains leftovers and reads the identity again (`identityAgain`; no answer = forgotten, "power-cycle"). The memory is
  dropped before the agent upload starts, after which the probe finds the running agent. The fake preloader (`mtk.test-helper.mjs`)
  refuses a second handshake by default (`rehandshake: false`); tests: `mtk-browser.test.mjs` catch then Connect then Backup.
  Permanently refused, before the wire, with no override: eFuse, RPMB writes, boot1/boot2/preloader writes, the identity/security
  partitions, overlapping or out-of-range writes, exploit payloads, SLA/DAA bypass (a device that asks for vendor authorisation is
  refused with the limit named) and seccfg unlock. Not implemented: UFS, legacy DA, v6/XML DA.
  **Speed (fastest by default, steps down only on trouble).** `transfer-throughput.ts` (shared with Rockchip) holds the ladder machinery; `MTK_TRANSFER_LADDER` (`mtk-session.ts`) has three transfer profiles: `fast` (reads in
  16 MiB command blocks, writes 8 MiB, USB requests of 512 KiB), `medium` (4 MiB / 2 MiB / 256 KiB), `safe` (512 KiB / 256 KiB / 64 KiB).
  Each is clamped by the packet sizes the agent reports (`negotiatePacketSizes`). A high-speed link starts at `fast`; a full-speed link
  starts at `medium` so Cancel never waits many seconds for a block. There is no pipelining: the link model has one outstanding
  request, so "multiple in flight" is not possible and larger requests and blocks are the lever instead.
  (1) *USB speed switch:* at `connect`, an agent that reports a full-speed link is asked to switch (`DA.switchUsbSpeed`, word
  `0x0E8D2001`; `Xflash.usbSpeed()` reads the answer). The device leaves the bus and returns as `0e8d:2001`. `raiseUsbSpeed`
  (`mtk-session.ts`) announces it with `expectDeviceRestart` (a departure the operation expected, not a cancel), then calls the runner's
  `context.reacquireTransport({deadline})`, which waits for the SAME unit (identity-based, `operations.ts`), swaps the link's transport
  (`EdlLink.useTransport`), and checks the eMMC CID and serial before anything else is sent (a different unit is refused). For this
  to work, `stableUsbIdentity` (`usb-identity.ts`) gives a MediaTek preloader (`0e8d:2000`) and agent (`0e8d:2001`) with one serial the
  SAME identity, and `adoptPermittedUsbDevices` re-adopts a CDC unit already granted as USB. On Android the Latch Hardware bridge
  auto-grants and gives a stable serial, so no click is needed. Without a serial, or if the device does not return within
  `mtkTimeouts.usbReturn` (15 s), the connect still succeeds with `details.transfer.speedSwitch.state = "not-reopened"` and a plain
  "choose the device again" summary; the running agent is used as it is once the device is chosen again. High speed cannot be undone
  without a power cycle: `options.usbSpeed: "full"` on connect leaves the link alone (`declined`).
  (2) *Step-down on read trouble:* a transfer error, timeout or stall inside a data packet of a READ drains the link, acknowledges
  and discards the rest of the cut-off block (`Xflash.finishCutOffRead`), throws `ReadFault`, and `readerFor` retries the SAME
  range at the next profile (fast, medium, safe), saying so in the output and in `details.transfer.stepDowns`. A fault at a header or
  between packets is not guessed at (the agent may await an ack): the session is marked out of step (power-cycle message). Exhausting
  the ladder fails with the cause and "nothing was changed". The browser transport's quiet-read gate remembers the largest request
  of a connection, so a smaller request size only takes effect for writes and on a new connection; the command block size is the
  step-down lever for reads. (3) *Writes are never retried:* `writeBlock` has no retry path; a failed write stays POSSIBLY MODIFIED.
  (4) *Progress:* `runMtk` wraps progress in `withThroughput`, adding `bytesPerSecond`, `etaSeconds` and "(X MB/s, about N min left)"
  to the message for transfers of at least 1 MiB (8 s window, nothing shown in the first second). Every MTK result carries
  `details.transfer` (`usbSpeed`, `profile`, `speedSwitch`, `stepDowns`).
  Tests: `mtk-protocol.test.mjs`, `mtk.test.mjs`, `mtk-backup.test.mjs`, `mtk-speed.test.mjs` (sizes, throughput against block size,
  the switch, re-adoption failure, step-down and retry, writes never retried, progress) on the emulator in
  `mtk.test-helper.mjs` (options `usbSpeed`, `speedSwitchRejectCode`, `glitch`, `readDelayMs`); `mtk-browser.test.mjs` drives the
  real `DeviceBridgeConnection` route (detect, catch, refused and cancelled flash, cancelled DA declaration, the speed switch with
  re-enumeration to `0e8d:2001`, the device not returning, no serial) with the fake CDC device `usb-mtk.test-helper.mjs`; the
  candidate and identity rules are in `client.test.mjs`. Everything is **UNVERIFIED on hardware** (`docs/hardware-checklist.md` "MediaTek MT6768").
- **Rockchip RK3576 (protocol `rockchip`, USB `2207:350e`, vendor interface class `ff`/`06`/`05` with a bulk IN and OUT pair, `rockchip*.ts`) — detect, connect, reads, backup sets, restore, guarded `flash`/`erase`, reset.** One chip only: RK3576 (eMMC, GPT, A/B); a loader or flash that reports another chip is refused before anything is read. Cody is MIT; rkdeveloptool, upgrade_tool and U-Boot (GPL) were not consulted as code, no code, table or payload is copied, **Cody ships no loader**: the user picks their own RKBOOT loader file as a session artifact (declared once with its SHA-256, entry names and sizes, "File contains RK3576: yes/no"). Tests use synthetic loader files and an emulator written from the same wire description. The registry of protocols is `hardware-protocols.ts` (pure data: `HARDWARE_PROTOCOLS`, `DOWNLOAD_MODES`, `isDownloadMode`, `protocolSentence()`); every call site (flasher, jobs, artifact sets, socket, operation tools, `bin/cody-display-mcp.js`, UI model) reads it, there is no second list.
  Files: `rockchip-usb.ts` (the 31-byte command block, status and the CLOSED command table `ROCKUSB_COMMANDS` — `frameCommand`/`commandFor` throw "refused" for any opcode outside it, including every eFuse/OTP write (0x1F, 0x20, 0x23) — plus `RockUsb`: reads, `writeLba` under a write grant), `rockchip-loader-file.ts` (RKBOOT header, entries, CRC-32, RC4, CRC-16), `rockchip-maskrom.ts` (the two boot-ROM stages through vendor control transfers), `rockchip-session.ts` (mode detection, `startLoader`, `openRockchip`, identity, `ROCKCHIP_BACKEND`, `ROCKCHIP_TRANSFER_LADDER`), `rockchip-protect.ts` (partition classes), `rockchip-manifest.ts` / `rockchip-backup.ts` (the backup set and restore), `rockchip.ts` (`rockchipFlasher`, `parseRockchipCommand`).
  **Two modes.** MaskROM (the boot ROM waits; bcdUSB low bit clear) and Loader (the user's USB loader runs; bcdUSB low bit set, VERIFIED on an RK3576). Only an ODD bridge-reported bcdUSB is trusted (Android/Latch WebUSB drops the subminor: 0x0200 or 0), so `verifiedMode` (`rockchip-session.ts`, used by `currentMode`/reopen) otherwise reads the real descriptor by a standard GET_DESCRIPTOR control transfer (odd = Loader); an EVEN descriptor value or no descriptor is decided by one read-only TEST_UNIT_READY (1.5 s read, 2.5 s for the whole probe; status 0 = Loader, no answer = MaskROM), because Rockchip's RAM-loaded usbplug (what Connect starts) reports bcdUSB 0x0200 like the boot ROM (VERIFIED); both are said in the output, a proven Loader is remembered per `transport.connection`. `client.ts` leaves `usbVersion` unset when the bridge reports no version. Only `detect` and `connect` work in MaskROM; everything else is told to run Connect first, with nothing sent. `connect` in MaskROM declares the loader file once (`rockchip load loader`), sends the DDR stage (control request 0x0C, index 0x471) then the USB-loader stage (index 0x472), each RC4-encoded with the boot ROM's published fixed key (unless the header flag says not), a CRC-16 big-endian appended, 4096-byte chunks, one zero pad byte when the last chunk would be exactly full, and the per-entry delay from the file. The departure is announced (`expectDeviceRestart`), the unit is found again by its USB serial (`reacquireTransport`) and checked. A unit with no USB serial cannot be found again: Connect stops with `details.regrantNeeded` and "choose the device again", then Connect is run again (the loader is already running, nothing is re-sent). Cody never bypasses a signature check: a secure-boot unit refuses an unsigned loader and Cody reports that.
  **Identity (what a restore can prove).** On connect the loader is asked for the chip's unique ID by ONE public read opcode (`READ_NEW_EFUSE` 0x24, offset 0x0A, 16 bytes; `RockUsb.readUniqueId`, fixed place and length, UNVERIFIED). A refusal, silence, or an all-zero/all-FF answer is not an error: the identity falls back to chip information + flash ID + capacity + disk GUID + USB serial. `details.identity` is `"chip-uid"` or `"fallback"` (the details of the unit are in `details.unit`) and `details.identityNote` says in plain words when Cody cannot prove it is the same physical unit (empty for a chip ID); the manifest records which was used (`unit.identity`); a chip-ID set refuses a unit whose ID differs or cannot be read, a fallback set refuses any differing recorded field. The read opcode is the only fuse-related command in the table; the test sweeps every other opcode.
  **Protected areas (`rockchip-protect.ts`).** Never written, no override: sectors 0-16383 (the loader area; refused at three layers — the write layer's `rangeProblem`, `RockUsb.writeLba` and the restore plan — with one carve-out: a range entirely inside sectors 0-63, the GPT's own sectors, so a whole-set restore can rewrite the tables), `security`, the vendor-storage partitions (`vendor_storage`/`vendorstorage`/`vendor-storage`) and `idbloader`/`loader1`-style names. Written only when the request names that exact partition in `options.allowGuarded` (a string; classed `protected`, saved and declared as PROTECTED): `misc`, `uboot*`, `trust*`, `vbmeta*`. A restore skips the never-written ones and, unless allowed, the guarded ones; they must already be where the set has them in the device's table.
  **Commands.** `exec`: `connect`, `printgpt` (`details.partitions [{name, bytes, index}]`, `partitionCount`), `check`, `backup` (`options.partitions` for a partial, not restorable set), `restore` (`options.manifestSha256`, optional `options.allowGuarded`), `erase` (target; a zero-fill through the write command followed by a readback, there is no vendor erase), `reset`, `reset-maskrom` (subcode 3, UNVERIFIED). `dump`: a partition name, `boot-area` (sectors 0-16383, read-only) or `user-area` (`options.sectors` must equal the measured capacity). `flash`: target + image + `options.pad` + `options.allowGuarded`; saved and read twice first, one declaration, mandatory readback, POSSIBLY MODIFIED / UNVERIFIED wording as EDL. Writes are never retried.
  **Speed.** `ROCKCHIP_TRANSFER_LADDER` (`rockchip-session.ts`): `fast` (reads 2048 sectors = 1 MiB, writes 1024 sectors, 512 KiB USB requests), `medium` (512/256, 128 KiB), `safe` (128/64, 64 KiB); the machinery (`withThroughput`, `TransferLog`, `steppedReader`) is the same module MediaTek uses. A read cut off mid-data is drained, the unit probed with TEST_UNIT_READY; if it answers the same range is asked again one step lower (`ReadFault`), otherwise the session is marked out of step.
  Tests: `rockchip-protocol.test.mjs` (framing, the closed table, reserved range, partition classes, RC4/CRC, loader parsing, stage encoding), `rockchip.test.mjs` (every command), `rockchip-backup.test.mjs` (identity, restore), `rockchip-speed.test.mjs`, on the emulator and synthetic loader generator in `rockchip.test-helper.mjs`; the candidate rule is in `client.test.mjs`. **Verified on a real RK3576 and a real boot_merger loader file (2026-12-20), and the emulator answers that way by default:** TEST_UNIT_READY's status carries residue 0x06000000 (so commands without a data stage are judged by status and tag only; data commands keep residue 0), READ_CHIP_INFO is a little-endian word ("6753" reads "3576"; either order accepted), the loader-file checksum is Rockchip's CRC-32 polynomial 0x04C10DB7 (not IEEE 0x04C11DB7), and the file's chip tag is stored little-endian. When a new hardware fact is measured, change the emulator default to it in the same commit, so a test fails on code that assumed otherwise. The rest (loading stages, writes, restore) is still **UNVERIFIED on hardware** (`docs/hardware-checklist.md` "Rockchip RK3576"). The Latch Hardware bridge needs a Rockchip row for `2207:350e` (done in the Latch repo, not here).
- **Serial bootloaders:** Gecko provides detection/XMODEM framing only until a
  verified readback-capable flash profile exists. STM32 flash is limited to ROM
  PID `0x0410` (STM32F103 medium-density), factory-size discovery, and 1 KiB
  page-aligned backup/program/readback; unknown geometry refuses and every
  program-flash write needs the request to name `allow-bootloader`. STK500 is limited to
  ATmega328P signature `1e950f`, 32 KiB flash, 128-byte pages, application
  `[0,0x7000)`, and its protected top 4 KiB bootloader; bootloader writes need
  `allow-bootloader`. Both retain full physical-footprint escrow/readback.
- **CMSIS-DAP/DAPLink and generic UF2 are not shipped.** WebUSB transport is
  assessed feasible for a future target-specific CMSIS-DAP profile, but there
  is no DAP dependency, generic memory-write/flash operation, or host helper
  here. Generic UF2 copy does not prove programming or retention and has no
  flash capability.

#### Evidence and the optional helper

Browser and fake-transport tests exercise the software guards only. No real browser
grants or physical hardware operations were performed; hardware behavior is **unverified on real hardware**. Follow
`docs/hardware-checklist.md` for the manual, recoverable-device evidence
before treating any protocol as field-verified; it authorizes no destructive
operation, and each real attempt is still the operator's own decision (Cody's
device trust is permission to drive a device, not a go-ahead for a test).

`docs/hardware-host-helper.md` is a design, not a shipped component. A future
optional local helper would be per-user and local-only, signed and bound to one
origin/session/device/protocol, use typed allowlisted vendor invocations (never
shell/PATH passthrough), require native point-of-risk confirmation and
revocation, and enforce the same backup/readback rule. It supplies no current
vendor CLI parity, elevated capability, CMSIS-DAP, or generic UF2 flashing.
