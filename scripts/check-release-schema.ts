/** Build step: a production build stops when a migration is missing. See `lib/release-checks.ts`. */
import { checkReleaseSchema } from './lib/release-checks';

checkReleaseSchema(process.env.VERCEL_ENV).then((code) => process.exit(code));
