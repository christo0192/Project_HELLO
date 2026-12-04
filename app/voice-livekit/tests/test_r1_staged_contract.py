"""S02 dark contracts. No engine, clock, outcome or admission activation."""
import dataclasses
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

import r1_content
from r1_context import R1ContextError, validate_roleplay_mode
from r1_linecache import LineCache
from r1_replies import choose_persona, fidelity_pins, session_facts_event, staged_mode_event
from r1_roleplay import FLAG_STAGED_ROLEPLAY, flag_on
from r1_script import line
from r1_stages import LEGACY_TIMING, STAGED_TIMING, STAGES
from r1_staged_content import staged_manifest


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':'))


class DarkContracts(unittest.TestCase):
    def test_fixtures_have_no_secret_scanner_assignments(self):
        import re
        def inspect(value):
            if isinstance(value, dict):
                for name, child in value.items():
                    if re.search(r'key|api|token|secret|client|password|auth|access', name, re.I):
                        self.assertFalse(isinstance(child, str)
                            and re.fullmatch(r'[A-Za-z0-9+/=_-]{20,}', child), name)
                    inspect(child)
            elif isinstance(value, list):
                for child in value:
                    inspect(child)
        fixtures = list(Path(__file__).with_name('fixtures').glob('r1_s0*.json'))
        self.assertTrue(fixtures)
        for fixture in fixtures:
            inspect(json.loads(fixture.read_text()))
        # The slices also touch these API fixtures. Keep their synthetic storage
        # settings scanner-safe without weakening any production configuration.
        api_fixture = Path(__file__).resolve().parents[2] / 'api/src/__tests__/r1-routes.test.ts'
        assignment = re.compile(r'''(?i)["']?[\w.-]*(?:key|api|token|secret|client|password|auth|access)[\w.-]*["']?\s*[:=]\s*["'][A-Za-z0-9+/=_-]{20,}["']''')
        self.assertEqual(assignment.findall(api_fixture.read_text(encoding='utf-8')), [])

    def parse_maps(self, payload_sets, *, persist=False):
        # Execute the real dependency-free API parser, without vitest or a TS build.
        # Node 22+ is already installed by quality.yml before both voice test lists.
        api = Path(__file__).resolve().parents[2] / 'api/src/lib/r1/call-map.ts'
        script = """
            import { parseR1CallMap, persistR1ExpectedMode } from %s;
            let input = '';
            for await (const chunk of process.stdin) input += chunk;
            const results = [];
            for (const payloads of JSON.parse(input)) {
                const rows = payloads.map(payload => ({session_id: 's02', event_type: 'session_facts', payload}));
                if (%s) {
                    const appended = [];
                    try {
                        await persistR1ExpectedMode({read: async () => rows, append: async p => { appended.push(p); }}, 's02');
                        results.push({error: null, appended});
                    } catch (error) { results.push({error: error.message, appended}); }
                } else results.push(parseR1CallMap(rows, 's02'));
            }
            process.stdout.write(JSON.stringify(results));
        """ % (json.dumps(api.as_uri()), json.dumps(persist))
        result = subprocess.run(['node', '--experimental-strip-types', '--input-type=module', '-e', script],
                                input=json.dumps(payload_sets), text=True, capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def staged_payload(self, events=()):
        pins = fidelity_pins(choose_persona({}, seed='s02-golden'), staged=True)
        payload = staged_mode_event(pins)['payload']
        payload['call_map']['events'] = list(events)
        return payload

    def test_api_rejects_missing_mode_and_conflicting_runtime_pins(self):
        initial = self.staged_payload()
        staged_pins = initial['pins']
        legacy_pins = fidelity_pins(choose_persona({}, seed='s02-golden'))
        cases = [[{'pins': staged_pins}],
                 [initial, {'pins': legacy_pins}],
                 [initial, {'pins': {**staged_pins, 'content_sha256': '0' * 64}}],
                 [initial, {'pins': staged_pins}]]
        for parsed in self.parse_maps(cases):
            self.assertEqual((parsed['mode'], parsed['status']), ('staged_v1', 'invalid'))
        # Ordinary historical legacy facts must retain their original interpretation.
        self.assertEqual(self.parse_maps([[{'pins': legacy_pins}]])[0]['status'], 'legacy')

    def test_api_expected_mode_cannot_upgrade_existing_legacy_runtime(self):
        pins = fidelity_pins(choose_persona({}, seed='s02-golden'))
        result = self.parse_maps([[{'pins': pins, 'roleplay_seconds': 700}]], persist=True)[0]
        self.assertEqual(result, {'error': 'r1_mode_conflict', 'appended': []})
        self.assertEqual(self.parse_maps([[]], persist=True)[0], {'error': None,
                         'appended': [{'roleplay_mode': 'staged_v1', 'origin': 'api_context'}]})

    def test_api_rejects_unentered_or_wrong_source_stage(self):
        entry = dict(seq=1, kind='stage_entered', stage_id='discovery', r_sec=0, s_sec=280, turn_index=12)
        parked = dict(seq=2, kind='price_parked', stage_id='discovery', r_sec=10, s_sec=290,
                      turn_index=13, reply_turn_index=None, parking_spoken=False)
        exit_event = dict(entry, seq=3, kind='stage_exited', r_sec=20, s_sec=300, turn_index=14, exit_reason='clock')
        time_entry = dict(entry, seq=4, stage_id='time', r_sec=21, s_sec=301, turn_index=15)
        cases = [[parked], [entry, dict(parked, stage_id='pricing')],
                 [entry, dict(parked, s_sec=279, turn_index=11)],
                 [entry, exit_event, time_entry, dict(parked, seq=5, r_sec=22, s_sec=302, turn_index=16)],
                 [entry, dict(exit_event, r_sec=0, s_sec=279, turn_index=11)]]
        for parsed in self.parse_maps([[self.staged_payload(events)] for events in cases]):
            self.assertEqual(parsed['status'], 'invalid')
        # A late observation of an earlier source turn belongs to that earlier stage.
        events = [entry, exit_event, time_entry, dict(parked, seq=5)]
        self.assertEqual(self.parse_maps([[self.staged_payload(events)]])[0]['status'], 'incomplete')

    def test_api_preserves_progress_across_retried_startup_rows(self):
        entry = dict(seq=1, kind='stage_entered', stage_id='discovery', r_sec=0, s_sec=280, turn_index=12)
        initial, progress = self.staged_payload(), self.staged_payload([entry])
        for rows in ([initial, progress, initial], [progress, initial]):
            self.assertEqual(self.parse_maps([rows])[0]['map']['events'], [entry])
        conflicting = self.staged_payload([dict(entry, turn_index=99)])
        self.assertEqual(self.parse_maps([[progress, conflicting]])[0]['status'], 'invalid')

    def test_api_rejects_behavior_credit_for_unknown_judge_answers(self):
        events = [dict(seq=1, kind='stage_entered', stage_id='discovery', r_sec=0, s_sec=280, turn_index=12),
                  dict(seq=2, kind='answer_classified', stage_id='discovery', r_sec=10, s_sec=290,
                       turn_index=13, family_id='F2', fact_id='time', fit='unknown', source='judge',
                       status='timeout', behavior_applied=True)]
        self.assertEqual(self.parse_maps([[self.staged_payload(events)]])[0]['status'], 'invalid')

    def test_legacy_bytes_frozen_before_implementation(self):
        stored = json.loads(Path(__file__).with_name('fixtures').joinpath('r1_s02_legacy.json').read_text())
        # Reconstruct the original wire names in their original insertion order.
        # Only the on-disk label/whitespace changes; the byte proof is unchanged.
        expected = json.dumps({('cache_key' if name == 'cache_fingerprint' else name): value
                               for name, value in stored.items()})
        for value in (None, '0', 'false', 'off'):
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop('R1_STAGED_ROLEPLAY', None)
                if value is not None:
                    os.environ['R1_STAGED_ROLEPLAY'] = value
                self.assertFalse(flag_on(FLAG_STAGED_ROLEPLAY))
                pins = fidelity_pins(choose_persona({}, seed='s02-golden'), staged=False)
                cache = LineCache(None, voice={'speaker': 'test', 'model': 'test'}, sample_rate=24000)
                actual = {'pins': pins, 'facts': session_facts_event(None, pins, roleplay_seconds=700),
                          'opening': line('L-OPEN'), 'cache_key': cache.key(line('L-OPEN'))}
                # Preserve insertion order too: the persisted JSON wire bytes,
                # not merely equality of parsed objects or sorted keys.
                self.assertEqual(json.dumps(actual), expected)
        # Owner 2026-12-03 (legacy content revision 65) and 2026-12-04 (66, R1_MOCK_CALL_WORDING):
        # the legacy pin moved on purpose; the staged identity below is unchanged.
        self.assertEqual(hashlib.sha256(canonical(r1_content.legacy_manifest()).encode()).hexdigest(),
                         '5c6157e6920d966e56fddc3222e8ae93b1daa1e483b964df5c48499da10bb5f4')

    def test_content_selection_is_explicit_and_environment_independent(self):
        legacy = r1_content.content_identity(False)
        staged = r1_content.content_identity(True)
        self.assertEqual(legacy.revision, 66)
        self.assertEqual(staged.revision, 64)
        self.assertNotEqual(legacy.sha256, staged.sha256)
        self.assertEqual(staged.sha256, hashlib.sha256(canonical(staged_manifest()).encode()).hexdigest())
        # S05 adds the enrolment outcome, condition, confirmation and rescue lines; legacy kept v55
        # until owner 2026-12-03 moved it to v65, and 2026-12-04 to v66 (no staged text changed).
        self.assertEqual(staged.sha256, '40b5c1fd3273b08b0db89171b7ceeead46769bb058cfbf6861e38447ed033e64')
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
            self.assertEqual(r1_content.content_identity(False), legacy)
            self.assertEqual(r1_content.CONTENT_SHA256, legacy.sha256)
        pins = fidelity_pins(choose_persona({}, seed='s02-golden'), staged=True)
        self.assertEqual(pins['content_sha256'], staged.sha256)

    def test_api_pin_and_event_vocabulary_match_worker(self):
        # Cross-language contract without a Python dependency on web sources.
        import re
        from r1_stages import CALL_MAP_EVENT_KINDS
        api = Path(__file__).resolve().parents[2] / 'api/src/lib/r1/call-map.ts'
        source = api.read_text(encoding='utf-8')
        identity = r1_content.content_identity(True)
        self.assertIn(f"STAGED_CONTENT_SHA256 = '{identity.sha256}'", source)
        self.assertIn(f"STAGED_CONTENT_VERSION = '{identity.version}'", source)
        kinds = source.split('R1_CALL_MAP_EVENT_KINDS = [', 1)[1].split('] as const', 1)[0]
        self.assertEqual(tuple(re.findall(r"'([a-z_]+)'", kinds)), CALL_MAP_EVENT_KINDS)

    def test_superseded_dark_pin_is_still_staged_and_fails_closed(self):
        old = '2255c65deed0b9576d53736377b2ea34ff617f862bb3982bbfe9f7b00a06d44b'
        parsed = self.parse_maps([[{'pins': {'content_sha256': old}}]])[0]
        self.assertEqual(parsed['mode'], 'staged_v1')
        self.assertEqual(parsed['status'], 'invalid')

    def test_mode_does_not_invalidate_shared_exact_text_audio_keys(self):
        cache = LineCache(None, voice={'speaker': 'test', 'model': 'test'}, sample_rate=24000)
        original = cache.key(line('L-OPEN'))
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
            r1_content.content_identity(True)
            self.assertEqual(cache.key(line('L-OPEN')), original)

    def test_profiles_are_immutable_and_import_without_engine_or_sdk(self):
        self.assertEqual((LEGACY_TIMING.roleplay_hard_sec, LEGACY_TIMING.residency_sec), (1200, 2160))
        self.assertEqual((STAGED_TIMING.roleplay_hard_sec, STAGED_TIMING.residency_sec), (1500, 2460))
        self.assertEqual([s.family_id for s in STAGES], [None, 'F2', 'F3', 'F1', 'F4', None])
        self.assertEqual([s.latest_exit_r for s in STAGES], [360, 600, 840, 1140, 1440, 1500])
        for profile in (LEGACY_TIMING, STAGED_TIMING):
            self.assertEqual(profile.normal_path_max_sec, profile.cap_ceiling_sec + 15 + 12 + 120 + 15)
            self.assertGreaterEqual(profile.residency_sec, 120 + profile.forced_close_sec + 15 + 90)
        with self.assertRaises(dataclasses.FrozenInstanceError):
            STAGED_TIMING.roleplay_hard_sec = 10
        result = subprocess.run([sys.executable, '-c',
            "import sys; import r1_stages, r1_staged_content; assert 'r1_roleplay' not in sys.modules; assert 'livekit' not in sys.modules"], capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_context_mode_is_fail_closed_and_does_not_mutate_legacy_context(self):
        context = {'attempt_id': 's02', 'attempt': {'content_sha': 'preassigned'}}
        before = canonical(context)
        self.assertEqual(validate_roleplay_mode(context, staged=False), 'legacy')
        self.assertEqual(canonical(context), before)
        for mode, staged in [('staged_v1', False), (None, True), ('future', False), ('legacy', True), (False, False)]:
            with self.subTest(mode=mode, staged=staged), self.assertRaises(R1ContextError):
                validate_roleplay_mode({**context, 'roleplay_mode': mode}, staged=staged)
        self.assertEqual(validate_roleplay_mode({**context, 'roleplay_mode': 'staged_v1'}, staged=True), 'staged_v1')

    def test_startup_envelope_and_optional_final_map_preserve_legacy_keys(self):
        pins = fidelity_pins(choose_persona({}, seed='s02-golden'), staged=True)
        row = staged_mode_event(pins)
        self.assertEqual(row['event_type'], 'session_facts')
        self.assertEqual(row['payload']['roleplay_mode'], 'staged_v1')
        call_map = row['payload']['call_map']
        self.assertFalse(call_map['complete'])
        self.assertEqual(call_map['events'], [])
        final = session_facts_event(None, pins, roleplay_seconds=700, call_map=call_map)
        self.assertEqual(final['payload']['call_map'], call_map)
        # A legacy row comes from legacy pins.  Staged pins with no engine record say staged and
        # incomplete on their own (S06 review), so they are not the legacy baseline.
        legacy_pins = fidelity_pins(choose_persona({}, seed='s02-golden'), staged=False)
        legacy = session_facts_event(None, legacy_pins, roleplay_seconds=700)
        self.assertEqual(set(final['payload']) - set(legacy['payload']), {'roleplay_mode', 'call_map'})
        self.assertNotIn('call_map', legacy['payload'])
        self.assertNotIn('roleplay_mode', legacy['payload'])
        bare_staged = session_facts_event(None, pins, roleplay_seconds=700)
        self.assertEqual(bare_staged['payload']['roleplay_mode'], 'staged_v1')
        self.assertFalse(bare_staged['payload']['call_map']['complete'])

    def test_staged_envelopes_reject_conflicting_identity(self):
        choice = choose_persona({}, seed='s02-golden')
        legacy, staged = fidelity_pins(choice), fidelity_pins(choice, staged=True)
        call_map = staged_mode_event(staged)['payload']['call_map']
        with self.assertRaises(ValueError):
            staged_mode_event(legacy)
        for pins, snapshot in [(legacy, call_map), (staged, {**call_map, 'mode': 'legacy'}),
                               (staged, {**call_map, 'content_version': legacy['content_version']}),
                               (staged, {**call_map, 'schema': 2})]:
            with self.subTest(pins=pins, snapshot=snapshot), self.assertRaises(ValueError):
                session_facts_event(None, pins, roleplay_seconds=700, call_map=snapshot)


if __name__ == '__main__':
    unittest.main()
