// Centralised logger — flip DEBUG to true locally for verbose output.
// debug() and info() are both gated: in shipped builds only warnings and
// errors reach devtools, so the console stays clean on real application pages.
const DEBUG = false;

const PREFIX = '[Job Assistant]';

export const logger = {
  debug: (...args: unknown[]) => { if (DEBUG) console.log(PREFIX, ...args); },
  info:  (...args: unknown[]) => { if (DEBUG) console.log(PREFIX, ...args); },
  warn:  (...args: unknown[]) => console.warn(PREFIX, ...args),
  error: (...args: unknown[]) => console.error(PREFIX, ...args),
};
