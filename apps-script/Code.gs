/**
 * IT Compliance Audit - Apps Script web app
 *
 * Setup:
 *  1. Create a Drive folder for incoming reports and paste its ID below
 *     (the ID is the last part of the folder URL: drive.google.com/drive/folders/<ID>).
 *  2. Add one HTML file named Index. The Mac, Windows and Linux audit scripts are
 *     stored at the bottom of this file (MAC_SCRIPT, WIN_SCRIPT and LINUX_SCRIPT).
 *  3. Run setupResultsSheet once from the editor and approve the permissions. It creates the
 *     results spreadsheet in your upload folder.
 *  4. Deploy > New deployment > Web app
 *       Execute as:      Me
 *       Who has access:  Anyone within your organization
 *     ("Execute as: Me" is what lets users upload into your folder without
 *      having access to it. "Within your organization" lets Apps Script
 *      record each uploader's email address.)
 */

const CONFIG = {
  APP_TITLE: 'IT Compliance Audit',
  UPLOAD_FOLDER_ID: 'PASTE_YOUR_DRIVE_FOLDER_ID_HERE',
  MAX_UPLOAD_BYTES: 2 * 1024 * 1024,   // reports are a few KB; 2 MB is generous
  SHARE_WITH: [],                      // e.g. ['it-audit@yourcompany.com'] - gets viewer access to each upload
  RESULTS_SPREADSHEET_ID: ''           // optional: ID of an existing spreadsheet. Leave empty to create one automatically
};

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle(CONFIG.APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * Returns the raw text of the audit script for the requested OS.
 * The browser turns this into a file download (see Index.html).
 */
function getScript(os, consent) {
  if (consent !== true) {
    throw new Error('You must agree to the data collection notice before downloading.');
  }
  if (os === 'mac') return MAC_SCRIPT;   // defined below
  if (os === 'win') return WIN_SCRIPT;   // defined below
  if (os === 'linux') return LINUX_SCRIPT;   // defined below
  throw new Error('Unknown operating system.');
}

/**
 * Receives a report from the browser (base64 text) and saves it in the Drive folder.
 * payload: { name: string, data: base64 string, consent: true }
 */
function uploadReport(payload) {
  if (!payload || payload.consent !== true) {
    throw new Error('Consent is required before uploading.');
  }
  if (!payload.data) {
    throw new Error('No file received.');
  }

  const bytes = Utilities.base64Decode(payload.data);
  if (bytes.length === 0) {
    throw new Error('The file is empty.');
  }
  if (bytes.length > CONFIG.MAX_UPLOAD_BYTES) {
    throw new Error('The file is too large. Reports should be under ' +
      Math.round(CONFIG.MAX_UPLOAD_BYTES / 1024) + ' KB.');
  }

  const safeName = String(payload.name || 'report.txt').replace(/[^\w.\-]/g, '_').slice(0, 80);
  if (!/\.txt$/i.test(safeName)) {
    throw new Error('Please upload the .txt report created by the audit script.');
  }

  // Sanity check: only accept files that look like output from the audit scripts
  const text = Utilities.newBlob(bytes).getDataAsString('UTF-8').replace(/^\uFEFF/, '');
  if (!/^(macOS|Windows|Linux) Compliance Audit Results/.test(text)) {
    throw new Error('This does not look like a compliance audit report.');
  }

  const email = Session.getActiveUser().getEmail() || 'unknown-user';
  const stamp = Utilities.formatDate(new Date(), 'UTC', "yyyyMMdd'T'HHmmss'Z'");
  const blob = Utilities.newBlob(bytes, 'text/plain', stamp + '_' + email + '_' + safeName);

  const folder = DriveApp.getFolderById(CONFIG.UPLOAD_FOLDER_ID);
  const file = folder.createFile(blob);
  if (CONFIG.SHARE_WITH.length) {
    file.addViewers(CONFIG.SHARE_WITH);
  }

  // Log the report to the results spreadsheet. The file is already saved in Drive, so a problem
  // here never fails the upload. If rows go missing, check Executions in the script editor.
  let logged = false;
  try {
    const parsed = parseReport(text);
    if (parsed.checks.length) {
      const rows = buildResultRows_(parsed, {
        submitted: Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd HH:mm:ss'),
        uploader: email,
        fileUrl: file.getUrl(),
        fileId: file.getId()
      });
      appendResultRows_([rows.report], rows.findings);
      logged = true;
    } else {
      console.warn('Saved ' + file.getName() + ' but found no check lines to log.');
    }
  } catch (err) {
    console.error('Could not log ' + file.getName() + ' to the results spreadsheet: ' + err.message);
  }

  return { name: file.getName(), logged: logged };
}


// ============================================================
// Results spreadsheet
// One row per report on the "Reports" tab, and one row per
// non-compliant check on the "Findings" tab.
// ============================================================

const SHEET_NAMES = { reports: 'Reports', findings: 'Findings' };
const CHECK_NAMES = ['Connection Type', 'Network Speed', 'Drive Encryption', 'Display Sleep',
                     'Audio Device', 'Antivirus', 'OS Version', 'Account Password'];
const REPORT_HEADERS = ['Submitted (UTC)', 'Uploader', 'Operating System', 'Computer', 'Country',
                        'Report Time (local)', 'Overall', 'Non-Compliant Count', 'Non-Compliant Checks']
  .concat(CHECK_NAMES, ['Report File', 'File ID']);
const FINDING_HEADERS = ['Submitted (UTC)', 'Uploader', 'Operating System', 'Computer',
                         'Check', 'Requirement', 'Detected', 'Report File'];

/**
 * Run this once from the editor (choose setupResultsSheet, then Run) and approve the
 * permissions. It creates the results spreadsheet in your upload folder and logs its link.
 * Afterwards, deploy a new version of the web app.
 */
function setupResultsSheet() {
  const ss = getResultsSpreadsheet_();
  Logger.log('Results spreadsheet: ' + ss.getUrl());
}

/**
 * Optional. Adds reports that are already in the Drive folder to the spreadsheet.
 * Reports already logged are skipped, and so are files that are not audit reports
 * in the current format.
 */
function importExistingReports() {
  const ss = getResultsSpreadsheet_();
  const reports = ss.getSheetByName(SHEET_NAMES.reports);
  const idCol = REPORT_HEADERS.indexOf('File ID') + 1;
  const done = {};
  if (reports.getLastRow() > 1) {
    reports.getRange(2, idCol, reports.getLastRow() - 1, 1).getValues().forEach(function (r) {
      if (r[0]) done[r[0]] = true;
    });
  }

  const files = [];
  const it = DriveApp.getFolderById(CONFIG.UPLOAD_FOLDER_ID).getFilesByType(MimeType.PLAIN_TEXT);
  while (it.hasNext()) {
    const f = it.next();
    if (!done[f.getId()]) files.push(f);
  }
  files.sort(function (a, b) { return a.getName() < b.getName() ? -1 : 1; });   // file names start with a timestamp

  const reportRows = [], findingRows = [];
  let skipped = 0;
  files.forEach(function (f) {
    const parsed = parseReport(f.getBlob().getDataAsString('UTF-8'));
    if (!parsed.checks.length) { skipped++; return; }
    const m = f.getName().match(/^\d{8}T\d{6}Z_(.+?)_(?:macos|windows)_compliance_audit/i);
    const rows = buildResultRows_(parsed, {
      submitted: Utilities.formatDate(f.getDateCreated(), 'UTC', 'yyyy-MM-dd HH:mm:ss'),
      uploader: m ? m[1] : '',
      fileUrl: f.getUrl(),
      fileId: f.getId()
    });
    reportRows.push(rows.report);
    rows.findings.forEach(function (r) { findingRows.push(r); });
  });

  appendResultRows_(reportRows, findingRows);
  Logger.log('Added ' + reportRows.length + ' report(s) and ' + findingRows.length +
             ' finding(s). Skipped ' + skipped + ' file(s) that are not audit reports in the current format.');
}

/** Reads a report's text and returns its fields and checks. */
function parseReport(text) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  const first = lines[0] || '';
  const os = /^macOS Compliance Audit Results/.test(first) ? 'macOS'
           : /^Windows Compliance Audit Results/.test(first) ? 'Windows'
           : /^Linux Compliance Audit Results/.test(first) ? 'Linux' : '';

  const field = function (label) {
    const prefix = label + ':';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.indexOf(prefix) === 0) return line.slice(prefix.length).trim();
    }
    return '';
  };

  // Check lines look like: Network Speed [Requires 20 Mbps Down & 20 Mbps Up] - Compliant | 119.5 Mbps Down / 98.6 Mbps Up
  const checks = [];
  lines.forEach(function (line) {
    const m = line.match(/^(.+?) \[(Requires .+?)\] - (Compliant|Non-Compliant) \| (.*)$/);
    if (m) checks.push({ name: m[1].trim(), requirement: m[2], status: m[3], detail: m[4].trim() });
  });

  return {
    os: os,
    computer: field('Model Name'),
    country: field('Country'),
    localTime: field('Local Time'),
    checks: checks
  };
}

function buildResultRows_(parsed, meta) {
  const bad = parsed.checks.filter(function (c) { return c.status === 'Non-Compliant'; });
  const status = {};
  parsed.checks.forEach(function (c) { status[c.name] = c.status; });

  const report = [meta.submitted, meta.uploader, parsed.os, parsed.computer, parsed.country,
                  parsed.localTime, bad.length ? 'Non-Compliant' : 'Compliant', bad.length,
                  bad.map(function (c) { return c.name; }).join(', ')]
    .concat(CHECK_NAMES.map(function (n) { return status[n] || ''; }), [meta.fileUrl, meta.fileId]);

  const findings = bad.map(function (c) {
    return [meta.submitted, meta.uploader, parsed.os, parsed.computer,
            c.name, c.requirement, c.detail, meta.fileUrl].map(safeCell_);
  });
  return { report: report.map(safeCell_), findings: findings };
}

// A leading = + - or @ would be read as a formula, so keep it as plain text.
function safeCell_(value) {
  return (typeof value === 'string' && /^[=+\-@]/.test(value)) ? "'" + value : value;
}

function appendResultRows_(reportRows, findingRows) {
  if (!reportRows.length && !findingRows.length) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const ss = getResultsSpreadsheet_();
    const reports = ss.getSheetByName(SHEET_NAMES.reports);
    const findings = ss.getSheetByName(SHEET_NAMES.findings);
    reportRows.forEach(function (r) { reports.appendRow(r); });
    findingRows.forEach(function (r) { findings.appendRow(r); });
  } finally {
    lock.releaseLock();
  }
}

/** Opens the results spreadsheet, creating it in the upload folder the first time. */
function getResultsSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = CONFIG.RESULTS_SPREADSHEET_ID || props.getProperty('RESULTS_SPREADSHEET_ID');
  let ss;
  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create('IT Compliance Audit Results');
    ss.getSheets()[0].setName(SHEET_NAMES.reports);
    const file = DriveApp.getFileById(ss.getId());
    file.moveTo(DriveApp.getFolderById(CONFIG.UPLOAD_FOLDER_ID));
    if (CONFIG.SHARE_WITH.length) {
      file.addViewers(CONFIG.SHARE_WITH);
    }
    props.setProperty('RESULTS_SPREADSHEET_ID', ss.getId());
  }
  ensureResultsSheets_(ss);
  return ss;
}

function ensureResultsSheets_(ss) {
  const reports = ss.getSheetByName(SHEET_NAMES.reports) || ss.insertSheet(SHEET_NAMES.reports);
  const findings = ss.getSheetByName(SHEET_NAMES.findings) || ss.insertSheet(SHEET_NAMES.findings);
  if (writeHeaders_(reports, REPORT_HEADERS)) formatReportsSheet_(reports);
  writeHeaders_(findings, FINDING_HEADERS);
}

function writeHeaders_(sheet, headers) {
  if (sheet.getLastRow() > 0) return false;
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#e8eef0');
  sheet.setFrozenRows(1);
  return true;
}

// Red for Non-Compliant and green for Compliant on the Overall column and the eight check columns.
function formatReportsSheet_(sheet) {
  const overall = colLetter_(REPORT_HEADERS.indexOf('Overall') + 1);
  const firstCheck = colLetter_(REPORT_HEADERS.indexOf(CHECK_NAMES[0]) + 1);
  const lastCheck = colLetter_(REPORT_HEADERS.indexOf(CHECK_NAMES[CHECK_NAMES.length - 1]) + 1);
  const ranges = [sheet.getRange(overall + '2:' + overall), sheet.getRange(firstCheck + '2:' + lastCheck)];
  const bad = SpreadsheetApp.newConditionalFormatRule()
    .whenTextEqualTo('Non-Compliant').setBackground('#f4c7c3').setFontColor('#a50e0e').setRanges(ranges).build();
  const good = SpreadsheetApp.newConditionalFormatRule()
    .whenTextEqualTo('Compliant').setBackground('#d9ead3').setFontColor('#137333').setRanges(ranges).build();
  sheet.setConditionalFormatRules([bad, good]);
}

function colLetter_(n) {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}


// ============================================================
// Audit scripts served to users (plain text, edit with care).
// A literal backtick must be written as \` and a literal ${ as \${
// ============================================================

const MAC_SCRIPT = `#!/bin/zsh

# macOS Compliance Audit Tool
# Requires macOS Monterey (12.0) or later for the networkQuality command

# ---- Compliance thresholds (edit as needed) ----
MIN_SPEED_MBPS=20       # minimum download AND upload, in Mbps
MAX_SLEEP_MINUTES=15    # display must turn off within this many minutes
MIN_MACOS_MAJOR=13      # minimum macOS major version

REPORT_FILE="macos_compliance_audit_$(date +%s).txt"

echo "======================================"
echo "  macOS Compliance Audit Tool"
echo "======================================"
echo ""

echo "Gathering system data. This will take roughly 15-20 seconds for the network test..."

# 2. Location & Time Details
LOCAL_TIME=$(date "+%Y-%m-%d %H:%M:%S %Z")
PST_TIME=$(TZ="America/Los_Angeles" date "+%Y-%m-%d %H:%M:%S %Z")

# Using geojs.io which supports secure HTTPS and returns plain text
COUNTRY=$(curl -s --max-time 5 https://get.geojs.io/v1/ip/country/full)

# Clean up any hidden carriage returns or newlines from the API output
COUNTRY=$(echo "$COUNTRY" | tr -d '\\r\\n')

# Fallback in case of a blocked connection or unexpected HTML response
if [[ -z "$COUNTRY" || "$COUNTRY" == *"<html"* || "$COUNTRY" == *"<DOCTYPE"* ]]; then
    COUNTRY="Unable to determine (Check internet connection or firewall)"
fi

# 3. System Information
# Updated to include "Processor Name" for Intel compatibility alongside "Chip" for Apple Silicon
HW_OVERVIEW=$(system_profiler SPHardwareDataType | grep -E "Model Name|Chip|Processor Name|Total Number of Cores|Memory")

# Lists each camera name (built-in and external/USB) on one line, e.g. "FaceTime HD Camera, Logitech C920"
CAMERA_INFO=$(system_profiler SPCameraDataType 2>/dev/null | awk '/^    [^ ].*:$/ {sub(/^ +/, ""); sub(/:$/, ""); print}' | paste -sd ',' - | sed 's/,/, /g')
if [[ -z "$CAMERA_INFO" ]]; then
    CAMERA_INFO="No camera detected"
fi

# 4. Connection Type & Speed (Compliant/Non-Compliant)
# Check active interface to determine if it is Wi-Fi or Ethernet
ACTIVE_IFACE=$(route get default 2>/dev/null | grep interface | awk '{print $2}')
if [[ -n "$ACTIVE_IFACE" ]]; then
    HW_PORT=$(networksetup -listallhardwareports | grep -B 1 "Device: $ACTIVE_IFACE" | awk -F': ' '/Hardware Port/{print $2}')
else
    HW_PORT="Disconnected"
fi

if [[ "$HW_PORT" == *"Wi-Fi"* || "$HW_PORT" == "Disconnected" ]]; then
    CONN_TYPE_RESULT="Non-Compliant"
else
    # Assumes Ethernet, USB LAN, or Thunderbolt Bridge pass compliance
    CONN_TYPE_RESULT="Compliant"
fi

# Run speed test
if command -v networkQuality &> /dev/null; then
    NQ_OUTPUT=$(networkQuality 2>/dev/null)
    DL_SPEED=$(echo "$NQ_OUTPUT" | grep -iE "downlink|download" | awk -F':' '{print $2}' | xargs)
    UL_SPEED=$(echo "$NQ_OUTPUT" | grep -iE "uplink|upload" | awk -F':' '{print $2}' | xargs)
    
    if [ -n "$DL_SPEED" ] && [ -n "$UL_SPEED" ]; then
        SPEED_RESULTS="\${DL_SPEED} Down / \${UL_SPEED} Up"
        
        # Parse numbers and convert to integer for evaluation
        DL_NUM=$(echo "$DL_SPEED" | awk '{print $1}')
        UL_NUM=$(echo "$UL_SPEED" | awk '{print $1}')
        DL_INT=\${DL_NUM%.*}
        UL_INT=\${UL_NUM%.*}
        
        # Validate that variables are numbers and check threshold
        if [[ "$DL_INT" =~ ^[0-9]+$ ]] && [[ "$UL_INT" =~ ^[0-9]+$ ]] && [[ "$DL_INT" -ge "$MIN_SPEED_MBPS" && "$UL_INT" -ge "$MIN_SPEED_MBPS" ]]; then
            NET_STATUS="Compliant"
        else
            NET_STATUS="Non-Compliant"
        fi
    else
        SPEED_RESULTS=$(echo "$NQ_OUTPUT" | awk '/==== SUMMARY ====/{flag=1; next} flag' | tr '\\n' ' ' | xargs)
        NET_STATUS="Non-Compliant"
        if [ -z "$SPEED_RESULTS" ]; then
            SPEED_RESULTS="Network test failed to connect to Apple servers"
        fi
    fi
else
    SPEED_RESULTS="networkQuality not available"
    NET_STATUS="Non-Compliant"
fi

# 5. Drive Encryption (Compliant/Non-Compliant)
FV_STATUS=$(fdesetup status)
if [[ "$FV_STATUS" == *"FileVault is On"* ]]; then
    ENC_RESULT="Compliant"
else
    ENC_RESULT="Non-Compliant"
fi

# 6. Lock Screen Timeframe (Compliant/Non-Compliant)
# Checks display sleep timer on battery (or power adapter if desktop). Value is in minutes.
DISPLAY_SLEEP=$(pmset -g | grep -w "displaysleep" | awk '{print $2}')
if [[ "$DISPLAY_SLEEP" -eq 0 || "$DISPLAY_SLEEP" -gt "$MAX_SLEEP_MINUTES" ]]; then
    LOCK_RESULT="Non-Compliant"
else
    LOCK_RESULT="Compliant"
fi

# 7. Audio Device Check (Compliant/Non-Compliant)
# Scans system audio for the actively configured default input/output device.
AUDIO_DUMP=$(system_profiler SPAudioDataType)
AUDIO_CONTEXT=$(echo "$AUDIO_DUMP" | grep -B 2 -A 4 "Default Input Device: Yes")

if echo "$AUDIO_CONTEXT" | grep -qi "USB"; then
    AUDIO_RESULT="Compliant"
    AUDIO_DETAILS="USB Audio Device/Headset is currently in use."
elif echo "$AUDIO_CONTEXT" | grep -qi "Bluetooth"; then
    AUDIO_RESULT="Non-Compliant"
    AUDIO_DETAILS="Bluetooth Audio Device is currently in use."
else
    AUDIO_RESULT="Non-Compliant"
    AUDIO_DETAILS="Built-in / Wired 3.5mm audio device is currently in use."
fi

# 8. Antivirus Check (Compliant/Non-Compliant)
# Checks the Applications folder for common enterprise and consumer antivirus software
AV_LIST="CrowdStrike|SentinelOne|Defender|Sophos|Malwarebytes|McAfee|Trend Micro|Bitdefender|Symantec|Norton|Kaspersky|ESET|Cylance|Avast|AVG|Avira|FireEye"
AV_FOUND=$(ls /Applications 2>/dev/null | grep -iE "$AV_LIST" | sed 's/\\.app//g' | tr '\\n' ', ' | sed 's/, $//')

if [[ -n "$AV_FOUND" ]]; then
    AV_RESULT="Compliant"
    AV_DETAILS="Detected: $AV_FOUND"
else
    AV_RESULT="Non-Compliant"
    AV_DETAILS="No recognized Antivirus software detected."
fi

# 9. Operating System Version Check (Compliant/Non-Compliant)
# Extracts the exact OS version and validates the major version number
OS_VERSION=$(sw_vers -productVersion)
MAJOR_OS=$(echo "$OS_VERSION" | cut -d. -f1)

if [[ "$MAJOR_OS" -ge "$MIN_MACOS_MAJOR" ]]; then
    OS_RESULT="Compliant"
else
    OS_RESULT="Non-Compliant"
fi

# 10. Account Password Check (Compliant/Non-Compliant)
# Confirms the signed-in account has a local password (a password hash or a secure token).
# This reads account metadata only. The password itself is never read.
CURRENT_USER=$(whoami)
if dscl . -read "/Users/$CURRENT_USER" AuthenticationAuthority 2>/dev/null | grep -qE "ShadowHash|SecureToken"; then
    PW_RESULT="Compliant"
    PW_DETAILS="Active"
else
    PW_RESULT="Non-Compliant"
    PW_DETAILS="Disabled / Missing"
fi

# Generate Report File
cat <<EOF > "$REPORT_FILE"
macOS Compliance Audit Results
------------------------------
Local Time: $LOCAL_TIME
PST Time: $PST_TIME
Country: $COUNTRY

System Information:
$HW_OVERVIEW

Camera: $CAMERA_INFO
Connection Type [Requires Ethernet Connection] - $CONN_TYPE_RESULT | $HW_PORT
Network Speed [Requires $MIN_SPEED_MBPS Mbps Down & $MIN_SPEED_MBPS Mbps Up] - $NET_STATUS | $SPEED_RESULTS
Drive Encryption [Requires FileVault On] - $ENC_RESULT | $FV_STATUS
Display Sleep [Requires Screen Off Within $MAX_SLEEP_MINUTES Minutes] - $LOCK_RESULT | $DISPLAY_SLEEP minutes
Audio Device [Requires USB Audio Device as Default Input] - $AUDIO_RESULT | $AUDIO_DETAILS
Antivirus [Requires Antivirus Installed] - $AV_RESULT | $AV_DETAILS
OS Version [Requires macOS $MIN_MACOS_MAJOR or Later] - $OS_RESULT | $OS_VERSION
Account Password [Requires Active Local Password] - $PW_RESULT | $PW_DETAILS
EOF

echo "Audit complete! Results saved to $REPORT_FILE."`;

const WIN_SCRIPT = `# Windows Compliance Audit Tool
# Requires Windows 10/11 with Windows PowerShell 5.1 (or PowerShell 7+)
# Read-only: this script does not change any system settings.

$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

# ---- Compliance thresholds (edit as needed) ----
$MinSpeedMbps    = 20      # minimum download AND upload, in Mbps
$MaxSleepMinutes = 15      # display must turn off within this many minutes
$MinOSBuild      = 22000   # 22000 = Windows 11. Use 19045 to also allow Windows 10 22H2.
$OsReq           = if ($MinOSBuild -ge 22000) { 'Windows 11 or later' } else { "Windows build $MinOSBuild or later" }

Write-Host "======================================"
Write-Host "  Windows Compliance Audit Tool"
Write-Host "======================================"
Write-Host ""
Write-Host "Gathering system data. This will take roughly 15-30 seconds for the network test..."

# Report location: next to the script, falling back to Desktop/Temp if not writable
$BaseDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$Stamp   = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$ReportFile = Join-Path $BaseDir "windows_compliance_audit_$Stamp.txt"
try {
    [IO.File]::WriteAllText($ReportFile, '')
} catch {
    $alt = [Environment]::GetFolderPath('Desktop')
    if (-not $alt -or -not (Test-Path $alt)) { $alt = $env:TEMP }
    $ReportFile = Join-Path $alt "windows_compliance_audit_$Stamp.txt"
}

# 2. Location & Time Details
$nowUtc    = (Get-Date).ToUniversalTime()
$LocalTime = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss zzz')
try {
    $pacific = [TimeZoneInfo]::FindSystemTimeZoneById('Pacific Standard Time')
    $pstDt   = [TimeZoneInfo]::ConvertTimeFromUtc($nowUtc, $pacific)
    $off     = $pacific.GetUtcOffset($nowUtc)
    $sign    = if ($off -lt [TimeSpan]::Zero) { '-' } else { '+' }
    $PstTime = '{0} (Pacific, UTC{1}{2:hh\\:mm})' -f $pstDt.ToString('yyyy-MM-dd HH:mm:ss'), $sign, $off
} catch { $PstTime = 'Unable to determine' }

$Country = ''
try {
    $Country = "$(Invoke-RestMethod -Uri 'https://get.geojs.io/v1/ip/country/full' -TimeoutSec 5)".Trim()
} catch {}
if ([string]::IsNullOrWhiteSpace($Country) -or $Country -match '<html|<!DOCTYPE') {
    $Country = 'Unable to determine (Check internet connection or firewall)'
}

# 3. System Information
try {
    $cs   = Get-CimInstance Win32_ComputerSystem
    $cpus = @(Get-CimInstance Win32_Processor)
    $cores = ($cpus | Measure-Object -Property NumberOfCores -Sum).Sum
    $HwOverview = @(
        "      Model Name: $($cs.Manufacturer) $($cs.Model)"
        "      Processor Name: $($cpus[0].Name.Trim())"
        "      Total Number of Cores: $cores"
        "      Memory: $([math]::Round($cs.TotalPhysicalMemory / 1GB)) GB"
    ) -join "\`r\`n"
} catch { $HwOverview = '      Unable to read hardware information' }

try {
    $cams = @(Get-PnpDevice -Class Camera, Image -PresentOnly | Where-Object { $_.Status -eq 'OK' })
    $CameraInfo = if ($cams.Count) { ($cams | ForEach-Object { $_.FriendlyName }) -join ', ' } else { 'No camera detected' }
} catch { $CameraInfo = 'Unable to determine' }

# 4. Connection Type & Speed (Compliant/Non-Compliant)
$HwPort = 'Disconnected'
$ConnTypeResult = 'Non-Compliant'
try {
    $adapter = $null
    $routes = Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object { $_.RouteMetric + $_.InterfaceMetric }
    foreach ($r in $routes) {
        $a = Get-NetAdapter -InterfaceIndex $r.InterfaceIndex -ErrorAction SilentlyContinue
        # Skip VPN/virtual adapters so the physical link is what gets evaluated
        if ($a -and $a.HardwareInterface -and $a.Status -eq 'Up') { $adapter = $a; break }
    }
    if ($adapter) {
        $isWifi = ($adapter.PhysicalMediaType -match '802\\.11') -or ($adapter.InterfaceDescription -match 'Wi-?Fi|Wireless|WLAN')
        if ($isWifi) {
            $HwPort = "Wi-Fi ($($adapter.InterfaceDescription))"
        } else {
            $HwPort = "Wired/Other ($($adapter.InterfaceDescription))"
            $ConnTypeResult = 'Compliant'
        }
    }
} catch { $HwPort = 'Unable to determine' }

# Speed test (Cloudflare speed endpoints, single stream)
$SpeedResults = 'Network test failed to connect to speed test servers'
$NetStatus = 'Non-Compliant'
try {
    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(60)

    # Warm-up request so TLS setup is not counted in the measurement
    $null = $client.GetByteArrayAsync('https://speed.cloudflare.com/__down?bytes=100000').GetAwaiter().GetResult()

    $sw = [Diagnostics.Stopwatch]::StartNew()
    $data = $client.GetByteArrayAsync('https://speed.cloudflare.com/__down?bytes=25000000').GetAwaiter().GetResult()
    $sw.Stop()
    $dl = [math]::Round(($data.Length * 8) / $sw.Elapsed.TotalSeconds / 1e6, 1)

    $payload = New-Object byte[] 10000000
    (New-Object Random).NextBytes($payload)
    $content = New-Object System.Net.Http.ByteArrayContent -ArgumentList (, $payload)
    $sw.Restart()
    $resp = $client.PostAsync('https://speed.cloudflare.com/__up', $content).GetAwaiter().GetResult()
    $sw.Stop()
    $null = $resp.EnsureSuccessStatusCode()
    $ul = [math]::Round(($payload.Length * 8) / $sw.Elapsed.TotalSeconds / 1e6, 1)

    $SpeedResults = "$dl Mbps Down / $ul Mbps Up"
    $NetStatus = if ($dl -ge $MinSpeedMbps -and $ul -ge $MinSpeedMbps) { 'Compliant' } else { 'Non-Compliant' }
    $client.Dispose()
} catch {}

# 5. Drive Encryption (Compliant/Non-Compliant) - BitLocker on the system drive
$EncStatus = 'Unable to determine'
$EncResult = 'Non-Compliant'
try {
    $bl = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop   # needs admin
    if ($bl.ProtectionStatus -eq 'On') {
        $EncStatus = 'BitLocker is On'; $EncResult = 'Compliant'
    } else {
        $EncStatus = "BitLocker is Off (Volume status: $($bl.VolumeStatus))"
    }
} catch {
    try {
        # Non-admin fallback via the shell property used by File Explorer
        $shell = New-Object -ComObject Shell.Application
        $code  = $shell.NameSpace("$($env:SystemDrive)\\").Self.ExtendedProperty('System.Volume.BitLockerProtection')
        if ($code -eq 1) {
            $EncStatus = 'BitLocker is On'; $EncResult = 'Compliant'
        } else {
            $EncStatus = "BitLocker is not On (shell status code: $code)"
        }
    } catch {}
}

# 6. Lock Screen Timeframe (Compliant/Non-Compliant)
# Display-off timeout from the active power plan. Laptops are checked on both AC and battery.
$DisplaySleep = 'Unable to determine'
$LockResult = 'Non-Compliant'
try {
    $isLaptop = [bool](Get-CimInstance Win32_Battery)
    $raw = powercfg /query SCHEME_CURRENT SUB_VIDEO VIDEOIDLE
    $vals = @($raw | ForEach-Object {
        if ($_ -match '0x[0-9a-fA-F]{8}') { [Convert]::ToUInt32($Matches[0].Substring(2), 16) }
    })
    # Output ends with: ...min, max, increment, AC index, (DC index when the device has a battery)
    if ($vals.Count -ge 5) { $ac = $vals[-2]; $dc = $vals[-1] } else { $ac = $vals[-1]; $dc = $null }

    $toMin = { param($s) [math]::Round($s / 60, 1) }
    $checks = @($ac)
    $DisplaySleep = "AC $(& $toMin $ac)"
    if ($isLaptop -and $null -ne $dc) {
        $checks += $dc
        $DisplaySleep += " / Battery $(& $toMin $dc)"
    }
    $bad = @($checks | Where-Object { $_ -eq 0 -or $_ -gt ($MaxSleepMinutes * 60) })
    $LockResult = if ($bad.Count -eq 0) { 'Compliant' } else { 'Non-Compliant' }
    if ($checks -contains 0) { $DisplaySleep += ' (0 = never)' }
} catch {}

# 7. Audio Device Check (Compliant/Non-Compliant) - default input device must be USB
# Finds the default recording device, then works out how it is connected (USB, Bluetooth or built-in).
$AudioResult  = 'Non-Compliant'
$AudioDetails = 'Unable to determine the default input device.'
$AudioNotes   = @()
$EpPattern    = '\\{0\\.0\\.[01]\\.[0-9A-Fa-f]{8}\\}\\.\\{[0-9A-Fa-f\\-]+\\}'
$EpKey        = $null

# Method 1: Windows Core Audio (COM)
try {
    if (-not ('DefaultAudio' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DefaultAudio {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumeratorCom { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice {
        [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
        [PreserveSig] int OpenPropertyStore(int access, out IntPtr properties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    }

    // dataFlow: 0 = render (output), 1 = capture (input). role: 0 = default, 2 = communications.
    public static string GetDefaultId(int dataFlow, int role) {
        IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        IMMDevice dev;
        int hr = enumerator.GetDefaultAudioEndpoint(dataFlow, role, out dev);
        if (hr != 0 || dev == null) return null;
        string id;
        hr = dev.GetId(out id);
        return hr == 0 ? id : null;
    }
}
'@
    }
    foreach ($role in 0, 2) {
        $id = [DefaultAudio]::GetDefaultId(1, $role)
        if ($id -match $EpPattern) { $EpKey = $Matches[0]; break }
    }
} catch { $AudioNotes += "Core Audio: $($_.Exception.Message)" }

# Method 2: Windows Runtime media API (Windows PowerShell 5.1)
if (-not $EpKey) {
    try {
        $null = [Windows.Media.Devices.MediaDevice, Windows.Media.Devices, ContentType = WindowsRuntime]
        $null = [Windows.Media.Devices.AudioDeviceRole, Windows.Media.Devices, ContentType = WindowsRuntime]
        $id = [Windows.Media.Devices.MediaDevice]::GetDefaultAudioCaptureId([Windows.Media.Devices.AudioDeviceRole]::Default)
        if ($id -match $EpPattern) { $EpKey = $Matches[0] }
    } catch { $AudioNotes += "Windows Runtime: $($_.Exception.Message)" }
}

if (-not $EpKey) {
    if ($AudioNotes.Count) {
        $AudioDetails = "Unable to determine the default input device. ($($AudioNotes -join '; '))"
    } else {
        $AudioDetails = 'No default input device is configured.'
    }
} else {
    try {
        $ep = Get-PnpDevice -Class AudioEndpoint -PresentOnly -ErrorAction Stop |
              Where-Object { $_.InstanceId -like "*$EpKey" } | Select-Object -First 1
        if (-not $ep) {
            $AudioDetails = 'Default input device found but could not be matched to a hardware device.'
        } else {
            $name = if ($ep.FriendlyName) { $ep.FriendlyName } else { 'unnamed device' }

            # Signal 1: walk up the device tree (endpoint > audio device > bus)
            $chain = @(); $cur = $ep.InstanceId
            for ($i = 0; $i -lt 5 -and $cur; $i++) {
                try { $cur = (Get-PnpDeviceProperty -InstanceId $cur -KeyName 'DEVPKEY_Device_Parent' -ErrorAction Stop).Data }
                catch { $cur = $null }
                if ($cur) { $chain += "$cur" }
            }
            $isBt  = [bool]($chain | Where-Object { $_ -match '^BTH' })
            $isUsb = [bool]($chain | Where-Object { $_ -match '^USB' })

            # Signal 2: other USB/Bluetooth devices that belong to the same physical device
            if (-not $isBt -and -not $isUsb) {
                try {
                    $cid = "$((Get-PnpDeviceProperty -InstanceId $ep.InstanceId -KeyName 'DEVPKEY_Device_ContainerId' -ErrorAction Stop).Data)"
                    if ($cid -and $cid -notmatch '^\\{?00000000-0000-0000-ffff-ffffffffffff\\}?$') {
                        $related = @(Get-PnpDevice -PresentOnly -ErrorAction Stop | Where-Object { $_.InstanceId -match '^(USB|BTH)' })
                        foreach ($d in $related) {
                            try {
                                $dc = "$((Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName 'DEVPKEY_Device_ContainerId' -ErrorAction Stop).Data)"
                                if ($dc -eq $cid) {
                                    if ($d.InstanceId -match '^BTH') { $isBt = $true } else { $isUsb = $true }
                                }
                            } catch {}
                        }
                    }
                } catch {}
            }

            # Signal 3: the device name itself
            if ($name -match 'Bluetooth|Hands-?Free') { $isBt = $true }
            elseif (-not $isBt -and -not $isUsb -and $name -match '\\bUSB\\b') { $isUsb = $true }

            if ($isBt) {
                $AudioDetails = "Bluetooth Audio Device is currently in use: $name"
            } elseif ($isUsb) {
                $AudioResult  = 'Compliant'
                $AudioDetails = "USB Audio Device/Headset is currently in use: $name"
            } else {
                $AudioDetails = "Built-in / Wired 3.5mm audio device is currently in use: $name"
            }
        }
    } catch {
        $AudioDetails = "Unable to determine the default input device. ($($_.Exception.Message))"
    }
}

# 8. Antivirus Check (Compliant/Non-Compliant) - Windows Security Center, then Defender fallback
$AvResult  = 'Non-Compliant'
$AvDetails = 'No recognized Antivirus software detected.'
try {
    $products = @(Get-CimInstance -Namespace 'root/SecurityCenter2' -ClassName AntivirusProduct)
    if ($products.Count) {
        $parts = @(); $anyEnabled = $false
        foreach ($p in $products) {
            $hex = '{0:X6}' -f [int64]$p.productState
            $enabled = $hex.Substring(2, 2) -in @('10', '11')
            $upToDate = $hex.Substring(4, 2) -eq '00'
            if ($enabled) { $anyEnabled = $true }
            $parts += "$($p.displayName) ($(if ($enabled) {'Enabled'} else {'Disabled'}), $(if ($upToDate) {'Up to date'} else {'Out of date'}))"
        }
        $AvDetails = 'Detected: ' + ($parts -join ', ')
        if ($anyEnabled) { $AvResult = 'Compliant' }
    } else { throw 'No Security Center data' }
} catch {
    try {
        $mp = Get-MpComputerStatus
        $AvDetails = "Detected: Microsoft Defender (RealTimeProtection: $($mp.RealTimeProtectionEnabled))"
        if ($mp.AntivirusEnabled -and $mp.RealTimeProtectionEnabled) { $AvResult = 'Compliant' }
    } catch {}
}

# 9. Operating System Version Check (Compliant/Non-Compliant)
$OsVersion = 'Unable to determine'
$OsResult  = 'Non-Compliant'
try {
    $os  = Get-CimInstance Win32_OperatingSystem
    $reg = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
    $OsVersion = "$($os.Caption.Trim()) $($reg.DisplayVersion) (Build $($os.Version).$($reg.UBR))"
    if ([int]$os.BuildNumber -ge $MinOSBuild) { $OsResult = 'Compliant' }
} catch {}

# 10. Account Password Check (Compliant/Non-Compliant)
# Confirms the signed-in account has a password set and required. This reads account settings only.
# The password itself is never read.
$PwResult  = 'Non-Compliant'
$PwDetails = 'Unable to determine'
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $lu = $null
    $luErr = $null
    try { $lu = Get-LocalUser -SID $identity.User -ErrorAction Stop } catch { $luErr = $_.Exception.Message }
    if ($lu) {
        # Local account or Microsoft account signed in on this PC
        if ($lu.PasswordLastSet -and $lu.PasswordRequired) {
            $PwResult  = 'Compliant'
            $PwDetails = "Active (last set $($lu.PasswordLastSet.ToString('yyyy-MM-dd')))"
        } elseif ($lu.PasswordLastSet) {
            $PwDetails = 'Password not required for this account'
        } else {
            $PwDetails = 'Disabled / Missing'
        }
    } elseif ($env:USERDOMAIN -and $env:COMPUTERNAME -and ($env:USERDOMAIN -ne $env:COMPUTERNAME)) {
        # Domain or Entra ID account: there is no local password to inspect, the directory enforces it
        $PwResult  = 'Compliant'
        $PwDetails = "Directory-managed account ($($identity.Name)), password enforced by the directory"
    } elseif ($luErr) {
        $PwDetails = "Unable to determine: $luErr"
    }
} catch {
    $PwDetails = "Unable to determine: $($_.Exception.Message)"
}

# Generate Report File
$report = @"
Windows Compliance Audit Results
--------------------------------
Local Time: $LocalTime
PST Time: $PstTime
Country: $Country

System Information:
$HwOverview

Camera: $CameraInfo
Connection Type [Requires Ethernet Connection] - $ConnTypeResult | $HwPort
Network Speed [Requires $MinSpeedMbps Mbps Down & $MinSpeedMbps Mbps Up] - $NetStatus | $SpeedResults
Drive Encryption [Requires BitLocker On] - $EncResult | $EncStatus
Display Sleep [Requires Screen Off Within $MaxSleepMinutes Minutes] - $LockResult | $DisplaySleep minutes
Audio Device [Requires USB Audio Device as Default Input] - $AudioResult | $AudioDetails
Antivirus [Requires Antivirus Enabled] - $AvResult | $AvDetails
OS Version [Requires $OsReq] - $OsResult | $OsVersion
Account Password [Requires Active Local Password] - $PwResult | $PwDetails
"@

[IO.File]::WriteAllText($ReportFile, $report, (New-Object Text.UTF8Encoding($false)))

Write-Host ""
Write-Host "Audit complete! Results saved to:"
Write-Host "  $ReportFile"
Write-Host "Upload this file on the audit web page to submit it."
try { Start-Process explorer.exe -ArgumentList "/select,\`"$ReportFile\`"" } catch {}
`;

const LINUX_SCRIPT = `#!/usr/bin/env bash

# Linux Compliance Audit Tool
# Read-only. Needs no sudo. Works best on a desktop session (GNOME, KDE, Xfce) with
# curl, and systemd/udev tools that ship with most mainstream distributions.

# ---- Compliance thresholds (edit as needed) ----
MIN_SPEED_MBPS=20       # minimum download AND upload, in Mbps
MAX_SLEEP_MINUTES=15    # display must turn off within this many minutes
# Minimum release per distribution, as id:version (the ID and VERSION_ID from /etc/os-release).
# A value of 0 accepts any release of a rolling distribution. Unlisted distributions are Non-Compliant.
MIN_DISTRO_VERSIONS="ubuntu:22.04 debian:12 fedora:41 rhel:8 rocky:8 almalinux:8 centos:9 linuxmint:21 pop:22.04 opensuse-leap:15.5 arch:0 opensuse-tumbleweed:0 manjaro:0"

REPORT_FILE="linux_compliance_audit_$(date +%s).txt"
TMP_DIR=$(mktemp -d 2>/dev/null || echo "/tmp")
trap 'rm -rf "$TMP_DIR"' EXIT

echo "======================================"
echo "  Linux Compliance Audit Tool"
echo "======================================"
echo ""

echo "Gathering system data. This will take roughly 15-20 seconds for the network test..."

# Compares two version strings. Succeeds when $1 >= $2.
version_ge() {
    [ "$(printf '%s\\n%s\\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]
}

# 2. Location & Time Details
LOCAL_TIME=$(date "+%Y-%m-%d %H:%M:%S %Z")
PST_TIME=$(TZ="America/Los_Angeles" date "+%Y-%m-%d %H:%M:%S %Z")

COUNTRY=""
if command -v curl >/dev/null 2>&1; then
    COUNTRY=$(curl -s --max-time 5 https://get.geojs.io/v1/ip/country/full | tr -d '\\r\\n')
fi
if [[ -z "$COUNTRY" || "$COUNTRY" == *"<html"* || "$COUNTRY" == *"<DOCTYPE"* ]]; then
    COUNTRY="Unable to determine (Check internet connection or firewall)"
fi

# 3. System Information
DMI_VENDOR=$(cat /sys/class/dmi/id/sys_vendor 2>/dev/null)
DMI_PRODUCT=$(cat /sys/class/dmi/id/product_name 2>/dev/null)
MODEL_NAME=$(echo "$DMI_VENDOR $DMI_PRODUCT" | xargs)
[[ -z "$MODEL_NAME" ]] && MODEL_NAME="Unknown"
CPU_NAME=$(grep -m1 "model name" /proc/cpuinfo 2>/dev/null | cut -d: -f2- | xargs)
[[ -z "$CPU_NAME" ]] && CPU_NAME=$(lscpu 2>/dev/null | awk -F: '/Model name/ {print $2; exit}' | xargs)
[[ -z "$CPU_NAME" ]] && CPU_NAME="Unknown"
CORES=$(nproc 2>/dev/null || echo "Unknown")
MEM_GB=$(awk '/MemTotal/ {printf "%.0f GB", $2/1024/1024}' /proc/meminfo 2>/dev/null)
[[ -z "$MEM_GB" ]] && MEM_GB="Unknown"
HW_OVERVIEW="      Model Name: $MODEL_NAME
      Processor Name: $CPU_NAME
      Total Number of Cores: $CORES
      Memory: $MEM_GB"

# Lists each camera (built-in and external/USB) on one line, e.g. "Integrated Camera, Logitech C920"
CAMERA_INFO=""
for dev in /sys/class/video4linux/video*; do
    [[ -e "$dev/name" ]] || continue
    # Each camera exposes several nodes; index 0 is the real video capture node.
    [[ "$(cat "$dev/index" 2>/dev/null)" == "0" ]] || continue
    NAME=$(cat "$dev/name" 2>/dev/null | sed 's/: .*//')
    [[ -n "$NAME" && ", $CAMERA_INFO, " != *", $NAME, "* ]] && CAMERA_INFO="\${CAMERA_INFO:+$CAMERA_INFO, }$NAME"
done
[[ -z "$CAMERA_INFO" ]] && CAMERA_INFO="No camera detected"

# 4. Connection Type & Speed (Compliant/Non-Compliant)
# Finds the interface used by the default route, ignoring VPN tunnels when possible.
ACTIVE_IFACE=$(ip route show default 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="dev") print $(i+1)}' | grep -vE '^(tun|tap|wg|ppp|utun|tailscale|zt)' | head -n1)
[[ -z "$ACTIVE_IFACE" ]] && ACTIVE_IFACE=$(ip route show default 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="dev") print $(i+1)}' | head -n1)

if [[ -z "$ACTIVE_IFACE" ]]; then
    HW_PORT="Disconnected"
    CONN_TYPE_RESULT="Non-Compliant"
elif [[ -d "/sys/class/net/$ACTIVE_IFACE/wireless" || -d "/sys/class/net/$ACTIVE_IFACE/phy80211" ]]; then
    HW_PORT="Wi-Fi ($ACTIVE_IFACE)"
    CONN_TYPE_RESULT="Non-Compliant"
elif [[ "$ACTIVE_IFACE" == ww* ]]; then
    HW_PORT="Mobile broadband ($ACTIVE_IFACE)"
    CONN_TYPE_RESULT="Non-Compliant"
else
    HW_PORT="Ethernet ($ACTIVE_IFACE)"
    CONN_TYPE_RESULT="Compliant"
fi

# Speed test (Cloudflare speed endpoints, 4 parallel streams)
SPEED_RESULTS="Network test failed to connect to speed test servers"
NET_STATUS="Non-Compliant"
if command -v curl >/dev/null 2>&1; then
    # Warm-up request so TLS setup is not counted in the measurement
    curl -s --max-time 10 -o /dev/null "https://speed.cloudflare.com/__down?bytes=100000"

    START=$(date +%s.%N)
    for i in 1 2 3 4; do
        curl -s --max-time 60 -o /dev/null -w '%{size_download}\\n' "https://speed.cloudflare.com/__down?bytes=25000000" > "$TMP_DIR/down$i" &
    done
    wait
    END=$(date +%s.%N)
    DL_BYTES=$(cat "$TMP_DIR"/down* 2>/dev/null | awk '{s+=$1} END {print s+0}')
    DL_MBPS=$(awk -v b="$DL_BYTES" -v s="$START" -v e="$END" 'BEGIN { t=e-s; if (t>0 && b>0) printf "%.1f", (b*8)/t/1e6; else print "" }')

    head -c 5000000 /dev/urandom > "$TMP_DIR/payload" 2>/dev/null
    START=$(date +%s.%N)
    for i in 1 2 3 4; do
        curl -s --max-time 60 -o /dev/null -X POST --data-binary "@$TMP_DIR/payload" -w '%{size_upload}\\n' "https://speed.cloudflare.com/__up" > "$TMP_DIR/up$i" &
    done
    wait
    END=$(date +%s.%N)
    UL_BYTES=$(cat "$TMP_DIR"/up* 2>/dev/null | awk '{s+=$1} END {print s+0}')
    UL_MBPS=$(awk -v b="$UL_BYTES" -v s="$START" -v e="$END" 'BEGIN { t=e-s; if (t>0 && b>0) printf "%.1f", (b*8)/t/1e6; else print "" }')

    if [[ -n "$DL_MBPS" && -n "$UL_MBPS" ]]; then
        SPEED_RESULTS="\${DL_MBPS} Mbps Down / \${UL_MBPS} Mbps Up"
        if awk -v d="$DL_MBPS" -v u="$UL_MBPS" -v m="$MIN_SPEED_MBPS" 'BEGIN { exit !(d>=m && u>=m) }'; then
            NET_STATUS="Compliant"
        fi
    fi
else
    SPEED_RESULTS="curl not available"
fi

# 5. Drive Encryption (Compliant/Non-Compliant) - LUKS under the root filesystem
ROOT_SRC=$(findmnt -no SOURCE / 2>/dev/null | sed 's/\\[.*\\]//')
ENC_STATUS="Unable to determine"
ENC_RESULT="Non-Compliant"
if [[ -n "$ROOT_SRC" ]] && command -v lsblk >/dev/null 2>&1; then
    if lsblk -rno TYPE -s "$ROOT_SRC" 2>/dev/null | grep -qx "crypt"; then
        ENC_STATUS="Root filesystem is on an encrypted (LUKS) volume."
        ENC_RESULT="Compliant"
    else
        ENC_STATUS="Root filesystem ($ROOT_SRC) is not on an encrypted volume."
    fi
fi

# 6. Lock Screen Timeframe (Compliant/Non-Compliant)
# Idle time before the screen blanks, in minutes. Tries GNOME settings, then X11 DPMS.
DISPLAY_SLEEP=""
if command -v gsettings >/dev/null 2>&1; then
    IDLE_SECS=$(gsettings get org.gnome.desktop.session idle-delay 2>/dev/null | awk '{print $NF}')
    if [[ "$IDLE_SECS" =~ ^[0-9]+$ ]]; then
        DISPLAY_SLEEP=$(( IDLE_SECS / 60 ))
    fi
fi
if [[ -z "$DISPLAY_SLEEP" ]] && command -v xset >/dev/null 2>&1 && [[ -n "$DISPLAY" ]]; then
    DPMS_SECS=$(xset q 2>/dev/null | awk '/Standby:/ {print $2}')
    if [[ "$DPMS_SECS" =~ ^[0-9]+$ ]]; then
        DISPLAY_SLEEP=$(( DPMS_SECS / 60 ))
    fi
fi
if [[ -z "$DISPLAY_SLEEP" ]]; then
    DISPLAY_DETAIL="Unable to determine"
    LOCK_RESULT="Non-Compliant"
else
    DISPLAY_DETAIL="$DISPLAY_SLEEP minutes"
    if [[ "$DISPLAY_SLEEP" -eq 0 || "$DISPLAY_SLEEP" -gt "$MAX_SLEEP_MINUTES" ]]; then
        LOCK_RESULT="Non-Compliant"
    else
        LOCK_RESULT="Compliant"
    fi
fi

# 7. Audio Device Check (Compliant/Non-Compliant)
# Finds the default input device, then works out how it is connected (USB, Bluetooth or built-in).
AUDIO_RESULT="Non-Compliant"
AUDIO_DETAILS="Unable to determine the default input device."
DEFAULT_SRC=""
if command -v pactl >/dev/null 2>&1; then
    DEFAULT_SRC=$(pactl get-default-source 2>/dev/null)
    if [[ -n "$DEFAULT_SRC" ]]; then
        SRC_BLOCK=$(pactl list sources 2>/dev/null | awk -v n="$DEFAULT_SRC" 'BEGIN{RS="Source #"} $0 ~ "Name: " n "\\n"')
        SRC_DESC=$(echo "$SRC_BLOCK" | awk -F': ' '/Description:/ {print $2; exit}')
        [[ -z "$SRC_DESC" ]] && SRC_DESC="$DEFAULT_SRC"
        if echo "$DEFAULT_SRC $SRC_BLOCK" | grep -qiE 'bluez|device\\.bus = "bluetooth"'; then
            AUDIO_DETAILS="Bluetooth Audio Device is currently in use: $SRC_DESC"
        elif echo "$DEFAULT_SRC $SRC_BLOCK" | grep -qiE 'alsa_input\\.usb|device\\.bus = "usb"|device\\.bus_path.*usb'; then
            AUDIO_RESULT="Compliant"
            AUDIO_DETAILS="USB Audio Device/Headset is currently in use: $SRC_DESC"
        else
            AUDIO_DETAILS="Built-in / Wired 3.5mm audio device is currently in use: $SRC_DESC"
        fi
    fi
fi
if [[ -z "$DEFAULT_SRC" ]] && command -v wpctl >/dev/null 2>&1; then
    WP_INFO=$(wpctl inspect @DEFAULT_AUDIO_SOURCE@ 2>/dev/null)
    if [[ -n "$WP_INFO" ]]; then
        WP_DESC=$(echo "$WP_INFO" | awk -F'= ' '/node.description/ {gsub(/"/,"",$2); print $2; exit}')
        if echo "$WP_INFO" | grep -qiE 'bluez|device\\.bus = "bluetooth"'; then
            AUDIO_DETAILS="Bluetooth Audio Device is currently in use: $WP_DESC"
        elif echo "$WP_INFO" | grep -qiE 'alsa_input\\.usb|device\\.bus = "usb"'; then
            AUDIO_RESULT="Compliant"
            AUDIO_DETAILS="USB Audio Device/Headset is currently in use: $WP_DESC"
        else
            AUDIO_DETAILS="Built-in / Wired 3.5mm audio device is currently in use: $WP_DESC"
        fi
    fi
fi

# 8. Antivirus Check (Compliant/Non-Compliant)
# Looks for common endpoint protection by install path, running process and installed package.
AV_FOUND=""
add_av() { [[ ", $AV_FOUND, " != *", $1, "* ]] && AV_FOUND="\${AV_FOUND:+$AV_FOUND, }$1"; }
PROCS=$(ps -eo comm= 2>/dev/null)
if command -v dpkg-query >/dev/null 2>&1; then
    PKGS=$(dpkg-query -W -f='\${Package}\\n' 2>/dev/null)
elif command -v rpm >/dev/null 2>&1; then
    PKGS=$(rpm -qa --qf '%{NAME}\\n' 2>/dev/null)
elif command -v pacman >/dev/null 2>&1; then
    PKGS=$(pacman -Qq 2>/dev/null)
else
    PKGS=""
fi
check_av() {   # name, path-or-empty, process regex, package regex
    local name="$1" path="$2" proc="$3" pkg="$4"
    if [[ -n "$path" && -e "$path" ]]; then add_av "$name"; return; fi
    if [[ -n "$proc" ]] && echo "$PROCS" | grep -qiE "$proc"; then add_av "$name"; return; fi
    if [[ -n "$pkg" ]] && echo "$PKGS" | grep -qiE "$pkg"; then add_av "$name"; return; fi
}
check_av "CrowdStrike Falcon"     "/opt/CrowdStrike"          "falcon-sensor"        "^falcon-sensor"
check_av "SentinelOne"            "/opt/sentinelone"          "sentineld|s1-agent"   "^sentinelagent"
check_av "Microsoft Defender"     "/opt/microsoft/mdatp"      "wdavdaemon|mdatp"     "^mdatp"
check_av "Sophos"                 "/opt/sophos-spl"           "sophos|savd"          "^sophos"
check_av "ESET"                   "/opt/eset"                 "esets|eea"            "^eset"
check_av "McAfee"                 "/opt/McAfee"               "mfetpd|macmnsvc"      "^mcafee|^mfe"
check_av "Trend Micro"            "/opt/TrendMicro"           "ds_agent|tmbmsrv"     "^ds_agent|^trendmicro"
check_av "Bitdefender"            "/opt/bitdefender-security-tools" "bdsec|epsecurity" "^bitdefender"
check_av "Symantec"               "/opt/Symantec"             "symcfgd|rtvscand"     "^symantec|^sep$"
check_av "Kaspersky"              "/opt/kaspersky"            "klnagent|kesl"        "^kesl|^klnagent|^kaspersky"
check_av "Cylance"                "/opt/cylance"              "cylancesvc"           "^cylance"
check_av "VMware Carbon Black"    "/opt/carbonblack"          "cbagentd|cbdaemon"    "^cb-sensor|^cbsensor"
check_av "ClamAV"                 ""                          "clamd|freshclam"      "^clamav|^clamd"
if [[ -n "$AV_FOUND" ]]; then
    AV_RESULT="Compliant"
    AV_DETAILS="Detected: $AV_FOUND"
else
    AV_RESULT="Non-Compliant"
    AV_DETAILS="No recognized Antivirus software detected."
fi

# 9. Operating System Version Check (Compliant/Non-Compliant)
# Compares the distribution release against MIN_DISTRO_VERSIONS.
OS_ID=""; OS_VER_ID=""; OS_PRETTY=""
if [[ -r /etc/os-release ]]; then
    OS_ID=$(. /etc/os-release; echo "$ID")
    OS_VER_ID=$(. /etc/os-release; echo "$VERSION_ID")
    OS_PRETTY=$(. /etc/os-release; echo "$PRETTY_NAME")
fi
[[ -z "$OS_PRETTY" ]] && OS_PRETTY="Unknown Linux ($(uname -sr))"
OS_VERSION="$OS_PRETTY (kernel $(uname -r))"
OS_RESULT="Non-Compliant"
MIN_FOR_OS=""
for entry in $MIN_DISTRO_VERSIONS; do
    [[ "\${entry%%:*}" == "$OS_ID" ]] && MIN_FOR_OS="\${entry#*:}"
done
if [[ -z "$MIN_FOR_OS" ]]; then
    OS_VERSION="$OS_VERSION - distribution not in the supported list"
elif [[ "$MIN_FOR_OS" == "0" ]]; then
    OS_RESULT="Compliant"
elif [[ -n "$OS_VER_ID" ]] && version_ge "$OS_VER_ID" "$MIN_FOR_OS"; then
    OS_RESULT="Compliant"
fi

# 10. Account Password Check (Compliant/Non-Compliant)
# Confirms the signed-in account has a usable local password. Reads account status only.
# The password itself is never read.
CURRENT_USER=$(whoami)
PW_STATUS=$(passwd -S "$CURRENT_USER" 2>/dev/null | awk '{print $2}')
if [[ "$PW_STATUS" == "P" || "$PW_STATUS" == "PS" ]]; then
    PW_RESULT="Compliant"
    PW_DETAILS="Active"
elif [[ "$PW_STATUS" == "L" || "$PW_STATUS" == "LK" ]]; then
    PW_RESULT="Non-Compliant"
    PW_DETAILS="Disabled / Locked"
elif [[ "$PW_STATUS" == "NP" ]]; then
    PW_RESULT="Non-Compliant"
    PW_DETAILS="Disabled / Missing"
elif ! getent passwd "$CURRENT_USER" | grep -q "^$CURRENT_USER:" || [[ -z "$(grep "^$CURRENT_USER:" /etc/passwd 2>/dev/null)" ]]; then
    # Account comes from a directory service (LDAP, SSSD, Active Directory), not a local password file
    PW_RESULT="Compliant"
    PW_DETAILS="Directory-managed account"
else
    PW_RESULT="Non-Compliant"
    PW_DETAILS="Unable to determine"
fi

# Generate Report File
cat <<EOF > "$REPORT_FILE"
Linux Compliance Audit Results
------------------------------
Local Time: $LOCAL_TIME
PST Time: $PST_TIME
Country: $COUNTRY

System Information:
$HW_OVERVIEW

Camera: $CAMERA_INFO
Connection Type [Requires Ethernet Connection] - $CONN_TYPE_RESULT | $HW_PORT
Network Speed [Requires $MIN_SPEED_MBPS Mbps Down & $MIN_SPEED_MBPS Mbps Up] - $NET_STATUS | $SPEED_RESULTS
Drive Encryption [Requires Disk Encryption On (LUKS)] - $ENC_RESULT | $ENC_STATUS
Display Sleep [Requires Screen Off Within $MAX_SLEEP_MINUTES Minutes] - $LOCK_RESULT | $DISPLAY_DETAIL
Audio Device [Requires USB Audio Device as Default Input] - $AUDIO_RESULT | $AUDIO_DETAILS
Antivirus [Requires Antivirus Installed] - $AV_RESULT | $AV_DETAILS
OS Version [Requires a Supported Distribution Release] - $OS_RESULT | $OS_VERSION
Account Password [Requires Active Local Password] - $PW_RESULT | $PW_DETAILS
EOF

echo "Audit complete! Results saved to $REPORT_FILE."
`;
