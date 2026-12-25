/**
 * "Booked by" on the selected appointment: every source in plain words. M063 adds `candidate_whatsapp`
 * (a time the candidate booked with Christy on WhatsApp); before it, an unknown source fell through to
 * "A system deferral", which would have told staff the system chose a time the candidate picked.
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { PhoneAppointmentSource } from '../../../types';
import { PhoneAppointmentDetail } from '../PhoneAppointmentDetail';
import { appointment } from './phoneFixtures';

function bookedBy(source: PhoneAppointmentSource): string {
  render(
    <MemoryRouter>
      <PhoneAppointmentDetail
        appointment={appointment({ source })}
        canWrite={false}
        onReschedule={async () => false}
        onCancel={async () => false}
        today="2026-08-24"
      />
    </MemoryRouter>,
  );
  const label = screen.getByText('Booked by');
  return label.nextElementSibling?.textContent ?? '';
}

describe('Booked by', () => {
  it.each<[PhoneAppointmentSource, string]>([
    ['hr_manual', 'HR, manually'],
    ['candidate_voice', 'The candidate, during a call'],
    ['candidate_whatsapp', 'The candidate, on WhatsApp'],
    ['system_deferral', 'A system deferral'],
  ])('%s reads "%s"', (source, words) => {
    expect(bookedBy(source)).toBe(words);
  });

  it('a WhatsApp booking never reads as the system, nor shows the code', () => {
    const text = bookedBy('candidate_whatsapp');
    expect(text).not.toMatch(/system/i);
    expect(document.body.textContent).not.toContain('candidate_whatsapp');
  });
});
