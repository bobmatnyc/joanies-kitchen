/** /privacy and /terms render their required sections and the support contact. */
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PrivacyPage from '@/app/privacy/page';
import TermsPage from '@/app/terms/page';

afterEach(() => vi.unstubAllEnvs());

describe('PrivacyPage', () => {
  it('renders the effective date, required sections and the issues-page fallback contact', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPPORT_EMAIL', '');
    render(<PrivacyPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeInTheDocument();
    expect(screen.getByText(/Effective date: December 27, 2026/)).toBeInTheDocument();
    for (const name of [
      'Information from Google sign-in',
      'Content you create',
      'Cookies and browser storage',
      'Service providers',
      'Your choices: access, export and deletion',
      'Children',
      'Changes to this policy',
    ]) {
      expect(screen.getByRole('heading', { level: 2, name })).toBeInTheDocument();
    }
    const contacts = screen.getAllByRole('link', { name: 'support@1mc.io' });
    expect(contacts[0]).toHaveAttribute('href', 'mailto:support@1mc.io');
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms'
    );
  });

  // Google API Services User Data Policy: Limited Use disclosure in the sign-in section.
  it('states the Google Limited Use disclosure and links the policy', () => {
    render(<PrivacyPage />);
    const heading = screen.getByRole('heading', {
      level: 2,
      name: 'Information from Google sign-in',
    });
    const text = heading.parentElement?.textContent ?? '';
    expect(text).toContain(
      "Joanie's Kitchen's use and transfer to any other app of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements."
    );
    const link = screen.getByRole('link', { name: 'Google API Services User Data Policy' });
    expect(link).toHaveAttribute(
      'href',
      'https://developers.google.com/terms/api-services-user-data-policy'
    );
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('states that administrators can view private recipes', () => {
    render(<PrivacyPage />);
    expect(
      screen.getByText("Joanie's Kitchen administrators can view recipes you mark as private.")
    ).toBeVisible();
  });

  // jk-T0s: the purge deletes `cook_substitutions`, approved rows included.
  it.each([
    [/^recipes you create or import/, 'ingredient substitutions you suggest;'],
    [
      /always deleted\.$/,
      "your private recipes, uploaded images, the ingredient substitutions you suggested, and your comments and ratings on other people's recipes are always deleted.",
    ],
  ])('names substitution suggestions in the list with %s', (anchor, item) => {
    render(<PrivacyPage />);
    const list = screen.getByText(anchor, { selector: 'li' }).closest('ul');
    expect([...(list?.children ?? [])].map((li) => li.textContent)).toContain(item);
  });

  // #104: the Retention section describes the daily purge job.
  it('describes the daily purge in Retention', () => {
    render(<PrivacyPage />);
    const heading = screen.getByRole('heading', { level: 2, name: 'Retention' });
    const text = heading.parentElement?.textContent ?? '';
    expect(text).not.toContain('no automatic deletion schedule');
    expect(text).toContain('runs once a day');
    expect(text).toContain('30-day grace period');
  });

  it('commits to 30 days and states self-serve export and deletion', () => {
    render(<PrivacyPage />);
    const heading = screen.getByRole('heading', {
      level: 2,
      name: 'Your choices: access, export and deletion',
    });
    const text = heading.parentElement?.textContent ?? '';
    expect(text).toContain('within 30 days');
    expect(text).toContain('30-day grace period');
    // #58: D46 self-serve wording
    expect(text).toContain('you can export your data and delete your account yourself');
    expect(text).toContain('account settings');
    expect(text.toLowerCase()).not.toContain('coming soon');
    expect(text).not.toContain('not available yet');
    expect(text).toContain('deleted user');
  });

  it('links a mailto contact when NEXT_PUBLIC_SUPPORT_EMAIL is set', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPPORT_EMAIL', 'help@example.test');
    render(<PrivacyPage />);
    const links = screen.getAllByRole('link', { name: 'help@example.test' });
    expect(links[0]).toHaveAttribute('href', 'mailto:help@example.test');
  });
});

describe('TermsPage', () => {
  it('renders the required sections and links the privacy policy', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPPORT_EMAIL', '');
    render(<TermsPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Terms of Service' })).toBeInTheDocument();
    for (const name of [
      'The service',
      'Accounts',
      'Your content',
      'Recipes from other sources',
      'Acceptable use',
      'Suspension',
      'Limitation of liability',
      'Changes to these terms',
      'Contact',
    ]) {
      expect(screen.getByRole('heading', { level: 2, name })).toBeInTheDocument();
    }
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy'
    );
  });

  it('commits to 7-day report review and lists the moderation actions', () => {
    render(<TermsPage />);
    const heading = screen.getByRole('heading', { level: 2, name: 'Reports and moderation' });
    const text = heading.parentElement?.textContent ?? '';
    expect(text).toContain('within 7 days');
    expect(text).toMatch(/hide/);
    expect(text).toMatch(/remove/);
    expect(text).toMatch(/suspend the account/);
  });
});
