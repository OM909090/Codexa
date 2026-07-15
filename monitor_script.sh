#!/bin/bash
# Monitor script for checking Kiro agent status

LOG_FILE="/home/om/Desktop/antigravity/monitor_log.txt"
TARGET_PROCESS="kiro"

while true; do
    # Check if Kiro process is running
    if pgrep -f "kiro" > /dev/null; then
        STATUS="KIRO AGENT IS RUNNING"
        echo "$(date): $STATUS" >> "$LOG_FILE"
        echo "KIRO AGENT: RUNNING" >> "$LOG_FILE"
        echo "----------------------------------------" >> "$LOG_FILE"
        echo "" >> "$LOG_FILE"
    else
        STATUS="KIRO AGENT NOT FOUND"
        echo "$(date): $STATUS" >> "$LOG_FILE"
        echo "KIRO AGENT: NOT FOUND" >> "$LOG_FILE"
        echo "----------------------------------------" >> "$LOG_FILE"
        echo "" >> "$LOG_FILE"
    fi
    
    # Check if browser is running
    if pgrep -f "browser" > /dev/null; then
        STATUS="BROWSER IS RUNNING"
        echo "$(date): $STATUS" >> "$LOG_FILE"
        echo "BROWSER: RUNNING" >> "$LOG_FILE"
        echo "----------------------------------------" >> "$LOG_FILE"
        echo "" >> "$LOG_FILE"
    else
        STATUS="BROWSER NOT FOUND"
        echo "$(date): $STATUS" >> "$LOG_FILE"
        echo "BROWSER: NOT FOUND" >> "$LOG_FILE"
        echo "----------------------------------------" >> "$LOG_FILE"
        echo "" >> "$LOG_FILE"
    fi
    
    # Wait 60 seconds before next check
    sleep 60
done