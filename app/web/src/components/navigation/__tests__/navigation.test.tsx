/**
 * Navigation primitives tests (integration lane).
 *
 * - SkipLink: sr-only until focused, targets #main-content
 * - NavLinkItem: link, icon, active state (aria-current) + onNavigate
 * - NavGroup: labelled group for sectioned navigation
 * - Brand: the HIKU logo, drawn inline
 * - IntegrationIcon (Ashby Live Jobs): same SVG contract as its siblings
 *   (Layout.test.tsx covers where the link sits and who sees it)
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';
import { Brand, NavGroup, NavLinkItem, SkipLink } from '../index';
import { DashboardIcon, IntegrationIcon, ShieldIcon } from '../icons';

describe('SkipLink', () => {
  it('targets #main-content and is sr-only until focused', () => {
    render(<SkipLink />);
    const link = screen.getByRole('link', { name: 'Skip to main content' });
    expect(link).toHaveAttribute('href', '#main-content');
    expect(link.className).toContain('sr-only');
    expect(link.className).toContain('focus:not-sr-only');
  });
});

describe('Brand', () => {
  const logo = () => screen.getByRole('img', { name: 'HIKU' });

  it('draws the HIKU logo inline, with the scope line', () => {
    const { container } = render(<Brand />);
    expect(logo().tagName.toLowerCase()).toBe('svg');
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('Recruiting workspace')).toBeInTheDocument();
  });

  it('paints the letters in the text colour and only the bolt in terracotta', () => {
    render(<Brand />);
    const [h, bolt, iku] = [...logo().querySelectorAll('path')];
    expect(h).toHaveAttribute('fill', 'currentColor');
    expect(iku).toHaveAttribute('fill', 'currentColor');
    expect(bolt).toHaveClass('fill-voice-mark');
    // On the wrapper, not the svg, so a forced-colours theme can repaint it.
    expect(logo().parentElement).toHaveClass('text-ink');
    expect(logo().getAttribute('class')).not.toMatch(/text-/);
  });

  it('in the sidebar, at 1024px and wider, stands alone', () => {
    render(<Brand sidebar />);
    expect(screen.getByText('Recruiting workspace')).toHaveClass('lg:hidden');
  });

  it('in the mobile top bar has no scope line', () => {
    render(<Brand compact />);
    expect(logo()).toBeInTheDocument();
    expect(screen.queryByText('Recruiting workspace')).toBeNull();
  });

  it('uses the same H and bolt as the browser tab icon', () => {
    render(<Brand />);
    const favicon = readFileSync(resolve(__dirname, '../../../../public/favicon.svg'), 'utf8');
    const [h, bolt] = [...logo().querySelectorAll('path')];
    expect(favicon).toContain(h.getAttribute('d'));
    expect(favicon).toContain(bolt.getAttribute('d'));
  });
});

describe('NavGroup', () => {
  it('renders a labelled group', () => {
    render(
      <NavGroup label="Operations">
        <span>child</span>
      </NavGroup>,
    );
    const group = screen.getByRole('group', { name: 'Operations' });
    expect(group).toContainElement(screen.getByText('child'));
  });
});

describe('NavLinkItem', () => {
  function renderItem(path = '/dashboard') {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <nav>
          <NavLinkItem
            to="/dashboard"
            label="Dashboard"
            end
            icon={<DashboardIcon className="h-4 w-4" />}
          />
          <NavLinkItem to="/candidates" label="Candidates" icon={<DashboardIcon className="h-4 w-4" />} />
        </nav>
      </MemoryRouter>,
    );
  }

  it('renders a link with its label and icon', () => {
    renderItem();
    const link = screen.getByRole('link', { name: 'Dashboard' });
    expect(link).toHaveAttribute('href', '/dashboard');
    expect(link.querySelector('svg')).toBeInTheDocument();
  });

  it('marks the active route with aria-current="page"', () => {
    renderItem();
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: 'Candidates' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  // Sidebar B "Pill", the owner's pick (2026-12-10): a fully rounded pill for the current page, paper
  // text and icon on it, and a faint tint pill on hover. At every width, so the drawer and the sidebar agree.
  // Theme Option B (owner, 2026-12-13) fills it with the terracotta accent, white words as pictured.
  it('draws the current page as an accent pill with paper text and icon, and the rest flat', () => {
    renderItem();
    const active = screen.getByRole('link', { name: 'Dashboard' });
    expect(active).toHaveClass('rounded-full', 'bg-info', 'text-surface');
    expect(active).not.toHaveClass('bg-ink');
    expect(active).not.toHaveClass('bg-surface', 'border-[var(--control)]');
    expect(active.querySelector('span[aria-hidden="true"]')).toHaveClass('text-surface');
    const other = screen.getByRole('link', { name: 'Candidates' });
    expect(other).toHaveClass('rounded-full', 'border-transparent', 'hover:bg-ink/[0.06]');
    expect(other).not.toHaveClass('bg-ink');
    expect(other).not.toHaveClass('bg-info');
  });

  it('keeps one box size for both states, so the current page moves nothing when it changes', () => {
    renderItem();
    for (const name of ['Dashboard', 'Candidates']) {
      const link = screen.getByRole('link', { name });
      expect(link, name).toHaveClass('h-8', 'border', 'border-transparent', 'px-2.5', 'lg:h-[30px]', 'lg:px-[11px]');
    }
  });

  // The rings stay ink: they sit on the desk, where the terracotta accent is 2.59:1 and ink 13.81:1.
  it('rings the current page outside the pill, set off by a desk gap that is 2px as drawn at 0.8', () => {
    renderItem();
    const pill = screen.getByRole('link', { name: 'Dashboard' });
    expect(pill).toHaveClass(
      'focus-visible:ring-2',
      'focus-visible:ring-ink',
      'focus-visible:ring-offset-2',
      'focus-visible:ring-offset-surface-tertiary',
      // 2.5px of gap is 2 on screen where the app is drawn at 80%.
      'lg:focus-visible:ring-offset-[2.5px]',
    );
    expect(pill).not.toHaveClass('focus-visible:ring-inset');
  });

  it('rings a plain row inside itself, with no gap, so the ring never lands on the pill beside it', () => {
    renderItem();
    const plain = screen.getByRole('link', { name: 'Candidates' });
    expect(plain).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-ink', 'focus-visible:ring-inset', 'focus-visible:ring-offset-0');
    expect(plain).not.toHaveClass('focus-visible:ring-offset-2');
  });

  it('invokes onNavigate when clicked', async () => {
    const onNavigate = vi.fn();
    render(
      <MemoryRouter>
        <NavLinkItem
          to="/candidates"
          label="Candidates"
          icon={<DashboardIcon className="h-4 w-4" />}
          onNavigate={onNavigate}
        />
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole('link', { name: 'Candidates' }));
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});

describe('IntegrationIcon', () => {
  /** The presentational attributes every icon in the set shares. */
  const CONTRACT = [
    'viewBox',
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'aria-hidden',
    'focusable',
  ] as const;

  it('follows the icon set conventions exactly, attribute for attribute', () => {
    const { container } = render(
      <>
        <IntegrationIcon className="h-4 w-4" />
        <ShieldIcon className="h-4 w-4" />
      </>,
    );
    const [integration, shield] = Array.from(container.querySelectorAll('svg'));
    for (const attr of CONTRACT) {
      expect(integration.getAttribute(attr), attr).toBe(shield.getAttribute(attr));
    }
    // And the values themselves, so the comparison cannot pass by both
    // icons drifting together.
    expect(integration).toHaveAttribute('viewBox', '0 0 24 24');
    expect(integration).toHaveAttribute('stroke', 'currentColor');
    expect(integration).toHaveAttribute('stroke-width', '2');
    expect(integration).toHaveAttribute('aria-hidden', 'true');
    expect(integration).toHaveAttribute('class', 'h-4 w-4');
  });

  it('draws linked nodes: three nodes and two connectors', () => {
    const { container } = render(<IntegrationIcon />);
    expect(container.querySelectorAll('circle')).toHaveLength(3);
    expect(container.querySelectorAll('path')).toHaveLength(2);
  });
});
