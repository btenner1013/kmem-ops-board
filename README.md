# KMEM Ops Board

Lightweight GitHub Pages display board for KMEM Airfield Management situational
awareness, with an optional localhost display mode.

> **FOR REFERENCE ONLY**  
> This board is a supplemental display aid. It does not replace official ATIS, METAR/TAF, NOTAM, AHAS/BAM/BWC, NMS, GDSS, FAA, command, or locally approved operational sources.

---

## Display clock validation

The local and Zulu displays share a display-only HTTP time estimate. Three low-latency HEAD samples are checked at startup, every five minutes, and after focus, resume, or reconnect. At least two advancing, consistent HTTP Date values must agree; malformed, frozen, slow, redirected, or system-clock-jump samples are rejected. An advancing, consistent HTTPS Date estimate sets an absolute UTC anchor even when the device clock is hours off. HTTP Date is a whole-second estimate, not NTP or a change to Windows time.

The updater independently verifies host UTC before evaluating failover, acquiring a lease, or publishing. If a fresh GitHub HTTPS time check fails, the host differs by more than 30 seconds, or the system clock steps during the run, it logs the clock error and makes no further publication. If a lease was already acquired, it expires normally; the last published board data stays in place. Sync Windows time and allow the next scheduled cycle to retry. This guard applies to manual and forced runs too; it does not set the system clock.

The footer shows the clock source and estimated uncertainty independently of feed health. Failed checks retain a labeled correction for at most 20 minutes before reverting to a clearly labeled unverified system clock. A system clock jump immediately drops the old correction. No correction is saved across reloads or page lifecycle restarts. Weather observation and update timestamps are unchanged; freshness checks use the same current display time.

The public GitHub Pages board checks its own HTTPS endpoint. On the optional port-8765 loopback kiosk, a restricted embedded Pages relay reads the same clock source without trusting the local server's Date. Missing network time is always labeled unverified; the display never presents its PC clock as verified. Network failures also use the bounded holdover/system fallback described above. Reload the board after an update to load the new clock module.

Run the deterministic clock tests with `npm run test:clock`.

## AHAS retrieval and retained reports

AHAS retrieval uses the official risk service through a bounded four-route
cascade: HTTPS GET and form POST on `www.usahas.com`, followed by the same two
methods on `usahas.com`. Every response must still pass the same KMEM airport,
risk-value, and source-time validation before it can be published. The two
hostnames currently reach the same USAHAS backend, so this protects against
hostname, route, and HTTP-method failures; it is not an independent AHAS data
provider. The optional print page is not a data source or prerequisite, and
there is never a plain-HTTP fallback.

The primary client is Python's CA-verified HTTPS stack. If that client cannot
build an otherwise valid issuer chain, the Windows updater retries the same
exact routes with the Windows-provided System32/Sysnative `curl.exe` and Windows
Schannel. Schannel still performs full CA and hostname verification: the
fallback never uses `-k`, an unverified context, an injected CA file/bundle,
redirects, PATH, or a checkout-local executable. It keeps the same shared
deadline and response cap, then applies the same KMEM, source-time, and risk
validation. This protects the board from client-specific trust-store and
missing-intermediate failures without treating an invalid certificate as
trusted.

USAHAS allowed its leaf certificate to expire on November 10, 2026 while the
risk service remained live. Until `2026-11-25T00:00:00Z`, and only when the
approved requests fail specifically with `TLS_CERTIFICATE_EXPIRED`, the updater
may use temporary HTTPS recovery routes authenticated by the exact SHA-256
fingerprint of that known leaf. The exception is limited to the exact KMEM GET
or form-POST requests on the two approved hosts, rejects all redirects, caps
response size, and validates the airport, source timestamp, and risk fields
before publishing. A different certificate, URL, request body, other
TLS/network error, or use after the deadline fails closed. A renewed valid
certificate automatically returns the updater to CA-verified HTTPS.

Pinned recovery is labeled `PARSED_PINNED_EXPIRED_TLS` in
`bwcLatestAttemptStatus` with
`bwcTransportSecurity=TLS_PINNED_EXPIRED_LEAF`. The public
`bwcFetchStatus` retains the legacy live-success value `PARSED_DIRECT_XML` so an
already-open shop display turns `AHAS OK` on its normal data poll without a page
reload. Because the server identity and payload are both validated, this fresh
observation is also eligible for retained AHAS history. Last-known-good, stale,
malformed, or unavailable data still cannot show green feed health.

Windows trust recovery is labeled `PARSED_WINDOWS_SCHANNEL_TLS` in
`bwcLatestAttemptStatus`, with
`bwcTransportSecurity=WINDOWS_SCHANNEL_CA_VERIFIED_TLS` and
`bwcRetrievalTransport=WINDOWS_CURL_SCHANNEL`. It is tried before the temporary
expired-leaf exception, so a renewed certificate automatically returns to a
fully CA-verified transport even if Python's local chain builder has not caught
up yet.

On retrieval failure, the board retains the last valid risk and its original
AHAS observation time. `bwcFetchStatus` becomes `USED_LAST_GOOD`, while
`bwcLatestAttemptStatus` and `bwcLatestAttemptZ` describe the latest fetch
attempt separately. `bwcLatestAttemptError` contains only an allowlisted error
category, never raw exception text, headers, credentials or response bodies.
The existing observation age and LAST KNOWN marker remain
in place. These fields do not make an old observation current, and cached
observations are not added to the live AHAS history.

Run `python -m unittest test_ahas_retrieval` for the focused regressions.

## Primary URLs

### Live GitHub Pages board

```text
https://btenner1013.github.io/kmem-ops-board/
```

Cache-buster example:

```text
https://btenner1013.github.io/kmem-ops-board/?v=prod
```

### Optional manual local board

The hosted URL above is the default display. A local server is not required for
the hosted board or its browser refresh loop. To serve the same files manually
for testing, run this from the repo folder and leave its console window open:

From the repo folder:

```cmd
run_kmem_server.bat
```

Open:

```text
http://localhost:8765/
```

### Display control page

```text
https://btenner1013.github.io/kmem-ops-board/display_control.html
```

Local:

```text
http://localhost:8765/display_control.html
```

### Flight Plan Tool

```text
https://btenner1013.github.io/kmem-ops-board/flight-plan.html
```

Local:

```text
http://localhost:8765/flight-plan.html
```

The globe control on the main board opens the tool in a separate tab. Manual
entry always starts blank. DD Form 1801 imports are parsed in the browser from
AcroForm data or the embedded PDF text layer; the PDF and flight-plan data are
not uploaded or persisted. V1 has no OCR, filing, EUROCONTROL, IFPS, RAD, or
live-airspace integration. Route validation is a conservative local formatting
helper only.

The browser importer uses a locally vendored Apache-2.0 PDF.js distribution in
`vendor/pdfjs/`, so the tool remains compatible with static GitHub Pages
hosting and does not need a third-party PDF-processing service.

Run the dependency-free flight-plan tests with Node.js:

```powershell
npm run test:flight-plan
```

Flight-plan tests use only the approved, wholly synthetic scenario in
`tests/fixtures/dd1801-approved-synthetic.mjs` plus synthetic structures built
in memory. Do not point the test suite at an operational DD1801, copy one into
the repository, or transcribe operational values into test expectations.

Earlier commits contained values derived from an operational DD1801. Those
legacy commits were intentionally not rewritten; the current tree and all
future DD1801 tests must use synthetic data only.

### PPR Snapshot privacy boundary

`ppr-snapshot.html` reads one user-selected CSV locally with the browser File
API, normalizes an explicit display-field allowlist in JavaScript memory, and
renders the current snapshot directly into the page. It has no upload,
persistent browser storage, application cache, history, export, or downloaded
artifact path. Clearing, replacing, or leaving the page releases the
application's active references; this is not a claim of secure RAM erasure.

Never commit an operational PPR CSV or values copied from one. Automated and
browser QA must use only `tests/fixtures/ppr-snapshot/synthetic-ppr-snapshot.csv`.

---

## Production file map

### Public/tracked files

```text
index.html                         Main board display
display_control.html               Local/browser display tuning controls
control.html                       Manual/local control page
manual_alert.json                  Manual alert/default state file
weather.json                       Current board data pushed to GitHub Pages
bwc_history.json                   Rolling live USAHAS AHAS-risk archive (generated after first valid observation)
host_status.json                   Generic updater heartbeat/status
host_health_history.json           Rolling read-only host, publisher, and board-delivery telemetry archive
updater_lease.json                 Remote PRIMARY/BACKUP ownership lease
update_weather_local.py            Generation-only weather engine
bwc_history.py                     BWC/AHAS archive merge, retention, and atomic-write logic
bwc-history-core.js                Pure browser timeline, statistics, age, and SVG calculations
bwc-history.js                     Main-board BWC history modal and live-age controller
bwc-history.css                    Responsive BWC history presentation
host_health_history.py             Host-health interval/event archive and retention logic
host-health-core.js                Pure Host Health normalization, timeline, and reliability calculations
host-health.js                     Read-only Host Health modal controller and SVG timeline
host-health.css                    Responsive Host Health modal presentation
kmem_updater.py                    Safe sync/lease/heartbeat coordinator
updater_git.py                     Fast-forward-only Git and local lock helpers
nms_kmem_mil_notams_test.py        FAA NMS staging pull/export helper
run_kmem_update.bat                Manual/underlying role-specific updater entry point
run_kmem_update_hidden.vbs         No-window Task Scheduler launcher
run_kmem_update_hidden.ps1         Hidden updater process/log wrapper
install_updater_task.ps1           PRIMARY/BACKUP task installer
create_backup_snapshot.ps1         Validated portable recovery snapshot tool
README.md                          This file
.github/workflows/update-weather.yml
.gitignore
```

### Local/ignored files

These are intentionally **not** committed:

```text
nms_credentials_local.bat          Local NMS credentials helper
%LOCALAPPDATA%\KMEMOpsBoard\logs   Bounded rotating updater logs
nms_kmem_mil_notams_output.json    NMS helper output/debug file
weather_last_good.json             Repo-local last-good safety copy
```

---


## Manual-only lightning control

The control page is manual-only. It provides these actions:

```text
LIGHTNING WITHIN 5 NM - FLT LINE CLOSED
CLEAR MANUAL ALERT
```

There is no external weather-warning pull, no external lightning verification, and no automatic lightning closure logic in this package. The manual alert remains active until an authorized user clears it through the PIN-protected Cloudflare Worker. Do not commit PINs, tokens, cookies, GitHub tokens, NMS credentials, or local credential files.

## Scheduled update flow

By default, Windows Task Scheduler keeps only `KMEM Ops Board - Weather Update`
and runs it every 10 minutes. Its action uses Windows Script Host and the hidden
wrappers, so routine updates do not open a Command Prompt or PowerShell window:

```text
wscript.exe //B //NoLogo run_kmem_update_hidden.vbs PRIMARY
  -> run_kmem_update_hidden.ps1 -Role PRIMARY
  -> run_kmem_update.bat PRIMARY
```

The task uses an interactive principal for the Windows account that installed
it. That same account must remain signed in, and its GitHub CLI/Windows
Credential Manager authentication must remain valid, for scheduled pushes to
continue. The main updater log is
`%LOCALAPPDATA%\KMEMOpsBoard\logs\updater.log`; hidden-launcher output and exit
status are recorded in
`%LOCALAPPDATA%\KMEMOpsBoard\logs\scheduled-updater.log`.

The wrapper and coordinator:

```text
1. Require an explicit generic PRIMARY or BACKUP role.
2. Acquire a recoverable same-host operating-system lock.
3. Verify the expected repository, main branch, and clean checkout.
4. Fetch origin/main with bounded retries and fast-forward only when strictly behind.
5. Acquire an atomic 20-minute remote lease with a normal Git push.
6. Generate approved artifacts in an isolated scratch checkout.
7. Publish host_status.json, release the lease, and push normally.
8. Fast-forward the maintained checkout to the accepted result.
```

No updater path uses pull, rebase, reset, stash, clean, force-push, or `git add .`.
A rejected lease or data push cannot leave maintained `main` ahead or dirty because
raceable commits exist only in the disposable scratch checkout.
Git commands are non-interactive and time-bounded; scratch authentication is
scrubbed before verified cleanup. A safely diagnosed dirty/ahead/diverged sync
can publish only `host_status.json`, never generated weather data.

PRIMARY is preferred. BACKUP performs only a Git fetch/status check while the
PRIMARY heartbeat is at most 15 minutes old, waits from over 15 through 25
minutes, and becomes eligible to acquire a lease only after 25 minutes. Missing
or malformed heartbeat data must be observed locally for the same grace period.
An active lease always blocks both roles. The 10-minute backend cadence is
unchanged.

During sustained heartbeat failover, BACKUP measures the 12-minute PRIMARY
handoff window from the previous verified run's `runStartedUtc`, recorded after
sync and before waiting or generating. On the next 10-minute trigger it normally
waits just over two minutes without holding a lease, then fetches and checks
ownership again. This gives a returning PRIMARY time to reclaim without adding
the previous wait and generation time to every cycle. Failed or unverified runs
keep the completion-based window. The separate NOTAM handoff and recovery probe
rules still apply. An invalid or malformed lease fails closed
for one 20-minute local quarantine; only the same unchanged value can then be
replaced through the normal atomic push race. A parseable expired lease is
recoverable immediately. The 20-minute lease covers observed normal cycles of
roughly 80–103 seconds while the generator itself is bounded below lease expiry.

Use the provider request start and end times in `updater.log` to bound when this
host first saw an observation. The source may have published it earlier. The
weather selection, local commit and confirmed push each log their own UTC times.
The heartbeat is prepared before the push and does not establish when a browser
served or displayed the report.

Install a role-specific task only after inspecting existing updater tasks:

```cmd
"Install Primary Updater Task.cmd"
"Install Backup Updater Task.cmd"
```

The installer stops when it finds an existing updater task. It never silently
repoints, enables, or replaces one. An intentional same-name replacement needs
the explicit `-ReplaceExisting` PowerShell switch. `KMEM Backup Update Now.cmd`
runs the same standby checks manually; `--force-failover` bypasses heartbeat
preference only and never changes Git push semantics.

For a PRIMARY updater installation, the preferred entrypoint is:

```cmd
"INSTALL KMEM DISPLAY - PRIMARY.cmd" --check
"INSTALL KMEM DISPLAY - PRIMARY.cmd"
```

The command without options is the exact hosted-only installation and
reconciliation command. Run it as Administrator. If it lists positively
identified existing KMEM tasks, review the list and type exactly
`REPLACE KMEM TASKS` when prompted. Hosted-only reconciliation removes only the
recognized obsolete local-server/display tasks and leaves one PRIMARY Weather
Update task whose launcher runs hidden. It does not install or launch a
localhost server or kiosk.

The check mode validates Python, Git, GitHub CLI, the ignored local NMS credential
file, canonical `main`, GitHub push permission when already signed in, NMS
authentication/NOTAM read access, and existing KMEM task inventory. It may perform
a bounded fetch and strict fast-forward, but it never registers, removes,
replaces, or starts a task and never runs a weather update. The full installer
uses GitHub CLI's browser login only when required, proves one controlled
lease-protected update and fresh PRIMARY heartbeat before reconciling tasks, and
then installs the hidden updater. Run it from the same Windows account that will
remain signed in for scheduled updates; GitHub credentials are per-account and
are never embedded in the package.

The normal display is:

```text
https://btenner1013.github.io/kmem-ops-board/
```

Automatic localhost serving and Edge kiosk launch are available only through the
explicit opt-in:

```cmd
"INSTALL KMEM DISPLAY - PRIMARY.cmd" --local-display
```

For an occasional local session without scheduled local-display tasks, run
`run_kmem_server.bat` manually and open `http://localhost:8765/`.

Alternatively, run the coordinator continuously without changing the 600-second cadence:

```cmd
cd /d "%USERPROFILE%\Documents\KMEM-Ops-Board-Local\kmem-ops-board"
call nms_credentials_local.bat
run_kmem_daemon.bat PRIMARY
```

The generation engine:

```text
1. Pulls/parses weather sources.
2. Runs the NMS helper for MIL NOTAM/FICON/RWY closure display data.
3. Builds weather.json.
4. Safely maintains supplemental ATIS and BWC/AHAS history artifacts.
5. Saves local and repo last-good backups when data passes quality checks.
6. Returns control to the lease-aware coordinator for scoped publication.
```

### D-ATIS source selection

The updater checks two provider families on every cycle:

- ATIS.info's direct JSON API, with DATIS Clowd retained as a mirror/endpoint fallback.
- ATIS Relay's public KMEM page, requested with a cache-busting query value.

Every parseable report is compared before selection. The newest ATIS header time wins;
when two providers publish revisions with the same header time, forward information-letter
progression (for example `Z` to `A`) wins before configured source order. A persisted
last-known-good report is also compared by its full resolved UTC timestamp so an old cached
report cannot outrank a current report merely because its `HHMMZ` value is later on the clock.
If the local, repository backup, and current `weather.json` caches disagree, the newest
persisted ATIS timestamp wins while other fields retain their normal cache priority.

`weather.json` records the selection policy, providers checked, candidate identities/times,
and selected provider in the `atisSource*`, `atisLiveCandidate*`, and `atisSelectedSource`
fields for troubleshooting.

### BWC / USAHAS AHAS-risk history

The existing `BWC` tile displays USAHAS `AHASRISK`. The tile's elapsed age is calculated
in the browser from the USAHAS source `DateTime` stored as `bwcUpdatedZ`; it does not use
the weather generation time, Git commit time, or browser fetch time. The existing board
clock updates the displayed whole-minute age without another recurring timer or request.

The `🦅` quick-link opens a history modal on the main Ops Board. The archive is supplemental
and loads only when the modal is first opened. It begins with the first valid direct live
USAHAS XML observation recorded after deployment—there is no historical backfill. Known
states are `LOW`, `MODERATE`, and `SEVERE`; source `NO DATA` is unknown coverage, never a
known `NONE` state. Versioned run-length history retains a maximum rolling 365×24 hours in
UTC and stops known continuity after 90 minutes without a valid confirming observation.

The modal labels the product `USAHAS AHAS RISK — NOT OFFICIAL AIRFIELD BWC`, calculates
percentages by time including unknown coverage, and never replaces the current live tile.
Only the active lease owner maintains `bwc_history.json`; history failures cannot prevent
`weather.json` or the current BWC from being published.

### Host heartbeat

The board loads `host_status.json` independently from `weather.json`. Its compact
footer state is `HOST OK [PRIMARY|BACKUP]` through 15 minutes, `HOST DELAYED`
through 25 minutes, then `HOST NO HEARTBEAT`. A recent blocked sync can display
`HOST CODE SYNC BLOCKED`. Host status does not alter `DATA STALE` or any METAR,
TAF, ATIS, AHAS, or NOTAM feed classification. Published role names and status
contain no hostname, username, address, credential, token, or local path.

The first deployment still requires one manual sync and task/role setup on the
PRIMARY updater laptop, and one initial maintained-checkout/task setup on any optional
home BACKUP. Self-update cannot install itself on a machine still running old code.

---

## Single-Pass Manual Update


From Command Prompt:

```cmd
cd /d "%USERPROFILE%\Documents\KMEM-Ops-Board-Local\kmem-ops-board"
call run_kmem_update.bat PRIMARY
```

Verify:

```cmd
git status
git log --oneline -5
```

Expected:

```text
nothing to commit, working tree clean
```

---

## Manual code change workflow

Before editing code, require a clean checkout and inspect remote movement:

```cmd
cd /d "%USERPROFILE%\Documents\KMEM-Ops-Board-Local\kmem-ops-board"
git status
git fetch origin main
git log --oneline --left-right HEAD...origin/main
```

Run the Board checks before releasing a code change. Use Node.js 24, Python 3.11 or newer,
and an installed Chrome, Chromium or Edge browser. Set `CHROME_PATH` if the executable is
outside the usual locations. Run `npm ci --ignore-scripts` in the development checkout
on first use and after a lockfile change. The display and scheduled updater require no npm install.

```cmd
npm run predeploy
```

The default command runs the JavaScript and Python suites and an offline browser test.
It never pushes. Pull requests that change Board source or tests run the same checks.
To run the browser test alone, use `npm run test:weather-browser`. It replays the December 24
KMEM observation on desktop and on a phone in both orientations. It checks the displayed
weather, METAR and ATIS aging, loss of both feeds, recovery from saved data and reconnection.

After reviewing the diff, commit only the intended files. For an authorized release, use the
publication command from the branch containing the reviewed commit.

```cmd
git add <only the reviewed files>
git commit -m "Describe change here"
git fetch origin main
npm run predeploy -- --publish
```

Publication checks the Board origin and clean working tree, reruns all checks, and pushes only
the tested commit to `main` if the checkout is still clean and HEAD is unchanged. A failed check
or rejected push stops the release. If the weather updater advanced `main`, integrate its latest
commits and rerun the release command. The command does not run or reschedule the updater.

Then hard refresh the live board:

```text
https://btenner1013.github.io/kmem-ops-board/?v=NEW
```

or press:

```text
Ctrl + F5
```

---

## NMS / NOTAM testing

Run the NMS helper by itself:

```cmd
cd /d "%USERPROFILE%\Documents\KMEM-Ops-Board-Local\kmem-ops-board"
call nms_credentials_local.bat
py nms_kmem_mil_notams_test.py
```

Check for MIL, FICON, and runway closure outputs:

```cmd
findstr /i /c:"M0019" /c:"FICON" /c:"RWYCL" /c:"runwayClosureNotams" /c:"effectiveStart" /c:"effectiveEnd" nms_kmem_mil_notams_output.json
```

Expected runway closure display behavior:

```text
RWY CLOSURE NOTAMS

06/131
RWY 18R/36L CLSD
EFF 08 JUN 1300Z - 08 JUN 2200Z
```

Taxiway closures that only mention a runway as a boundary should not be listed under runway closure NOTAMs.

---

## Recovery checks

### Board looks stale

Check the bounded local updater log:

```cmd
type "%LOCALAPPDATA%\KMEMOpsBoard\logs\updater.log"
type "%LOCALAPPDATA%\KMEMOpsBoard\logs\scheduled-updater.log"
```

Run a manual update:

```cmd
call run_kmem_update.bat PRIMARY
```

Then verify GitHub push:

```cmd
git log --oneline -5
git status
```

### GitHub Pages still shows old data

Try a cache-buster:

```text
https://btenner1013.github.io/kmem-ops-board/?v=999
```

Or hard refresh:

```text
Ctrl + F5
```

### NMS credentials issue

Check that this local file exists:

```text
nms_credentials_local.bat
```

It should remain ignored by Git. Do not commit it.

### Weather source failure

The updater should fall back to last-good data when available and label failed/stale feed states in `weather.json`.

Check:

```cmd
findstr /i /c:"FetchStatus" /c:"lastKnownGoodUsed" /c:"FAILED" /c:"USED_LAST_GOOD" weather.json
```

---

## Display notes

The board currently displays:

```text
Local/Zulu clocks
Flight category and ATIS letter
Altimeter, ceiling, visibility, wind, temperature/dewpoint
Arrival/departure runways and flow
ATIS-driven runway closure quick-look
Lightning / BWC / RCR-RCC
BWC source age and on-demand rolling AHAS-risk history
Compact WX alert
METAR / TAF raw text
Radar
MIL NOTAMs
Runway closure NOTAM display section
Feed status and refresh timer
```

### Runway data behavior

```text
ARR RWY / DEP RWY: ATIS assignments filtered by the same closures used by RWY CLSD
FLOW: reported ATIS flow
RWY CLOSURE NOTAMS section: source notices from the NMS/local NOTAM scan
```

An ATIS closure or an active runway closure NOTAM withholds both ends of the physical runway from current and retained assignments. An explicit ATIS reopening during an active NOTAM keeps the existing disagreement note and both ends stay withheld. The board rechecks validity windows each minute. Once no closure applies, only ends listed by ATIS can return. Raw reports and FLOW are unchanged.

### WX alert wording

Forecast/TAF items should read as possible:

```text
⛈️ -TSRA PSBL 19-23Z
⛈️ VCTS PSBL 18-24Z
🌧️ VCSH PSBL 00-06Z
```

Current METAR/ATIS hazards should read as active/current:

```text
⛈️ TSRA ACTIVE
⛈️ VCTS ACTIVE
🌧️ -RA ATIS
```

No hazard:

```text
NONE
```

### NOTAM feed freshness and runway trust

`milNotamUpdatedZ` is the last authoritative NMS check time, not an individual
NOTAM effective time. The footer and CAO use the same classifier:

```text
0-30 minutes       NOTAMS OK / green CAO
over 30-60 minutes NOTAMS WARN / yellow CAO
over 60 minutes    NOTAMS STALE / red CAO
FAILED/FAILURE/ERROR/TIMEOUT/NO_OUTPUT status       NOTAMS ERROR / red CAO
other non-current/missing/malformed/future state    NOTAMS UNAVAILABLE / gray CAO
```

Effective active and future NOTAM records remain displayed when the feed is
stale. NOTAMC action records and their cancelled targets remain hidden; NOTAMR
replacement records remain visible while their superseded targets remain
hidden. When usable ATIS is unavailable, RWY CLSD may trust a current NOTAM
feed through the 60-minute WARN boundary. STALE, ERROR, and UNAVAILABLE NOTAM
states produce `RWY CLSD UNKNOWN` rather than treating an old absence of closure
records as newly verified.

## Recovery snapshots

After a release is tested, pushed, synchronized, and clean, create a tracked-file
portable snapshot with `create_backup_snapshot.ps1`. The tool accepts only these
two exact targets:

```text
%USERPROFILE%\Desktop\KMEM Ops Board Portable
E:\KMEM-Ops-Board-Shop-Display
```

It fetches and verifies the canonical origin/main first, pins the archive to that
validated SHA, then rejects drive/Desktop roots, overlapping source/destination
trees, Git checkouts, nested checkouts, reparse-point ancestors or descendants,
and destinations referenced by Scheduled Tasks. A nonblocking per-target mutex
prevents concurrent validation/replacement races. It uses `git archive`, so
`.git`, credentials, logs, caches, uploaded PDFs, untracked local configuration,
and other development artifacts are excluded.
Replacement requires `-Replace`; validate first with `-DryRun` and pin the source
with `-ExpectedSourceSha`. Each successful copy includes
`KMEM_BACKUP_VERSION.txt` with the authoritative SHA. Replacement stages and
verifies a complete-tree SHA-256 inventory inside the approved target, preserves
the previous contents until final verification, and rolls them back on failure.
If rollback cannot be fully verified, the transaction and its journal are
retained at the exact target for inspection rather than deleting recovery data.

An old clean Git-based recovery package on the exact USB target remains blocked
by default. After verifying that it is inactive, use
`-AllowVerifiedUsbRecoveryCheckout` together with `-Replace`. That narrow override
still requires removable media, one clean canonical `main` checkout whose SHA is
an ancestor of the release, the exact legacy `site\.git` package layout, available
Scheduled Task inspection, and no task or KMEM-process reference. Both fetch and
push remotes must match the canonical repository. It is never valid for the
Desktop target.

These are recovery snapshots, not updater identities. Do not point Task Scheduler
at them. In particular, a target containing the active development checkout must
remain untouched; use a separate maintained Git checkout for an active BACKUP.

---

## Production limitations

This board is useful as a visual reference, but it has limitations:

```text
Internet/source outages can delay or stale data.
ATIS relay text can vary and parsing may miss unusual phrasing.
GitHub Pages can cache old weather.json briefly.
Display controls are local/browser tuning, not operational source data.
NMS staging availability/credentials can affect NOTAM detail pulls.
```

Always verify operational decisions against official/approved sources.

