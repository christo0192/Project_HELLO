import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

// M036 S11: the master has ONE API reader (phone-bundle.ts); the children are
// read literally at the scoring boundary (phone-policy.ts).
const READER: Record<string, string> = {
  PHONE_M036_BUNDLE: '../lib/scorecards/phone-bundle.ts',
  PHONE_SCORE_STT_AWARE: '../lib/scorecards/phone-policy.ts',
  PHONE_DATED_ROLE_FACTS: '../lib/scorecards/phone-policy.ts',
  PHONE_SCORE_CARRIED_ANSWERS: '../lib/scorecards/phone-policy.ts',
};

describe('M036 API scoring environment placement', () => {
  it('declares the literal readers once in the API contract with documented OFF defaults', () => {
    const schema = JSON.parse(read('../../../../config/environment.schema.json'));
    const example = read('../../.env.example');
    for (const [flag, reader] of Object.entries(READER)) {
      expect(schema.components.api.variables[flag]).toEqual({ requiredInProduction: false, secret: false });
      expect(example.match(new RegExp(`^${flag}=off$`, 'gm'))).toHaveLength(1);
      expect(read(reader)).toContain(`process.env.${flag}`);
      expect(read('../../fly.toml')).not.toMatch(new RegExp(`\\b${flag}\\s*=`));
      expect(read('../../../web/.env.example')).not.toContain(flag);
      expect(read('../../../voice-livekit/fly.toml')).not.toContain(flag);
    }
  });

  it('reads the master in exactly one API module', () => {
    expect(read('../lib/scorecards/phone-policy.ts')).not.toContain('process.env.PHONE_M036_BUNDLE');
    expect(read('../lib/scorecards/phone-bundle.ts').match(/process\.env\.PHONE_M036_BUNDLE/g)).toHaveLength(1);
  });

  it('keeps the API-only child out of both voice worker contracts and manifests', () => {
    const schema = JSON.parse(read('../../../../config/environment.schema.json'));
    for (const flag of ['PHONE_SCORE_STT_AWARE', 'PHONE_SCORE_CARRIED_ANSWERS']) {
      expect(schema.components['voice-livekit'].variables).not.toHaveProperty(flag);
      expect(schema.components.web.variables).not.toHaveProperty(flag);
      for (const relative of ['../../../voice-livekit/.env.example',
        '../../../voice-livekit/fly.phone.toml', '../../../voice-livekit/fly.toml']) {
        expect(read(relative)).not.toContain(flag);
      }
    }
  });

  it('declares the paired date policy in BOTH apps, OFF in both, never in the browser manifest', () => {
    const schema = JSON.parse(read('../../../../config/environment.schema.json'));
    for (const component of ['api', 'voice-livekit']) {
      expect(schema.components[component].variables.PHONE_DATED_ROLE_FACTS)
        .toEqual({ requiredInProduction: false, secret: false });
    }
    expect(read('../../../voice-livekit/.env.example').match(/^PHONE_DATED_ROLE_FACTS=off$/gm)).toHaveLength(1);
    expect(read('../../../voice-livekit/fly.phone.toml').match(/^ {2}PHONE_DATED_ROLE_FACTS = "off"$/gm)).toHaveLength(1);
    expect(read('../../../voice-livekit/fly.toml')).not.toContain('PHONE_DATED_ROLE_FACTS');
  });
});
