# Windows Compliance Audit Tool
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
    $PstTime = '{0} (Pacific, UTC{1}{2:hh\:mm})' -f $pstDt.ToString('yyyy-MM-dd HH:mm:ss'), $sign, $off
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
    ) -join "`r`n"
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
        $isWifi = ($adapter.PhysicalMediaType -match '802\.11') -or ($adapter.InterfaceDescription -match 'Wi-?Fi|Wireless|WLAN')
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
        $code  = $shell.NameSpace("$($env:SystemDrive)\").Self.ExtendedProperty('System.Volume.BitLockerProtection')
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
$EpPattern    = '\{0\.0\.[01]\.[0-9A-Fa-f]{8}\}\.\{[0-9A-Fa-f\-]+\}'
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
                    if ($cid -and $cid -notmatch '^\{?00000000-0000-0000-ffff-ffffffffffff\}?$') {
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
            elseif (-not $isBt -and -not $isUsb -and $name -match '\bUSB\b') { $isUsb = $true }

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
    $reg = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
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
try { Start-Process explorer.exe -ArgumentList "/select,`"$ReportFile`"" } catch {}
