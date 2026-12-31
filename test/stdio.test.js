"use strict";
/**
 * Regression tests for `app/backend/stdio.js` — the broken-pipe guard around
 * the console's diagnostic streams.
 *
 * The bug: `--verify` writes its JSON report with `process.stdout.write`. When
 * the reader closes the pipe first (terminal window closed, PowerShell returning
 * from a GUI executable before it finished, parent process gone), Node emits
 * `EPIPE` on stdout. With no `error` listener that is an uncaughtException, and
 * Electron answers it with a modal "A JavaScript error occurred in the main
 * process" dialog at `app/main.js` — leaving the headless run hanging.
 *
 * Run with: node --test test/stdio.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { guard, BROKEN_CODES } = require("../app/backend/stdio");

/** A writable-ish stream whose writes can fail synchronously or emit `error`. */
class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.chunks = [];
    this.failNext = undefined;
  }
  write(text) {
    if (this.failNext !== undefined) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    this.chunks.push(text);
    return true;
  }
  /** What Node does for an asynchronous EPIPE on a pipe. */
  emitBrokenPipe(code = "EPIPE") {
    const error = new Error(`${code}: broken pipe, write`);
    error.code = code;
    this.emit("error", error);
  }
}

test("writes pass through while the stream is healthy", () => {
  const stream = new FakeStream();
  const out = guard(stream);
  assert.equal(out.write("hello\n"), true);
  assert.equal(out.write("world\n"), true);
  assert.deepEqual(stream.chunks, ["hello\n", "world\n"]);
  assert.equal(out.isBroken(), false);
});

test("an asynchronous EPIPE is swallowed and later writes are dropped", () => {
  const stream = new FakeStream();
  const out = guard(stream);
  assert.equal(out.write("first\n"), true);
  // With no listener this emit would throw (the uncaughtException behind the dialog).
  assert.doesNotThrow(() => stream.emitBrokenPipe("EPIPE"));
  assert.equal(out.isBroken(), true);
  assert.equal(out.write("second\n"), false);
  assert.deepEqual(stream.chunks, ["first\n"]);
});

test("every broken-pipe code is treated the same way", () => {
  for (const code of BROKEN_CODES) {
    const stream = new FakeStream();
    const out = guard(stream);
    assert.doesNotThrow(() => stream.emitBrokenPipe(code), code);
    assert.equal(out.isBroken(), true, code);
    assert.equal(out.write("after\n"), false, code);
  }
});

test("a synchronous EPIPE throw from write() does not escape", () => {
  const stream = new FakeStream();
  const out = guard(stream);
  const error = new Error("EPIPE: broken pipe, write");
  error.code = "EPIPE";
  stream.failNext = error;
  assert.doesNotThrow(() => out.write("boom\n"));
  assert.equal(out.isBroken(), true);
  assert.equal(out.write("next\n"), false);
});

test("a stream without an error listener (e.g. a bare object) still works", () => {
  const chunks = [];
  const out = guard({ write: (text) => chunks.push(text) });
  assert.equal(out.write("x\n"), true);
  assert.deepEqual(chunks, ["x\n"]);
});
