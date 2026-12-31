"use strict";
// Diagnostics written to stdout/stderr must never crash the console.
//
// `--verify` / `--self-check` / `--ui-check` print their JSON report to stdout
// and their problems to stderr. When the reader closes the pipe first (a
// terminal window closed, a launcher that returned before the GUI executable
// finished, a parent that died) Node emits `EPIPE` on the stream. With no
// `error` listener that becomes an uncaughtException — and Electron answers an
// uncaughtException in the main process with a modal "A JavaScript error
// occurred in the main process" dialog, which also leaves the headless run
// hanging. A diagnostic stream is best-effort: once it is broken, later writes
// are dropped and the run finishes normally.

const BROKEN_CODES = new Set(["EPIPE", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END", "EOF"]);

/**
 * Wrap a writable diagnostic stream.
 *
 * @param {{ on?: Function, write?: Function }} stream - usually `process.stdout` / `process.stderr`.
 * @returns {{ write: (text: string) => boolean, isBroken: () => boolean }}
 */
function guard(stream) {
  let broken = false;
  if (typeof stream.on === "function") {
    stream.on("error", (error) => {
      // EPIPE and friends: the reader is gone. Anything else on a diagnostic
      // stream is equally unactionable here — remember it and stop writing.
      void error;
      broken = true;
    });
  }
  const write = (text) => {
    if (broken) return false;
    try {
      stream.write(text);
      return true;
    } catch (error) {
      if (error !== null && typeof error === "object" && BROKEN_CODES.has(error.code)) {
        broken = true;
        return false;
      }
      // A synchronous write failure on a diagnostic stream must not take the
      // console down either; treat it as broken.
      broken = true;
      return false;
    }
  };
  return { write, isBroken: () => broken };
}

module.exports = { guard, BROKEN_CODES };
