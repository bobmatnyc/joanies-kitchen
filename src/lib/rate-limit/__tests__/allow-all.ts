/**
 * Stand-in for `@/lib/rate-limit/member-limits` in tests of other behaviour:
 * every write is allowed and nothing is counted. The limits have their own tests
 * (`member-limits.test.ts`, `member-writes-limits.test.ts`).
 */

export class MemberLimitError extends Error {}
export const isAdminMember = async () => false;
export const memberLimitRefusal = async () => null;
export const assertMemberLimit = async () => undefined;
export const reserveMemberUsage = async () => ({ refusal: null, release: async () => undefined });
