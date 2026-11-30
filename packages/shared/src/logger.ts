// pino logging (BUILD_SPEC 0.7): add jobId / printerId / plateId as bindings where they
// apply. Known secret fields are redacted at any depth up to two levels.
import { pino, type DestinationStream, type Logger } from 'pino';

const SECRET_KEYS = [
  'accessCode',
  'apiKey',
  'farmToken',
  'token',
  'password',
  'pin',
  'confirmPin',
  'sessionSecret',
  'secret',
  'cookie',
  'authorization',
];
export const REDACT_PATHS = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.map((k) => `*.${k}`),
  ...SECRET_KEYS.map((k) => `*.*.${k}`),
  'req.headers.cookie',
  'req.headers.authorization',
];

export function createLogger(
  name: string,
  options: { level?: string; destination?: DestinationStream } = {}
): Logger {
  return pino(
    {
      name,
      level: options.level ?? process.env.LOG_LEVEL ?? 'info',
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    },
    options.destination
  );
}
export type { Logger };
