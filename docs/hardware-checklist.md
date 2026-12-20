# Hardware Flashing Manual Verification Checklist

## Status

**Every acceptance criterion below is UNVERIFIED until it is exercised on the
listed real hardware and the evidence fields are completed.** Unit tests with
fake transports prove guard behavior only; they do not establish electrical,
boot-ROM, cable, vendor-tool, recovery, or retention behavior.
**This checklist authorizes no destructive write.** It records future acceptance
criteria only; the operator decides separately, for every real attempt, that it
may happen (Cody's device trust, below, is the agent's permission to drive a
device, not a go-ahead for a test). Protected fuse/eFuse programming is never a
casual test.

Use a disposable or recoverable test device first. Do not repurpose a production
device as the initial test target.

## Evidence record

Complete one record per attempt before checking any acceptance item:

| Field | Value |
| --- | --- |
| Date / operator | **UNVERIFIED** |
| Device make, model, and board revision | **UNVERIFIED** |
| Protocol and tool version | **UNVERIFIED** |
| Chip identity, flash geometry, boot mode | **UNVERIFIED** |
| VID/PID, serial/path, and cable/adapter | **UNVERIFIED** |
| Reviewed layout ID and source | **UNVERIFIED** |
| Test image filename, byte length, SHA-256 | **UNVERIFIED** |
| Target region and absolute offset | **UNVERIFIED** |
| Backup file ID/path, byte length, SHA-256 | **UNVERIFIED** |
| Readback method, byte length, SHA-256 | **UNVERIFIED** |
| Recovery owner and procedure | **UNVERIFIED** |

## Common preflight

- [ ] **UNVERIFIED** Device identity is observed through the real transport,
  recorded above, and matches the reviewed chip-specific layout.
- [ ] **UNVERIFIED** The requested protocol, chip, named target region, and
  absolute byte offset are explicit; there is no inferred “safe” offset.
- [ ] **UNVERIFIED** The layout accounts for `preloader`, `lk*`, `tee*`,
  `fuses`/`eFuses`, MCU bootloader where applicable, and chip-specific SPI boot
  ranges as present or absent.
- [ ] **UNVERIFIED** A recovery method is physically available: known-good
  boot cable, power control, boot straps, vendor recovery tool, and a tested
  operator procedure.
- [ ] **UNVERIFIED** Firmware input is hashed before any destructive command;
  the displayed SHA-256 matches the recorded value.
- [ ] **UNVERIFIED** A readable pre-write backup of the exact destination range
  is saved to persistent escrow. Its path/ID, length, and SHA-256 are recorded.
- [ ] **UNVERIFIED** Before the first write byte the operation log states the
  exact action, device/target, SHA-256, absolute offset, length and backup
  reference (`Starting <action> on <target>. Backup: ...`); a request that
  needs a protected-region override names it itself, or is refused.
- [ ] **UNVERIFIED** Cancelling before the first write byte (including during an
  `options.sendDelaySeconds` countdown, which shows "Starting in N s" with a
  Cancel button) sends no write bytes and does not silently retry; nothing
  from a cancelled operation is retained for a later one.
- [ ] **UNVERIFIED** The protocol can read back the exact written byte range
  after flashing. A delivery ACK, device “OK”, progress bar, or transfer CRC is
  not accepted as verification.
- [ ] **UNVERIFIED** Fastboot without fetch states an UNVERIFIED-write warning,
  the backup-unavailable reason, and recovery verification instructions in the
  declared risk before the write, and again in the result.
  Other protocols retain their documented readback requirements.
- [ ] **UNVERIFIED** Disconnect, timeout, and cancelled-transfer behavior is
  recorded as unknown completion; no automatic write retry occurs.
## Session, identity, and exclusive-interface checks

- [ ] **UNVERIFIED** Starting an operation in one Cody session, then switching
  to another Cody session mid-transfer, cancels or quarantines the first
  operation; no connection trust, write, or result crosses the session boundary.
- [ ] **UNVERIFIED** Reconnecting the identical device identity reacquires only
  the authorized session; a different VID/PID, serial/path, or USB identity
  requires a new device grant in the browser's USB picker, and the agent is
  asked afresh unless the device was remembered (same vendor id and serial number).
- [ ] **UNVERIFIED** A second claimant for the same serial or USB interface is
  rejected without consuming bytes or stealing the active exclusive lease.
- [ ] **UNVERIFIED** Disconnect/reconnect leaves completion unknown until a new
  identity-bound operation explicitly verifies the device state.

## Device trust: one permission per device

The agent never controls a device by default. Its first control operation on a
device (anything but read-only detection) asks once, in the chat; nothing else
asks afterwards. The user's own terminal and Devices-panel buttons are never gated.

- [ ] **UNVERIFIED** With an untrusted device, an agent `device_exec` raises ONE
  card in the chat ("Let the agent control <device>?" with Allow, Deny and
  "Remember this device"); two more agent operations started meanwhile wait
  behind it (state "Waiting for your answer") and raise no second card. Allow
  runs all three, in the order asked.
- [ ] **UNVERIFIED** Deny fails every waiting operation with "The user declined
  control of <device>; do not ask again until they reconnect it"; a new agent
  operation on that device is refused at once with the same text and raises no
  card; after the device is unplugged and plugged in again the agent is asked again.
- [ ] **UNVERIFIED** "Remember this device" is ticked by default for a device that
  reports a USB serial number and is not shown for one that does not. Allowed
  and remembered: unplug and replug it, then reboot it into another mode (adb,
  fastboot, recovery: the vendor id and serial number stay, the product id may
  change) and grant it again in the browser picker: no new question, and the
  device card shows "Trusted" with Forget. A device with no serial number: no
  checkbox, and the trust ends at unplug or page reload.
- [ ] **UNVERIFIED** Forget (device card, or Settings, Trusted devices) cancels
  what the agent has running on the device, and its next operation asks again.
  No tool, option or server frame can add trust; the only place that grants it
  is Allow on the chat card.
- [ ] **UNVERIFIED** `device_detect` and the user's own Devices-panel actions
  never ask. A second browser tab or account never sees the first's questions;
  remembered devices follow the account, connection-only trust follows the page.

## Protected-region refusal and override

Protected checks are rejection-only until there is a separately approved
recoverable-device procedure. Unit/fake transports exercise the request-level
named override (`options.protectedOverride`, named by whoever makes the request;
nothing is typed in a prompt); this checklist never calls for an actual
fuse/eFuse burn. Each item remains **UNVERIFIED** until its permitted evidence
is completed.

- [ ] **UNVERIFIED** A request targeting `preloader` or `preloader_*` is refused
  without `allow-preloader`; an unrelated override is refused too.
- [ ] **UNVERIFIED** A request targeting `lk*` is refused without `allow-lk`.
- [ ] **UNVERIFIED** A request targeting `tee*` is refused without `allow-tee`.
- [ ] **UNVERIFIED** A request targeting `fuse*`, `efuse*`, or equivalent
  `fuses`/`eFuses` label is refused without `allow-fuses`.
- [ ] **UNVERIFIED** A known MCU bootloader range is refused without
  `allow-bootloader`.
- [ ] **UNVERIFIED** A SPI device without explicit chip-specific `spi-boot`
  ranges is refused; no generic offset such as `0x1000` is treated as safe.
- [ ] **UNVERIFIED** A defined SPI boot range is refused without
  `allow-spi-boot`.
- [ ] **UNVERIFIED** A protocol-owned range explicitly classified `unknown` is
  refused without `allow-unknown`; its declared risk identifies the exact target
  and records that its role/topology is unknown.
- [ ] **UNVERIFIED** A request with a valid named override is still declared
  before the write: the log names the exact target, backup, digest, and offset,
  and nothing else is asked.
- [ ] **UNVERIFIED** An override for an unprotected range is refused rather
  than silently accepted.

## Protocol verification

### ESP serial / SPI flash

- [ ] **UNVERIFIED** Detection reports the actual ESP chip, flash size, mode,
  and relevant security/encryption state before a layout is selected.
- [ ] **UNVERIFIED** The real chip’s boot offsets are represented in the
  reviewed layout and protected from generic writes.
- [ ] **UNVERIFIED** A non-protected test range is backed up, flashed,
  read back by the device, and SHA-256-compared to input.
- [ ] **UNVERIFIED** Restore from the saved backup is read back and
  SHA-256-compared to the backup before the device is returned to service.
- [ ] **UNVERIFIED** Reset/reconnect confirms expected boot behavior after both
  test flash and restore.
- [ ] **UNVERIFIED** An ESP32 user selects/uploads a test image through Cody,
  sees the declared target/backup/readback evidence in the log, and the console resumes
  exclusive ownership after flashing to capture the expected boot output.
- [ ] **UNVERIFIED** `erase_region` on a recoverable board: the declared risk
  names the exact range and a backup reference; afterwards the range reads
  back blank (device MD5 and a `read_flash` of it), and restoring the backup
  with `device_flash` returns the original bytes.
- [ ] **UNVERIFIED** `erase_flash` is refused on a ROM-only connection and never
  runs when the flash ID does not map to a recognised size. On a chip with
  secure boot or flash encryption burned, or whose security state cannot be
  read, the log says so before the erase; no override is asked.
- [ ] **UNVERIFIED** `efuse_summary` and `efuse_dump` agree with
  `espefuse.py summary` / `dump` on the same board for each reviewed chip, and
  key blocks never appear in the operation log.

### Fastboot: large images, packages and staging

- [ ] **UNVERIFIED** An image larger than the device's real `max-download-size`
  is flashed as sparse pieces on a recoverable device: every `download:` is
  within the limit, the bootloader accepts every piece, and the readback matches
  the whole image. Record the limit the device reported and the piece count.
- [ ] **UNVERIFIED** A bootloader that reports `max-download-size` in decimal
  rather than `0x` hex is split the way `fastboot` splits it.
- [ ] **UNVERIFIED** `update` with a real factory ZIP on a recoverable A/B
  device: the requirements pass, only the current slot is written, the
  declared risk lists every partition with its digest and backup, and each
  partition's readback matches. A ZIP for another product is refused before
  any write.
- [ ] **UNVERIFIED** `update` refuses logical partitions from the bootloader and
  accepts them from fastbootd.
- [ ] **UNVERIFIED** Cancelling an `update` (or pulling the cable) between and
  during partitions, and during the last partition's readback, leaves the
  operation's output naming each partition with its backup, which were written
  and verified, the one possibly modified (with its backup id) and the
  untouched ones, and nothing is written again; the named backup restores the
  possibly modified partition.
- [ ] **UNVERIFIED** `stage` followed by an OEM command that consumes staged
  data, and `get_staged` after an OEM command that stages output, on a device
  that supports `upload`.

### Fastboot

- [ ] **UNVERIFIED** The device’s actual fastboot identity, lock state, product,
  and partition information are captured before any write.
- [ ] **UNVERIFIED** Fetch support and partition size are probed. With fetch, the
  full partition is backed up and raw/sparse image-defined bytes are verified.
- [ ] **UNVERIFIED** Without fetch, the explicit UNVERIFIED warning is in the
  declared risk before the download/write and in the result. An OKAY response
  never becomes verified=true.
- [ ] **UNVERIFIED** After booting TWRP, device_verify compares the written raw
  image range against its expected SHA-256. Sparse files require expanded-image
  verification; their file digest is not a raw-partition digest.
- [ ] **UNVERIFIED** Preloader/LK/TEE/RPMB/GPT/boot0/boot1/eFuse targets carry a
  PROTECTED note in the declared risk (the user's trust of the device covers
  them; nothing more is asked). OEM/security commands run exactly as named.
- [ ] **UNVERIFIED** The device boots or returns to fastboot as expected after
  test flash and after verified restore.

### USB DFU

- [ ] **UNVERIFIED** The actual selected DFU alternate has recorded bcdDFU,
  DfuSe memory map, g-sector geometry, and a contiguous readable/erasable/
  writable `@Internal Flash` range within the supported STM32 program range.
- [ ] **UNVERIFIED** A bcdDFU `0x011a` raw-binary `internal-flash` write at
  an explicit absolute offset preserves, escrows, merges, writes, and exact-
  reads every touched sector; it remains in DFU with no manifestation/reset
  before the readback hash matches.
- [ ] **UNVERIFIED** The conservative whole-internal-flash `allow-bootloader`
  declaration is recorded. A generic bcdDFU `0x0110` flash needs the request to
  name the `allow-unknown` override, escrows the current image when the device
  can upload, and is read back only when the device returns to DFU idle after
  manifesting.
- [ ] **UNVERIFIED** `dfu reset` and DfuSe `leave ADDRESS` make a real device run
  its application and re-enumerate, and the operation still ends as completed
  (UNVERIFIED), not cancelled, although the browser reports the disconnect. A
  plain DFU image whose device leaves the bus while it manifests is likewise an
  unverified write, and a `leave` the device answers with a DFU error status
  fails because the device did not leave. Record the new USB identity and
  whether a fresh grant was needed.
- [ ] **UNVERIFIED** Device recovery/re-enumeration is recorded after refusal,
  test flash, and restore.

### Qualcomm EDL (reads, flash and erase of one named partition, backup sets, restore and the boot drive)

Device in mind: Lenovo Smart Display 10" SD-X701B (APQ8053) with the loader
`amber_bluebbery_prog_emmc_firehose_8953_ddr.mbn` (374,900 bytes; record its
SHA-256). Per `notes/hw/lenovo-sd-x701b.md` no contact with a unit is authorised
by these notes: each session needs a coordinated go-ahead. The read items come
first and write nothing; the flash, erase, restore and boot drive items at the end change the unit. The
PC tool's output is the reference to compare with.

- [ ] **UNVERIFIED** The browser (Android Chrome, over USB-C OTG) offers the
  `05c6:9008` device in the picker, claims its interface, and `device_list`
  shows it as an EDL candidate. On Windows the QDLoader driver must first be
  replaced with WinUSB.
- [ ] **UNVERIFIED** `device_detect` returns the chip serial number, hardware id
  (MSM / OEM / model) and public-key hash; they match what the PC tool prints
  for the same unit. Record all three.
- [ ] **UNVERIFIED** Right after a `detect`, a `connect` finds the boot ROM's
  re-offered HELLO. If it instead needs the recovery ladder ("asking it to start
  over"), record that and whether the ROM accepted the restart packet. Record
  whether a HELLO survives Cody closing and re-opening the USB device.
- [ ] **UNVERIFIED** The loader's declared risk shows a SHA-256 equal to
  `sha256sum` of the file. Cancelling during a send countdown sends nothing. A
  loader for another device is rejected with a Sahara status and nothing runs.
- [ ] **UNVERIFIED** After the loader starts, the programmer keeps the same USB
  device. If it re-enumerates, record how the operation reported it (it is
  reported as the device leaving the bus).
- [ ] **UNVERIFIED** `configure` is accepted with `MemoryName="eMMC"`,
  `ZLPAwareHost="1"` and the payload size the programmer reports; `getstorageinfo`
  `total_blocks` and `block_size` equal the PC tool's. Record the product name.
- [ ] **UNVERIFIED** The XML answer and the raw sector data are framed as
  assumed: the first sector read for the partition table shows `EFI PART` at
  offset 0 of sector 1, and a whole partition's SHA-256 equals the PC tool's
  `r NAME` dump of the same partition. A one-byte offset would surface as
  "misaligned" or a GPT with a shifted signature: record it if it does.
- [ ] **UNVERIFIED** The programmer ends each raw-data transfer with a short packet or a
  zero-length packet, sends its log lines and answers as transfers of their own, and
  sends raw data in whole sectors. Cody relies on that to tell text of the programmer's
  own taken for sector data (a read that came up short by its length, or that carried a
  log line among the data, or that carried nothing else) from data that merely contains
  similar text. A message that shares a USB transfer with real data cannot be told
  apart. A transfer that is itself nothing but programmer-style log or answer XML is
  refused as a message; a transfer shorter than one sector that is nothing but white
  space, or that begins with an XML declaration or a tag, is refused too (erased flash
  and a sector or more of blanks are not). Record any read that fails with "are a
  complete message from the programmer", "are nothing but white space" or "are the
  start of a message from the programmer" on a unit whose partition really holds such
  text, and whether the programmer ever sends a transfer shorter than a sector.
- [ ] **UNVERIFIED** Every raw read ends where the programmer ended a USB transfer: the
  last byte of the data is followed by a short packet or a zero-length packet, and the
  closing answer is a transfer of its own. Cody refuses a read otherwise ("did not end
  where the programmer ended a transfer"), so a programmer that sends no zero-length
  packets (Cody configures ZLPAwareHost=1) cannot be read from at all. Record whether any
  read on the real unit is refused that way; if every read is, the assumption is wrong.
  Also record how long a backup set takes: every region is read twice.
- [ ] **UNVERIFIED** `printgpt` lists the same partitions as the PC tool; the
  saved primary region equals sectors 0-33 read by the PC tool and the saved
  backup region equals the last 33 sectors. Record the disk GUID, the span the
  table describes and the capacity the programmer measures.
- [ ] **UNVERIFIED** `check` says whether the table's span equals the measured
  capacity on this unit (the research notes list this as unknown). A mismatch
  must stop the whole-area read; confirm that on the real unit.
- [ ] **UNVERIFIED** A large partition (for example `system_a`, 512 MiB) reads
  completely; record the speed. Cancelling mid-read leaves no file and the next
  operation recovers; unplugging mid-read ends with the "left the USB bus"
  message and no file.
- [ ] **UNVERIFIED** The whole-area read of about 3.5 GB completes in the
  tablet's browser storage (it needs about twice the size while it is saved) and
  its SHA-256 equals the PC tool's `rs 0 COUNT` for the same count. Record free
  space before and after. It does not include the eMMC boot areas or RPMB.
- [ ] **UNVERIFIED** `reset` makes the unit leave EDL and boot normally, and the
  operation ends as completed, not cancelled.

Flash and erase (emulator-tested only; each item below needs a coordinated
go-ahead on a real unit and a saved copy of every partition touched):

- [ ] **UNVERIFIED** `program` is accepted by the programmer WITHOUT a
  `filename` attribute and with the raw data followed by a zero-length packet
  after each payload-sized piece; record any NAK text and whether the programmer
  needs `ZLPAwareHost` to be 1.
- [ ] **UNVERIFIED** A flash of a small ordinary partition (for example `cache`
  or a scratch partition) reads back with the SHA-256 of the image; the saved
  copy taken first equals what the PC tool reads for the same partition.
- [ ] **UNVERIFIED** The read-back goes through the same programmer path as the
  write: record whether a programmer with a write cache could return cached data
  (the read-back would then not prove the flash holds the bytes). Power-cycle and
  read again if in doubt.
- [ ] **UNVERIFIED** Cancelling a flash between blocks leaves the programmer
  answering the next command; cancelling while a block is in flight (the grace
  period `edlTimeouts.cancelGrace`) leaves it waiting for data and needs the
  device put into EDL again. Record which one happened.
- [ ] **UNVERIFIED** `erase` is in the programmer's function list; record what a
  freshly erased partition reads as (all zero, all 0xFF, unchanged) - Cody reports
  it and assumes nothing.
- [ ] **UNVERIFIED** A protected partition (for example `persist`) is written
  with only a PROTECTED note in the log - no extra prompt, the owner accepted
  that risk; `boot0`, `boot1` and `rpmb` are refused outright.

Backup sets and restore (emulator-tested only; the backup items only read, the restore items write and need a coordinated go-ahead and a set taken from the same unit beforehand):

- [ ] **UNVERIFIED** `backup` from a unit freshly put into EDL mode (loader chosen, nothing connected before) saves a set whose manifest records the chip serial and public-key hash `detect` printed, the eMMC serial and product `getstorageinfo` reports, and the disk GUID `printgpt` lists. Every partition file's SHA-256 equals the PC tool's `r NAME` of the same partition; the primary and backup table files equal sectors 0-33 and the last 33 sectors. Record the time and the browser storage the whole set used.
- [ ] **UNVERIFIED** A `backup` of chosen partitions (`options.partitions`, or ticked in the Backup tab) reads only those partitions: the primary and backup table files and every chosen partition file equal the PC tool's reads, no other partition is read (watch the time and the log), the card says "Backup · K of N partitions", the archive's `manifest.json` lists `backups` with the chosen names and every partition `printgpt` lists, and `restore` of that set is refused with the plain "holds only K of the N partitions" message before the device is touched.
- [ ] **UNVERIFIED** One compressed file per backup: *Download all* and *Save to server* of the same backup each produce ONE `.zip` that opens with the platform's own tool (Windows Explorer, macOS Archive Utility, Android's Files app, a NAS's own extractor), extracts to files whose `sha256sum` equals the PC tool's `r NAME` dumps and to a `SHA256SUMS` that `sha256sum -c` accepts. Record the sizes before and after packing (partitions are mostly empty, so they shrink; an encrypted userdata does not), how long packing takes on the tablet's browser and on the server, and whether a multi-gigabyte Blob handed to the download on Android Chrome (no Save-as picker there) completes.
- [ ] **UNVERIFIED** The programmer reports an eMMC `serial_num` in `getstorageinfo`. If it does not, the set records none and says NOT RESTORABLE; record that.
- [ ] **UNVERIFIED** A set taken after `Connect` (programmer already running) says NOT RESTORABLE and `restore` refuses it, because the boot ROM's public-key hash cannot be read any more.
- [ ] **UNVERIFIED** `restore` is refused for a manifest edited to carry another chip serial or public-key hash BEFORE any loader is sent, and for another eMMC serial or disk GUID after `configure` with nothing written. The manifest's SHA-256 changes with every edit, so the edited copy is a new file.
- [ ] **UNVERIFIED** After one ordinary partition (for example `cache`) was changed, `restore` rewrites only that partition (the declared risk names every region, the manifest's SHA-256 and the backup; nothing is typed), reads it back identical, and leaves every other region alone. Compare the result with the PC tool's reads.
- [ ] **UNVERIFIED** The programmer accepts `program` for the sectors that hold the partition tables at BOTH ends of the disk (sectors 0-33 and the last 33). Factory flash scripts write them with `program` and then fix them with `patch`; Cody writes the saved tables byte for byte and ships no `patch`. Record any NAK text and whether the unit still boots and lists the same partitions afterwards.
- [ ] **UNVERIFIED** A restore interrupted by Cancel or an unplug between regions leaves the unit able to re-enter EDL, and the output names the regions done, the one in doubt and those never started. The saved copies of overwritten partitions can be flashed back with `device_flash`; no command writes saved partition tables back.

Boot drive (emulator-tested only; changes what the unit may start from, so it needs a coordinated go-ahead and the PC tool at hand to put it back):

- [ ] **UNVERIFIED** The programmer lists `setbootablestoragedrive` among its functions and accepts `setbootablestoragedrive` with a single `value` attribute. Record what the number means on this unit (UFS logical unit or eMMC boot partition) and the programmer's answer.
- [ ] **UNVERIFIED** The declared risk says that there is no saved copy (nothing is typed), and the result reads UNVERIFIED whatever the programmer answers. Record what the unit does after `Reset`, and the PC tool's reading of the setting, if it has one.

### MediaTek MT6768 (protocol `mtk`: reads, backup sets, flash, erase, restore)

Device in mind: an MT8786/MT6768 (hardware code `0x0707`) phone or display with 16 GB eMMC (A/B). **Nothing here has run on a real unit**: the code is tested against an emulator written from the same wire description. No contact with a unit is authorised by these notes; each session needs nphil's go-ahead and a trust grant for that device. Bring your own all-in-one DA package (SHA-256 recorded) and, for the BootROM, the unit's own preloader image. Read items first; flash, erase and restore change the unit. The PC tool's output (mtkclient `printgpt`, `gettargetconfig`) is the reference to compare with.

- [ ] **UNVERIFIED** The picker offers `0e8d:0003`/`0e8d:2000`, the CDC wrap claims the interface, and `device_list` shows an `mtk` candidate.
- [ ] **UNVERIFIED** `device_detect` in preloader mode and in BootROM mode reports the right stage, hardware code `0x0707`, security flags and ME_ID/SOC_ID, matching the PC tool. Record whether ME_ID/SOC_ID are readable in preloader mode, and whether the preloader's first byte is swallowed (the first-byte quirk).
- [ ] **UNVERIFIED** "Catch on power-on" arrives inside the preloader's short listening window: the first USB transfer after claim is the 0xA0 handshake byte. Record the time from connect event to handshake.
- [ ] **UNVERIFIED** A re-handshake on a device that is already past the handshake (a second detect after a detect) behaves as the emulator assumes (answers 0x5F again). Record what happens otherwise.
- [ ] **UNVERIFIED** `connect` declares the package with its SHA-256 (equal to `sha256sum`) and "contains MT6768: yes". The DA all-in-one header (`MTK_` prefix) and the entry layout parse on a real package; the entry chosen is right for the unit.
- [ ] **UNVERIFIED** The first stage uploads and starts from the preloader; the 32-bit JUMP_DA form is accepted; the zero-length packet after the upload is (or is not) needed. Record the watchdog register write's effect.
- [ ] **UNVERIFIED** From the BootROM, the memory settings extracted from the user's preloader image are accepted by the agent (EMI extraction); a wrong preloader is reported, not hung on.
- [ ] **UNVERIFIED** The second stage starts: SETUP_ENVIRONMENT / hardware-init framing, GET_PACKET_LENGTH and the transfer boundaries, the `SET_RESET_KEY` and `GET_EXPIRE_DATE` steps (needed or not), and the checksum level setting.
- [ ] **UNVERIFIED** A device that asks for vendor authorisation (SLA/DAA) is refused with the named limit and nothing is read. Record the status codes seen.
- [ ] **UNVERIFIED** `printgpt` matches the PC tool; the backup table is the real one at the last sector; `check` passes; the 512-byte block size assumption holds.
- [ ] **UNVERIFIED** A partition dump's SHA-256 equals the PC tool's dump of the same partition; `boot1`/`boot2` dumps equal the PC tool's; the whole-user-area dump matches.
- [ ] **UNVERIFIED** `reset` powers the device off, the announced departure is not shown as a cancel, and the closing status may or may not arrive.
- [ ] **UNVERIFIED** `backup` takes a set whose files match the PC tool's per-partition dumps; the manifest records ME_ID, eMMC CID and disk GUID. A set taken while an agent was already running says it is not restorable.
- [ ] **UNVERIFIED** `flash` of a harmless partition (pre-saved, e.g. a spare slot): saved twice, one declaration, written in blocks, read back identical. The closing action's answer (`CC_OPTIONAL_DOWNLOAD_ACT`) after a write is or is not sent; record it. Cancel between blocks leaves the agent idle.
- [ ] **UNVERIFIED** `erase` (zero-fill) of a spare partition reads back all zero.
- [ ] **UNVERIFIED** `restore` onto the same unit puts a changed partition back; the refused partitions (`nvram`, `persist`, ...) are left exactly as they are; a set from another unit is refused by ME_ID before the package is sent.
- [ ] **UNVERIFIED** After a cut-off transfer (unplug mid-read), Cody tells the user to power-cycle; Connect then works again.
- [ ] **UNVERIFIED** Speed query: `connect` records the agent's USB speed (`details.transfer.usbSpeed`); the agent's answer to the speed query is the ASCII text `full-speed` / `high-speed` (or similar), and it parses.
- [ ] **UNVERIFIED** Speed switch: with the agent at full speed, `connect` announces the switch (the departure is not shown as a cancel), the unit leaves the bus and returns as `0e8d:2001` with the SAME serial number, Cody reopens it by itself (no picker on Android with the Latch Hardware bridge; on desktop record whether Chrome keeps the grant across the PID change), the eMMC CID check passes, and the link then reports high speed. Record the return time (the wait is bounded at 15 s) and the PID/serial actually seen. If the serial differs or is empty, the summary must say "choose the device again" and the agent must still work once chosen.
- [ ] **UNVERIFIED** The speed-switch word `0x0E8D2001` and the command code `0x01000B` are accepted by the agent; a refusal is reported as "declined" and the link stays usable. `options.usbSpeed: "full"` really skips it.
- [ ] **UNVERIFIED** Throughput: record MB/s of a whole-user-area read at full speed (medium, 4 MiB blocks) and at high speed (fast, 16 MiB blocks), and the time for the full 16 GB backup, against the progress readout (MB/s and time left should track the real rate). Emulator figures are NOT hardware figures.
- [ ] **UNVERIFIED** Largest sizes: the agent accepts 16 MiB read blocks and 8 MiB write blocks and its reported packet lengths are at least 1 MiB; Chrome accepts 512 KiB bulk IN requests on the CDC data pipe (Windows WinUSB, Android bridge, Linux). Record any size at which a transfer fails.
- [ ] **UNVERIFIED** Step-down: provoke a read fault (unplug and replug the cable end mid-read at high speed, or a marginal cable). A transfer error inside a data packet should step down (fast to medium to safe), retry the SAME range and still save the correct bytes (compare the SHA-256 with an undisturbed dump); record the real WebUSB error names and whether the agent resynchronises after a cut-off block (acknowledge and discard). A fault at a header, or a stall, must tell the user to power-cycle instead of retrying.
- [ ] **UNVERIFIED** Writes are never retried: a write interrupted at any point says POSSIBLY MODIFIED and nothing is replayed.

### Rockchip RK3576 (protocol `rockchip`: reads, backup sets, flash, erase, restore)

Device in mind: an RK3576 tablet with eMMC, GPT and A/B slots, USB `2207:350e`. **Nothing here has run on a real unit**: the code is tested against an emulator written from the same wire description, and every number below that the emulator assumes is UNVERIFIED. No contact with a unit is authorised by these notes; each session needs nphil's go-ahead and a trust grant for that device. Bring the unit's own RKBOOT loader file (SHA-256 recorded). Read items first; flash, erase and restore change the unit. The PC tool's output (`rkdeveloptool ppt`, `rid`, `rfi`) is the reference to compare with.

- [x] **VERIFIED 2026-12-20 (ApoloSign 15.6" RK3576, via Latch/Android Chrome WebUSB, live Loader mode, no loader sent by Cody)** Device descriptor `12 01 01 02 00 00 00 40 07 22 0e 35 23 02 01 02 03 01`: bcdUSB 0x0201 (low bit set = Loader), vid 0x2207, pid 0x350e, bcdDevice 0x0223. Interface 0 `ff/06/05`, bulk IN ep1 and bulk OUT ep2, 512 bytes each. The loader answered RockUSB at once: TEST_UNIT_READY status 0; READ_CHIP_INFO "6753" (reads "3576" reversed); READ_FLASH_ID "EMMC "; READ_FLASH_INFO 122,126,336 sectors (58.23 GiB); READ_CAPABILITY `15 7f 00 00 00 00 00 00`; READ_LBA sectors 0-33 = a valid 26-partition EFI GPT.
- [x] **VERIFIED 2026-12-20 (same unit, status replies)** TEST_UNIT_READY's 13-byte status has the right signature and tag and status 0, but residue `0x06000000` (bytes `00 00 00 06`: a status flag of Rockchip's U-Boot RockUSB, not a byte count). Cody therefore judges commands WITHOUT a data stage (TEST_UNIT_READY, DEVICE_RESET) by status and tag only, and still requires residue 0 on data commands: READ_FLASH_INFO, READ_CHIP_INFO, READ_FLASH_ID and READ_LBA all came back with residue 0, status 0. READ_UNIQUE_ID came back status 1 (a clean refusal: "no chip unique ID", the USB serial is used instead). READ_CHIP_INFO's first four bytes are a little-endian word (`36 37 35 33` = "6753" reads "3576"); Cody accepts RK3576 in either byte order. Regression tests: `lib/devices/rockchip-protocol.test.mjs` ("facts measured on a real RK3576"), and the emulator in `rockchip.test-helper.mjs` answers this way by default.
- [x] **VERIFIED 2026-12-20 (a real loader file)** `rk3576_loader_v1.13.109.bin`, made by Rockchip's boot_merger v1.38 from rkbin `RK3576MINIALL.ini` (846,329 bytes, tag `LDR `): the header and table offsets parse; the chip tag is the bytes "6753" (`0x33353736` little-endian); the checksum is Rockchip's CRC-32 variant, polynomial `0x04C10DB7` (NOT the IEEE `0x04C11DB7`), most significant bit first, start 0, no final inversion: it matches the stored `0x5C0173B3`. Sign flag 0, RC4 flag 1 ("sent without RC4"), and the stages are plain code (the first 0x471 entry is a 2048-byte "UsbHead" starting `RKNS`, then `rk3576_ddr_lp4_2112M`; the 0x472 entry is `rk3576_usbplug_v1`; both start with an ARM64 branch). Run `CODY_RK3576_LOADER=<file> npm test -- lib/devices/rockchip-protocol.test.mjs` to check another file.
- [x] **VERIFIED 2026-12-20 (same unit, MaskROM Connect)** The boot ROM ran the stages of `rk3576_loader_v1.13.109.bin` sent by Cody and the unit came back as "USB download gadget" answering TEST_UNIT_READY and READ_LBA. That RAM-loaded loader (`rk3576_usbplug_v1.04`) reports bcdUSB **0x0200**, even like MaskROM (U-Boot's RockUSB reports 0x0201). So an even bcdUSB is never proof of MaskROM: Cody always asks one read-only TEST_UNIT_READY (bounded to 2.5 s including the write) before calling it MaskROM. UNVERIFIED: how the real boot ROM treats that one bulk command (the emulator covers ignore, stall and never-taken; all end as MaskROM and Connect still loads).
- [x] **VERIFIED 2026-12-20** Android/Latch WebUSB can drop bcdUSB's subminor (reports 0x0200) or report 0, which made a running Loader look like MaskROM. Rule: only an odd bcdUSB is trusted; otherwise Cody reads the real descriptor with a standard GET_DESCRIPTOR control transfer (the boot ROM answers it too), and when that is even or unreadable sends one read-only TEST_UNIT_READY (status 0 = Loader; see the usbplug item above). Both are said in the operation output. UNVERIFIED on hardware: that a real MaskROM unit reports bcdUSB 0x0200 in that descriptor.
- [ ] **UNVERIFIED** The picker offers `2207:350e`, the interface is `ff/06/05` with one bulk IN and one bulk OUT endpoint, and `device_list` shows a `rockchip` candidate (and no ADB or fastboot candidate for it). The Latch Hardware bridge has a Rockchip row for `2207:350e` (Latch repo) so Android grants it without the picker.
- [ ] **UNVERIFIED** Mode by descriptor: MaskROM reports bcdUSB with the lowest bit clear, a running loader with it set. If the bridge cannot read bcdUSB, the TEST_UNIT_READY probe decides. Record the real values.
- [ ] **UNVERIFIED** `device_detect` in MaskROM says so and sends nothing; in Loader mode it reads chip information (the 16-byte reply, the "RK3576" tag `0x33353736` and its byte order), flash ID (5 bytes), flash info (11 bytes, capacity in sectors) and the capability reply (8 bytes), all matching `rkdeveloptool rid`/`rfi`/`rci`.
- [ ] **UNVERIFIED** `connect` from MaskROM: the declaration lists the DDR and USB-loader entries (both 0x471 entries, UsbHead first), and the boot ROM accepts both stages sent plain (the file's RC4 flag is 1). Record: that the unit comes back in Loader mode, the per-stage delay the file asks for (1 ms on the 0x471 entries) and what the unit needs, the CRC-16 (over the bytes as sent), and that a 4096-aligned length needs one pad byte.
- [ ] **UNVERIFIED** After the stages the unit re-enumerates as a Loader-mode device: record the time it takes, whether it has a USB serial number, and whether the serial is the same one MaskROM had. With no serial, Connect must stop with "choose the device again" and a second Connect (loader already running) must then work without re-sending.
- [ ] **UNVERIFIED** A secure-boot unit given an unsigned loader refuses it: Cody reports the refusal and does nothing else.
- [ ] **UNVERIFIED** Unique ID: the read-only opcode `0x24` at offset `0x0A`, 16 bytes returns the chip's unique ID (compare with the unit's other tools). If the loader refuses, answers nothing or returns zeros/ones, the identity must fall back, `details.identity` must say `fallback`, and the summary must say Cody cannot prove it is the same unit. Record which loaders give an ID. Confirm no other fuse-related opcode is ever sent (the command log shows only `0x00 0x01 0x14 0x15 0x1A 0x1B 0x24 0xAA 0xFF`).
- [ ] **UNVERIFIED** `printgpt` matches `rkdeveloptool ppt` (names, sizes, indexes); `check` passes; a partition dump's SHA-256 equals the PC tool's dump of the same range; `boot-area` (sectors 0-16383) and a whole-disk `user-area` dump with `options.sectors` match.
- [ ] **UNVERIFIED** Largest sizes: the loader accepts 2048-sector reads and 1024-sector writes (the command's count field is 16 bits), and Chrome accepts 512 KiB bulk IN requests. Record the sizes at which a transfer fails, the residue on writes (assumed 0, like the verified reads) and the status-reply timing.
- [ ] **UNVERIFIED** Step-down: provoke a read fault (unplug and replug the cable end mid-read, or a marginal cable). A cut-off read should leave the loader answering TEST_UNIT_READY, step down one profile, ask the SAME range again and save the correct bytes (compare the SHA-256 with an undisturbed dump). A loader that does not answer afterwards must be reported as out of step (power-cycle), not retried.
- [ ] **UNVERIFIED** Throughput: MB/s of a whole-disk read at the fast and the medium profile and the time for the full backup, against the progress readout. Emulator figures are NOT hardware figures.
- [ ] **UNVERIFIED** `backup` takes a set whose per-partition files match the PC tool's; the manifest records `identity`, the unique ID (if any), chip information, flash ID, capacity, USB serial and disk GUID. A partial set (`options.partitions`) says it is not restorable.
- [ ] **UNVERIFIED** `flash` of a harmless partition (pre-saved, a spare slot): saved twice, one declaration, written in blocks, read back identical; Cancel between blocks leaves the loader idle; the refused cases (`misc`, `uboot`, `trust`, `vbmeta` without `options.allowGuarded`; `security`/vendor storage with or without it; any range below sector 16384) fail before a byte is sent.
- [ ] **UNVERIFIED** `erase` (zero-fill) of a spare partition reads back all zero; no vendor erase opcode is used.
- [ ] **UNVERIFIED** `restore` onto the same unit puts a changed partition back; guarded and never-written partitions are left exactly as they are unless allowed; a set from a unit with another unique ID is refused; a fallback set restores with the "cannot prove it is the same unit" statement; the partition tables are written last and sectors 64-16383 are unchanged afterwards.
- [ ] **UNVERIFIED** `reset` restarts the unit and the announced departure is not shown as a cancel; `reset-maskrom` (subcode 3) really returns the unit to MaskROM. Record the real subcode if it differs.
- [ ] **UNVERIFIED** After a cut-off transfer (unplug mid-read), Cody tells the user to power-cycle; Connect then works again.

### CMSIS-DAP / DAPLink (not shipped)

- [ ] **UNVERIFIED** WebUSB transport feasibility through DAP.js/DAPLink is
  assessed only with a real probe and exact target identity; this change ships
  no CMSIS-DAP implementation.
- [ ] **UNVERIFIED** No generic DAP memory-write/flash action is enabled without
  a target-specific flash algorithm, immutable geometry/protection profile,
  reset sequence, full erase-footprint preservation, and exact readback.
- [ ] **UNVERIFIED** The limitations in
  `hardware-host-helper.md#cmsis-dap-boundary` are satisfied before a
  device-specific CMSIS-DAP protocol can be proposed.
### STM32, Gecko, and STK500 serial bootloaders

- [ ] **UNVERIFIED** The selected serial adapter, baud settings, boot entry
  sequence, and chip identity work with the physical board.
- [ ] **UNVERIFIED** Application range, bootloader range, option-byte/fuse
  range, and any protected regions are represented in the reviewed layout.
- [ ] **UNVERIFIED** The selected protocol reads back exact application bytes;
  backup, post-write hash verification, and restore hash verification succeed.
- [ ] **UNVERIFIED** A protocol/device lacking exact readback is refused before
  write rather than returning an unverified success.
- [ ] **UNVERIFIED** Cancellation during an actual transfer produces no retry;
  device state and recovery result are recorded.

### USB serial adapters on Android Chrome (FTDI, CP210x, CH340)

Record each with the evidence table above. The tablet is Chrome on Android 16;
its kernel has `cdc_acm` and `ftdi_sio` only. Register values were written from
vendor notes and have never run on silicon.

- [ ] **UNVERIFIED** FTDI (FT232R) with Latch's Hardware bridge on: Serial picker
  shows it, a terminal at 115200 8N1 echoes a loopback (TX to RX), DTR/RTS toggle a
  scope or LED, and a 9600 and a 1 000 000 baud check against a known device.
- [ ] **UNVERIFIED** FTDI with the bridge off: the claim error names `ftdi_sio`
  and Latch's Hardware bridge; nothing is left half-open.
- [ ] **UNVERIFIED** CP210x (CP2102) with the bridge on: loopback at 115200, DTR/RTS
  and break work (no `cp210x` kernel driver exists, so no unbind is needed, only the permission grant).
- [ ] **UNVERIFIED** CH340 and CH341: loopback at 115200 and 9600; check that the
  actual baud (scope or logic analyser) is within 3 % of the setting, and the DTR/RTS polarity
  matches what an ESP auto-reset circuit needs.
- [ ] **UNVERIFIED** An ESP32 flash/detect through each adapter (auto-reset into the ROM loader).
- [ ] **UNVERIFIED** A device with no USB serial number on Android shows the
  Latch notice and trust is asked again after replug (expected without the bridge).
- [ ] **UNVERIFIED** CDC-ACM (an RP2040 or ESP32-S3 CDC) and ADB/Fastboot still work
  unchanged on the tablet, including a Fastboot getvar, set_active, boot, flash and reboot of a
  recoverable device and ADB on a MediaTek phone in `0e8d:201c`.

### Catch on power-on (MediaTek BootROM / Preloader)

- [ ] **UNVERIFIED** With the Hardware bridge on: "Choose device first" is not needed after a
  previous grant; arm, plug in the powered-off MediaTek device holding the boot key, and the
  identify result appears as a job within a second. Record the real delay from connect to the first bulk transfer.
- [ ] **UNVERIFIED** Without the bridge: arm, plug in; record whether Chrome shows its USB
  permission prompt, whether the BootROM window is missed, and whether "Choose device first"
  beforehand makes the catch work.
- [ ] **UNVERIFIED** The countdown reaches zero and ends as "expired"; Cancel stops
  listening and a later plug-in does nothing; reload while armed leaves nothing armed.
- [ ] **UNVERIFIED** A catch performs no write, and nothing else runs on the device afterwards.

### ADB authenticated shell and file operations

- [ ] **UNVERIFIED** The physical device shows a deliberate authenticated ADB
  trust prompt and the observed key/device identity is recorded.
- [ ] **UNVERIFIED** A test file push is SHA-256-checked, staged to a
  non-destructive location, pulled back, and SHA-256-compared before/after its
  atomic replacement path.
- [ ] **UNVERIFIED** The exact destination, digest, offset where applicable,
  and backup/rollback path appear in the operation's declared risk (log).
- [ ] **UNVERIFIED** Arbitrary shell and raw paths run only for a device the user
  trusted (one question in the chat); Forget, or disconnecting a device that was
  not remembered, ends that trust and cancels the agent's running operations.
- [ ] **UNVERIFIED** A recovery script streams output and reports its
  actual exit status. Keep the tablet awake; a disconnect before status means
  unknown completion and never triggers automatic command replay.
- [ ] **UNVERIFIED** The user can open an ADB terminal whether or not the agent
  is trusted (the user's own terminal is never gated). The terminal shares the
  device's ADB connection with shells and port rules; push staging, sideload,
  and reboot still need it closed first.
- [ ] **UNVERIFIED** Raw block/symlink push takes a backup first and is declared
  as a direct write (`adb.push.raw`) rather than pretending to be an atomic file push.
- [ ] **UNVERIFIED** Interrupted push/pull recovery preserves the original
  destination or restores it from escrow.
- [ ] **UNVERIFIED** A file of at least 100 MB is interrupted after a recorded
  offset, then resumes only after authenticated reacquisition; the final remote
  file and local source have matching SHA-256.
- [ ] **UNVERIFIED** Switching Cody sessions during that 100 MB+ transfer does
  not resume or complete the original operation in the new session.

### ADB install, adbd restarts and wait-for-device

- [ ] **UNVERIFIED** `device_install` of a real debug APK on a recoverable
  device: the declared risk shows the digest and the `pm install` command line;
  the app appears; `/data/local/tmp` holds no `cody-install-*` file or
  `.cody-adb-stage-*` directory afterwards. A downgrade without `-d` and a
  reinstall without `-r` fail with the package manager's own message.
- [ ] **UNVERIFIED** Cancel while `pm install` of a large debug APK is running
  ends the wait at once; `/data/local/tmp` holds no `cody-install-*` file or
  `.cody-adb-stage-*` directory afterwards, the operation says the package
  manager may still finish installing, and the device can be used again
  immediately. Also cancel while the device is silent: after the cable is
  pulled and replugged mid-copy (the replacement connection waiting for the
  RSA prompt), and with the device frozen so it never answers the stream
  `pm install` opens; Cancel ends the install within about 10 s and the device
  is released. Record whether the app was installed anyway.
- [ ] **UNVERIFIED** `adb root` on a userdebug build restarts adbd and the
  operation reconnects and reports `service.adb.root` 1; the same request on a
  production build is refused with adbd's message. `unroot` returns it.
- [ ] **UNVERIFIED** `tcpip 5555` makes `adb connect <device>:5555` work from a
  PC on the same network and `usb` turns that legacy listener off (the same
  `adb connect` is refused); record whether the USB identity changed and whether
  a fresh grant was needed. With Wireless debugging switched ON in Developer
  options, `usb` must report `verified: false` ("not USB-only") and a paired PC
  can still connect over TLS; switched OFF, `usb` verifies.
- [ ] **UNVERIFIED** `wait-for-device` started while the device reboots (after
  `device_exec` reboot) returns once adbd answers, even though the browser
  reports the device leaving and returning (same USB identity); with the cable
  pulled it ends at its timeout; Cancel ends it at once, also while the browser
  is still opening the device.

### Wireless ADB from the Cody server (Android 11+)

Field checks require the owner's permission. Use the tablet's **Developer
options → Wireless debugging**, not the legacy USB-to-TCP command above.
Do not paste pairing codes into a chat, issue, screenshot or test report.

- [ ] **UNVERIFIED on hardware:** with USB unplugged and no PC ADB daemon,
  choose **Pair device with pairing code** on the tablet. Enter its pairing
  address and six-digit code in Cody's private pairing form. The **connection**
  port on the main Wireless debugging screen differs from the **pairing** port.
  Read the tablet model and Android version without asking for root.
- [ ] **UNVERIFIED on hardware:** close the pairing browser. Reconnect from
  the same authorized chat and repeat a read without another pairing code.
  Toggle Wireless debugging off/on; if the system changes the connection
  port, use the current one. No previous command or transfer may replay.
- [ ] **UNVERIFIED on hardware:** deny a request for Magisk `id`; no elevated
  command runs. Approve a fresh `id` request and verify it reports UID 0.
  Next, run ordinary `id` again: it must report shell, not root.
- [ ] **UNVERIFIED on hardware:** disconnect, then forget the pairing in
  Cody. Later access must fail until the owner pairs again. Android's
  **Paired devices → Forget** removes the tablet's side of the trust.

### ADB port forward and reverse

Use a recoverable, non-critical device and a throwaway service on each side
(for example `python3 -m http.server` on the Cody server, and a listener on
the device). None of this writes device storage; it opens network paths.

- [ ] **UNVERIFIED** `device_forward` on a device the user has not trusted waits
  for the one trust question in the chat; nothing listens before Allow (check
  with `ss -ltn` on the server) and Deny leaves nothing behind. After Allow the
  operation log names the device service and the Cody-server loopback port, and
  every process on the Cody server can then connect.
- [ ] **UNVERIFIED** After Allow, a client on the **Cody server** reaches the
  device service (HTTP request returns the device's real response). Record the
  port, device model, and Android release.
- [ ] **UNVERIFIED** A multi-megabyte download through the forward matches its
  source SHA-256 while a second client connects at the same time.
- [ ] **UNVERIFIED** `device_reverse` names the device address and Cody
  server port in its log; an app or `nc` on the device reaches the Cody-server service.
  `device_exec` `reverse-list` shows the rule; after removal it is gone.
- [ ] **UNVERIFIED** While both are live, a diagnostic `device_exec "id"` and a
  Devices-panel terminal still work on the same connection, and cancelling the
  forward leaves the reverse working (`device_tunnels` agrees).
- [ ] **UNVERIFIED** Cancel, the card's Cancel button, unplugging the USB
  cable, closing the tab, and a second tab taking over each remove the
  listener (port refused on the server) and any device-side reverse rule.
- [ ] **UNVERIFIED** A reverse to Cody's own port, and a forward below 1024,
  are refused with the stated reason.

## Optional local helper (not shipped)

The helper described in `hardware-host-helper.md` is design-only. These items
are **UNVERIFIED** and do not authorize deployment:

- [ ] **UNVERIFIED** Package signatures, key rotation, origin binding,
  one-time grants, page-key proof, device binding, TTL, and sequence checks are
  exercised on each supported OS.
- [ ] **UNVERIFIED** Native local confirmation names exact device, target,
  offset, image hash, backup, and protected override immediately before write.
- [ ] **UNVERIFIED** Revocation from Cody and from the local UI terminates the
  grant, cancels queued work, and removes temporary input without a write.
- [ ] **UNVERIFIED** Every vendor invocation is schema-allowlisted; arbitrary
  shells, paths, environment, and command strings remain impossible.
- [ ] **UNVERIFIED** Linux user socket, macOS user service, and Windows
  per-user named pipe reject other users and network clients.
- [ ] **UNVERIFIED** Generic UF2 is not presented as flash or verified success;
  it remains manual preparation until a device-specific exact readback path
  exists.

## Completion gate

Do not mark a protocol hardware-verified until every applicable item has dated
evidence, including the pre-write backup and exact post-write readback hash.
An unverified no-fetch Fastboot write remains explicitly UNVERIFIED until a
separate recovery readback succeeds. This checklist does not certify hardware.
