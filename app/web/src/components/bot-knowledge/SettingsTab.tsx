/**
 * Bot knowledge (M057), Settings (admins only): the on/off switch, "Bots may send pay", "Let TAs use this
 * page" and the official website. Every switch asks first and says what it does; every save sends the
 * settings version that was read, so two admins cannot overwrite each other unseen.
 *
 * A website typed but not saved yet stays in its box while a switch is saved (only a box that still
 * shows the saved address follows a new one). After a switch's question closes, focus goes back to
 * that switch.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type { KnowledgeSettings, KnowledgeSettingsWrite } from '../../lib/bot-knowledge-types';
import { Button, Dialog, Field, GlassPanel, InlineNotice, SectionHeader, Switch, TextField } from '../design';
import { COPY } from './botKnowledgeCopy';
import { isVersionConflict, knowledgeErrorLine } from './botKnowledgeErrors';

const WEBSITE = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(\/[A-Za-z0-9._~/-]*)?$/;

/** The address as the server stores it (scheme and host lower case), or null when it is not a full https address. */
export function normaliseWebsite(raw: string): string | null {
  const text = raw.trim();
  if (text === '' || text.length > 200) return null;
  const m = /^(https:\/\/)([^/]*)(\/.*)?$/i.exec(text);
  if (!m) return null;
  const value = `${m[1].toLowerCase()}${m[2].toLowerCase()}${m[3] ?? ''}`;
  return WEBSITE.test(value) ? value : null;
}

type SwitchName = 'enabled' | 'pay_allowed' | 'ta_access';

const CONFIRM: Record<SwitchName, { on: { title: string; body: string; button: string }; off: { title: string; body: string; button: string } }> = {
  enabled: {
    on: {
      title: 'Switch on Bot knowledge?',
      body: "Christy and Lexy start using live knowledge from their next reply. Check with Legal first: facts written here reach candidates through the bot's AI provider.",
      button: 'Switch on',
    },
    off: {
      title: 'Switch off Bot knowledge?',
      body: 'The bots go back to the job description and built-in facts. Nothing is deleted.',
      button: 'Switch off',
    },
  },
  pay_allowed: {
    on: {
      title: 'Allow pay?',
      body: 'When a candidate asks about pay, the bot sends the live Pay text for that job word for word.',
      button: 'Allow pay',
    },
    off: {
      title: 'Stop sending pay?',
      body: 'The bots stop sending the Pay text. Nothing is deleted.',
      button: 'Stop sending pay',
    },
  },
  ta_access: {
    on: {
      title: 'Let TAs use Bot knowledge?',
      body: 'Interviewers can open this page by its address, add knowledge and make one-job knowledge live. Pay and all-jobs knowledge still need an admin.',
      button: 'Let TAs in',
    },
    off: {
      title: 'Stop TAs using Bot knowledge?',
      body: 'Their drafts stay.',
      button: 'Stop TAs',
    },
  },
};

export interface SettingsTabProps {
  settings: KnowledgeSettings;
  /** The saved settings and a line to announce; the page re-reads the overview. */
  onSaved: (settings: KnowledgeSettings, message: string) => void;
  /** A conflict: the page reads the overview again. */
  onStale: () => void;
}

const SWITCH_ID: Record<SwitchName, string> = {
  enabled: 'bk-switch-enabled',
  pay_allowed: 'bk-switch-pay',
  ta_access: 'bk-switch-ta',
};

export function SettingsTab({ settings, onSaved, onStale }: SettingsTabProps) {
  const [confirm, setConfirm] = useState<{ name: SwitchName; next: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [website, setWebsite] = useState(settings.website ?? '');
  const [websiteError, setWebsiteError] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const savedWebsite = settings.website ?? '';
  const lastSaved = useRef(savedWebsite);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A new saved address replaces the box only while the box still shows the old one: typed text stays.
  useEffect(() => {
    const before = lastSaved.current;
    lastSaved.current = savedWebsite;
    if (before === savedWebsite) return;
    setWebsite((typed) => (typed.trim() === before ? savedWebsite : typed));
  }, [savedWebsite]);

  async function write(change: Partial<Omit<KnowledgeSettingsWrite, 'expected_version'>>, message: string) {
    setBusy(true);
    setError(null);
    try {
      const body: KnowledgeSettingsWrite = {
        enabled: settings.enabled,
        pay_allowed: settings.pay_allowed,
        website: settings.website,
        ta_access: settings.ta_access,
        ...change,
        expected_version: settings.version,
      };
      const res = await api.saveBotKnowledgeSettings(body);
      if (!mountedRef.current) return false;
      onSaved(res.settings, message);
      return true;
    } catch (e) {
      if (!mountedRef.current) return false;
      if (isVersionConflict(e)) {
        setError(COPY.settingsConflict);
        onStale();
      } else if ('website' in change && (e as { body?: { field?: unknown } } | null)?.body?.field === 'website') {
        setWebsiteError(COPY.settingsWebsiteError);
      } else {
        setError(knowledgeErrorLine(e, 'settings'));
      }
      return false;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function confirmSwitch() {
    if (!confirm) return;
    const { name, next } = confirm;
    const words: Record<SwitchName, string> = {
      enabled: next ? 'Bot knowledge is on.' : 'Bot knowledge is off.',
      pay_allowed: next ? 'The bots may send pay.' : 'The bots no longer send pay.',
      ta_access: next ? 'TAs can use this page.' : 'TAs can no longer use this page.',
    };
    await write({ [name]: next }, words[name]);
    if (mountedRef.current) setConfirm(null);
  }

  async function saveWebsite() {
    if (/[?#]/.test(website)) {
      setWebsiteError(COPY.settingsWebsiteQuery);
      return;
    }
    const value = normaliseWebsite(website);
    if (value === null) {
      setWebsiteError(COPY.settingsWebsiteError);
      return;
    }
    setWebsiteError(null);
    if ((await write({ website: value }, 'Website saved.')) && mountedRef.current) setWebsite(value);
  }

  async function clearWebsite() {
    setWebsiteError(null);
    if ((await write({ website: null }, 'Website cleared.')) && mountedRef.current) setWebsite('');
  }

  // Focus goes back to the switch itself when its question closes (Safari and Firefox do not focus a
  // clicked button, so the element that has focus at click time is not a safe guide).
  const ask = (name: SwitchName) => (next: boolean) => {
    openerRef.current = document.getElementById(SWITCH_ID[name]);
    setConfirm({ name, next });
  };
  const text = confirm ? CONFIRM[confirm.name][confirm.next ? 'on' : 'off'] : null;

  return (
    <div className="min-w-0 max-w-3xl space-y-5">
      <InlineNotice tone="warning" role="none">
        {COPY.legalNote}
      </InlineNotice>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      <GlassPanel padding="md" className="space-y-5">
        <SectionHeader level={2} title="Switches" description="Each switch asks before it changes anything." />
        <Switch
          id={SWITCH_ID.enabled}
          checked={settings.enabled}
          onCheckedChange={ask('enabled')}
          disabled={busy}
          label={COPY.settingsOn}
          description="When on, the bots use live knowledge. With nothing live, they answer exactly as before."
        />
        <Switch
          id={SWITCH_ID.pay_allowed}
          checked={settings.pay_allowed}
          onCheckedChange={ask('pay_allowed')}
          disabled={busy}
          label={COPY.settingsPay}
          description="When on, a candidate who asks about pay gets the live Pay text for their job, word for word. The bot never writes a figure itself."
        />
        <Switch
          id={SWITCH_ID.ta_access}
          checked={settings.ta_access}
          onCheckedChange={ask('ta_access')}
          disabled={busy}
          label={COPY.settingsTa}
          description="When on, interviewers can open this page by its address. They make one-job knowledge live; Pay and all-jobs knowledge need an admin."
        />
      </GlassPanel>
      <GlassPanel padding="md" className="space-y-4">
        <SectionHeader level={2} title={COPY.settingsWebsite} description={COPY.settingsWebsiteNote} />
        <form
          className="space-y-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void saveWebsite();
          }}
        >
          <Field label="Website address" hint="Starts with https://" error={websiteError ?? undefined}>
            {({ id, describedBy, invalid }) => (
              <TextField
                id={id}
                type="url"
                inputMode="url"
                autoComplete="off"
                placeholder="https://..."
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                value={website}
                maxLength={200}
                disabled={busy}
                onChange={(e) => {
                  setWebsite(e.target.value);
                  setWebsiteError(null);
                }}
              />
            )}
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" loading={busy} disabled={website.trim() === '' || website.trim() === (settings.website ?? '')}>
              Save
            </Button>
            <Button type="button" variant="secondary" onClick={() => void clearWebsite()} disabled={busy || settings.website === null}>
              Clear
            </Button>
          </div>
        </form>
      </GlassPanel>
      <Dialog
        open={confirm !== null}
        onClose={() => (busy ? undefined : setConfirm(null))}
        idPrefix="bk-settings"
        title={text?.title ?? ''}
        description={text?.body}
        returnFocusRef={openerRef}
        busy={busy}
      >
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void confirmSwitch()} loading={busy}>
            {text?.button ?? 'Confirm'}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
