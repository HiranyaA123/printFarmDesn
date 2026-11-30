import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConfigError,
  assertSafeAuthMode,
  createLogger,
  farmConfigSchema,
  loadConfig,
  parseConfig,
  portalConfigSchema,
  rulesConfigSchema,
  substituteEnv,
} from '../src/index.ts';

const root = path.join(import.meta.dirname, '..', '..', '..');
const configPath = (name: string) => path.join(root, 'config', name);
const env = {
  FARM_TOKEN: 'farm-token-for-tests-0123456789',
  SESSION_SECRET: 'session-secret-for-tests-0123456789abcdef',
  DEMO_PASSWORD: 'demo-password-for-tests',
  P1_SERIAL: '01S00TESTSERIAL',
  P1_ACCESS_CODE: 'SECRETCODE99',
};

describe('example configs', () => {
  it('farm.example.yaml loads with the .env values substituted', async () => {
    const farm = await loadConfig(configPath('farm.example.yaml'), farmConfigSchema, env);
    expect(farm.portal.farmToken).toBe(env.FARM_TOKEN);
    expect(farm.printers[0]?.accessCode).toBe(env.P1_ACCESS_CODE);
    expect(farm.ai.enabled).toBe(false);
    expect(farm.ai.apiKey).toBe(''); // optional while AI is off
  });

  it('portal.example.yaml loads and yields the 60-team dropdown', async () => {
    const portal = await loadConfig(configPath('portal.example.yaml'), portalConfigSchema, env);
    expect(portal.authMode).toBe('pin');
    expect(portal.demo).toEqual({ username: 'demo', password: env.DEMO_PASSWORD });
    expect(portal.teams.streams.length * portal.teams.letters.length).toBe(60);
    expect(portal).not.toHaveProperty('email'); // no emails: updates are on the team page
  });

  it('rules.yaml loads, including the flexer zone and tag placeholders', async () => {
    const rules = await loadConfig(configPath('rules.yaml'), rulesConfigSchema, {});
    expect(rules.plate.sizeMm).toEqual([256, 256]);
    expect(rules.plate.flexZone.enabled).toBe(true);
    expect(rules.tag.layers).toBe(2);
    expect(rules.tag.notchWidthMm).toBeLessThan(rules.tag.bridgeWidthMm);
  });

  it('every PLACEHOLDER in the configs is listed in VERIFY.md', async () => {
    const verify = await readFile(path.join(root, 'VERIFY.md'), 'utf8');
    for (const name of ['farm.example.yaml', 'portal.example.yaml', 'rules.yaml']) {
      const text = await readFile(configPath(name), 'utf8');
      const flagged = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => !l.startsWith('#') && /PLACEHOLDER|TODO\(verify\)/.test(l));
      for (const line of flagged) {
        const key = line.startsWith('- {') ? 'exclusions' : line.split(':')[0]!;
        expect(verify, `${name}: "${key}" missing from VERIFY.md`).toContain(`\`${key}\``);
      }
    }
  });
});

describe('environment substitution', () => {
  it('replaces ${VAR} in nested strings and leaves other values alone', () => {
    expect(
      substituteEnv({ a: 'x-${A}-y', b: [1, '${B}'], c: true, d: null }, { A: '1', B: '2' })
    ).toEqual({ a: 'x-1-y', b: [1, '2'], c: true, d: null });
  });

  it('uses ${VAR:-fallback} when unset and names missing variables without values', () => {
    expect(substituteEnv('${NOPE:-}', {})).toBe('');
    expect(substituteEnv('${NOPE:-dflt}', {})).toBe('dflt');
    expect(substituteEnv('${SET:-dflt}', { SET: 'real' })).toBe('real');
    expect(() => substituteEnv({ portal: { farmToken: '${FARM_TOKEN}' } }, {})).toThrow(
      /portal\.farmToken: environment variable FARM_TOKEN is not set/
    );
  });

  it('only substitutes after YAML parsing, so a value cannot inject YAML', () => {
    const parsed = parseConfig('name: ${EVIL}\n', z.looseObject({ name: z.string() }), {
      EVIL: 'x\nadmin: true',
    });
    expect(parsed).toEqual({ name: 'x\nadmin: true' });
  });
});

describe('validation errors', () => {
  it('report the setting path and reason but never the secret value', async () => {
    const text = (await readFile(configPath('portal.example.yaml'), 'utf8')).replace(
      'farmToken: ${FARM_TOKEN}',
      'farmToken: tooshort-SECRET'
    );
    let message = '';
    try {
      parseConfig(text, portalConfigSchema, env, 'portal.yaml');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    expect(message).toMatch(/portal\.yaml is invalid/);
    expect(message).toMatch(/farmToken: must be at least 24 characters/);
    expect(message).not.toContain('tooshort-SECRET');
  });

  it('rejects bad YAML, a weak demo password and duplicate printer ids', async () => {
    expect(() => parseConfig('a: [1, 2', rulesConfigSchema, {})).toThrow(/not valid YAML/);
    const portal = await readFile(configPath('portal.example.yaml'), 'utf8');
    expect(() =>
      parseConfig(portal, portalConfigSchema, { ...env, DEMO_PASSWORD: 'short' })
    ).toThrow(/demo\.password/);
    const farm = (await readFile(configPath('farm.example.yaml'), 'utf8')).replace(
      'printers:\n',
      'printers:\n  - { id: p1, name: dup, host: 1.2.3.4, serial: s, accessCode: c }\n'
    );
    expect(() => parseConfig(farm, farmConfigSchema, env)).toThrow(/printer ids must be unique/);
  });

  it('requires an API key only when the AI check is enabled', async () => {
    const farm = (await readFile(configPath('farm.example.yaml'), 'utf8')).replace(
      'enabled: false # off until UNSW approves',
      'enabled: true'
    );
    expect(() => parseConfig(farm, farmConfigSchema, env)).toThrow(/ai\.apiKey/);
    expect(parseConfig(farm, farmConfigSchema, { ...env, ANTHROPIC_API_KEY: 'k' }).ai.apiKey).toBe(
      'k'
    );
  });

  it('checks tag and flexer-zone geometry', async () => {
    const rules = await readFile(configPath('rules.yaml'), 'utf8');
    expect(() =>
      parseConfig(rules.replace('notchWidthMm: 0.8', 'notchWidthMm: 3'), rulesConfigSchema, {})
    ).toThrow(/notch must be narrower/);
    expect(() =>
      parseConfig(rules.replace('widthMm: 80 #', 'widthMm: 300 #'), rulesConfigSchema, {})
    ).toThrow(/larger than the plate/);
    expect(() =>
      parseConfig(rules.replace('strokeMm: 1.0', 'strokeMm: 0.5'), rulesConfigSchema, {})
    ).toThrow(/strokes under 0.8 mm/);
  });

  it('refuses the dev login in production', () => {
    expect(() => assertSafeAuthMode({ authMode: 'dev' }, 'production')).toThrow(ConfigError);
    expect(() => assertSafeAuthMode({ authMode: 'dev' }, 'development')).not.toThrow();
    expect(() => assertSafeAuthMode({ authMode: 'pin' }, 'production')).not.toThrow();
  });
});

describe('logger', () => {
  it('redacts secrets at any of the first three levels', () => {
    let out = '';
    const sink = new Writable({
      write(chunk, _enc, done) {
        out += chunk.toString();
        done();
      },
    });
    const log = createLogger('test', { destination: sink });
    log.info(
      {
        jobId: 'j1',
        printerId: 'p1',
        accessCode: 'TOPSECRET1',
        printer: { accessCode: 'TOPSECRET2' },
        req: { headers: { cookie: 'sid=TOPSECRET3', authorization: 'Bearer TOPSECRET4' } },
        body: { pin: '123456' },
      },
      'hello'
    );
    expect(out).toContain('"jobId":"j1"');
    expect(out).toContain('"printerId":"p1"');
    for (const secret of ['TOPSECRET1', 'TOPSECRET2', 'TOPSECRET3', 'TOPSECRET4', '123456'])
      expect(out).not.toContain(secret);
  });
});
