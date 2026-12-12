#!/bin/sh
# Waits for the Chrome window the side browser opened ($1) to close, then gives Herdr its
# space back. Another side window opening (a new id in $state) ends this one quietly.
id=$1 state=$2 herdr=$3 here=$(dirname "$0")
case $id in ''|*[!0-9]*) exit 2 ;; esac
while :; do
  sleep 1.5
  [ "$(cat "$state" 2>/dev/null)" = "$id" ] || exit 0
  [ "$(/usr/bin/osascript "$here/chrome.applescript" alive "$id" 2>/dev/null)" = true ] || break
done
rm -f "$state"
"$herdr" do window.untile '{}' >/dev/null 2>&1
