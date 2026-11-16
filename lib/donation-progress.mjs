// Shared SQL: callers provide request alias r. Counts are always derived from
// requester-confirmed, accepted donations, never from willingness to donate.
export const REQUEST_PROGRESS_JOIN_SQL=`LEFT JOIN LATERAL (
 SELECT count(*)::integer AS units_completed FROM bloodlink.notifications confirmed
 WHERE confirmed.request_id=r.id AND confirmed.response='yes' AND confirmed.donated_at IS NOT NULL
) donation_progress ON true`;

export const REQUEST_PROGRESS_FIELDS_SQL=`donation_progress.units_completed,
 CASE WHEN r.units_required IS NULL THEN NULL
 ELSE GREATEST(r.units_required-donation_progress.units_completed,0) END AS units_remaining`;

export const REQUEST_NEEDS_DONATIONS_SQL=`(r.units_required IS NULL OR donation_progress.units_completed<r.units_required)`;
