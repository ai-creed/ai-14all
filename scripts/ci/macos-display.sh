#!/usr/bin/env bash
# GitHub's macos-15 runners boot with a small virtual display. macOS clamps the
# app's 1440x900 window to it, which pushes dialog buttons off-screen and caps
# popover sizes in the e2e suite. Report the display, then try to raise it to
# 1920x1080. Never fails the job: the report is the evidence if resizing fails.
set -uo pipefail

report() {
	echo "== display ($1) =="
	system_profiler SPDisplaysDataType | grep -E "Resolution|UI Looks like|Display Type|Main Display" || true
}

report before

if ! command -v displayplacer >/dev/null 2>&1; then
	brew install --quiet jakehilborn/jakehilborn/displayplacer || echo "displayplacer install failed"
fi

if command -v displayplacer >/dev/null 2>&1; then
	displayplacer list || true
	screen_id=$(displayplacer list | awk -F': ' '/^Persistent screen id/ {print $2; exit}')
	if [ -n "${screen_id:-}" ]; then
		displayplacer "id:${screen_id} res:1920x1080 scaling:off origin:(0,0) degree:0" \
			|| echo "displayplacer could not set 1920x1080"
	else
		echo "no screen id found"
	fi
fi

report after
exit 0
