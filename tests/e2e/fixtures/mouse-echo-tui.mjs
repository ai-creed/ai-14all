#!/usr/bin/env node
// E2E fixture: a Codex-like alt-screen TUI. It enables the same terminal modes
// Codex does at startup, redraws ~300 KiB of numbered frames, then echoes every
// SGR mouse report it receives as a `MOUSE:<report>` line. Ctrl-C restores the
// modes and exits.

const MODES = ["?2004", "?1004", "?1049", "?1000", "?1002", "?1003", "?1006"];
const enable = MODES.map((m) => `\x1b[${m}h`).join("");
const disable = [...MODES]
	.reverse()
	.map((m) => `\x1b[${m}l`)
	.join("");

process.stdout.write(enable);

const FRAME_BYTES = 300 * 1024;
let written = 0;
let frame = 0;
let out = "";
while (written < FRAME_BYTES) {
	let f = `\x1b[H\x1b[2JFRAME-${String(frame).padStart(5, "0")}\r\n`;
	for (let row = 0; row < 10; row++) {
		f += `frame ${frame} row ${row} ${".".repeat(40)}\r\n`;
	}
	out += f;
	written += f.length;
	frame++;
}
process.stdout.write(out);
process.stdout.write("\x1b[H\x1b[2JMOUSE-ECHO-READY\r\n");

const exit = () => {
	process.stdout.write(disable);
	process.exit(0);
};

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding("latin1");
process.stdin.on("data", (chunk) => {
	if (chunk.includes("\x03")) exit();
	// eslint-disable-next-line no-control-regex -- matching ESC-prefixed SGR mouse reports
	for (const m of chunk.matchAll(/\x1b\[(<\d+;\d+;\d+[Mm])/g)) {
		process.stdout.write(`MOUSE:${m[1]}\r\n`);
	}
});
