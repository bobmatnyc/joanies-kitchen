import { redirect } from 'next/navigation';

// #22: kept for old links. /sign-in states whether registration is open or closed.
export default function RegistrationClosedPage() {
  redirect('/sign-in');
}
