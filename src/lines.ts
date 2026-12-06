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
	let buffered = "";
	const emit = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	stream.on("data", (chunk: Buffer | string) => {
		buffered += typeof chunk === "string" ? chunk : decoder.write(chunk);
		let start = 0;
		for (let end = buffered.indexOf("\n", start); end !== -1; end = buffered.indexOf("\n", start)) {
			emit(buffered.slice(start, end));
			start = end + 1;
		}
		buffered = buffered.slice(start);
	});
	stream.on("end", () => {
		buffered += decoder.end();
		if (buffered) emit(buffered);
		buffered = "";
	});
}
