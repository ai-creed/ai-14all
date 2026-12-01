#!/usr/bin/env node
// E2E fixture: floods the inline (normal) screen with numbered lines, then
// waits until interrupted (Ctrl-C) so no shell prompt follows the output.
//
//   node inline-flood.mjs                     LINE-00000 … LINE-06599 (> 256 KiB,
//                                             within the 10 000-row scrollback)
//   node inline-flood.mjs --past-retention    13 000 lines: > 256 KiB and past the
//                                             scrollback retention
//   --start <n>                               first line number (default 0), so a
//                                             second flood's lines stay distinct
//
// Every line is 40 columns wide, narrower than any slot, so one line is one row.

const args = process.argv.slice(2);
const pastRetention = args.includes("--past-retention");
const startIdx = args.indexOf("--start");
const start = startIdx >= 0 ? Number(args[startIdx + 1]) : 0;
const count = pastRetention ? 13_000 : 6_600;
const WIDTH = 40;

let out = "";
for (let i = start; i < start + count; i++) {
	const label = `LINE-${String(i).padStart(5, "0")} `;
	out += `${label.padEnd(WIDTH, ".")}\n`;
}
process.stdout.write(out);

// Keep running (no prompt redraw) until SIGINT.
setInterval(() => {}, 1 << 30);
