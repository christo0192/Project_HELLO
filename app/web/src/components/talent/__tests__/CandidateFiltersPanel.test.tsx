/**
 * The Candidates Filters button and panel (owner-approved picture "Filter A", 2026-12-10): one pop-up
 * that holds what the chip rows held. The pop-up contract is the app's (`useModal`): focus in on open,
 * back to the button on close, Escape, a Tab trap; and an outside press closes it. On a wide screen it is
 * a popover in the page (no scroll lock, height from its real top edge); below 640px a bottom sheet.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CandidateFiltersButton, MIN_ROOM, type FilterGroup, type FilterOption } from '../CandidateFiltersPanel';

const opt = (key: string, count: number): FilterOption => ({ key, label: key[0]!.toUpperCase() + key.slice(1), count, tone: 'moving' });

function group(id: string, label: string, keys: string[], selected: string[] = [], onToggle: (key: string) => void = vi.fn()): FilterGroup {
  return { id, label, options: keys.map((key, i) => opt(key, i + 1)), selected, onToggle };
}

function Harness({
  activeCount = 0,
  onToggle = vi.fn(),
  onClearAll = vi.fn(),
  intake = true,
  ready,
}: {
  activeCount?: number;
  onToggle?: (key: string) => void;
  onClearAll?: () => void;
  intake?: boolean;
  /** The "Ready" group's options, when a test changes them. */
  ready?: FilterOption[];
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const toggle = (key: string) => {
    onToggle(key);
    setSelected((was) => (was.includes(key) ? was.filter((k) => k !== key) : [...was, key]));
  };
  const readyGroup = ready
    ? { id: 'ready', label: 'Ready', options: ready, selected, onToggle: toggle }
    : group('ready', 'Ready', ['screened'], selected, toggle);
  return (
    <div>
      <p>
        <button type="button">Outside</button>
      </p>
      <div ref={rowRef} style={{ position: 'relative' }}>
        <CandidateFiltersButton
          rowRef={rowRef}
          activeCount={activeCount}
          onClearAll={onClearAll}
          // "Status": the groups, and a nested sub-group (Disconnected's reasons on the page).
          status={{ group: group('status', 'Status', ['new', 'queued'], selected, toggle), subs: readyGroup }}
          recommendation={group('recommendation', 'AI recommendation', ['advance', 'hold', 'reject'])}
          assessedTotal={6}
          intake={intake ? group('intake', 'Intake', ['resume_parsing']) : null}
          resume={null}
        />
      </div>
    </div>
  );
}

const button = () => screen.getByRole('button', { name: /^Filters/ });
const dialog = () => screen.getByRole('dialog', { name: 'Filters' });

/** A matchMedia whose answer a test can flip, with its change listeners. */
function stubMedia(matches: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches,
    media: '(max-width: 639.98px)',
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  };
  vi.stubGlobal('matchMedia', vi.fn(() => query));
  return {
    flip(next: boolean) {
      query.matches = next;
      act(() => listeners.forEach((fn) => fn()));
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.style.overflow = '';
});

describe('CandidateFiltersButton', () => {
  it('names its count: "Filters, 2 active", and plain "Filters" with none', () => {
    const { rerender } = render(<Harness activeCount={2} />);
    expect(button()).toHaveAccessibleName('Filters, 2 active');
    expect(document.querySelector('[data-filters-count]')?.textContent).toBe('2');
    rerender(<Harness activeCount={0} />);
    expect(button()).toHaveAccessibleName('Filters');
    expect(document.querySelector('[data-filters-count]')).toBeNull();
  });

  it('says it controls a closed pop-up, then an open one', () => {
    render(<Harness />);
    expect(button()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button());
    expect(button()).toHaveAttribute('aria-expanded', 'true');
    expect(button()).toHaveAttribute('aria-controls', dialog().id);
  });

  it('renders each group under its heading, every option a checkbox named by its label, its count the description', () => {
    render(<Harness />);
    fireEvent.click(button());
    const stage = screen.getByRole('group', { name: 'Status' });
    expect(within(stage).getByRole('group', { name: 'Ready' })).toBeInTheDocument();
    const fresh = within(stage).getByRole('checkbox', { name: 'New' });
    expect(fresh).not.toBeChecked();
    expect(fresh).toHaveAccessibleDescription('1 candidate');
    expect(within(stage).getByRole('checkbox', { name: 'Queued' })).toHaveAccessibleDescription('2 candidates');
    // The figure is still on screen beside the word.
    expect(stage.querySelector('[data-option-count="queued"]')?.textContent).toBe('2');
    const rec = screen.getByRole('group', { name: 'AI recommendation' });
    expect(within(rec).getAllByRole('checkbox')).toHaveLength(3);
    expect(within(rec).getByText('Of 6 with a recommendation.')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Intake' })).toBeInTheDocument();
  });

  it('gives every option row a 44px target on a touch screen', () => {
    render(<Harness />);
    fireEvent.click(button());
    const rows = dialog().querySelectorAll('[data-option-row]');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.className).toContain('[@media(pointer:coarse)]:min-h-11');
  });

  it('applies a tick at once, with the panel still open', () => {
    const onToggle = vi.fn();
    render(<Harness onToggle={onToggle} />);
    fireEvent.click(button());
    fireEvent.click(screen.getByRole('checkbox', { name: 'New' }));
    expect(onToggle).toHaveBeenCalledWith('new');
    expect(screen.getByRole('checkbox', { name: 'New' })).toBeChecked();
    expect(dialog()).toBeInTheDocument();
  });

  it('keeps an option that stops being offered while the panel is open, at its place, until it closes', () => {
    const { rerender } = render(<Harness ready={[opt('screened', 3), opt('wrong_number', 0)]} />);
    fireEvent.click(button());
    screen.getByRole('checkbox', { name: 'Wrong_number' }).focus();
    // The page stops offering it (a zero-count phone outcome just unticked).
    rerender(<Harness ready={[opt('screened', 3)]} />);
    expect(screen.getByRole('checkbox', { name: 'Wrong_number' })).toHaveFocus();
    expect(dialog().querySelector('[data-option-count="wrong_number"]')?.textContent).toBe('0');
    expect(
      Array.from(screen.getByRole('group', { name: 'Ready' }).querySelectorAll('[data-filter-option]')).map((el) =>
        el.getAttribute('data-filter-option'),
      ),
    ).toEqual(['screened', 'wrong_number']);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Done' }));
    fireEvent.click(button());
    expect(screen.queryByRole('checkbox', { name: 'Wrong_number' })).toBeNull();
  });

  it('leaves out a group the data does not carry', () => {
    render(<Harness intake={false} />);
    fireEvent.click(button());
    expect(screen.queryByRole('group', { name: 'Intake' })).toBeNull();
  });

  it('"Clear all filters in this panel" clears; Done only closes and returns focus to the button', () => {
    const onClearAll = vi.fn();
    render(<Harness onClearAll={onClearAll} />);
    fireEvent.click(button());
    const clear = within(dialog()).getByRole('button', { name: 'Clear all filters in this panel' });
    expect(clear).toHaveTextContent('Clear all');
    fireEvent.click(clear);
    expect(onClearAll).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(button()).toHaveFocus();
  });

  it('from the keyboard: focus moves in on open, Escape closes and returns focus', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    button().focus();
    await user.keyboard('{Enter}');
    expect(dialog().contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(button()).toHaveFocus();
  });

  it('keeps Tab inside the panel', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    fireEvent.click(button());
    const panel = dialog();
    for (let i = 0; i < 12; i += 1) {
      await user.tab();
      expect(panel.contains(document.activeElement)).toBe(true);
    }
  });

  it('closes on an outside press', () => {
    render(<Harness />);
    fireEvent.click(button());
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
  });
});

describe('the popover in the page', () => {
  /** Lays the popover out: its top edge on screen, the button's place in the row, the widths. */
  function layout(panel: HTMLElement, { top, buttonLeft = 0, rowWidth = 1000, panelWidth = 600 }: { top: number; buttonLeft?: number; rowWidth?: number; panelWidth?: number }) {
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ top, left: 0, right: 0, bottom: 0, width: panelWidth, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect);
    Object.defineProperty(panel, 'offsetWidth', { configurable: true, value: panelWidth });
    Object.defineProperty(button(), 'offsetLeft', { configurable: true, value: buttonLeft });
    Object.defineProperty(panel.parentElement!, 'clientWidth', { configurable: true, value: rowWidth });
  }

  it('does not lock the page scroll', () => {
    render(<Harness />);
    fireEvent.click(button());
    expect(document.body.style.overflow).toBe('');
  });

  it('caps its height at what is left of the window below its real top edge, and follows the page as it scrolls', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(640);
    render(<Harness />);
    fireEvent.click(button());
    const panel = dialog();
    layout(panel, { top: 250 });
    act(() => {
      document.dispatchEvent(new Event('scroll'));
    });
    // 640 - 250 - 16 = 374.
    expect(panel.style.maxHeight).toBe('374px');
    layout(panel, { top: 120 });
    act(() => {
      document.body.dispatchEvent(new Event('scroll'));
    });
    expect(panel.style.maxHeight).toBe('504px');
  });

  it('reads the drawn scale: element pixels are screen pixels over --app-zoom', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(640);
    render(<Harness />);
    fireEvent.click(button());
    const panel = dialog();
    panel.style.setProperty('--app-zoom', '0.8');
    layout(panel, { top: 240 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    // (640 - 240 - 16) / 0.8 = 480.
    expect(panel.style.maxHeight).toBe('480px');
  });

  it('opened with too little room below it, scrolls the Filters button to the top, never below the least height', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(640);
    const into = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 560, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 560, toJSON: () => ({}) } as DOMRect);
    const had = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = into;
    try {
      render(<Harness />);
      fireEvent.click(button());
      // Here the window does not really move (jsdom), so the panel keeps the least height.
      expect(dialog().style.maxHeight).toBe(`${MIN_ROOM}px`);
      expect(into).toHaveBeenCalledTimes(1);
      expect(into).toHaveBeenCalledWith({ block: 'start' });
      expect(into.mock.contexts[0]).toBe(button());
    } finally {
      HTMLElement.prototype.scrollIntoView = had;
    }
  });

  it('keeps under the button and inside the row when the window is resized', () => {
    render(<Harness />);
    fireEvent.click(button());
    const panel = dialog();
    layout(panel, { top: 100, buttonLeft: 300, rowWidth: 1000, panelWidth: 600 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(panel.style.left).toBe('300px');
    layout(panel, { top: 100, buttonLeft: 300, rowWidth: 700, panelWidth: 600 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(panel.style.left).toBe('100px');
  });

  it('closes when the window crosses into phone width while open', () => {
    const media = stubMedia(false);
    render(<Harness />);
    fireEvent.click(button());
    expect(dialog()).toHaveAttribute('data-filters-panel', 'popover');
    media.flip(true);
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(button()).toHaveFocus();
  });
});

describe('the bottom sheet (phone width)', () => {
  let navigate: NavigateFunction = () => {};
  function NavigateProbe() {
    navigate = useNavigate();
    return null;
  }
  function renderSheet() {
    return render(
      <MemoryRouter initialEntries={['/candidates']}>
        <NavigateProbe />
        <Routes>
          <Route path="/candidates" element={<main data-testid="page"><Harness /></main>} />
          <Route path="/elsewhere" element={<p>Elsewhere</p>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('is portalled to <body> in the candidate colour scope, modal, and locks the page', () => {
    stubMedia(true);
    renderSheet();
    fireEvent.click(button());
    const sheet = dialog();
    expect(sheet).toHaveAttribute('data-filters-panel', 'sheet');
    expect(sheet).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('page').contains(sheet)).toBe(false);
    expect(sheet.closest('.candidate-scope')?.parentElement).toBe(document.body);
    expect(document.body.style.overflow).toBe('hidden');
    // Its rows are a touch screen's size.
    const rows = sheet.querySelectorAll('[data-option-row]');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.className).toContain('min-h-11');
  });

  it('a press on the backdrop closes it, focus goes back to the button, the page unlocks', () => {
    stubMedia(true);
    renderSheet();
    fireEvent.click(button());
    const backdrop = document.querySelector('[data-filters-backdrop]')!;
    // No focus change on the press itself.
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    backdrop.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    fireEvent.pointerDown(backdrop);
    expect(dialog()).toBeInTheDocument();
    fireEvent.click(backdrop);
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(button()).toHaveFocus();
    expect(document.body.style.overflow).toBe('');
  });

  it('unlocks the page when it unmounts and when the route changes under it', () => {
    stubMedia(true);
    const first = renderSheet();
    fireEvent.click(button());
    expect(document.body.style.overflow).toBe('hidden');
    first.unmount();
    expect(document.body.style.overflow).toBe('');

    renderSheet();
    fireEvent.click(button());
    expect(document.body.style.overflow).toBe('hidden');
    act(() => {
      void navigate('/elsewhere');
    });
    expect(screen.getByText('Elsewhere')).toBeInTheDocument();
    expect(document.querySelector('[data-filters-backdrop]')).toBeNull();
    expect(document.body.style.overflow).toBe('');
  });

  it('closes when the window widens past phone width while open', () => {
    const media = stubMedia(true);
    renderSheet();
    fireEvent.click(button());
    media.flip(false);
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(document.body.style.overflow).toBe('');
  });
});
