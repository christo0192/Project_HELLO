/**
 * Navigation primitives tests (integration lane).
 *
 * - SkipLink: sr-only until focused, targets #main-content
 * - NavLinkItem: link, icon, active state (aria-current) + onNavigate
 * - NavGroup: labelled group for sectioned navigation
 * - Brand: logo plate + wordmark, never inverted
 * - IntegrationIcon (Ashby Live Jobs): same SVG contract as its siblings
 *   (Layout.test.tsx covers where the link sits and who sees it)
 */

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
  it('renders the IK logo on a neutral plate with the HIKU wordmark', () => {
    render(<Brand />);
    const img = document.querySelector('img[src="/ik-logo.png"]');
    expect(img).toBeInTheDocument();
    expect(img?.getAttribute('class')).not.toMatch(/invert/i);
    expect(screen.getByText('HIKU')).toBeInTheDocument();
    expect(screen.getByText('Recruiting workspace')).toBeInTheDocument();
  });

  it('gives the logo its own white plate, not a surface token', () => {
    render(<Brand />);
    const img = document.querySelector('img[src="/ik-logo.png"]');
    expect(img?.parentElement).toHaveClass('bg-plate');
  });

  it('in the sidebar, at 1024px and wider, is the smaller plate and wordmark alone (sidebar B)', () => {
    render(<Brand sidebar />);
    const plate = document.querySelector('img[src="/ik-logo.png"]')!.parentElement!;
    expect(plate).toHaveClass('h-9', 'w-9', 'lg:h-[30px]', 'lg:w-[30px]');
    // The scope line stays on a phone and goes on a wide screen.
    expect(screen.getByText('Recruiting workspace')).toHaveClass('lg:hidden');
  });

  it('on the public pages is as it always was', () => {
    render(<Brand />);
    const plate = document.querySelector('img[src="/ik-logo.png"]')!.parentElement!;
    expect(plate.className).not.toMatch(/lg:/);
    expect(screen.getByText('Recruiting workspace').className).not.toMatch(/lg:hidden/);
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
