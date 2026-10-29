#!/bin/zsh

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
COUNTRY=$(echo "$COUNTRY" | tr -d '\r\n')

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
        SPEED_RESULTS="${DL_SPEED} Down / ${UL_SPEED} Up"
        
        # Parse numbers and convert to integer for evaluation
        DL_NUM=$(echo "$DL_SPEED" | awk '{print $1}')
        UL_NUM=$(echo "$UL_SPEED" | awk '{print $1}')
        DL_INT=${DL_NUM%.*}
        UL_INT=${UL_NUM%.*}
        
        # Validate that variables are numbers and check threshold
        if [[ "$DL_INT" =~ ^[0-9]+$ ]] && [[ "$UL_INT" =~ ^[0-9]+$ ]] && [[ "$DL_INT" -ge "$MIN_SPEED_MBPS" && "$UL_INT" -ge "$MIN_SPEED_MBPS" ]]; then
            NET_STATUS="Compliant"
        else
            NET_STATUS="Non-Compliant"
        fi
    else
        SPEED_RESULTS=$(echo "$NQ_OUTPUT" | awk '/==== SUMMARY ====/{flag=1; next} flag' | tr '\n' ' ' | xargs)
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
AV_FOUND=$(ls /Applications 2>/dev/null | grep -iE "$AV_LIST" | sed 's/\.app//g' | tr '\n' ', ' | sed 's/, $//')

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

echo "Audit complete! Results saved to $REPORT_FILE."