import { isServiceAccount, roleGrants, roleToAuthorization } from '@wxyc/authentication';
import type { Request } from 'express';

/** Whether the caller holds `reviews: manage`: the music director's verbs, and the lift on the DJ-only limits in `/intake` and `/reviews`. */
export const holdsReviewsManage = (req: Pick<Request, 'auth'>): boolean =>
  roleGrants(req.auth?.role, { reviews: ['manage'] });

/** The caller of an `/intake` or `/reviews` request: their user id and whether they hold `reviews: manage`. */
export type ReviewsActor = { id: string; manage: boolean };

export const reviewsActor = (req: Pick<Request, 'auth'>): ReviewsActor => ({
  id: (req.auth?.id ?? req.auth?.sub) as string,
  manage: holdsReviewsManage(req),
});

/** Whether any of an account's membership roles grants `reviews: write`: the one role test behind `/intake`'s `dj_id` check and `GET /reviews/reviewers`, so the two cannot drift on roles. Service accounts are left out one level up, in `canBeAskedToReview`. The ban rule is not shared: the list leaves out an account whose ban is in force, and `/intake` does not check bans. */
export const canWriteReviews = (roles: Iterable<string | null | undefined>): boolean =>
  [...roles].some((role) => roleGrants(role, { reviews: ['write'] }));

/** Whether an account can be asked to review: its roles grant `reviews: write` and it is not a service account (the auto-DJ or the uptime canary, recognised by `isServiceAccount`). The one account rule behind `/intake`'s `dj_id` check and `GET /reviews/reviewers`. */
export const canBeAskedToReview = ({
  roles,
  username,
  email,
}: {
  roles: Iterable<string | null | undefined>;
  username: string | null | undefined;
  email: string | null | undefined;
}): boolean => canWriteReviews(roles) && !isServiceAccount({ username, email });

/** The role with the greatest `roleToAuthorization` among an account's membership roles (undefined for none), so a feature-access check judges the account by its strongest role. */
export const highestRole = (roles: Iterable<string | null | undefined>): string | undefined =>
  [...roles].reduce<string | undefined>(
    (best, role) =>
      role != null && (best === undefined || roleToAuthorization(role) > roleToAuthorization(best)) ? role : best,
    undefined
  );

/** The account a feature-access check judges, from `memberAccount`'s read: its strongest membership role and its `auth_user.capabilities`. The one place that builds it, so `GET /feature-access` and `/intake`'s ask cannot disagree on an account. The one difference: `GET /feature-access` then clamps a caller whose token carries `roleCeiling` (BS#3861). */
export const featureAccountOf = ({
  roles,
  capabilities,
}: {
  roles: Iterable<string | null | undefined>;
  capabilities: string[];
}) => ({
  role: highestRole(roles),
  capabilities,
});
