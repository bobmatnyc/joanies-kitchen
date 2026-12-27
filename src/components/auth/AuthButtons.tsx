'use client';

import {
  ChefHat,
  FolderHeart,
  Heart,
  LogIn,
  LogOut,
  Shield,
  ShoppingCart,
  User,
} from 'lucide-react';
import Link from 'next/link';
import { signOut } from 'next-auth/react';
import { SignInLink } from '@/components/auth/SignInLink';
import { UserAvatar } from '@/components/auth/UserAvatar';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useSessionUser } from '@/lib/use-session-user';

const MENU_ITEM =
  'flex items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground hover:bg-muted transition-colors';

// #22: the signed-in user gets a small account menu with sign-out.
// The first sign-in creates the account, so there is no separate Register button.
export function AuthButtons() {
  const { isLoaded, user } = useSessionUser();

  if (!isLoaded) {
    return (
      <div className="flex items-center gap-2">
        <div className="h-8 w-16 bg-muted animate-pulse rounded-md" />
      </div>
    );
  }

  if (!user) {
    return (
      <SignInLink>
        <Button variant="ghost" size="sm">
          <LogIn className="h-4 w-4 mr-2" />
          Sign In
        </Button>
      </SignInLink>
    );
  }

  // UI hint only; admin pages re-check users.is_admin on the server.
  const isAdmin = user.isAdmin === true;
  const name = user.name ?? null;
  // An empty email string counts as no email, as before.
  const email = user.email || null;
  const label = name ?? email ?? 'Account';

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Account menu"
          // globals.css `button` base rule adds 44px min size and padding;
          // p-0 + relative let the avatar fill the circle (follow-up to #288).
          className="relative flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full border bg-muted p-0"
        >
          <UserAvatar image={user.image ?? null} name={name} email={email} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-1">
        <div className="px-3 py-2 text-xs text-muted-foreground truncate">{label}</div>
        <Link href="/profile/edit" className={MENU_ITEM}>
          <User className="h-4 w-4" /> My Profile
        </Link>
        <Link href="/recipes/upload" className={MENU_ITEM}>
          <ChefHat className="h-4 w-4" /> Share Recipe
        </Link>
        <Link href="/profile/recipes" className={MENU_ITEM}>
          <Heart className="h-4 w-4" /> My Recipes
        </Link>
        <Link href="/profile/collections" className={MENU_ITEM}>
          <FolderHeart className="h-4 w-4" /> My Collections
        </Link>
        <Link href="/favorites" className={MENU_ITEM}>
          <Heart className="h-4 w-4" /> Favorites
        </Link>
        <Link href="/shopping-lists" className={MENU_ITEM}>
          <ShoppingCart className="h-4 w-4" /> My Shopping Lists
        </Link>
        {isAdmin && (
          <Link href="/admin" className={MENU_ITEM}>
            <Shield className="h-4 w-4" /> Admin Dashboard
          </Link>
        )}
        <button
          type="button"
          className={`${MENU_ITEM} w-full`}
          onClick={() => {
            void signOut({ callbackUrl: '/' });
          }}
        >
          <LogOut className="h-4 w-4" /> Sign out
        </button>
      </PopoverContent>
    </Popover>
  );
}
