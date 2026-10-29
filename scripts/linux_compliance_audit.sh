#!/usr/bin/env bash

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
    [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]
}

# 2. Location & Time Details
LOCAL_TIME=$(date "+%Y-%m-%d %H:%M:%S %Z")
PST_TIME=$(TZ="America/Los_Angeles" date "+%Y-%m-%d %H:%M:%S %Z")

COUNTRY=""
if command -v curl >/dev/null 2>&1; then
    COUNTRY=$(curl -s --max-time 5 https://get.geojs.io/v1/ip/country/full | tr -d '\r\n')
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
    [[ -n "$NAME" && ", $CAMERA_INFO, " != *", $NAME, "* ]] && CAMERA_INFO="${CAMERA_INFO:+$CAMERA_INFO, }$NAME"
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
        curl -s --max-time 60 -o /dev/null -w '%{size_download}\n' "https://speed.cloudflare.com/__down?bytes=25000000" > "$TMP_DIR/down$i" &
    done
    wait
    END=$(date +%s.%N)
    DL_BYTES=$(cat "$TMP_DIR"/down* 2>/dev/null | awk '{s+=$1} END {print s+0}')
    DL_MBPS=$(awk -v b="$DL_BYTES" -v s="$START" -v e="$END" 'BEGIN { t=e-s; if (t>0 && b>0) printf "%.1f", (b*8)/t/1e6; else print "" }')

    head -c 5000000 /dev/urandom > "$TMP_DIR/payload" 2>/dev/null
    START=$(date +%s.%N)
    for i in 1 2 3 4; do
        curl -s --max-time 60 -o /dev/null -X POST --data-binary "@$TMP_DIR/payload" -w '%{size_upload}\n' "https://speed.cloudflare.com/__up" > "$TMP_DIR/up$i" &
    done
    wait
    END=$(date +%s.%N)
    UL_BYTES=$(cat "$TMP_DIR"/up* 2>/dev/null | awk '{s+=$1} END {print s+0}')
    UL_MBPS=$(awk -v b="$UL_BYTES" -v s="$START" -v e="$END" 'BEGIN { t=e-s; if (t>0 && b>0) printf "%.1f", (b*8)/t/1e6; else print "" }')

    if [[ -n "$DL_MBPS" && -n "$UL_MBPS" ]]; then
        SPEED_RESULTS="${DL_MBPS} Mbps Down / ${UL_MBPS} Mbps Up"
        if awk -v d="$DL_MBPS" -v u="$UL_MBPS" -v m="$MIN_SPEED_MBPS" 'BEGIN { exit !(d>=m && u>=m) }'; then
            NET_STATUS="Compliant"
        fi
    fi
else
    SPEED_RESULTS="curl not available"
fi

# 5. Drive Encryption (Compliant/Non-Compliant) - LUKS under the root filesystem
ROOT_SRC=$(findmnt -no SOURCE / 2>/dev/null | sed 's/\[.*\]//')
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
        SRC_BLOCK=$(pactl list sources 2>/dev/null | awk -v n="$DEFAULT_SRC" 'BEGIN{RS="Source #"} $0 ~ "Name: " n "\n"')
        SRC_DESC=$(echo "$SRC_BLOCK" | awk -F': ' '/Description:/ {print $2; exit}')
        [[ -z "$SRC_DESC" ]] && SRC_DESC="$DEFAULT_SRC"
        if echo "$DEFAULT_SRC $SRC_BLOCK" | grep -qiE 'bluez|device\.bus = "bluetooth"'; then
            AUDIO_DETAILS="Bluetooth Audio Device is currently in use: $SRC_DESC"
        elif echo "$DEFAULT_SRC $SRC_BLOCK" | grep -qiE 'alsa_input\.usb|device\.bus = "usb"|device\.bus_path.*usb'; then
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
        if echo "$WP_INFO" | grep -qiE 'bluez|device\.bus = "bluetooth"'; then
            AUDIO_DETAILS="Bluetooth Audio Device is currently in use: $WP_DESC"
        elif echo "$WP_INFO" | grep -qiE 'alsa_input\.usb|device\.bus = "usb"'; then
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
add_av() { [[ ", $AV_FOUND, " != *", $1, "* ]] && AV_FOUND="${AV_FOUND:+$AV_FOUND, }$1"; }
PROCS=$(ps -eo comm= 2>/dev/null)
if command -v dpkg-query >/dev/null 2>&1; then
    PKGS=$(dpkg-query -W -f='${Package}\n' 2>/dev/null)
elif command -v rpm >/dev/null 2>&1; then
    PKGS=$(rpm -qa --qf '%{NAME}\n' 2>/dev/null)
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
    [[ "${entry%%:*}" == "$OS_ID" ]] && MIN_FOR_OS="${entry#*:}"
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
