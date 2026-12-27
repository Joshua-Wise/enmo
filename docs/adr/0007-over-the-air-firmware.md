---
status: accepted
---

# Boards update their firmware over the air, signed builds only

Every change that touches the boards (the server's name, Let's Encrypt's roots, the Device token, a bug fix) used to mean a technician at every closet with a laptop and a USB cable, about 100 visits. Before the production flashing day the owner decided boards update themselves instead (2026-10-06).

- **Pull, hourly.** Each board asks `GET /api/firmware` once an hour (first a minute after boot) with the ESP8266 core's `ESPhttpUpdate`, over the same certificate-checked HTTPS as its Readings (ADR 0001), sending the Device token and its current `FIRMWARE_VERSION`. The server answers 304, or the image when a build with a higher version is published for that Device. Nothing listens on the board: no ArduinoOTA port, no push.
- **Signed, checked on the board.** Builds are signed with an RSA key the district keeps off the server (`private.key` on the build laptop, plus one offline backup). The core's build signs the image when the key is in the sketch folder, and a board built with `public.key` refuses any image without a valid signature before it switches to it. A board built without the key never checks for updates at all, so an unsigned board can never be made to install anything. The server's own copy is therefore not trusted: taking over the server, or the Admin token, is not enough to run code on the boards.
- **The image is a secret.** It holds the WiFi password and the Device token, so the server hands it only to requests carrying a Device token (current or, during a rotation, previous), behind the same wrong-token limit as Readings. The ESP8266 update library can only send Basic credentials, so the Device token is also accepted as `device:<token>` there. Publishing and the status view need the Admin token.
- **One release, staged.** The server holds one published build (`firmware_release`, in MySQL, so backups carry it). It can be offered to named Devices first, a bench board, and then to every Device by publishing the same file again. A lower version than the published one is refused, since boards only move up; the version is read from a marker in the image itself, so it cannot be mistyped. Each check records the version the board reported, for Settings' Firmware tab and `deploy.sh firmware-status`.
- **Publishing** is the Firmware tab in Settings (an upload with the Admin token), or `deploy.sh publish-firmware` on the server.

## Update (2026-10-07): faster, and the boards report on themselves

- **A nudge with each Reading.** Waiting up to an hour for the hourly check was too slow on the bench. When a build newer than the board's own is published for it, the server's 201 to its Reading carries `X-Firmware-Available: <version>`, and the board checks at once (at most once a minute, so a build it refuses cannot loop). A header, because the firmware never reads a 201's body (security-firmware.md, S2). The release is read from a 30-second cache, not the database, on each Reading. The hourly check stays as the fallback, and the first check after boot moves from 60 to 30 seconds.
- **What the board says about itself.** Each Reading also carries the firmware version, WiFi signal, uptime, free memory, the reason for the last restart, and the last update check's result, stored on the Device (migration 0009) and shown on the Firmware tab. All optional, so older firmware is unaffected; values out of range are dropped, never a reason to refuse a Reading.

## Update (2026-10-07): staged rollout with an automatic hold

Widening used to be the same file published again whenever the Admin felt sure, and nothing stopped it if the bench board had died on the new build. The owner decided (backlog triage, 2026-10-07) that the server watches the first boards and stops the release by itself. The rest was decided with the ticket (`.scratch/firmware-2/issues/01-staged-rollout-with-hold.md`).

- **The release records its stage.** `only_hostnames` keeps the named Devices it went to first, and `widened_at` says when it was opened to every Device (migration 0015). `POST /api/firmware/widen` (Admin token) widens it, as publishing the same build again for every Device still does; that keeps the publication time, so a download stays counted against the right release.
- **"Release to all" after 10 clean Report intervals** (the owner's number). Each Device counts the good Readings in a row it has sent on its firmware version (`devices.firmware_clean_reports`): one on the version of the report before, within two Report intervals of it, adds one; a fault report, a missed interval, or another version starts the count again. The Firmware tab enables "Release to all" once every named Device runs the new version with 10 of them. The server does not refuse an earlier widen: the tab is the gate, and the Admin may know better.
- **The hold.** While staged, the release holds itself when a named Device that took it goes Offline or into Sensor fault (an incident of either starting after it took it), or reports a failed update (`failed, ...`) after the server sent it the image. Taking it counts from the download (`devices.firmware_sent_at`, to the millisecond) or from the Device saying it runs the version, because a board that cannot join WiFi with the new build never reports again, and that is the case the stage exists for. A Device that never downloaded it holds nothing, nor does a failure it reported before this release was sent to it (a board keeps its last result until it checks again). Held, the release is offered to no one (no image, no `X-Firmware-Available`); "Release to all" is refused (409), and so is publishing the same build again (422); only withdrawing it or publishing a higher version moves on. A widened release is never held: the stage is over, and one closet losing power must not stop the fleet.
- **Where it is checked.** The Offline sweep checks after each pass, where Offline incidents open; ingest checks after a named Device's report commits (a failed update, a Sensor fault opening), against the cached release, so other Devices' Readings cost nothing. A failed check is logged and never costs a board its Reading.
- **Emailed through the outbox** (ADR 0008), when notifications are on: the hold queues a `hold` row in its own transaction, with the held Device and no Incident (`notifications.incident_id` is now nullable). It goes as its own email, ahead of any Incident digest: `[Temperature Alarms] Firmware 7 held: ESP_A1B2C3 went Offline`, with the Device's Campus and Closet, when, what to do, and a link to the Firmware tab. It reads the hold as it stands when sent, and is dropped unsent if the release was withdrawn or replaced meanwhile. A Bench Device's hold is emailed too: it is about the release, not the closet.

## Update (2026-10-07): publishing says who it reaches, and where each board is

Firmware 7 went out on the bench for a name that did not match the test board, which was told "none newer" while nothing said the release left it out (`.scratch/firmware-2/issues/04-smooth-updates.md`).

- **Names are checked.** Publishing reads the forms a technician types (`ESP-64533B` from a board's serial log, any case, or the six hex digits alone) as the Device hostname, and refuses (422), before anything is stored, a name no Device is registered under, naming it, and a release for every Device while none is registered.
- **Who, and where each one is.** The publish answer, the Firmware tab and `deploy.sh firmware-status` say who the release is offered to ("Offered to ESP_64533B (CHS IDF 2, running 4)", "Offered to every Device (12)"), then give each of them one line, decided on the server (`rollout.ts`): waiting for its next check, with when (at its next Reading for a board that says its version with its Readings, nudged; for a silent one, or firmware before 3, its hourly check or 30 s after a restart), downloading (the server sent it the image), running the new version with its clean Readings; or stuck: Offline, refused the image (its update result), never checked in.
- **The board says what the server answered** (firmware 8): `update: v8 offered, downloading`, `update: installed, restarting`, `update: refused, <reason>`, and `update: none newer for ESP_64533B (running 8)`, the name a release must use. The result it reports with its Readings stays `failed, ...`, which the hold reads.

## Update (2026-10-08): the Firmware tab updates live

The owner watched ESP_64533B take a build on the bench while refreshing the tab by hand (`.scratch/firmware-2/issues/05-live-firmware-tab.md`).

- **A signal on the dashboard's stream, never the status.** The status names WiFi networks and needs the Admin token; the stream (ADR 0001) needs none. So the stream carries `{type: "firmware"}` and nothing else when firmware status can have changed: a release published, widened, withdrawn, or held (by ingest or the Offline sweep), a board's update check answered (304 or the image), or a Reading that changes a Device's version or update result, or the count of clean Readings of a Device the release is offered to, up to the 10 the tab counts to. The open tab then reads `GET /api/firmware/status` with the Admin token.
- **At most one a second.** The server sends one event a second after the first change, covering every change until then, so a fleet's Readings never flood the stream and a burst is one request per open tab.
- **The tab reads again** on each event (one request in flight, one more queued), when the stream is back after a drop, and every 30 s whatever the stream does, only while the page is visible. The 30 s read is what shows changes no event announces, such as a build published with `deploy.sh publish-firmware`, which runs in a process of its own and has no stream to tell.

## Consequences

- Flashing day is the last USB flash, provided those builds have the keys. A board flashed before this decision needs one more.
- A build that cannot join WiFi or reach the server cannot be undone over the air, and the ESP8266 does not roll back by itself. The staged release (one bench board, then all) is the safeguard; the README's procedure makes it the normal path.
- Losing `private.key` does not stop the boards, but the next update is USB for every board, with new keys. A leaked key is the same, plus a rotation of the Admin token if the server may also be in other hands.
- Backups now hold the published image, which holds the WiFi password and the Device token; they were already kept owner-only.
- The firmware grows by about 35 KB (the updater, the server module, and the roots); the 4 MB NodeMCU has room for two copies, which an update needs.

## Update (2026-12-19): firmware 13

- **The first check comes before the sensor.** It moves from 30 seconds after boot to the moment WiFi is up, and the sensor is started only after it, so a build that crashes on its sensor or its first report can still be replaced over the air.
- **Three tries.** "At most once a minute, so a build it refuses cannot loop" did loop: one whole download and one flash erase a minute, for as long as the build was published. After three failed installs of one version the board ignores the nudge for it and leaves it to the hourly check. Withdrawing the build clears the count.
- **No unsigned build by accident.** The sketch does not compile without `public.key` unless `config.h` says `ALLOW_UNSIGNED_BUILD` (CI does, and its builds are unsigned), and `bench.py` refuses to flash a binary that cannot be updated.
