import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

describe('M036 API scoring environment placement', () => {
  it('declares the literal readers once in the API contract with documented OFF defaults', () => {
    const schema = JSON.parse(read('../../../../config/environment.schema.json'));
    const example = read('../../.env.example');
    const reader = read('../lib/scorecards/phone-policy.ts');
    for (const flag of ['PHONE_M036_BUNDLE', 'PHONE_SCORE_STT_AWARE']) {
      expect(schema.components.api.variables[flag]).toEqual({ requiredInProduction: false, secret: false });
      expect(example.match(new RegExp(`^${flag}=off$`, 'gm'))).toHaveLength(1);
      expect(reader).toContain(`process.env.${flag}`);
      expect(read('../../fly.toml')).not.toMatch(new RegExp(`\\b${flag}\\s*=`));
      expect(read('../../../web/.env.example')).not.toContain(flag);
      expect(read('../../../voice-livekit/fly.toml')).not.toContain(flag);
    }
  });

  it('keeps the API-only child out of both voice worker contracts and manifests', () => {
    const schema = JSON.parse(read('../../../../config/environment.schema.json'));
    expect(schema.components['voice-livekit'].variables).not.toHaveProperty('PHONE_SCORE_STT_AWARE');
    expect(schema.components.web.variables).not.toHaveProperty('PHONE_SCORE_STT_AWARE');
    for (const relative of ['../../../voice-livekit/.env.example',
      '../../../voice-livekit/fly.phone.toml', '../../../voice-livekit/fly.toml']) {
      expect(read(relative)).not.toContain('PHONE_SCORE_STT_AWARE');
    }
  });
});
