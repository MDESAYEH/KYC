import { Logger, LoggerService } from '@nestjs/common';

export type LogLevel = 'log' | 'error' | 'warn' | 'debug' | 'verbose' | 'fatal';

export interface LogEntry {
  level: LogLevel;
  message: unknown;
  /** Nest passes the logger context (class name) as the last argument. */
  context: unknown;
}

const entries: LogEntry[] = [];

const record =
  (level: LogLevel) =>
  (message: unknown, ...rest: unknown[]): void => {
    entries.push({ level, message, context: rest[rest.length - 1] });
  };

const capture: LoggerService = {
  log: record('log'),
  error: record('error'),
  warn: record('warn'),
  debug: record('debug'),
  verbose: record('verbose'),
  fatal: record('fatal'),
};

// Every Nest Logger of this test process writes here: nothing is printed, everything can be asserted.
Logger.overrideLogger(capture);

const eventOf = (message: unknown): unknown =>
  typeof message === 'object' && message !== null
    ? (message as { event?: unknown }).event
    : undefined;

export const logs = {
  all: (): readonly LogEntry[] => entries,
  clear: (): void => {
    entries.length = 0;
  },
  /** The `event` field of every structured log message, in order. */
  events: (): unknown[] => entries.map((e) => eventOf(e.message)),
  /** The structured messages of one event. */
  of: (event: string): Record<string, unknown>[] =>
    entries
      .filter((e) => eventOf(e.message) === event)
      .map((e) => e.message as Record<string, unknown>),
  /** Everything logged so far as one string, to look for leaked values. */
  text: (): string => JSON.stringify(entries),
};
