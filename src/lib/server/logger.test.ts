import { describe, it, expect, beforeEach } from 'vitest';
import {
  createLogger,
  bootLogger,
  getLogger,
  defaultOpenFileSink,
  _resetLoggerForTests
} from './logger';
import { Writable } from 'node:stream';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

function captureStream(): { stream: Writable; lines: string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      lines.push(chunk.toString('utf-8'));
      cb();
    }
  });
  return { stream, lines };
}

function parse(line: string): Record<string, unknown> {
  return JSON.parse(line.trimEnd()) as Record<string, unknown>;
}

describe('createLogger', () => {
  it('emits one JSON record per line with ts/level/msg base fields', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    logger.info('hello', { foo: 1 });
    expect(lines).toHaveLength(1);
    const rec = parse(lines[0]);
    expect(rec.level).toBe('info');
    expect(rec.msg).toBe('hello');
    expect(rec.foo).toBe(1);
    expect(typeof rec.ts).toBe('string');
    expect(new Date(rec.ts as string).toISOString()).toBe(rec.ts);
  });

  it('filters records below the configured level', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'warn', pretty: false, stdout: stream });
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    expect(lines.map((l) => parse(l).level)).toEqual(['warn', 'error']);
  });

  it('child merges parent ctx into every record', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    const child = logger.child({ request_id: 'r-1', route: '/x' });
    child.info('hit', { status: 200 });
    const rec = parse(lines[0]);
    expect(rec.request_id).toBe('r-1');
    expect(rec.route).toBe('/x');
    expect(rec.status).toBe(200);
  });

  it('redacts sensitive keys (case-insensitive) with ***', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    logger.info('boot', {
      apiKey: 'sk-abc',
      api_key: 'sk-def',
      Authorization: 'Bearer xyz',
      password: 'hunter2',
      token: 't-1',
      Secret: 'shh',
      visible: 'ok',
      nested: { passWord: 'inner', deeper: { token: 'deep' } }
    });
    const rec = parse(lines[0]);
    expect(rec.apiKey).toBe('***');
    expect(rec.api_key).toBe('***');
    expect(rec.Authorization).toBe('***');
    expect(rec.password).toBe('***');
    expect(rec.token).toBe('***');
    expect(rec.Secret).toBe('***');
    expect(rec.visible).toBe('ok');
    const nested = rec.nested as Record<string, unknown>;
    expect(nested.passWord).toBe('***');
    expect((nested.deeper as Record<string, unknown>).token).toBe('***');
  });

  it('does not redact base fields (ts/level/msg) even if their names match', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    logger.info('user provided api_key in request');
    const rec = parse(lines[0]);
    expect(rec.msg).toBe('user provided api_key in request');
  });

  it('canonical ts/level/msg cannot be overridden by ctx (#32)', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    logger.info('real message', {
      ts: '2000-01-01T00:00:00.000Z',
      level: 'debug',
      msg: 'forged',
      extra: 1
    });
    const rec = parse(lines[0]);
    // The method's own values win — a caller-supplied ts/level/msg in ctx
    // cannot rewrite them in the persisted record.
    expect(rec.msg).toBe('real message');
    expect(rec.level).toBe('info');
    expect(rec.ts).not.toBe('2000-01-01T00:00:00.000Z');
    expect(new Date(rec.ts as string).toISOString()).toBe(rec.ts);
    // Non-reserved ctx still flows through.
    expect(rec.extra).toBe(1);
  });

  it('handles cycles without throwing', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    const a: Record<string, unknown> = { name: 'a' };
    const b: Record<string, unknown> = { name: 'b', a };
    a.b = b;
    expect(() => logger.info('cycle', { a })).not.toThrow();
    expect(lines).toHaveLength(1);
  });

  it('depth-limits to 5 levels', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    type Nest = { v?: number; n?: Nest };
    let n: Nest = { v: 7 };
    for (let i = 0; i < 10; i++) n = { n };
    expect(() => logger.info('deep', { n })).not.toThrow();
    const rec = parse(lines[0]);
    expect(JSON.stringify(rec).length).toBeLessThan(2000);
  });

  it('unpacks Error in ctx.err as {message, stack, name}', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    const err = new Error('boom');
    err.name = 'BoomError';
    logger.error('exploded', { err });
    const rec = parse(lines[0]);
    const errRec = rec.err as Record<string, unknown>;
    expect(errRec.message).toBe('boom');
    expect(errRec.name).toBe('BoomError');
    expect(typeof errRec.stack).toBe('string');
  });

  it('pretty mode emits a single non-JSON line per record', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ level: 'info', pretty: true, stdout: stream });
    logger.warn('something', { status: 502 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('WARN');
    expect(lines[0]).toContain('something');
    expect(lines[0]).toContain('status=502');
    expect(() => JSON.parse(lines[0])).toThrow();
  });

  it('a file-sink error warns once on stdout, then stops writing to the file', async () => {
    const { stream: stdout, lines } = captureStream();
    let fileWrites = 0;
    const file = new Writable({
      write(_chunk, _enc, cb) {
        fileWrites++;
        cb(new Error("ENOENT: no such file or directory, mkdir '20261226-2142-1-'"));
      }
    });
    const logger = createLogger({ level: 'info', pretty: false, stdout, fileStream: file });
    logger.info('first');
    await new Promise((r) => setImmediate(r)); // the stream emits 'error' on a later tick
    logger.info('second');
    const recs = lines.map(parse);
    expect(recs.map((r) => r.msg)).toEqual(['first', 'log file disabled', 'second']);
    expect(recs[1].level).toBe('warn');
    expect(recs[1].detail).toContain('log file write failed: ENOENT');
    expect(fileWrites).toBe(1);
  });

  it('serializer never crashes on malformed input', () => {
    const { stream } = captureStream();
    const logger = createLogger({ level: 'info', pretty: false, stdout: stream });
    expect(() => logger.info('weird', { fn: () => 1, sym: Symbol('x'), big: 10n })).not.toThrow();
  });
});

describe('bootLogger', () => {
  beforeEach(() => _resetLoggerForTests());

  it('returns a logger and sets it as the singleton', () => {
    const logger = bootLogger(
      {
        logLevel: 'info',
        logPretty: false,
        logFilePath: undefined,
        logFileMaxSizeMb: 5,
        logFileMaxFiles: 5,
        envWarnings: []
      },
      { registerProcessHandlers: false }
    );
    expect(logger).toBeDefined();
    expect(getLogger()).toBe(logger);
  });

  it('emits warn records for envWarnings (no throw)', () => {
    expect(() =>
      bootLogger(
        {
          logLevel: 'info',
          logPretty: false,
          logFilePath: undefined,
          logFileMaxSizeMb: 5,
          logFileMaxFiles: 5,
          envWarnings: ['LOG_LEVEL invalid', 'LOG_FILE_MAX_FILES out of range']
        },
        { registerProcessHandlers: false }
      )
    ).not.toThrow();
  });

  it('does not register crash handlers when registerProcessHandlers=false', () => {
    const before = process.listenerCount('uncaughtException');
    bootLogger(
      {
        logLevel: 'info',
        logPretty: false,
        logFilePath: undefined,
        logFileMaxSizeMb: 5,
        logFileMaxFiles: 5,
        envWarnings: []
      },
      { registerProcessHandlers: false }
    );
    expect(process.listenerCount('uncaughtException')).toBe(before);
  });
});

describe('defaultOpenFileSink (real rotating-file-stream)', () => {
  it("rotates into the log file's own directory, not the working directory", async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'ql-log-'));
    // Run from an empty scratch cwd: the old bug created the rotated file as a
    // directory tree under the cwd, and this keeps any such tree out of the repo.
    const cwdDir = mkdtempSync(join(tmpdir(), 'ql-cwd-'));
    const prevCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const logPath = join(logDir, 'quicklogger.log');
      const sink = defaultOpenFileSink(logPath, 1, 2);
      const rotated = new Promise<string>((resolve, reject) => {
        sink.once('rotated', resolve);
        sink.once('error', reject);
      });
      const line = 'x'.repeat(1023) + '\n';
      for (let i = 0; i < 1100; i++) sink.write(line); // ~1.1 MB, past the 1 MB limit
      const rotatedName = await rotated;
      await new Promise<void>((r) => sink.end(r));

      expect(dirname(rotatedName)).toBe(logDir);
      const files = readdirSync(logDir);
      expect(files).toContain('quicklogger.log');
      expect(files).toContain(basename(rotatedName));
      expect(readdirSync(cwdDir)).toEqual([]);
    } finally {
      process.chdir(prevCwd);
      rmSync(logDir, { recursive: true, force: true });
      rmSync(cwdDir, { recursive: true, force: true });
    }
  });
});
