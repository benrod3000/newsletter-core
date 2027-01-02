import type { Json } from "./database.types";

// Explicit projections protect action tokens and prevent new columns from
// silently appearing in downloadable subject records.
// Migration 072 consolidates contact numbers into phone_number. The old phone
// column can still exist on earlier installations, but a clean restore omits it.
export const SUBJECT_FIELDS = "id,workspace_id,email,first_name,last_name,phone_number,date_of_birth,job_title,created_at,confirmed,reminded,consent_email_marketing,consent_analytics_tracking,consent_source,consent_text,consent_version,consented_at,sms_consent,sms_consented_at,suppressed,suppressed_at,suppressed_reason,health_score,city,region,country,postal_code,latitude,longitude,coordinate_source,timezone,locale,ip,user_agent,utm_source,utm_medium,utm_campaign" as const;
export const EVENT_FIELDS = "id,campaign_id,channel,email,event_type,occurred_at" as const;
export const NOTE_FIELDS = "id,created_at,note" as const;
export const SUBMISSION_FIELDS = "id,widget_id,email,created_at,email_status,email_status_at,email_measurement,email_first_open_at,email_first_click_at,message,postal_code,latitude,longitude,location_source,ip_address,user_agent,ip_context" as const;

// This is deliberately narrower than the JSON stored in legacy rows.
// Do not copy arbitrary keys or nested values into the export.
export function exportedNetworkGeography(value: Json | null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {
    country: typeof value.country === "string" ? value.country : null,
    region: typeof value.region === "string" ? value.region : null,
    city: typeof value.city === "string" ? value.city : null,
    postal_code: typeof value.postal_code === "string" ? value.postal_code : null,
    timezone: typeof value.timezone === "string" ? value.timezone : null,
    continent: typeof value.continent === "string" ? value.continent : null,
    latitude: typeof value.latitude === "number" && Number.isFinite(value.latitude) && Math.abs(value.latitude) <= 90 ? value.latitude : null,
    longitude: typeof value.longitude === "number" && Number.isFinite(value.longitude) && Math.abs(value.longitude) <= 180 ? value.longitude : null,
  };
  return Object.values(result).some(v => v !== null) ? result : null;
}

export const EXPORT_NOTICE = {
  complete_subject_access_response: false,
  excluded: ["account action tokens", "full referrer and landing URLs", "unreviewed event URLs and metadata", "internal note author IDs", "detached records and other records outside this export's scope"],
  additional_data: "Use a separately verified and reviewed request for other subject data; do not forward an unreviewed export.",
};
