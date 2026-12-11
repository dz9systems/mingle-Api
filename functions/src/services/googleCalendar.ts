import * as admin from 'firebase-admin';
import { google } from 'googleapis';
import {
  getFrontendUrl,
  getGoogleClientId,
  getGoogleClientSecret,
  getGoogleOAuthRedirectUri,
} from '../config';
import type {
  CalendarEventLink,
  GoogleCalendarIntegration,
  GoogleCalendarStatusResponse,
  GoogleCalendarSyncResponse,
  Invitee,
} from '../types';
import { computeEventWindow, toGoogleCalendarDateTime } from '../utils/eventDateTime';

const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';

function integrationRef(uid: string) {
  return admin.firestore().doc(`hostIntegrations/${uid}`);
}

function calendarEventRef(slug: string) {
  return admin.firestore().doc(`calendarEvents/${slug}`);
}

function createOAuthClient() {
  const clientId = getGoogleClientId();
  const clientSecret = getGoogleClientSecret();
  const redirectUri = getGoogleOAuthRedirectUri();

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error('google_oauth_not_configured');
  }

  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export function buildGoogleAuthUrl(state: string): string {
  const client = createOAuthClient();
  return client.generateAuthUrl({
    access_type: 'offline',
    scope: [CALENDAR_SCOPE, EMAIL_SCOPE],
    prompt: 'consent',
    state,
  });
}

export async function exchangeCodeForTokens(code: string): Promise<{
  refreshToken: string;
  accessToken?: string;
  accessTokenExpiresAt?: number;
  googleEmail?: string;
}> {
  const client = createOAuthClient();
  const { tokens } = await client.getToken(code);

  if (!tokens.refresh_token) {
    throw new Error('missing_refresh_token');
  }

  client.setCredentials(tokens);
  let googleEmail: string | undefined;
  try {
    const oauth2 = google.oauth2({ version: 'v2', auth: client });
    const profile = await oauth2.userinfo.get();
    googleEmail = profile.data.email || undefined;
  } catch {
    // Email is optional; refresh token is enough for calendar sync.
  }

  return {
    refreshToken: tokens.refresh_token,
    accessToken: tokens.access_token || undefined,
    accessTokenExpiresAt: tokens.expiry_date || undefined,
    googleEmail,
  };
}

export async function saveIntegration(
  uid: string,
  data: Omit<GoogleCalendarIntegration, 'connectedAt' | 'calendarId'> & {
    calendarId?: string;
  }
): Promise<void> {
  const payload: GoogleCalendarIntegration = {
    refreshToken: data.refreshToken,
    accessToken: data.accessToken,
    accessTokenExpiresAt: data.accessTokenExpiresAt,
    googleEmail: data.googleEmail,
    connectedAt: Date.now(),
    calendarId: data.calendarId || 'primary',
  };

  await integrationRef(uid).set(payload, { merge: true });
}

export async function getIntegration(
  uid: string
): Promise<GoogleCalendarIntegration | null> {
  const snap = await integrationRef(uid).get();
  if (!snap.exists) {
    return null;
  }

  return snap.data() as GoogleCalendarIntegration;
}

export async function deleteIntegration(uid: string): Promise<void> {
  await integrationRef(uid).delete();
}

export async function getCalendarStatus(
  uid: string,
  eventSlug: string
): Promise<GoogleCalendarStatusResponse> {
  const integration = await getIntegration(uid);
  if (!integration) {
    return { connected: false };
  }

  const linkSnap = await calendarEventRef(eventSlug).get();
  const link = linkSnap.exists ? (linkSnap.data() as CalendarEventLink) : null;

  return {
    connected: true,
    googleEmail: integration.googleEmail,
    synced: !!link,
    lastSyncedAt: link?.lastSyncedAt,
    attendeeCount: link?.attendeeCount,
  };
}

async function getAuthorizedClient(uid: string) {
  const integration = await getIntegration(uid);
  if (!integration?.refreshToken) {
    throw new Error('google_calendar_not_connected');
  }

  const client = createOAuthClient();
  client.setCredentials({
    refresh_token: integration.refreshToken,
    access_token: integration.accessToken,
    expiry_date: integration.accessTokenExpiresAt,
  });

  client.on('tokens', async (tokens) => {
    const updates: Partial<GoogleCalendarIntegration> = {};
    if (tokens.access_token) {
      updates.accessToken = tokens.access_token;
    }
    if (tokens.expiry_date) {
      updates.accessTokenExpiresAt = tokens.expiry_date;
    }
    if (tokens.refresh_token) {
      updates.refreshToken = tokens.refresh_token;
    }
    if (Object.keys(updates).length > 0) {
      await integrationRef(uid).set(updates, { merge: true });
    }
  });

  return { client, integration };
}

function buildEventDescription(inviteUrl?: string, description?: string): string {
  const parts: string[] = [];
  if (description?.trim()) {
    parts.push(description.trim());
  }
  if (inviteUrl?.trim()) {
    parts.push(`RSVP: ${inviteUrl.trim()}`);
  }
  return parts.join('\n\n');
}

type CalendarAttendee = {
  email?: string | null;
  displayName?: string | null;
  responseStatus?: string | null;
  optional?: boolean | null;
  comment?: string | null;
  additionalGuests?: number | null;
  organizer?: boolean | null;
  self?: boolean | null;
  resource?: boolean | null;
  id?: string | null;
};

type CalendarBoundary = {
  date?: string | null;
  dateTime?: string | null;
  timeZone?: string | null;
};

function attendeeEmail(email?: string | null): string {
  return (email || '').trim().toLowerCase();
}

function copyAttendee(attendee: CalendarAttendee, displayName?: string): CalendarAttendee {
  const copy: CalendarAttendee = { ...attendee, email: attendee.email?.trim() || undefined };
  delete copy.self;
  if (displayName) {
    copy.displayName = displayName;
  }
  return copy;
}

/**
 * Google replaces the whole attendee list on update. Leaving off responseStatus
 * resets every guest to "needsAction", so people who already replied must RSVP again.
 * Copy the previous response for anyone still on the invite.
 */
function buildAttendees(
  invitees: Invitee[],
  existingAttendees?: CalendarAttendee[] | null
): CalendarAttendee[] {
  const existingByEmail = new Map<string, CalendarAttendee>();
  for (const attendee of existingAttendees || []) {
    const email = attendeeEmail(attendee.email);
    if (email) {
      existingByEmail.set(email, attendee);
    }
  }

  const seen = new Set<string>();
  const attendees: CalendarAttendee[] = [];

  for (const inv of invitees) {
    const email = attendeeEmail(inv.email);
    if (!email || seen.has(email)) continue;
    seen.add(email);

    const prior = existingByEmail.get(email);
    const displayName = inv.name?.trim() || prior?.displayName?.trim() || undefined;
    if (!prior) {
      attendees.push({ email, displayName });
      continue;
    }

    // Keep Google's attendee record, especially responseStatus. Rebuilding the
    // person from email alone makes Calendar treat them as a new guest.
    attendees.push(copyAttendee(prior, displayName));
  }

  // The connected Google account is often on the guest list as the organizer.
  // Keep that entry so an update does not drop the owner from their own event.
  for (const attendee of existingAttendees || []) {
    if (!attendee.organizer) continue;
    const email = attendeeEmail(attendee.email);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    attendees.push(copyAttendee(attendee));
  }

  return attendees;
}

function boundaryMatches(existing: CalendarBoundary | undefined, next: CalendarBoundary): boolean {
  if (!existing) return false;
  if (next.date || existing.date) {
    return !!next.date && existing.date === next.date && !next.dateTime && !existing.dateTime;
  }
  if (!existing.dateTime || !next.dateTime) return false;
  if (existing.dateTime.slice(0, 19) !== next.dateTime) return false;
  if (existing.timeZone && next.timeZone && existing.timeZone !== next.timeZone) return false;
  return true;
}

function isGoogleNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: number | string; response?: { status?: number } };
  const code = err.code;
  const status = err.response?.status;
  return (
    code === 404 ||
    code === 410 ||
    code === '404' ||
    code === '410' ||
    status === 404 ||
    status === 410
  );
}

export async function syncEventToGoogleCalendar(params: {
  uid: string;
  eventSlug: string;
  sendInvites?: boolean;
}): Promise<GoogleCalendarSyncResponse> {
  const { uid, eventSlug, sendInvites = true } = params;
  const eventSnap = await admin.firestore().doc(`events/${eventSlug}`).get();
  if (!eventSnap.exists) {
    return { ok: false, attendeeCount: 0, message: 'event_not_found' };
  }

  const event = eventSnap.data()!;
  const invitees: Invitee[] = Array.isArray(event.invitees) ? event.invitees : [];
  const guestAttendees = buildAttendees(invitees);
  if (guestAttendees.length === 0) {
    return { ok: false, attendeeCount: 0, message: 'no_guest_emails' };
  }

  const { client, integration } = await getAuthorizedClient(uid);
  const calendar = google.calendar({ version: 'v3', auth: client });
  const window = computeEventWindow({
    date: event.date,
    time: event.time,
    endDate: event.endDate,
    endTime: event.endTime,
  });
  const { start, end } = toGoogleCalendarDateTime(window);
  const inviteUrl =
    typeof event.inviteUrl === 'string'
      ? event.inviteUrl
      : `${getFrontendUrl()}/e/${eventSlug}`;

  const requestBodyBase = {
    summary: event.name || 'Mingle event',
    location: event.location || undefined,
    description: buildEventDescription(inviteUrl, event.description),
    start,
    end,
  };

  const linkSnap = await calendarEventRef(eventSlug).get();
  const existingLink = linkSnap.exists ? (linkSnap.data() as CalendarEventLink) : null;
  const sendUpdates = sendInvites ? 'all' : 'none';

  let googleEventId = '';

  if (existingLink?.googleEventId) {
    try {
      const existing = await calendar.events.get({
        calendarId: integration.calendarId,
        eventId: existingLink.googleEventId,
      });
      if (existing.data.attendeesOmitted) {
        throw new Error('calendar_attendees_omitted');
      }
      const attendees = buildAttendees(invitees, existing.data.attendees);
      const start = boundaryMatches(existing.data.start, requestBodyBase.start)
        ? existing.data.start
        : requestBodyBase.start;
      const end = boundaryMatches(existing.data.end, requestBodyBase.end)
        ? existing.data.end
        : requestBodyBase.end;
      const updated = await calendar.events.patch({
        calendarId: integration.calendarId,
        eventId: existingLink.googleEventId,
        sendUpdates,
        requestBody: {
          ...requestBodyBase,
          start,
          end,
          attendees,
        },
      });
      googleEventId = updated.data.id || existingLink.googleEventId;
    } catch (error) {
      if (!isGoogleNotFound(error)) {
        throw error;
      }
    }
  }

  if (!googleEventId) {
    const created = await calendar.events.insert({
      calendarId: integration.calendarId,
      sendUpdates,
      requestBody: {
        ...requestBodyBase,
        attendees: guestAttendees,
      },
    });
    googleEventId = created.data.id || '';
    if (!googleEventId) {
      return { ok: false, attendeeCount: 0, message: 'calendar_create_failed' };
    }
  }

  await calendarEventRef(eventSlug).set({
    googleEventId,
    hostUid: uid,
    lastSyncedAt: Date.now(),
    attendeeCount: guestAttendees.length,
  } satisfies CalendarEventLink);

  return {
    ok: true,
    googleEventId,
    attendeeCount: guestAttendees.length,
  };
}
