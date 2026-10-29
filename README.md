# compliance_1

System Audit Tool for internal teams SOC2 & HIPAA compliance.

A Google Apps Script web app for self-service device compliance audits. Staff open a link, confirm their operating system, agree to a consent notice, download a read-only audit script for macOS, Windows or Linux, run it once, and upload the `.txt` report it creates. Reports are saved to a Google Drive folder and logged to a Google Sheet that IT can filter for non-compliant checks.

## Repository layout

```
apps-script/
  Code.gs      Server code, config, results-sheet logging, and the embedded audit scripts
  Index.html   The web page users see
scripts/
  macos_compliance_audit.sh        macOS audit (source of truth)
  windows_compliance_audit.ps1     Windows audit (source of truth)
  linux_compliance_audit.sh        Linux audit (source of truth)
docs/          Setup and deployment documentation (export from the doc)
build.py       Copies scripts/ into Code.gs
```

## What the audit checks

Both scripts run eight checks. Each report line reads `Check [Requirement] - Compliant|Non-Compliant | what was detected`.

| Check | Requirement |
| --- | --- |
| Connection Type | Ethernet |
| Network Speed | 20 Mbps down and 20 Mbps up |
| Drive Encryption | FileVault (Mac), BitLocker (Windows) or LUKS (Linux) on |
| Display Sleep | Screen off within 15 minutes |
| Audio Device | USB audio device as default input |
| Antivirus | Antivirus installed |
| OS Version | macOS 13 or later, Windows 11 (build 22000) or later, or a Linux release at or above the minimum in `MIN_DISTRO_VERSIONS` |
| Account Password | Active local password |

The report also records the camera, computer model, country and local time. The scripts only read settings. They never change anything, and the password check only confirms that a password exists.

Thresholds are variables at the top of each script (`MIN_SPEED_MBPS`, `MAX_SLEEP_MINUTES`, `MIN_MACOS_MAJOR`, `MIN_DISTRO_VERSIONS`, `$MinSpeedMbps`, `$MaxSleepMinutes`, `$MinOSBuild`).

## Setup

1. Create a Google Drive folder for reports and copy its ID (the part after `drive.google.com/drive/folders/`).
2. Go to script.google.com, create a project, and paste `apps-script/Code.gs` into `Code.gs`.
3. Add an HTML file named `Index` and paste `apps-script/Index.html`. The project should contain only these two files.
4. In `CONFIG` at the top of `Code.gs`, replace `PASTE_YOUR_DRIVE_FOLDER_ID_HERE` with your folder ID. Optionally add emails to `SHARE_WITH`.
5. Run `doGet` once and approve the permissions.
6. Run `setupResultsSheet` once and approve the Sheets permission. It creates "IT Compliance Audit Results" in the upload folder.
7. Deploy as a web app: Execute as **Me**, access **Anyone within your organization**. Share the `/exec` URL.

After any change, redeploy: Deploy > Manage deployments > pencil > New version. The live page keeps serving the last deployed version until you do.

Do not commit your real folder ID, spreadsheet ID or `SHARE_WITH` emails. Set them only in the Apps Script editor.

## Results spreadsheet

Every upload adds rows to the sheet. If logging fails, the upload still succeeds.

- **Findings:** one row per non-compliant check. Filter here for follow-up.
- **Reports:** one row per report, with Overall and all eight checks colored red or green.

Run `importExistingReports` to add reports already in the folder. Reports from before the Compliant/Non-Compliant format are skipped.

## Editing the audit scripts

The files in `scripts/` are the source of truth. `Code.gs` holds copies of them as text, so after editing a script, run:

```
python3 build.py
```

Then paste the updated `apps-script/Code.gs` into the Apps Script editor and redeploy. To check that nothing is out of date, for example in a pre-commit hook or CI job:

```
python3 build.py --check
```

Do not edit `MAC_SCRIPT` or `WIN_SCRIPT` directly in `Code.gs`. The next build overwrites them.

## Linux notes

The Linux script is bash, needs no sudo, and works best from a normal desktop session. It needs `curl` for the speed test and country lookup. Minimal installs and some VM images omit it; install it with your package manager (for example `sudo apt install curl`). It reads settings the way each check requires:

- **Connection:** the interface behind the default route (VPN tunnels are skipped). Wireless and mobile-broadband interfaces are Non-Compliant.
- **Speed:** `curl` against Cloudflare with 4 parallel streams.
- **Encryption:** a LUKS (`crypt`) layer under the root filesystem, including LVM on LUKS.
- **Display sleep:** GNOME's `idle-delay` setting, then X11 DPMS. KDE and other desktops without either report "Unable to determine", which is Non-Compliant.
- **Audio:** the default input from `pactl` (PulseAudio or PipeWire), with `wpctl` as a fallback.
- **Antivirus:** known products by install path, running process or package (CrowdStrike, SentinelOne, Microsoft Defender, Sophos, ESET, McAfee, Trend Micro, Bitdefender, Symantec, Kaspersky, Cylance, Carbon Black, ClamAV).
- **OS version:** compared against `MIN_DISTRO_VERSIONS` at the top of the script. Distributions not in that list are Non-Compliant, so add yours.
- **Password:** `passwd -S` for the signed-in account. Directory-managed accounts (LDAP, SSSD, Active Directory) count as Compliant.

The Linux script has been run on a Linux VM and against simulated devices. Test it on a real desktop of each distribution you support before relying on it, especially audio, camera and display sleep.

## Running the scripts by hand

macOS:

```
cd ~/Downloads && zsh macos_compliance_audit.sh
```

Linux:

```
cd ~/Downloads && bash linux_compliance_audit.sh
```

Windows (PowerShell):

```
powershell -ExecutionPolicy Bypass -File .\windows_compliance_audit.ps1
```

## Privacy and security

- Users must tick a consent box before download. Both `getScript` and `uploadReport` refuse requests without the consent flag.
- Uploads accept only `.txt` files up to 2 MB whose first line matches an audit report. File names are sanitized.
- Reports and the results sheet contain staff emails and device details. Restrict access to the people who need them.
- Cells that begin with `=`, `+`, `-` or `@` are stored as plain text so report content cannot run as a formula.
- The scripts connect to geojs.io (country lookup), Apple (Mac speed test) and Cloudflare (Windows and Linux speed tests).

## Known issues

- Windows audio detection and the Windows password check are still being verified on real devices.
- The Linux script has been tested on a VM only, not on real hardware.
- The Windows speed test uses a single connection, so it can read lower than Speedtest.net on fast links.
