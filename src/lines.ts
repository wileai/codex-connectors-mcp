import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

/**
 * Deliver newline-delimited messages from a child process, splitting on LF only.
 *
 * `node:readline` also ends a line at U+2028 and U+2029. Both are valid unescaped inside JSON
 * strings, so a peer that emits them raw (for example in a tool schema `pattern`) would have one
 * message split into fragments that never parse, and its request would hang until timeout.
 */
export function onLines(stream: Readable, onLine: (line: string) => void): void {
	const decoder = new StringDecoder("utf8");
	// Fragments of the line still waiting for its LF. Joined once per line: appending to one string
	// and rescanning it on every chunk is quadratic for a large message that spans many chunks.
	let parts: string[] = [];
	const emit = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	const flush = (tail: string) => {
		let line = tail;
		if (parts.length > 0) {
			if (tail) parts.push(tail);
			line = parts.join("");
			parts = [];
		}
		emit(line);
	};
	stream.on("data", (chunk: Buffer | string) => {
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		let end = text.indexOf("\n");
		if (end === -1) {
			if (text) parts.push(text);
			return;
		}
		flush(text.slice(0, end));
		let start = end + 1;
		while ((end = text.indexOf("\n", start)) !== -1) {
			emit(text.slice(start, end));
			start = end + 1;
		}
		if (start < text.length) parts.push(text.slice(start));
	});
	stream.on("end", () => {
		const tail = decoder.end();
		if (parts.length > 0 || tail) flush(tail);
	});
}
