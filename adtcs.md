# ADTCs Refresher Reports

Open **APPS → ADTCs Refresher Reports** or [open the tool directly](./adtcs.html).
Choose an Airfield Licenses Report or Expired/Expiring Users export in XLSX
or CSV format. View all combines the selection. Separate by unit gives each
unit a scorecard row, its own Outlook draft and its own Excel worksheet.
Office is an optional column and filter. Select a unit in the scorecard to
jump to its tables. Copy email puts the body on the clipboard. Preview also
offers a subject line. In Outlook use Keep Source Formatting.

For a personal reminder, use **Copy** in that member's **Individual email**
column. The eye button previews the message and lets you copy the subject.
In Outlook select the intended member and paste the body. Personal messages
use the selected reference date and include only that member's details.
The app never addresses or sends email.

The reference date defaults to the device's local date. The initial projection
is fewer than 30 days. The 30/60/90 presets include up to 29/59/89 days ahead.
Custom includes its cutoff date. Expired only excludes the reference date.
The bands describe refresher due dates. Verify driving authority, restrictions
and required training in ADTCs and applicable guidance.

For a comparison use exports with equivalent coverage. The same cutoff applies
to both. Cleared is the number from the previous action list absent from the
current one, divided by the previous in-scope count for the percentage.
That includes omissions, so verify completion separately. Matching checks
first and last names plus AF 483 number when both values are available,
otherwise middle names or initials where available. It checks all current
units before applying filters to avoid counting a transfer as a clearance.
Identical names without distinct numbers, changes to names or numbers and
differences in export coverage can affect the result.

The app loads its own local scripts and stylesheet, with network connections
disabled by the page policy. No report data goes to the board, browser storage
or a server. Leaving the page drops the app's references and rendered report.
The original files, clipboard contents and intentional downloads are outside
the app's control. Never commit operational reports or member information.
Tests use synthetic inputs only. Run `node --test tests/adtcs.test.mjs`.

SheetJS CE 0.20.3 mini is included under [Apache 2.0](./vendor/sheetjs/LICENSE).
The upstream [package](https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz)
contains `dist/xlsx.mini.min.js` (SHA-256
`0cb353f830d7288385492c83d277b058ddeac664ca51cf1393aa1fd3e2b70939`).
The local wrapper suppresses diagnostics and creates a new parser per file.
The export uses its ZIP writer with Open XML formatting.


