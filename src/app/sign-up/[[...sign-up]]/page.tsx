import { redirect } from 'next/navigation';

// #22: the first Google sign-in creates the account, so /sign-up is an alias. /sign-in
// states whether registration is open.
export default function SignUpPage() {
  redirect('/sign-in');
}
