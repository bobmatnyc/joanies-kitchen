import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { UserProfile } from '@/lib/db/user-discovery-schema';
import { ProfileDisplay } from '../ProfileDisplay';

const PROFILE = {
  username: 'cook',
  display_name: 'Cook',
  created_at: new Date('2026-01-15T12:00:00Z'),
} as unknown as UserProfile;
const STATS = { recipesCreated: 3, publicRecipes: 1, collectionsCreated: 0, publicCollections: 0 };

it('says that administrators can also see recipes that are not public (#354)', () => {
  render(<ProfileDisplay profile={PROFILE} stats={STATS} isOwnProfile />);
  expect(screen.getByText(/waiting for review/)).toHaveTextContent(
    "2 recipes are private or waiting for review. Only you and Joanie's Kitchen administrators can see them."
  );
});
